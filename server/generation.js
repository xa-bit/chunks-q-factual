"use strict";

/**
 * 问题生成执行层：个体可问性评估 + 三类生成（individual / within_document_group / cross_document_group）。
 *
 * 只消费上游知识点与知识群（Context Packet 由 server/input/source-resolver.js 构建），
 * 不做任何知识发现。每个 generation plan 失败只影响自身（失败隔离），并支持阶段内重试一次。
 */

const crypto = require("crypto");
const { chatCompletion, newTokenStats, recordUsage } = require("./llm");
const {
  INDIVIDUAL_ASSESSMENT_PROMPT_EN,
  INDIVIDUAL_GENERATION_PROMPT_EN,
  INDIVIDUAL_BASIC_GENERATION_PROMPT_EN,
  WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  jsonBlock,
  extractJson,
  fillTemplate,
} = require("./prompts");
const { sleep } = require("./util");

function md5(s) {
  return crypto.createHash("md5").update(String(s)).digest("hex");
}

/** 生成调用 max_tokens：估算输出 + 余量（推理型模型思考计入预算）。 */
function stageMaxTokens(model, estimateOut) {
  return Math.max(Number(model?.maxTokens) || 4096, Math.ceil(estimateOut + 700));
}

/** 模型签名（进缓存键：模型变化 → 缓存失效）。 */
function modelSignature(model) {
  return md5(JSON.stringify({ endpoint: model?.endpoint || "", modelId: model?.modelId || "", temperature: model?.temperature ?? null, maxTokens: model?.maxTokens ?? null }));
}

/** 每问 token 分摊（一次调用的 usage 均摊到产出问题上，尾差归最后一问）。 */
function assignQuestionShares(usage, produced) {
  if (!usage || !Number.isFinite(usage.prompt_tokens) || !produced.length) return;
  const p = Number(usage.prompt_tokens) || 0;
  const c = Number(usage.completion_tokens) || 0;
  const t = Number(usage.total_tokens) || p + c;
  const n = produced.length;
  const rp = Math.floor(p / n);
  const rc = Math.floor(c / n);
  const rt = Math.floor(t / n);
  produced.forEach((q, i) => {
    const last = i === n - 1;
    q.tokens = {
      promptTokens: rp + (last ? p - rp * n : 0),
      completionTokens: rc + (last ? c - rc * n : 0),
      totalTokens: rt + (last ? t - rt * n : 0),
    };
  });
}

/** 生成输出归一化：[{plan_id, question}]；plan_id 必须匹配某个计划，问题非空。 */
function normalizeGenerated(parsed, plans, { log = () => {} } = {}) {
  if (!Array.isArray(parsed)) throw new Error("输出不是 JSON 数组");
  const byPlan = new Map(plans.map((p) => [p.planId, p]));
  const dropped = [];
  const items = [];
  const seen = new Set();
  for (const it of parsed) {
    if (!it || typeof it !== "object") {
      dropped.push("非对象条目");
      continue;
    }
    const planId = String(it.plan_id || it.planId || "").trim();
    const question = String(it.question || "").trim();
    if (!byPlan.has(planId)) {
      dropped.push(`未知 plan_id: ${planId || "空"}（问题: ${question.slice(0, 40)}）`);
      continue;
    }
    if (!question || question.length <= 4) {
      dropped.push(`问题文本为空或过短（${planId}）`);
      continue;
    }
    const key = question.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) {
      dropped.push(`批内同文本重复（${planId}）`);
      continue;
    }
    // 一个计划一道题：同一 plan_id 的后续不同问题一律丢弃（计划结构是多目标的唯一来源）
    if (items.some((it) => it.planId === planId)) {
      dropped.push(`同 plan 多问（${planId}，仅保留首问）: ${question.slice(0, 40)}`);
      continue;
    }
    seen.add(key);
    // 问题级原文证据引文（可选）：逐条 trim、去空、限量；逐字验证在 pipeline 落库前完成
    const evidenceQuotes = (Array.isArray(it.evidence_quotes) ? it.evidence_quotes : [])
      .map((x) => String(x || "").replace(/\s+/g, " ").trim())
      .filter((x) => x.length >= 10)
      .slice(0, 4)
      .map((x) => x.slice(0, 800));
    items.push({ planId, question, evidenceQuotes });
  }
  const missing = plans.map((p) => p.planId).filter((id) => !items.some((it) => it.planId === id));
  for (const d of dropped) log(`  生成结果剔除：${d}`);
  return { items, missing, dropped };
}

/**
 * 执行一批 LLM 调用（带阶段内重试一次）；parse 校验失败与传输失败同样重试。
 * @returns 解析后的结果（parse 成功）
 */
