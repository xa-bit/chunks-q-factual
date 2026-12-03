"use strict";

/**
 * 知识驱动问题生成管线（Stage 1 → Stage 2 → Stage 3）：
 *
 *   Stage 1  科学内容分析与知识提取   chunk + 知识点配额 → Scientific Knowledge Inventory
 *   Stage 2  问题视角规划             chunk + Inventory → Perspective Plan（三视角动态选择）
 *   Stage 3  知识驱动问题生成         chunk + Inventory + Plan → Candidate Question Pool
 *
 * 本模块负责：提示词实例化、LLM 调用编排（重试）、输出 JSON 的结构与语义校验、
 * 规划驱动的动态触发（Stage 3 只执行被推荐的视角，未选视角不得产出问题）。
 * 提示词定义在 prompts.js（单一事实源）；GA 视角定义在 ga.js。
 */

const { chatCompletion, newTokenStats, recordUsage } = require("./llm");
const {
  KNOWLEDGE_ANALYSIS_PROMPT_EN,
  PERSPECTIVE_PLANNING_PROMPT_EN,
  KNOWLEDGE_QUESTION_PROMPT_EN,
  jsonBlock,
  fillTemplate,
  extractJson,
  contextPreambleBlock,
} = require("./prompts");
const { perspectivesBlock, resolvePerspectiveDef, PERSPECTIVE_NAMES, trackForKnowledgeTargets } = require("./ga");
const { sleep } = require("./util");

/** Stage 1 枚举（与提示词 Output Format 同步维护） */
const KNOWLEDGE_TYPES = new Set([
  "fact", "definition", "mechanism", "relationship", "quantitative_relationship",
  "empirical_finding", "model", "principle", "limitation", "application",
]);
const SIGNIFICANCE_VALUES = new Set(["high", "medium", "low"]);
const GENERALIZABILITY_VALUES = new Set(["general", "typical_empirical", "study_specific", "incidental"]);
const QUANTITATIVE_STATUS_VALUES = new Set(["qualitative", "quantitative", "formula_based", "parameter_specific", "not_applicable"]);

/** 知识点数量配额常量（后端确定性计算；引导值，非硬性要求，也非问题数约束） */
const MIN_KNOWLEDGE_POINTS = 1;
const MAX_KNOWLEDGE_POINTS = 20;

/** 知识点数量配额：round(字符数 / 每 N 字符 1 知识点)，钳制在 [1, 20] */
function knowledgeQuotaFor(charLen, settings) {
  const n = Math.max(100, Number(settings?.taskConfig?.knowledgePointLength) || 1000);
  const target = Math.round(Number(charLen) / n);
  return Math.max(MIN_KNOWLEDGE_POINTS, Math.min(MAX_KNOWLEDGE_POINTS, target));
}

/** 生成调用 max_tokens 自动提升：估算输出不足时抬到需求值（推理型模型思考计入 max_tokens） */
function stageMaxTokens(model, estimateOut) {
  return Math.max(Number(model?.maxTokens) || 2048, Math.ceil(estimateOut + 700));
}

// ---------------------------------------------------------------------------
// Stage 1 输出校验：Scientific Knowledge Inventory
// ---------------------------------------------------------------------------

/**
 * 校验并规范化 Stage 1 输出。无效项剔除并记录原因；整个结构不可用时报错（调用方决定重试/失败）。
 * @returns {{overview, points: Array, relations: Array, dropped: string[]}}
 */
