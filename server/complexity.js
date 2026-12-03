"use strict";

/**
 * 复杂度驱动的知识关系问题生成（10 步架构）。
 * Step 1 知识提取 → Step 2 个体价值评估 → Step 3 确定性配对候选 →
 * Step 4 LLM 成对关验 → Step 5 确定性多知识组发现 → Step 6 LLM 整合验证 →
 * Step 7/8/9 三个独立生成分支 → Step 10 问题格式检查（在 pipeline 中执行）。
 */

const { chatCompletion, newTokenStats, recordUsage } = require("./llm");
const {
  KNOWLEDGE_ANALYSIS_PROMPT_EN,
  INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN,
  PAIRWISE_RELATION_VALIDATION_PROMPT_EN,
  MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN,
  INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN,
  PAIRWISE_QUESTION_GENERATION_PROMPT_EN,
  MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN,
  jsonBlock,
  fillTemplate,
  extractJson,
} = require("./prompts");
const { normalizeInventory, knowledgeQuotaFor } = require("./knowledge");
const { trackForKnowledgeTargets } = require("./ga");
const { sleep } = require("./util");

const SCHEMA_VERSION = 1;
const RELATION_TYPES = new Set(["causal","mechanistic","mathematical_transformation","quantitative","dependency","comparison","sequence","conditional","scale_transition","structural","explanatory","other"]);
const DIRECTIONS = new Set(["A_TO_B","B_TO_A","BIDIRECTIONAL","UNDIRECTED"]);
const VALUES = new Set(["high","medium","low"]);
const ROLES = new Set(["core","supporting_only","exclude"]);
const INTEGRATION_TYPES = new Set(["causal_chain","mechanistic_chain","convergent_process","divergent_process","coupled_processes","mathematical_derivation_chain","system_level_integration","other"]);

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
const stablePairId = (a, b) => `P-${[a, b].sort().join("-")}`;
const stableEdgeId = (a, b) => `R-${[a, b].sort().join("-")}`;

function createGate(limit) {
  const n = Math.max(1, Number(limit) || 1);
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < n && queue.length) {
      const job = queue.shift();
      active++;
      Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => {
        active--;
        next();
      });
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

function stageMaxTokens(model, estimate) {
  const configured = Number(model && model.maxTokens) || 2048;
  // DeepSeek reasoning models consume output budget before the final JSON answer.
  // A 4096 cap can leave content empty even when the API reports a valid response.
  const deepseek = /deepseek/i.test(String(model && (model.endpoint || model.modelId || model.modelName) || ""));
  return Math.max(configured, deepseek ? 16384 : 0, Math.ceil(estimate + 800));
}

function normalizeIndividualAssessment(parsed, inventory, { log = () => {} } = {}) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.target_assessments)) {
    throw new Error("Step 2 输出缺少 target_assessments");
  }
  const valid = new Set(inventory.points.map((p) => p.id));
  const seen = new Set();
  const out = [];
  for (const a of parsed.target_assessments) {
    const id = String(a && a.target_id || "").trim();
    if (!valid.has(id)) continue;
    if (seen.has(id)) throw new Error(`Step 2 重复评估 ${id}`);
    const role = String(a.relationship_role || "").trim();
    const value = String(a.individual_question_value || "").trim().toLowerCase();
    if (!ROLES.has(role)) throw new Error(`Step 2 ${id} relationship_role 无效`);
    if (!VALUES.has(value)) throw new Error(`Step 2 ${id} individual_question_value 无效`);
    seen.add(id);
    out.push({
      targetId: id,
      individualQuestionEligible: a.individual_question_eligible === true,
      individualQuestionValue: value,
      individualReason: String(a.individual_reason || "").slice(0, 400),
      relationshipRole: role,
      relationshipReason: String(a.relationship_reason || "").slice(0, 400),
    });
  }
  const missing = inventory.points.map((p) => p.id).filter((id) => !seen.has(id));
  if (missing.length) throw new Error(`Step 2 缺少评估：${missing.join(", ")}`);
  const byId = new Map(out.map((a) => [a.targetId, a]));
  const individualTargets = out.filter((a) => a.individualQuestionEligible).map((a) => a.targetId);
  const coreTargets = out.filter((a) => a.relationshipRole === "core").map((a) => a.targetId);
  const supportingTargets = out.filter((a) => a.relationshipRole === "supporting_only").map((a) => a.targetId);
  const excludedTargets = out.filter((a) => a.relationshipRole === "exclude").map((a) => a.targetId);
  return { assessments: out, byId, individualTargets, coreTargets, supportingTargets, excludedTargets };
}