async function callJson({ prompt, model, stageName, estimateOut, parse, tokens, usageOf, signal, stop, log }) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const out = await chatCompletion({ ...model, maxTokens: stageMaxTokens(model, estimateOut) }, prompt, {
        timeoutMs: 600000,
        retries: 0,
        signal,
        tokens,
        stage: stageName,
        onUsage: usageOf ? (u, fr) => usageOf(u, fr) : undefined,
      });
      return parse(out);
    } catch (e) {
      if (stop?.stopped) throw e;
      lastErr = e;
      if (attempt < 2) log(`  ${stageName} 失败，阶段内重试：${e.message}`);
      await sleep(3000);
    }
  }
  throw new Error(`${stageName}: ${lastErr?.message || "unknown"}`);
}

/**
 * 个体可问性评估（只控制 Individual 生成，不影响知识群成员资格）。
 * 按 chunk 分批（同一 chunk 的知识点一次评估）。
 * @returns {Promise<{byNode: Map<nodeId,{disposition,reason}>, byChunk: Array<{chunkKey, status, error?}>, prompts: Array, usage: {prompt_tokens,completion_tokens,total_tokens}|null}>}
 */
async function runIndividualAssessment({ inputSet, model, settings, tokens, log = () => {}, stop = { stopped: false }, signal, onPrompt = () => {} }) {
  const byChunk = new Map();
  for (const node of inputSet.nodes.values()) {
    const key = `${node.documentId}::${node.chunkId}`;
    if (!byChunk.has(key)) byChunk.set(key, []);
    byChunk.get(key).push(node);
  }
  const byNode = new Map();
  const statuses = [];
  const chunkPackets = inputSet.individualPackets || new Map(); // chunkKey → context packet（由 pipeline 预构建）
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const usageOf = (u) => {
    usage.prompt_tokens += Number(u?.prompt_tokens) || 0;
    usage.completion_tokens += Number(u?.completion_tokens) || 0;
    usage.total_tokens += Number(u?.total_tokens) || 0;
    if (tokens) recordUsage(tokens, "个体评估", u);
  };

  for (const [chunkKey, nodes] of byChunk) {
    if (stop.stopped) break;
    const packet = chunkPackets.get(chunkKey);
    if (!packet || packet.status !== "ready") {
      statuses.push({ chunkKey, status: "skipped", error: packet ? packet.reason : "无上下文包", nodes: nodes.length });
      continue;
    }
    const inventory = nodes.map((n, i) => ({
      node_id: n.nodeId,
      proposition: n.proposition,
      knowledge_type: n.knowledgeType,
      scientific_significance: n.scientificSignificance,
      generalizability: n.generalizability,
      quantitative_status: n.quantitativeStatus,
      independent_value: n.independentValue,
      seq: i + 1,
    }));
    const prompt = fillTemplate(INDIVIDUAL_ASSESSMENT_PROMPT_EN, {
      contextText: packet.contextText,
      inventory: jsonBlock(inventory),
    });
    onPrompt({ key: "assessment", chunkKey, prompt });
    try {
      const parsed = await callJson({
        prompt,
        model,
        stageName: `个体评估(${nodes.length}知识点)`,
        estimateOut: nodes.length * 60,
        parse: (out) => {
          const parsed = extractJson(out);
          if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.assessments)) {
            throw new Error("输出缺少 assessments 数组");
          }
          const ids = new Set(nodes.map((n) => n.nodeId));
          const seen = new Set();
          const out2 = [];
          for (const a of parsed.assessments) {
            const nodeId = String(a && a.node_id || a && a.nodeId || "").trim();
            if (!ids.has(nodeId) || seen.has(nodeId)) continue;
            seen.add(nodeId);
            const disposition = ["eligible", "conditional", "exclude"].includes(String(a.disposition)) ? String(a.disposition) : "conditional";
            out2.push({ node_id: nodeId, disposition, reason: String(a.reason || "").slice(0, 200) });
          }
          for (const n of nodes) {
            if (!seen.has(n.nodeId)) out2.push({ node_id: n.nodeId, disposition: "conditional", reason: "模型未返回该知识点的评估，按 conditional 兜底" });
          }
          return { assessments: out2 };
        },
        tokens,
        usageOf,
        signal,
        stop,
        log,
      });
      for (const a of parsed.assessments) byNode.set(a.node_id, { disposition: a.disposition, reason: a.reason });
      statuses.push({ chunkKey, status: "completed", nodes: nodes.length, eligible: parsed.assessments.filter((a) => a.disposition === "eligible").length, conditional: parsed.assessments.filter((a) => a.disposition === "conditional").length, excluded: parsed.assessments.filter((a) => a.disposition === "exclude").length });
      log(`  个体评估 ${chunkKey}：eligible ${statuses[statuses.length - 1].eligible} / conditional ${statuses[statuses.length - 1].conditional} / exclude ${statuses[statuses.length - 1].excluded}`);
    } catch (e) {
      statuses.push({ chunkKey, status: "failed", error: e.message, nodes: nodes.length });
      log(`  个体评估失败（${chunkKey}，全部按 conditional 兜底）：${e.message}`);
      for (const n of nodes) byNode.set(n.nodeId, { disposition: "conditional", reason: "评估调用失败，按 conditional 兜底（评估失败不删除问题机会）" });
    }
  }
  return { byNode, byChunk: statuses, usage };
}