function normalizeInventory(parsed, { log = () => {}, text = "" } = {}) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Stage 1 输出不是 JSON 对象");
  }
  const rawPoints = parsed.knowledge_inventory;
  if (!Array.isArray(rawPoints) || !rawPoints.length) {
    throw new Error("Stage 1 输出缺少 knowledge_inventory 数组");
  }
  const dropped = [];
  const seen = new Set();
  const points = [];
  for (const p of rawPoints) {
    if (!p || typeof p !== "object") {
      dropped.push("inventory: 非对象条目");
      continue;
    }
    const id = String(p.id || "").trim();
    const proposition = String(p.proposition || "").trim();
    if (!id || !proposition) {
      dropped.push(`inventory: 缺 id/proposition（${id || "无 id"}）`);
      continue;
    }
    if (seen.has(id)) {
      dropped.push(`inventory: 重复 id ${id}`);
      continue;
    }
    const kt = String(p.knowledge_type || "").trim();
    const sig = String(p.scientific_significance || "").trim().toLowerCase();
    const gen = String(p.generalizability || "").trim().toLowerCase();
    const qs = String(p.quantitative_status || "").trim().toLowerCase();
    if (!KNOWLEDGE_TYPES.has(kt)) dropped.push(`${id}: knowledge_type 无效（${kt || "空"}）`);
    if (!SIGNIFICANCE_VALUES.has(sig)) dropped.push(`${id}: scientific_significance 无效（${sig || "空"}）`);
    if (!GENERALIZABILITY_VALUES.has(gen)) dropped.push(`${id}: generalizability 无效（${gen || "空"}）`);
    if (!QUANTITATIVE_STATUS_VALUES.has(qs)) dropped.push(`${id}: quantitative_status 无效（${qs || "空"}）`);
    const sourceText = String(text || "").replace(/\s+/g, " ").trim();
    const evidence = (Array.isArray(p.source_evidence) ? p.source_evidence : [])
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .filter((x) => {
        if (!sourceText) return true;
        return sourceText.includes(x.replace(/\s+/g, " ").trim());
      });
    if (sourceText && Array.isArray(p.source_evidence) && evidence.length !== p.source_evidence.length) {
      dropped.push(`${id}: 部分 source_evidence 未逐字匹配原文（仅保留匹配项，知识点保留）`);
    }
    const anchors = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 12);
    seen.add(id);
    points.push({
      id,
      proposition,
      knowledgeType: KNOWLEDGE_TYPES.has(kt) ? kt : "fact",
      scientificSignificance: SIGNIFICANCE_VALUES.has(sig) ? sig : "medium",
      generalizability: GENERALIZABILITY_VALUES.has(gen) ? gen : "typical_empirical",
      quantitativeStatus: QUANTITATIVE_STATUS_VALUES.has(qs) ? qs : "not_applicable",
      independentValue: p.independent_value !== false,
      sourceEvidence: evidence,
      keyEntities: anchors(p.key_entities),
      keyVariables: anchors(p.key_variables),
      keyProcesses: anchors(p.key_processes),
    });
  }
  if (!points.length) throw new Error("Stage 1 输出没有可用的知识条目");

  const relations = [];
  for (const r of Array.isArray(parsed.knowledge_relations) ? parsed.knowledge_relations : []) {
    if (!r || typeof r !== "object") continue;
    const source = String(r.source || "").trim();
    const target = String(r.target || "").trim();
    const relationship = String(r.relationship || "").trim();
    if (!source || !target || !relationship) {
      dropped.push(`relation: 缺 source/target/relationship（${source}→${target}）`);
      continue;
    }
    if (!seen.has(source) || !seen.has(target)) {
      dropped.push(`relation: 引用不存在的知识 ID（${source}→${target}）`);
      continue;
    }
    const relationType = String(r.relation_type || "other").trim().toLowerCase();
    const direction = String(r.direction || "UNDIRECTED").trim().toUpperCase();
    const relEvidence = (Array.isArray(r.evidence) ? r.evidence : r.evidence ? [r.evidence] : [])
      .map((x) => String(x || "").trim()).filter(Boolean);
    relations.push({
      source, target, relationship,
      relationType: ["causal","mechanistic","mathematical_transformation","quantitative","dependency","comparison","sequence","conditional","scale_transition","structural","explanatory","other"].includes(relationType) ? relationType : "other",
      direction: ["A_TO_B","B_TO_A","BIDIRECTIONAL","UNDIRECTED"].includes(direction) ? direction : "UNDIRECTED",
      evidence: relEvidence,
    });
  }

  const ov = parsed.chunk_overview && typeof parsed.chunk_overview === "object" ? parsed.chunk_overview : {};
  const overview = {
    mainPurpose: String(ov.main_purpose || "").trim(),
    scope: String(ov.scope || "").trim(),
    mainTopics: (Array.isArray(ov.main_topics) ? ov.main_topics : []).map((t) => String(t || "").trim()).filter(Boolean).slice(0, 12),
  };

  for (const d of dropped) log(`  知识清单剔除：${d}`);
  return { overview, points, relations, dropped };
}

// ---------------------------------------------------------------------------
// Stage 2 输出校验：Perspective Plan（动态触发规则在此落地）
// ---------------------------------------------------------------------------