function tokenSet(text) {
  return new Set(norm(text).toLowerCase().split(/[^a-z0-9ρσ]+/i).filter((x) => x.length >= 3));
}

function anchorSets(p) {
  const arr = [
    ...(p.keyEntities || []), ...(p.keyVariables || []), ...(p.keyProcesses || []),
  ].map((x) => norm(x).toLowerCase()).filter(Boolean);
  return new Set(arr);
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function generatePairwiseCandidates(inventory, assessment, settings = {}) {
  // Step 3 只做客观召回/排序，不调用 LLM。
  // 规则：
  //   1) 对全部非 exclude 知识点做真正穷举（不设 12 节点门槛、不做 top-neighbor 截断）；
  //   2) 对每一对计算确定性候选分；
  //   3) 按分数保留最多 知识点总数 × 4 个候选对，交给 Step 4 的 LLM 再筛选。
  const nodes = inventory.points.filter((p) => assessment.byId.get(p.id) && assessment.byId.get(p.id).relationshipRole !== "exclude");
  const nPoints = inventory.points.length; // 上限按全部知识点数计算（含 exclude，避免排除节点改变预算）
  const maxCandidates = Math.max(0, nPoints * 4);
  if (!nodes.length || !maxCandidates) return [];

  const explicitPairs = new Set(inventory.relations
    .filter((r) => nodes.some((p) => p.id === r.source) && nodes.some((p) => p.id === r.target) && r.source !== r.target)
    .map((r) => stablePairId(r.source, r.target)));

  const anchor = new Map(nodes.map((p) => [p.id, anchorSets(p)]));
  const tokens = new Map(nodes.map((p) => [p.id, tokenSet(`${p.proposition} ${(p.keyEntities || []).join(" ")}`)]));
  const list = [];

  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      const candidateId = stablePairId(a.id, b.id);
      const explicit = explicitPairs.has(candidateId);
      const shared = [...anchor.get(a.id)].filter((x) => anchor.get(b.id).has(x));
      const lex = jaccard(tokens.get(a.id), tokens.get(b.id));
      const anchorScore = shared.length ? 0.55 + Math.min(0.3, shared.length * 0.1) : 0;
      const lexicalScore = lex >= 0.12 ? 0.2 + 0.5 * lex : 0;
      // 显式关系优先；否则科学锚点为主、词法相似度只做小幅加权。
      const score = explicit ? 1 : Math.min(0.95, anchorScore + 0.35 * lexicalScore);
      const sources = ["exhaustive_pair"];
      if (explicit) sources.push("stage1_relation");
      if (shared.length) sources.push("shared_scientific_anchor");
      if (lexicalScore) sources.push("lexical_similarity");
      list.push({
        candidateId,
        targets: [a.id, b.id].sort(),
        candidateSources: sources,
        candidateScore: Math.round(score * 10000) / 10000,
        scoreComponents: {
          explicit: explicit ? 1 : 0,
          anchor: Math.round(anchorScore * 10000) / 10000,
          lexical: Math.round(lexicalScore * 10000) / 10000,
          sharedAnchors: shared.slice(0, 12),
          lexicalJaccard: Math.round(lex * 10000) / 10000,
        },
        pairwiseQuestionEligible: [a.id, b.id].every((id) => assessment.byId.get(id).individualQuestionEligible),
      });
    }
  }

  return list
    .sort((x, y) => y.candidateScore - x.candidateScore || x.candidateId.localeCompare(y.candidateId))
    .slice(0, maxCandidates);
}

function evidenceOk(list, text) {
  const normalized = norm(text);
  if (!normalized) return true;
  return (Array.isArray(list) ? list : []).filter((e) => normalized.includes(norm(e)));
}