/**
 * 个体问题生成（eligible + conditional；exclude 不生成）。同一 chunk 的计划合并为一次调用。
 * @returns {Promise<{items: Array<{planId, question}>, planRecords: Array, prompts: Array}>}
 */
async function runIndividualGeneration({ plans, packets, model, settings, tokens, log = () => {}, stop = { stopped: false }, signal, onPrompt = () => {}, basic = false }) {
  const TEMPLATE = basic ? INDIVIDUAL_BASIC_GENERATION_PROMPT_EN : INDIVIDUAL_GENERATION_PROMPT_EN;
  const planPromptLine = (plan, pk) => {
    if (basic) return { plan_id: plan.planId, node_id: plan.nodeIds[0], concept: plan.basicConcept || "", proposition: pk.members[0].proposition };
    const line = { plan_id: plan.planId, node_id: plan.nodeIds[0], disposition: plan.disposition || "eligible", proposition: pk.members[0].proposition };
    // 数学目标多学习目标规划（aspect）：focus 为该问的定向指令（源文本支撑的确定性派生）
    if (plan.aspect) {
      line.aspect = plan.aspect;
      line.focus = plan.focusDirective || "";
    }
    return line;
  };
  const byChunk = new Map();
  for (const plan of plans) {
    const packet = packets.get(plan.planId);
    if (!packet || packet.status !== "ready") continue;
    const key = `${packet.members[0].documentId}::${packet.members[0].chunkId}`;
    if (!byChunk.has(key)) byChunk.set(key, []);
    byChunk.get(key).push({ plan, packet });
  }
  const items = [];
  const planRecords = [];
  const prompts = [];
  for (const [chunkKey, batch] of byChunk) {
    if (stop.stopped) break;
    const planList = batch.map(({ plan, packet }) => planPromptLine(plan, packet));
    const packet = batch[0].packet;
    const prompt = fillTemplate(TEMPLATE, {
      plans: jsonBlock(planList),
      inventory: jsonBlock(packet.members.map((m) => ({ node_id: m.nodeId, proposition: m.proposition, knowledge_type: m.knowledgeType }))),
      contextText: packet.contextText,
      question_language: "English",
    });
    prompts.push({ key: "individualGeneration", chunkKey, prompt });
    try {
      // 产出不全（模型偶发只答第一条）→ 对缺失计划补齐重试最多 2 轮，合并结果
      const callOnce = (planSubset) =>
        callJson({
          prompt: planSubset
            ? fillTemplate(TEMPLATE, {
                plans: jsonBlock(planSubset.map(({ plan, packet: pk }) => planPromptLine(plan, pk))),
                inventory: jsonBlock(planSubset.map(({ packet: pk }) => ({ node_id: pk.members[0].nodeId, proposition: pk.members[0].proposition }))),
                contextText: planSubset[0].packet.contextText,
                question_language: "English",
              })
            : prompt,
          model,
          stageName: `个体生成(${planSubset ? planSubset.length : batch.length}计划)`,
          estimateOut: (planSubset ? planSubset.length : batch.length) * 80,
          parse: (out) => normalizeGenerated(extractJson(out), (planSubset ? planSubset : batch).map((b) => b.plan), { log }),
          tokens,
          usageOf: null,
          signal,
          stop,
          log,
        });
      let parsed = await callOnce(null);
      let retries = 0;
      while (parsed.missing.length && retries < 2 && !stop.stopped) {
        retries++;
        const have = new Set(parsed.items.map((it) => it.planId));
        const missingBatch = batch.filter((b) => have.has(b.plan.planId) === false);
        log(`  个体生成 ${chunkKey}：产出不全（${parsed.items.length}/${batch.length}），补齐重试第 ${retries} 轮（${missingBatch.length} 个缺失计划）`);
        try {
          const more = await callOnce(missingBatch);
          const have2 = new Set(parsed.items.map((it) => it.planId));
          for (const it of more.items) {
            if (!have2.has(it.planId)) parsed.items.push(it);
          }
          parsed.missing = parsed.missing.filter((id) => !parsed.items.some((it) => it.planId === id));
        } catch (e) {
          log(`  补齐重试失败（保留已产出）：${e.message}`);
          break;
        }
      }
      let capturedUsage = null;
      void capturedUsage;
      const produced = parsed.items.map((it) => ({ planId: it.planId, question: it.question, evidenceQuotes: Array.isArray(it.evidenceQuotes) ? it.evidenceQuotes : [] }));
      const producedByPlan = new Map(produced.map((x) => [x.planId, x]));
      for (const it of produced) {
        const entry = batch.find((b) => b.plan.planId === it.planId);
        items.push({ planId: it.planId, question: it.question, evidenceQuotes: it.evidenceQuotes, packet: entry.packet, plan: entry.plan, usage: null });
      }
      planRecords.push({ chunkKey, status: parsed.missing.length ? "partial" : "completed", total: batch.length, produced: produced.length, missing: parsed.missing, retries });
      log(`  ${basic ? "基础" : "个体"}生成 ${chunkKey}：${produced.length}/${batch.length} 问${retries ? `（补齐 ${retries} 轮）` : ""}`);
    } catch (e) {
      planRecords.push({ chunkKey, status: "failed", total: batch.length, produced: 0, error: e.message, missing: batch.map((b) => b.plan.planId) });
      log(`  个体生成失败（${chunkKey}，不影响其他块）：${e.message}`);
    }
  }
  return { items, planRecords, prompts };
}