/**
 * 校验并规范化 Stage 2 输出。
 * 触发规则（对应规格 4.3 表格）：
 * - 规划项 knowledge_targets 必须引用清单中存在的 ID（否则整项剔除）；
 * - candidate/recommended 视角必须是有效视角名且未被停用（否则该视角剔除）；
 * - recommended 必须出现在 candidate 中（否则补记为 candidate）；
 * - 无推荐视角的规划项不触发任何视角（等价于不生成问题）。
 * @returns {{planItems: Array, excludedTargets: Array, dropped: string[]}}
 */
function normalizePlan(parsed, inventory, settings, { log = () => {} } = {}) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Stage 2 输出不是 JSON 对象");
  }
  const validIds = new Set(inventory.points.map((p) => p.id));
  const rawPlan = Array.isArray(parsed.perspective_plan) ? parsed.perspective_plan : null;
  if (!rawPlan) throw new Error("Stage 2 输出缺少 perspective_plan 数组");
  const dropped = [];
  const planItems = [];
  const plannedIds = new Set();
  const seenItems = new Set();
  for (const item of rawPlan) {
    if (!item || typeof item !== "object") {
      dropped.push("plan: 非对象条目");
      continue;
    }
    const targets = (Array.isArray(item.knowledge_targets) ? item.knowledge_targets : [])
      .map((t) => String(t || "").trim())
      .filter(Boolean);
    const validTargets = [...new Set(targets.filter((t) => validIds.has(t)))];
    const invalidTargets = targets.filter((t) => !validIds.has(t));
    for (const t of invalidTargets) dropped.push(`plan: 引用不存在的知识 ID ${t}`);
    if (!validTargets.length) {
      if (targets.length) dropped.push("plan: 规划项没有任何有效知识目标，整项剔除");
      else dropped.push("plan: 规划项缺 knowledge_targets，整项剔除");
      continue;
    }
    const rawCandidates = Array.isArray(item.candidate_perspectives) ? item.candidate_perspectives : [];
    const candidates = [];
    for (const c of rawCandidates) {
      const name = String(c && c.perspective || "").trim();
      if (!name) continue;
      if (!PERSPECTIVE_NAMES.has(name)) {
        dropped.push(`plan: 无效视角名 ${name}（候选）`);
        continue;
      }
      if (!resolvePerspectiveDef(name, settings)) {
        dropped.push(`plan: 视角 ${name} 已停用，忽略`);
        continue;
      }
      candidates.push({
        perspective: name,
        value: ["high", "medium", "low"].includes(String(c.value || "").toLowerCase()) ? String(c.value).toLowerCase() : "medium",
        reason: String(c.reason || "").slice(0, 200),
      });
    }
    const candidateNames = new Set(candidates.map((c) => c.perspective));
    const recommended = [...new Set((Array.isArray(item.recommended_perspectives) ? item.recommended_perspectives : []).map((p) => String(p || "").trim()).filter(Boolean))]
      .filter((name) => {
        if (!PERSPECTIVE_NAMES.has(name)) {
          dropped.push(`plan: 无效视角名 ${name}（推荐）`);
          return false;
        }
        if (!resolvePerspectiveDef(name, settings)) {
          dropped.push(`plan: 视角 ${name} 已停用，忽略`);
          return false;
        }
        if (!candidateNames.has(name)) {
          dropped.push(`plan: 推荐视角 ${name} 不在候选列表中，剔除`);
          return false;
        }
        return true;
      });
    // integrated_understanding 校验：integrative 项必须 ≥2 目标且给出整合理解；非 integrative 项必须为 null
    let integratedUnderstanding = item.integrated_understanding == null ? null : String(item.integrated_understanding).trim();
    const isIntegrative = recommended.includes("integrative");
    if (isIntegrative) {
      if (validTargets.length < 2) {
        dropped.push(`plan: integrative 项知识目标不足 2 个（${validTargets.join(",")}），整项剔除`);
        continue;
      }
      if (!integratedUnderstanding) {
        dropped.push(`plan: integrative 项缺 integrated_understanding（${validTargets.join(",")}），整项剔除`);
        continue;
      }
    } else if (integratedUnderstanding) {
      dropped.push(`plan: 非 integrative 项带 integrated_understanding，置为 null（${validTargets.join(",")}）`);
      integratedUnderstanding = null;
    }
    // 重复规划项剔除（相同目标集合 + 相同推荐集合视为等价机会）
    const itemKey = `${[...validTargets].sort().join("+")}|${[...recommended].sort().join("+")}`;
    if (seenItems.has(itemKey)) {
      dropped.push(`plan: 重复规划项（${validTargets.join(",")} → ${recommended.join(",")}），剔除`);
      continue;
    }
    seenItems.add(itemKey);
    validTargets.forEach((t) => plannedIds.add(t));
    planItems.push({
      knowledgeTargets: validTargets,
      candidatePerspectives: candidates,
      recommendedPerspectives: recommended,
      integratedUnderstanding,
    });
  }

  const excludedTargets = (Array.isArray(parsed.excluded_knowledge_targets) ? parsed.excluded_knowledge_targets : [])
    .map((e) => ({
      knowledgeTarget: String(e && e.knowledge_target || "").trim(),
      reason: String(e && e.reason || "").slice(0, 200),
    }))
    .filter((e) => e.knowledgeTarget && validIds.has(e.knowledgeTarget));

  // disposition 覆盖检查：每个知识目标必须被规划或显式排除（缺失仅告警并记录——漏报目标等价于
  // 未获得任何推荐视角，Stage 3 不会为它生成问题）
  const disposedIds = new Set([...plannedIds, ...excludedTargets.map((e) => e.knowledgeTarget)]);
  const unplannedTargets = inventory.points.map((p) => p.id).filter((id) => !disposedIds.has(id));
  if (unplannedTargets.length) {
    log(`  视角规划告警：${unplannedTargets.join("、")} 未获显式 disposition（按未规划处理，不生成问题）`);
  }

  for (const d of dropped) log(`  视角规划剔除：${d}`);
  return { planItems, excludedTargets, dropped, plannedIds, unplannedTargets };
}