function normalizePairwiseVerdicts(parsed, candidates, inventory, assessment, { text = "", log = () => {} } = {}) {
  if (!parsed || !Array.isArray(parsed.pairwise_verdicts)) throw new Error("Step 4 输出缺少 pairwise_verdicts");
  const byCandidate = new Map(candidates.map((c) => [c.candidateId, c]));
  const seen = new Set();
  const out = [];
  for (const v of parsed.pairwise_verdicts) {
    const id = String(v && v.candidate_id || "").trim();
    if (!byCandidate.has(id)) continue;
    if (seen.has(id)) throw new Error(`Step 4 重复 candidate_id ${id}`);
    seen.add(id);
    const c = byCandidate.get(id);
    const exists = v.relation_exists === true;
    const type = String(v.relation_type || "").trim();
    const direction = String(v.direction || "").trim().toUpperCase();
    if (exists && !RELATION_TYPES.has(type)) throw new Error(`Step 4 ${id} relation_type 无效`);
    if (exists && !DIRECTIONS.has(direction)) throw new Error(`Step 4 ${id} direction 无效`);
    const ev = Array.isArray(v.evidence) ? v.evidence.map((x) => String(x || "").trim()).filter(Boolean) : [];
    const validEv = evidenceOk(ev, text);
    if (exists && validEv.length !== ev.length) log(`  Step 4 ${id}: 部分 evidence 未在原文匹配`);
    const targets = c.targets;
    const bothEligible = targets.every((t) => assessment.byId.get(t) && assessment.byId.get(t).individualQuestionEligible);
    const graphEligible = exists && v.graph_eligible !== false && validEv.length > 0;
    const worthy = graphEligible && v.pairwise_question_worthy === true && bothEligible;
    out.push({
      candidateId: id,
      targets,
      candidateScore: Number(c.candidateScore) || 0,
      relationExists: exists,
      relationType: exists ? type : null,
      direction: exists ? direction : null,
      relationship: exists ? String(v.relationship || "").slice(0, 600) : "",
      evidence: validEv,
      graphEligible,
      pairwiseQuestionWorthy: worthy,
      value: VALUES.has(String(v.value || "").toLowerCase()) ? String(v.value).toLowerCase() : "medium",
      reason: String(v.reason || "").slice(0, 400),
    });
  }
  const missing = candidates.map((c) => c.candidateId).filter((id) => !seen.has(id));
  if (missing.length) throw new Error(`Step 4 缺少候选 verdict：${missing.slice(0, 8).join(", ")}${missing.length > 8 ? "…" : ""}`);
  return out;
}

function selectTopPairVerdicts(verdicts, maxSelected) {
  // Step 4 的 LLM 判定之后再做一次全局预算收敛：
  // 只保留 relation_exists && graph_eligible 的候选，按 LLM value + Step3 客观分排序，最多 2N。
  const rank = { high: 3, medium: 2, low: 1 };
  const accepted = (verdicts || [])
    .filter((v) => v.relationExists && v.graphEligible)
    .sort((a, b) => (rank[b.value] || 0) - (rank[a.value] || 0) || (b.candidateScore || 0) - (a.candidateScore || 0) || a.candidateId.localeCompare(b.candidateId));
  const selected = new Set(accepted.slice(0, Math.max(0, maxSelected)).map((v) => v.candidateId));
  return (verdicts || []).map((v) => ({ ...v, selectedForGraph: v.graphEligible && selected.has(v.candidateId) }));
}

function buildRelationshipGraph(inventory, verdicts, assessment) {
  const pointById = new Map(inventory.points.map((p) => [p.id, p]));
  const edges = verdicts.filter((v) => v.relationExists && v.graphEligible && v.selectedForGraph !== false && v.targets.every((t) => pointById.has(t))).map((v) => ({
    relationId: stableEdgeId(v.targets[0], v.targets[1]),
    candidateId: v.candidateId,
    targets: v.targets,
    relationType: v.relationType,
    direction: v.direction,
    relationship: v.relationship,
    evidence: v.evidence,
    pairwiseQuestionWorthy: v.pairwiseQuestionWorthy,
    value: v.value,
  }));
  const adjacency = new Map();
  for (const e of edges) {
    for (const t of e.targets) {
      if (!adjacency.has(t)) adjacency.set(t, []);
      adjacency.get(t).push({ edge: e, other: e.targets.find((x) => x !== t) });
    }
  }
  return { edges, adjacency };
}

function generateMultiGroupCandidates(graph, { maxGroupSize = 5, maxGroups = 20 } = {}) {
  const maxSize = Math.max(3, Math.min(6, Number(maxGroupSize) || 5));
  const cap = Math.max(1, Math.min(100, Number(maxGroups) || 20));
  const groups = new Map();
  let explorations = 0;
  const ids = [...graph.adjacency.keys()].sort();
  const add = (nodes, pattern, reason) => {
    const uniq = [...new Set(nodes)].sort();
    if (uniq.length < 3 || uniq.length > maxSize) return;
    const id = `M-${uniq.join("-")}`;
    if (!groups.has(id)) groups.set(id, { groupId: id, knowledgeTargets: uniq, graphPattern: pattern, candidateReason: reason });
  };
  // directed-ish paths (connectivity; direction retained separately)
  const dfs = (path) => {
    if (++explorations > cap * 200) return;
    if (path.length >= 3) add(path, "directed_path", "Connected multi-step relationship path.");
    if (path.length >= maxSize) return;
    const last = path[path.length - 1];
    for (const n of graph.adjacency.get(last) || []) {
      if (!path.includes(n.other)) dfs([...path, n.other]);
    }
  };
  for (const id of ids) dfs([id]);
  // convergent / divergent stars
  for (const id of ids) {
    const neighbors = (graph.adjacency || new Map()).get(id) || [];
    const others = neighbors.map((n) => n.other);
    if (others.length >= 2) {
      add([id, ...others.slice(0, maxSize - 1)], "convergent_or_divergent", "One validated node connected to multiple relationship partners.");
    }
  }
  // connected edge pairs (length-3 paths already cover most)
  const out = [...groups.values()].sort((a, b) => a.knowledgeTargets.length - b.knowledgeTargets.length || a.groupId.localeCompare(b.groupId)).slice(0, cap);
  return out;
}