/**
 * 知识群问题生成（within / cross 共用：一 plan 一调用一题，失败只影响该群）。
 * @returns {Promise<{items: Array<{planId, question}>, planRecords: Array, prompts: Array}>}
 */
async function runGroupGeneration({ plans, packets, model, generationType, tokens, log = () => {}, stop = { stopped: false }, signal, onPrompt = () => {} }) {
  const stageName = generationType === "cross_document_group" ? "跨教材群生成" : "教材内群生成";
  const template = generationType === "cross_document_group" ? CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN : WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN;
  const items = [];
  const planRecords = [];
  const prompts = [];
  for (const plan of plans) {
    if (stop.stopped) break;
    const packet = packets.get(plan.planId);
    if (!packet || packet.status !== "ready") {
      planRecords.push({ planId: plan.planId, groupId: plan.groupId, status: packet ? packet.status : "no_packet", reason: packet ? packet.reason : "无上下文包", total: 1, produced: 0 });
      continue;
    }
    const prompt = fillTemplate(template, {
      plans: jsonBlock([{ plan_id: plan.planId, group_id: plan.groupId, knowledge_targets: plan.nodeIds, integrated_understanding: packet.group.integratedExplanation || null, upstream_decision: packet.group.decision || "accepted" }]),
      inventory: jsonBlock(packet.members.map((m) => ({ node_id: m.nodeId, document_id: m.documentId, proposition: m.proposition, role: m.role || null }))),
      contextText: packet.contextText,
      question_language: "English",
    });
    prompts.push({ key: generationType, groupId: plan.groupId, prompt });
    try {
      let capturedUsage = null;
      const callOnce = () =>
        callJson({
          prompt,
          model,
          stageName: `${stageName}(${plan.groupId})`,
          estimateOut: 120,
          parse: (out) => normalizeGenerated(extractJson(out), [plan], { log }),
          tokens,
          usageOf: (u) => {
            capturedUsage = u;
          },
          signal,
          stop,
          log,
        });
      let parsed = await callOnce();
      if (!parsed.items.length) {
        log(`  ${stageName} ${plan.groupId}：未产出，重试一次`);
        parsed = await callOnce();
      }
      if (!parsed.items.length) throw new Error("模型未返回该群的问题");
      const it = parsed.items[0];
      const produced = [{ planId: it.planId, question: it.question }];
      assignQuestionShares(capturedUsage, produced);
      items.push({ planId: it.planId, question: it.question, packet, plan, usage: produced[0].tokens || null });
      planRecords.push({ planId: plan.planId, groupId: plan.groupId, status: "completed", total: 1, produced: 1, contextChars: packet.contextChars, truncated: packet.truncatedAny });
      log(`  ${stageName} ${plan.groupId}：1 问（上下文 ${packet.contextChars} 字符${packet.truncatedAny ? "，已截断" : ""}）`);
    } catch (e) {
      planRecords.push({ planId: plan.planId, groupId: plan.groupId, status: "failed", total: 1, produced: 0, error: e.message });
      log(`  ${stageName} 失败（${plan.groupId}，不影响其他群）：${e.message}`);
    }
  }
  return { items, planRecords, prompts };
}

module.exports = {
  md5,
  modelSignature,
  callJson,
  assignQuestionShares,
  normalizeGenerated,
  runIndividualAssessment,
  runIndividualGeneration,
  runGroupGeneration,
};