// ---------------------------------------------------------------------------
// Stage 3 输出校验：候选问题（只接受被推荐的视角）
// ---------------------------------------------------------------------------

/**
 * 校验并规范化 Stage 3 输出。
 * 规则：perspective 必须属于该问题引用目标所在规划项的 recommended 集合（未选视角不执行）；
 * knowledge_targets 必须引用存在的 ID；问题文本非空。
 * @returns {{items: Array<{question, perspective, knowledgeTargets, track}>, dropped: string[]}}
 */
function normalizeGeneratedQuestions(parsed, inventory, plan, settings, { log = () => {} } = {}) {
  if (!Array.isArray(parsed)) throw new Error("Stage 3 输出不是 JSON 数组");
  const pointsById = new Map(inventory.points.map((p) => [p.id, p]));
  // 规划项精确匹配：问题必须对应一个显式规划项——(知识目标集合, 视角) 组合与该项一致，
  // 且该视角在该项的 recommended 中（不得只看视角是否在全计划某处出现过）
  const planItemByCombo = new Map();
  for (const item of plan.planItems) {
    for (const p of item.recommendedPerspectives) {
      planItemByCombo.set(`${[...item.knowledgeTargets].sort().join("+")}|${p}`, item);
    }
  }
  const dropped = [];
  const items = [];
  const seenQuestions = new Set();
  for (const it of parsed) {
    if (!it || typeof it !== "object") {
      dropped.push("非对象条目");
      continue;
    }
    const question = String(it.question || "").trim();
    if (!question || question.length <= 4) {
      dropped.push("问题文本为空或过短");
      continue;
    }
    const perspective = String(it.perspective || "").trim();
    if (!PERSPECTIVE_NAMES.has(perspective)) {
      dropped.push(`无效视角 ${perspective || "空"}：${question.slice(0, 40)}`);
      continue;
    }
    const targets = [...new Set((Array.isArray(it.knowledge_targets) ? it.knowledge_targets : []).map((t) => String(t || "").trim()).filter(Boolean))];
    const validTargets = targets.filter((t) => pointsById.has(t));
    const invalidTargets = targets.filter((t) => !pointsById.has(t));
    for (const t of invalidTargets) dropped.push(`问题引用不存在的知识 ID ${t}：${question.slice(0, 40)}`);
    if (!validTargets.length) {
      dropped.push(`问题没有有效知识目标：${question.slice(0, 40)}`);
      continue;
    }
    const comboKey = `${[...validTargets].sort().join("+")}|${perspective}`;
    if (!planItemByCombo.has(comboKey)) {
      dropped.push(`问题未匹配任何规划项（目标 ${validTargets.join(",")} × 视角 ${perspective}）：${question.slice(0, 40)}`);
      continue;
    }
    if (perspective === "integrative" && validTargets.length < 2) {
      dropped.push(`integrative 问题知识目标不足 2 个（${validTargets.join(",")}）：${question.slice(0, 40)}`);
      continue;
    }
    if (!resolvePerspectiveDef(perspective, settings)) {
      dropped.push(`视角 ${perspective} 已停用：${question.slice(0, 40)}`);
      continue;
    }
    const dedupeKey = question.toLowerCase().replace(/\s+/g, " ");
    if (seenQuestions.has(dedupeKey)) {
      dropped.push(`同文本问题重复：${question.slice(0, 40)}`);
      continue;
    }
    seenQuestions.add(dedupeKey);
    items.push({
      question,
      perspective,
      knowledgeTargets: validTargets,
      track: trackForKnowledgeTargets(pointsById, validTargets),
    });
  }
  for (const d of dropped) log(`  候选问题剔除：${d}`);
  return { items, dropped };
}