function normalizeIntegrationVerdicts(parsed, candidates, graph, inventory, { text = "", log = () => {} } = {}) {
  if (!parsed || !Array.isArray(parsed.integration_verdicts)) throw new Error("Step 6 输出缺少 integration_verdicts");
  const byId = new Map(candidates.map((g) => [g.groupId, g]));
  const seen = new Set();
  const out = [];
  for (const v of parsed.integration_verdicts) {
    const id = String(v && v.group_id || "").trim();
    if (!byId.has(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const cand = byId.get(id);
    const approved = v.approved === true;
    const targets = [...new Set((Array.isArray(v.approved_targets) ? v.approved_targets : []).map((x) => String(x || "").trim()).filter((x) => cand.knowledgeTargets.includes(x)))];
    const ev = Array.isArray(v.evidence) ? v.evidence.map((x) => String(x || "").trim()).filter(Boolean) : [];
    const validEv = evidenceOk(ev, text);
    const structure = String(v.integration_structure || "").trim();
    if (approved && !INTEGRATION_TYPES.has(structure)) throw new Error(`Step 6 ${id} integration_structure 无效`);
    if (approved && targets.length < 3) {
      log(`  Step 6 ${id}: 批准后有效目标不足 3 个，拒绝为 Level 3`);
      continue;
    }
    if (approved && !String(v.integrated_understanding || "").trim()) throw new Error(`Step 6 ${id} 缺 integrated_understanding`);
    const edgeIds = (Array.isArray(v.approved_edges) ? v.approved_edges : []).map(String);
    const validEdges = edgeIds.filter((eid) => graph.edges.some((e) => e.relationId === eid));
    const approvedFinal = approved && targets.length >= 3 && validEdges.length >= 2;
    out.push({
      groupId: id,
      approved: approvedFinal,
      approvedTargets: approvedFinal ? targets : [],
      approvedEdges: approvedFinal ? validEdges : [],
      integrationStructure: approvedFinal ? structure : null,
      integratedUnderstanding: approvedFinal ? String(v.integrated_understanding || "").slice(0, 800) : "",
      allTargetsNecessary: v.all_targets_necessary === true,
      distinctFromPairwiseQuestions: v.distinct_from_pairwise_questions === true,
      questionValue: VALUES.has(String(v.question_value || "").toLowerCase()) ? String(v.question_value).toLowerCase() : "medium",
      evidence: validEv,
      reason: String(v.reason || "").slice(0, 400),
    });
  }
  const missing = candidates.map((g) => g.groupId).filter((id) => !seen.has(id));
  if (missing.length) throw new Error(`Step 6 缺少 group verdict：${missing.slice(0, 6).join(", ")}`);
  return out;
}

function buildPlans(inventory, assessment, verdicts, groups) {
  const individual = assessment.individualTargets.map((id) => ({ planId: `I-${id}`, targetId: id }));
  const pairwise = verdicts.filter((v) => v.relationExists && v.pairwiseQuestionWorthy && v.selectedForGraph !== false).map((v) => ({
    planId: v.candidateId,
    targets: v.targets,
    relationId: stableEdgeId(v.targets[0], v.targets[1]),
  }));
  const multi = groups.filter((g) => g.approved).map((g) => ({
    planId: g.groupId,
    targets: g.approvedTargets,
    relationIds: g.approvedEdges,
  }));
  return { individual, pairwise, multi };
}

function normalizeGenerated(parsed, plans, level, inventory, assessment, graph) {
  if (!Array.isArray(parsed)) throw new Error(`Step ${level === 1 ? 7 : level === 2 ? 8 : 9} 输出不是 JSON 数组`);
  const byPlan = new Map(plans.map((p) => [p.planId, p]));
  const pointById = new Map(inventory.points.map((p) => [p.id, p]));
  const seen = new Set();
  const items = [];
  for (const it of parsed) {
    const planId = String(it && it.plan_id || "").trim();
    const p = byPlan.get(planId);
    if (!p) continue;
    if (seen.has(planId)) continue;
    const question = String(it.question || "").trim();
    if (!question || question.length < 6) continue;
    const targets = level === 1 ? [p.targetId] : p.targets;
    if (!targets.every((t) => pointById.has(t))) continue;
    seen.add(planId);
    items.push({
      question,
      planId,
      complexityLevel: level,
      complexityType: level === 1 ? "individual" : level === 2 ? "pairwise" : "multi_knowledge",
      knowledgeTargets: targets,
      relationIds: level === 2 ? [p.relationId] : level === 3 ? (p.relationIds || []) : [],
      groupId: level === 3 ? p.planId : null,
      perspective: level === 1 ? "descriptive" : level === 2 ? "relational" : "integrative",
      track: trackForKnowledgeTargets(pointById, targets),
    });
  }
  return { items, missing: plans.filter((p) => !seen.has(p.planId)).map((p) => p.planId) };
}

async function runComplexityStagesForChunk({
  chunk, settings, model, contextPreamble = "", tokens, onUsage = () => {}, log = () => {}, stop = { stopped: false }, signal,
}) {
  const body = String(chunk.content || "").trim();
  const quota = knowledgeQuotaFor(body.length, settings);
  const relCfg = settings.pipeline?.relationshipAnalysis || {};
  const genCfg = settings.pipeline?.generation || {};
  const gate = createGate(Math.max(1, Number(genCfg.maxConcurrency) || 1));
  const stageTokens = {
    analysis: newTokenStats(), assessment: newTokenStats(), pairValidation: newTokenStats(),
    individualGeneration: newTokenStats(), pairwiseGeneration: newTokenStats(),
    multiValidation: newTokenStats(), multiGeneration: newTokenStats(),
  };
  const status = { knowledge_extraction: "pending", individual_assessment: "pending", pair_candidate_screening: "pending", pair_validation: "pending", multi_candidate_discovery: "pending", multi_validation: "pending", individual_generation: "pending", pairwise_generation: "pending", multi_generation: "pending", format_check: "pending" };
  const prompts = {};
  const usageFor = (stage, key) => (u, fr) => {
    onUsage(u, fr, key);
    recordUsage(stageTokens[key], stage, u, fr);
    if (tokens) recordUsage(tokens, stage, u, fr);
  };
  const call = async (prompt, key, stageName, estimateOut) => gate(async () => {
    const maxTokens = stageMaxTokens(model, estimateOut);
    log(`  ${stageName}: max_tokens=${maxTokens}`);
    try {
      return await chatCompletion({ ...model, maxTokens }, prompt, {
        timeoutMs: 600000, retries: 0, signal, tokens, stage: stageName,
        onUsage: usageFor(stageName, key),
      });
    } catch (e) {
      // 把失败阶段写进错误，网页日志可直接看到是 Step 1 还是 Step 4。
      throw new Error(`${stageName}: ${e.message}`);
    }
  });
  const callJson = async (prompt, key, stageName, estimateOut) => {
    const text = await call(prompt, key, stageName, estimateOut);
    try { return extractJson(text); } catch (e) { throw new Error(`${stageName}: JSON 解析失败: ${e.message}`); }
  };

  // Step 1
  try {
    let p1 = fillTemplate(KNOWLEDGE_ANALYSIS_PROMPT_EN, { number: quota, text: body });
    prompts.analysis = p1;
    let inventory;
    try {
      inventory = normalizeInventory(await callJson(p1, "analysis", `Step 1 知识提取(块${chunk.index})`, quota * 180), { log, text: body });
    } catch (e) {
      // DeepSeek reasoning 模型偶发把输出预算消耗在思维链上；降配额重试一次，
      // 仍失败才交给外层整块重试，避免直接丢弃整个 chunk。
      if (!/finish_reason=length/i.test(e.message) || quota <= 1) throw e;
      const reduced = Math.max(1, Math.floor(quota * 0.6));
      if (reduced >= quota) throw e;
      log(`  块 ${chunk.index} Step 1 输出 token 超限，降低知识点引导配额 ${quota} → ${reduced} 重试一次`);
      p1 = fillTemplate(KNOWLEDGE_ANALYSIS_PROMPT_EN, { number: reduced, text: body }) + "\n\nReturn compact JSON only; keep evidence quotes short and do not repeat the prompt.";
      prompts.analysis = p1;
      try {
        inventory = normalizeInventory(await callJson(p1, "analysis", `Step 1 知识提取重试(块${chunk.index})`, reduced * 180), { log, text: body });
      } catch (e2) {
        // 已经降配额并压缩提示词仍超限，重复整块请求只会重复烧 token。
        e2.noChunkRetry = true;
        throw e2;
      }
    }
    status.knowledge_extraction = "completed";
    log(`  块 ${chunk.index} Step 1 完成：${inventory.points.length} 知识点，${inventory.relations.length} 关系`);

    // Step 2
    const p2 = fillTemplate(INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN, {
      text: body,
      inventory: jsonBlock({ chunk_overview: inventory.overview, knowledge_inventory: inventory.points, knowledge_relations: inventory.relations }),
    });
    prompts.assessment = p2;
    const assessment = normalizeIndividualAssessment(await callJson(p2, "assessment", `Step 2 个体评估(块${chunk.index})`, inventory.points.length * 100), inventory, { log });
    status.individual_assessment = "completed";
    log(`  块 ${chunk.index} Step 2 完成：个体可问 ${assessment.individualTargets.length}，关系核心 ${assessment.coreTargets.length}，支持 ${assessment.supportingTargets.length}，排除 ${assessment.excludedTargets.length}`);

    // Branch Step 7 can start immediately after Step 2; it is launched before Step 3-6.
    const individualPlans = buildPlans(inventory, assessment, [], []).individual;
    const individualPromise = (async () => {
      if (!individualPlans.length || genCfg.individual === false) {
        status.individual_generation = individualPlans.length ? "skipped" : "completed";
        return { items: [], missing: [] };
      }
      const p7 = fillTemplate(INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN, {
        individual_plans: jsonBlock(individualPlans),
        inventory: jsonBlock({ chunk_overview: inventory.overview, knowledge_inventory: inventory.points }),
        text: body,
        question_language: "English",
      });
      prompts.individualGeneration = p7;
      try {
        const parsed = await callJson(p7, "individualGeneration", `Step 7 个体生成(块${chunk.index})`, individualPlans.length * 100);
        const normalized = normalizeGenerated(parsed, individualPlans, 1, inventory, assessment, null);
        status.individual_generation = normalized.missing.length ? "partial" : "completed";
        log(`  块 ${chunk.index} Step 7 完成：${normalized.items.length}/${individualPlans.length} 个体问题`);
        return normalized;
      } catch (e) {
        status.individual_generation = "failed";
        log(`  块 ${chunk.index} Step 7 失败（保留其他分支）：${e.message}`);
        return { items: [], missing: individualPlans.map((p) => p.planId), error: e.message };
      }
    })();

    // Step 3 deterministic screening
    const pairCandidates = generatePairwiseCandidates(inventory, assessment, settings);
    status.pair_candidate_screening = "completed";
    const relationNodeCount = inventory.points.filter((p) => assessment.byId.get(p.id) && assessment.byId.get(p.id).relationshipRole !== "exclude").length;
    const allPairCount = relationNodeCount * (relationNodeCount - 1) / 2;
    log(`  块 ${chunk.index} Step 3 完成：${relationNodeCount} 个关系节点，穷举 ${allPairCount} 对，按客观分保留 ${pairCandidates.length} 个候选对（上限 ${inventory.points.length * 4}）`);

    // Prioritize Level 1 before relationship LLM calls under local concurrency.
    const individual = await individualPromise;

    // Step 4 batched validation
    let pairVerdicts = [];
    if (pairCandidates.length && relCfg.enabled !== false) {
      const batchSize = Math.max(3, Math.min(8, Number(relCfg.pairBatchSize) || 8));
      const batches = [];
      for (let i = 0; i < pairCandidates.length; i += batchSize) batches.push(pairCandidates.slice(i, i + batchSize));
      let failedBatches = 0;
      for (let bi = 0; bi < batches.length; bi++) {
        if (stop.stopped) break;
        const p4 = fillTemplate(PAIRWISE_RELATION_VALIDATION_PROMPT_EN, {
          text: body,
          inventory: jsonBlock({ chunk_overview: inventory.overview, knowledge_inventory: inventory.points, knowledge_relations: inventory.relations }),
          assessments: jsonBlock(assessment.assessments),
          candidate_pairs: jsonBlock(batches[bi]),
          max_selected: inventory.points.length * 2,
        }) + "\n\nKeep JSON compact; each reason <= 25 words. Return valid JSON only.";
        prompts.pairValidation = p4;
        let done = false;
        for (let attempt = 1; attempt <= 2 && !done; attempt++) {
          try {
            const parsed = await callJson(p4, "pairValidation", `Step 4 成对验证(块${chunk.index})`, batches[bi].length * 160);
            pairVerdicts.push(...normalizePairwiseVerdicts(parsed, batches[bi], inventory, assessment, { text: body, log }));
            done = true;
          } catch (e) {
            if (attempt === 2) { failedBatches++; log(`  块 ${chunk.index} Step 4 批次 ${bi + 1} 失败（其他批次保留）：${e.message}`); }
            else await sleep(1500);
          }
        }
      }
      status.pair_validation = failedBatches ? "partial" : "completed";
    } else {
      status.pair_validation = "completed";
    }
    // Step 4 的第二次“筛选”：LLM 判定通过的候选对，按 value + Step3 客观分排序，最多保留 2N。
    const maxSelectedPairs = Math.max(0, inventory.points.length * 2);
    pairVerdicts = selectTopPairVerdicts(pairVerdicts, maxSelectedPairs);
    const llmAcceptedPairs = pairVerdicts.filter((v) => v.relationExists && v.graphEligible).length;
    const selectedPairs = pairVerdicts.filter((v) => v.selectedForGraph).length;
    log(`  块 ${chunk.index} Step 4 完成：LLM 接受 ${llmAcceptedPairs} 对，保留 ${selectedPairs}/${maxSelectedPairs} 个候选对进入关系图，${pairVerdicts.filter((v) => v.selectedForGraph && v.pairwiseQuestionWorthy).length} 个可成对问题（失败批次 ${status.pair_validation === "partial" ? "有" : "0"}）`);
    const graph = buildRelationshipGraph(inventory, pairVerdicts, assessment);

    // Step 8 branch starts after Step 4
    const pairPlans = buildPlans(inventory, assessment, pairVerdicts, []).pairwise;
    const pairPromise = (async () => {
      if (!pairPlans.length || genCfg.pairwise === false) {
        status.pairwise_generation = pairPlans.length ? "skipped" : "completed";
        return { items: [], missing: [] };
      }
      const p8 = fillTemplate(PAIRWISE_QUESTION_GENERATION_PROMPT_EN, {
        pairwise_plans: jsonBlock(pairPlans),
        inventory: jsonBlock({ chunk_overview: inventory.overview, knowledge_inventory: inventory.points }),
        validated_relations: jsonBlock(graph.edges),
        text: body,
        question_language: "English",
      });
      prompts.pairwiseGeneration = p8;
      try {
        const parsed = await callJson(p8, "pairwiseGeneration", `Step 8 成对生成(块${chunk.index})`, pairPlans.length * 120);
        const normalized = normalizeGenerated(parsed, pairPlans, 2, inventory, assessment, graph);
        status.pairwise_generation = normalized.missing.length ? "partial" : "completed";
        log(`  块 ${chunk.index} Step 8 完成：${normalized.items.length}/${pairPlans.length} 成对问题`);
        return normalized;
      } catch (e) {
        status.pairwise_generation = "failed";
        log(`  块 ${chunk.index} Step 8 失败（保留其他分支）：${e.message}`);
        return { items: [], missing: pairPlans.map((p) => p.planId), error: e.message };
      }
    })();

    // Step 5 deterministic groups
    // 多知识组预算：知识点数 × 1（不再使用固定 20 组）。
    const multiGroupBudget = Math.max(1, inventory.points.length);
    const multiCandidates = generateMultiGroupCandidates(graph, {
      maxGroupSize: relCfg.maxGroupSize || 5,
      maxGroups: multiGroupBudget,
    });
    status.multi_candidate_discovery = "completed";
    log(`  块 ${chunk.index} Step 5 完成：${multiCandidates.length} 个多知识候选组（上限 ${multiGroupBudget}）`);

    // Step 6 batched integration validation
    let integrationVerdicts = [];
    if (multiCandidates.length && relCfg.enabled !== false) {
      const batchSize = Math.max(2, Math.min(4, Number(relCfg.multiBatchSize) || 4));
      const batches = [];
      for (let i = 0; i < multiCandidates.length; i += batchSize) batches.push(multiCandidates.slice(i, i + batchSize));
      let failedBatches = 0;
      for (let bi = 0; bi < batches.length; bi++) {
        if (stop.stopped) break;
        const p6 = fillTemplate(MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN, {
          text: body,
          inventory: jsonBlock({ chunk_overview: inventory.overview, knowledge_inventory: inventory.points }),
          validated_edges: jsonBlock(graph.edges),
          candidate_groups: jsonBlock(batches[bi]),
          lower_level_plans: jsonBlock({ individual: individualPlans, pairwise: pairPlans }),
        }) + "\n\nKeep JSON compact; each reason <= 25 words. Return valid JSON only.";
        prompts.multiValidation = p6;
        let done = false;
        for (let attempt = 1; attempt <= 2 && !done; attempt++) {
          try {
            const parsed = await callJson(p6, "multiValidation", `Step 6 整合验证(块${chunk.index})`, batches[bi].length * 220);
            integrationVerdicts.push(...normalizeIntegrationVerdicts(parsed, batches[bi], graph, inventory, { text: body, log }));
            done = true;
          } catch (e) {
            if (attempt === 2) { failedBatches++; log(`  块 ${chunk.index} Step 6 批次 ${bi + 1} 失败（其他批次保留）：${e.message}`); }
            else await sleep(1500);
          }
        }
      }
      status.multi_validation = failedBatches ? "partial" : "completed";
    } else {
      status.multi_validation = "completed";
    }
    const multiPlans = buildPlans(inventory, assessment, pairVerdicts, integrationVerdicts).multi;
    const multiPromise = (async () => {
      if (!multiPlans.length || genCfg.multiKnowledge === false) {
        status.multi_generation = multiPlans.length ? "skipped" : "completed";
        return { items: [], missing: [] };
      }
      const p9 = fillTemplate(MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN, {
        integration_plans: jsonBlock(multiPlans),
        inventory: jsonBlock({ chunk_overview: inventory.overview, knowledge_inventory: inventory.points }),
        validated_relations: jsonBlock(graph.edges),
        text: body,
        question_language: "English",
      });
      prompts.multiGeneration = p9;
      try {
        const parsed = await callJson(p9, "multiGeneration", `Step 9 多知识生成(块${chunk.index})`, multiPlans.length * 140);
        const normalized = normalizeGenerated(parsed, multiPlans, 3, inventory, assessment, graph);
        status.multi_generation = normalized.missing.length ? "partial" : "completed";
        log(`  块 ${chunk.index} Step 9 完成：${normalized.items.length}/${multiPlans.length} 多知识问题`);
        return normalized;
      } catch (e) {
        status.multi_generation = "failed";
        log(`  块 ${chunk.index} Step 9 失败（保留其他分支）：${e.message}`);
        return { items: [], missing: multiPlans.map((p) => p.planId), error: e.message };
      }
    })();

    const pair = await pairPromise;
    const multi = await multiPromise;
    const questions = [...individual.items, ...pair.items, ...multi.items];
    const plan = {
      chunkIndex: chunk.index,
      individualAssessments: assessment.assessments,
      individualTargets: individualPlans,
      pairwiseCandidates: pairCandidates,
      pairwiseRelations: pairVerdicts.filter((v) => v.selectedForGraph),
      pairwiseRejected: pairVerdicts.filter((v) => !v.selectedForGraph),
      multiGroupCandidates: multiCandidates,
      integratedGroups: integrationVerdicts,
      candidateStatistics: {
        totalTargets: inventory.points.length,
        eligibleIndividualTargets: assessment.individualTargets.length,
        relationshipNodes: assessment.coreTargets.length + assessment.supportingTargets.length,
        pairCandidates: pairCandidates.length,
        llmAcceptedPairs: pairVerdicts.filter((v) => v.relationExists && v.graphEligible).length,
        selectedPairs: pairVerdicts.filter((v) => v.selectedForGraph).length,
        pairCandidateBudget: inventory.points.length * 4,
        selectedPairBudget: maxSelectedPairs,
        validatedEdges: graph.edges.length,
        multiGroupCandidates: multiCandidates.length,
        multiGroupBudget,
        approvedGroups: integrationVerdicts.filter((g) => g.approved).length,
      },
      branchStatus: { individual: status.individual_generation, pairwise: status.pairwise_generation, multi_knowledge: status.multi_generation },
      stageStatus: status,
    };
    return {
      inventory,
      assessment,
      plan,
      individualPlans,
      pairPlans,
      multiPlans,
      pairCandidates,
      pairVerdicts,
      graph,
      multiCandidates,
      integrationVerdicts,
      questions,
      stageTokens,
      status,
      prompts,
      quota,
    };
  } catch (e) {
    for (const k of Object.keys(status)) if (status[k] === "pending") status[k] = "failed";
    throw e;
  }
}

module.exports = {
  SCHEMA_VERSION,
  RELATION_TYPES,
  DIRECTIONS,
  VALUES,
  ROLES,
  INTEGRATION_TYPES,
  normalizeIndividualAssessment,
  generatePairwiseCandidates,
  normalizePairwiseVerdicts,
  selectTopPairVerdicts,
  buildRelationshipGraph,
  generateMultiGroupCandidates,
  normalizeIntegrationVerdicts,
  buildPlans,
  normalizeGenerated,
  runComplexityStagesForChunk,
};