// ---------------------------------------------------------------------------
// 三阶段 LLM 编排（单块）
// ---------------------------------------------------------------------------

/**
 * 对单个 chunk 依次执行 Stage 1 → 2 → 3。
 * @param {Object} p
 * @param {Object} p.chunk 上游分块行 {index, summary, content, premise, ...}
 * @param {Object} p.settings
 * @param {Object} p.model 生成模型（primary）
 * @param {string} [p.contextPreamble] 前提块（contextPreambleBlock 输出）
 * @param {boolean} [p.knowledgeCache] 命中的缓存 {inventory, plan}（跳过 Stage 1/2）
 * @param {Object} p.tokens 全局 token 统计
 * @param {Function} [p.onUsage] (usage, finishReason, stage) 归属记录
 * @param {Function} [p.log]
 * @param {Object} [p.stop] {stopped}
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<{inventory, plan, planItems, questions: Array, stageTokens: Object, usedCache: boolean}>}
 *   stageTokens: {analysis: newTokenStats, planning: newTokenStats, generation: newTokenStats}
 */
async function runKnowledgeStagesForChunk({ chunk, settings, model, contextPreamble = "", knowledgeCache = null, tokens, onUsage = () => {}, log = () => {}, stop = { stopped: false }, signal }) {
  const body = String(chunk.content || "").trim();
  const quota = knowledgeQuotaFor(body.length, settings);
  const stageTokens = { analysis: newTokenStats(), planning: newTokenStats(), generation: newTokenStats() };
  const usageFor = (stage) => (u, fr) => {
    onUsage(u, fr, stage);
    recordUsage(stageTokens[stage], stage, u, fr);
    if (tokens) recordUsage(tokens, stage, u, fr);
  };
  // parseFn：把模型输出解析并校验为目标结构；校验失败与传输失败一样在阶段内重试一次
  //（避免大块 Stage 1/2 的偶发 JSON 无效触发整块三阶段重跑）
  const callStage = async (prompt, stage, estimateOut, parseFn) => {
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const out = await chatCompletion({ ...model, maxTokens: stageMaxTokens(model, estimateOut) }, prompt, {
          timeoutMs: 600000,
          signal,
          tokens,
          stage,
          onUsage: usageFor(stage),
        });
        return parseFn ? parseFn(out) : out;
      } catch (e) {
        if (stop.stopped) throw e;
        lastErr = e;
        if (attempt < 2) log(`  ${stage} 失败，阶段内重试：${e.message}`);
        else if (parseFn) log(`  ${stage} 重试后仍失败：${e.message}`);
        await sleep(3000);
      }
    }
    throw lastErr;
  };

  // ---- Stage 1 + Stage 2（有缓存时跳过） ----
  let inventory;
  let plan;
  let usedCache = false;
  let analysisPrompt = "";
  let planningPrompt = "";
  if (knowledgeCache && knowledgeCache.inventory && knowledgeCache.plan) {
    inventory = knowledgeCache.inventory;
    plan = knowledgeCache.plan;
    usedCache = true;
    log(`  块 ${chunk.index} 命中知识/规划缓存（${inventory.points.length} 知识点，${plan.planItems.length} 规划项），跳过 Stage 1/2`);
  } else {
    // Stage 1：知识提取
    analysisPrompt = fillTemplate(KNOWLEDGE_ANALYSIS_PROMPT_EN, { number: quota, text: body });
    log(`  块 ${chunk.index} Stage 1 知识提取：${body.length} 字符 → 配额约 ${quota} 个知识点`);
    inventory = await callStage(analysisPrompt, `知识提取(块${chunk.index})`, quota * 160, (out) => normalizeInventory(extractJson(out), { log }));
    log(`  块 ${chunk.index} Stage 1 完成：${inventory.points.length} 个知识点（配额 ${quota}），${inventory.relations.length} 条关系`);

    // Stage 2：视角规划（动态触发决策）
    planningPrompt = fillTemplate(PERSPECTIVE_PLANNING_PROMPT_EN, {
      perspectivesBlock: perspectivesBlock(settings),
      inventory: jsonBlock({ chunk_overview: inventory.overview, knowledge_inventory: inventory.points, knowledge_relations: inventory.relations }),
      text: body,
    });
    log(`  块 ${chunk.index} Stage 2 视角规划：${inventory.points.length} 个知识点 × 3 视角评估`);
    plan = await callStage(planningPrompt, `视角规划(块${chunk.index})`, inventory.points.length * 120, (out) => normalizePlan(extractJson(out), inventory, settings, { log }));
    const triggered = plan.planItems.filter((i) => i.recommendedPerspectives.length);
    log(
      `  块 ${chunk.index} Stage 2 完成：${plan.planItems.length} 个规划项（触发 ${triggered.length} 项，排除 ${plan.excludedTargets.length} 个低价值目标）` +
        `；推荐视角分布 ${JSON.stringify(plan.planItems.reduce((m, i) => {
          for (const p of i.recommendedPerspectives) m[p] = (m[p] || 0) + 1;
          return m;
        }, {}))}`
    );
  }

  // ---- Stage 3：知识驱动问题生成（只执行被推荐的视角） ----
  const executableItems = plan.planItems.filter((i) => i.recommendedPerspectives.length);
  let questions = [];
  if (!executableItems.length) {
    log(`  块 ${chunk.index} Stage 3 跳过：视角规划没有推荐任何可执行视角（本块不生成问题）`);
    return { inventory, plan, planItems: plan.planItems, questions, stageTokens, usedCache, quota, prompts: { analysis: analysisPrompt, planning: planningPrompt, generation: "" } };
  }
  const genPrompt = fillTemplate(KNOWLEDGE_QUESTION_PROMPT_EN, {
    perspectivesBlock: perspectivesBlock(settings),
    planBlock: jsonBlock({ perspective_plan: executableItems }),
    inventory: jsonBlock({ chunk_overview: inventory.overview, knowledge_inventory: inventory.points, knowledge_relations: inventory.relations }),
    text: body,
    contextPreamble: contextPreamble ? contextPreamble.trimEnd() + "\n\n" : "",
  });
  const estimate = executableItems.reduce((n, i) => n + i.recommendedPerspectives.length, 0);
  log(`  块 ${chunk.index} Stage 3 问题生成：${executableItems.length} 个规划项（视角调用合计 ${estimate}）`);
  const normalized = await callStage(genPrompt, `问题生成(块${chunk.index})`, estimate * 180, (out) =>
    normalizeGeneratedQuestions(extractJson(out), inventory, plan, settings, { log })
  );
  questions = normalized.items;
  log(`  块 ${chunk.index} Stage 3 完成：${questions.length} 个候选问题（无效剔除 ${normalized.dropped.length}）`);

  // 返回实际组装的三阶段提示词（审计快照与实际执行同源；usedCache 时 analysis/planning 为空串占位）
  return {
    inventory,
    plan,
    planItems: plan.planItems,
    questions,
    stageTokens,
    usedCache,
    quota,
    prompts: { analysis: analysisPrompt, planning: planningPrompt, generation: genPrompt },
  };
}

/** 前提块便捷构造（pipeline/selfcorrect 共用） */
function preambleFor(premise, lang) {
  return premise ? contextPreambleBlock(premise, lang) : "";
}

module.exports = {
  KNOWLEDGE_TYPES,
  GENERALIZABILITY_VALUES,
  QUANTITATIVE_STATUS_VALUES,
  MIN_KNOWLEDGE_POINTS,
  MAX_KNOWLEDGE_POINTS,
  knowledgeQuotaFor,
  normalizeInventory,
  normalizePlan,
  normalizeGeneratedQuestions,
  runKnowledgeStagesForChunk,
  preambleFor,
};
