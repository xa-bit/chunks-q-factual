"use strict";

/**
 * chunks-q 自测（不联网）：知识驱动管线（Stage 1/2/3 校验与动态触发）、提示词与解析、
 * 问题行溯源、统计表单、审阅产物、人工审阅操作（reviewops）、设置白名单与迁移、
 * 上游分块读取。运行: npm test
 *
 * 端到端（含 LLM 调用）由 scripts/e2e-mock-llm.js 单独运行：起一个 mock OpenAI 兼容
 * 服务，按三阶段返回固定 JSON，跑通真实 pipeline 落盘与工作流状态推进。
 */

const fs = require("fs");
const path = require("path");
const os = require("os");

const {
  QUESTION_PROMPT_EN, QUESTION_PROMPT_ZH, QCHECK_PROMPT, FOLLOWUP_PROMPT,
  OVERLAP_PROMPT, OVERLAP_GLOBAL_PROMPT, SAMPLE_COMPARE_PROMPT, BIBLIOGRAPHIC_ATTRIBUTION_RULE_EN, BIBLIOGRAPHIC_ATTRIBUTION_RULE_ZH,
  KNOWLEDGE_ANALYSIS_PROMPT_EN, KNOWLEDGE_ANALYSIS_PROMPT_ZH,
  PERSPECTIVE_PLANNING_PROMPT_EN, PERSPECTIVE_PLANNING_PROMPT_ZH,
  KNOWLEDGE_QUESTION_PROMPT_EN, KNOWLEDGE_QUESTION_PROMPT_ZH,
  FORMAT_CHECK_PROMPT,
  extractJson, fillTemplate,
  gaInstructionBlock, applyGaInstruction, contextPreambleBlock, roleGuideBlock,
} = require("../server/prompts");
const qutil = require("../server/qutil");
const { PERSPECTIVES, PERSPECTIVE_NAMES, ROLE_LABELS, resolvePerspectiveDef, enabledPerspectives, perspectivesBlock, trackForKnowledgeTargets } = require("../server/ga");
const knowledge = require("../server/knowledge");
const complexity = require("../server/complexity");
const { knowledgeQuotaFor, normalizeInventory, normalizePlan, normalizeGeneratedQuestions } = knowledge;
const { toQuestionRow, buildStats, seededShuffle, chainEligible, loadChunksInput, parseGenItems, assignQuestionShares, runFormatCheck, formatCheckQuestion, partFileName, knowledgeCacheFileName, writePartRows, loadPartRows, writeKnowledgeCache, loadKnowledgeCache, buildQuestionPrompt, selectChunksByIndex } = require("../server/pipeline");
const { sanitizeSettings, sanitizePerspectives, sanitizeGaPairs, DEFAULT_SETTINGS, DEFAULT_PERSPECTIVES, MODEL_PROVIDERS } = require("../server/state");
const { chatUrls, normalizeEndpoint, newTokenStats, recordUsage, modelsUrls, parseModelList } = require("../server/llm");
const review = require("../server/review");
const { scanFiles, scanRoot, outputPaths, discoverResultLocations } = require("../server/scanner");
const { buildPipelineReference } = require("../server/pipelineref");
const audit = require("../server/audit");
const { collectCorrectionBlocks, correctionMarkdown, summarizeRows } = require("../server/correction");
const { buildStatusRows, statusMarkdown } = require("../server/statusfile");
const selfcorrect = require("../server/selfcorrect");
const overlapcheck = require("../server/overlapcheck");
const reviewops = require("../server/reviewops");
const { listPromptLibrary } = require("../server/promptlibrary");
const { buildPromptPreview } = require("../server/promptpreview");

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log("  ✔ " + name);
  } else {
    failed++;
    console.log("  ✗ " + name + (extra ? "\n    " + String(extra).slice(0, 300) : ""));
  }
}

console.log("== 问题视角（GA = question perspective） ==");
check("三个统一视角（descriptive/relational/integrative）", PERSPECTIVES.length === 3 && ["descriptive", "relational", "integrative"].every((n) => PERSPECTIVE_NAMES.has(n)));
check("视角取代旧 GA：descriptive 含定义/特征/分类；relational 含关系/机制/公式解释；integrative 要求整合至少两个目标", (() => {
  const get = (n) => PERSPECTIVES.find((p) => p.name === n).prompt;
  const d = get("descriptive"), r = get("relational"), i = get("integrative");
  return d.includes("defining characteristics") && d.includes("Quantitative facts") &&
    r.includes("HOW and WHY") && r.includes("formula interpretation") && r.includes("what a symbol represents") &&
    i.includes("at least two distinct knowledge targets") && i.includes("necessary to answer the question");
})());
check("视角解析：覆盖层自定义指令生效、停用返回 null、未知名称返回 null", (() => {
  const s = { perspectives: [{ name: "descriptive", prompt: "CUSTOM DESC", enabled: true }, { name: "relational", enabled: false }] };
  const builtin = PERSPECTIVES.find((p) => p.name === "descriptive");
  return resolvePerspectiveDef("descriptive", s).prompt === "CUSTOM DESC" &&
    resolvePerspectiveDef("relational", s) === null &&
    resolvePerspectiveDef("descriptive", {}).prompt === builtin.prompt &&
    resolvePerspectiveDef("unknown-x", s) === null;
})());
check("enabledPerspectives/perspectivesBlock：停用视角不进入 Stage 2 提示词", (() => {
  const s = { perspectives: [{ name: "descriptive", enabled: true }, { name: "relational", enabled: false }, { name: "integrative", enabled: true }] };
  const names = enabledPerspectives(s).map((p) => p.name);
  const block = perspectivesBlock(s);
  return names.join("+") === "descriptive+integrative" && block.includes('"descriptive"') && block.includes('"integrative"') && !block.includes('"relational"');
})());
check("track 推导：formula_based/quantitative 知识目标 → math 轨（追问选链沿用）", (() => {
  const byId = new Map([
    ["K1", { quantitativeStatus: "formula_based" }],
    ["K2", { quantitativeStatus: "qualitative" }],
    ["K3", { quantitativeStatus: "parameter_specific" }],
  ]);
  return trackForKnowledgeTargets(byId, ["K1"]) === "math" && trackForKnowledgeTargets(byId, ["K2"]) === "non-math" && trackForKnowledgeTargets(byId, ["K2", "K3"]) === "non-math" && trackForKnowledgeTargets(byId, []) === "non-math";
})());
check("角色标签存在（展示用）", ROLE_LABELS.overview.includes("概括"));

console.log("== Stage 1：知识点配额（字符→知识点） ==");
check("配额映射：每 N 字符约 1 个知识点（默认 1000），四舍五入、每块至少 1、上限 20", knowledgeQuotaFor(5000, { taskConfig: { knowledgePointLength: 1000 } }) === 5 && knowledgeQuotaFor(10, {}) === 1 && knowledgeQuotaFor(10000, {}) === 10 && knowledgeQuotaFor(50000, {}) === 20 && knowledgeQuotaFor(100000, { taskConfig: { knowledgePointLength: 500 } }) === 20);
check("配额下限保护：knowledgePointLength 最小 100（每字符/知识点）", knowledgeQuotaFor(1000, { taskConfig: { knowledgePointLength: 1 } }) === 10);

const VALID_INVENTORY = {
  chunk_overview: { main_purpose: "Explain wave growth.", scope: "surface gravity waves", main_topics: ["growth", "decay"] },
  knowledge_inventory: [
    { id: "K1", proposition: "Wave energy grows with wind speed.", knowledge_type: "relationship", scientific_significance: "high", generalizability: "general", quantitative_status: "qualitative", independent_value: true },
    { id: "K2", proposition: "The growth rate is 3.2e-3 per hour in this study.", knowledge_type: "empirical_finding", scientific_significance: "medium", generalizability: "study_specific", quantitative_status: "parameter_specific", independent_value: true },
    { id: "K3", proposition: "Wave decay follows E(t)=E0*exp(-kt).", knowledge_type: "quantitative_relationship", scientific_significance: "high", generalizability: "general", quantitative_status: "formula_based", independent_value: true },
  ],
  knowledge_relations: [
    { source: "K1", target: "K3", relationship: "growth competes with exponential decay" },
    { source: "K1", target: "KX", relationship: "dangling reference" },
  ],
};

console.log("== Stage 1 校验：知识清单 ==");
const inv = normalizeInventory(VALID_INVENTORY);
check("知识清单：结构规范化（camelCase 字段 + overview）", inv.points.length === 3 && inv.points[0].knowledgeType === "relationship" && inv.points[2].quantitativeStatus === "formula_based" && inv.overview.mainPurpose.includes("wave growth") && inv.relations.length === 1);
check("知识清单：关系引用不存在的 ID 被剔除", inv.relations.every((r) => ["K1", "K2", "K3"].includes(r.target)));
check("知识清单：唯一 ID（重复条目剔除）", (() => {
  const dup = normalizeInventory({ ...VALID_INVENTORY, knowledge_inventory: [...VALID_INVENTORY.knowledge_inventory, { ...VALID_INVENTORY.knowledge_inventory[0] }] });
  return dup.points.length === 3;
})());
check("知识清单：非法枚举回退默认值（不静默通过也不崩溃）", (() => {
  const bad = normalizeInventory({
    chunk_overview: {},
    knowledge_inventory: [{ id: "K1", proposition: "X causes Y.", knowledge_type: "bogus", scientific_significance: "extreme", generalizability: "always", quantitative_status: "maybe", independent_value: false }],
    knowledge_relations: [],
  });
  return bad.points[0].knowledgeType === "fact" && bad.points[0].scientificSignificance === "medium" && bad.points[0].generalizability === "typical_empirical" && bad.points[0].quantitativeStatus === "not_applicable" && bad.points[0].independentValue === false;
})());
check("知识清单：缺 inventory / 全无效条目时报错（不得静默进入 Stage 2）", (() => {
  let a = false, b = false;
  try { normalizeInventory({ foo: 1 }); } catch { a = true; }
  try { normalizeInventory({ knowledge_inventory: [{ id: "", proposition: "" }] }); } catch { b = true; }
  return a && b;
})());
check("知识清单：非对象输出报错", (() => {
  try { normalizeInventory([1, 2]); return false; } catch { return true; }
})());

console.log("== Stage 2 校验：视角规划（动态触发） ==");
const VALID_PLAN = {
  perspective_plan: [
    { knowledge_targets: ["K1"], candidate_perspectives: [{ perspective: "descriptive", value: "medium", reason: "pattern describable" }, { perspective: "relational", value: "high", reason: "growth mechanism" }], recommended_perspectives: ["relational"], integrated_understanding: null },
    { knowledge_targets: ["K1"], candidate_perspectives: [{ perspective: "descriptive", value: "medium", reason: "distinct conceptual objective" }], recommended_perspectives: ["descriptive"], integrated_understanding: null },
    { knowledge_targets: ["K2"], candidate_perspectives: [{ perspective: "descriptive", value: "low", reason: "isolated fitted parameter" }], recommended_perspectives: [], integrated_understanding: null },
    { knowledge_targets: ["K2", "K3"], candidate_perspectives: [{ perspective: "integrative", value: "high", reason: "decay law + growth relation" }], recommended_perspectives: ["integrative"], integrated_understanding: "Growth and exponential decay jointly shape wave energy." },
    { knowledge_targets: ["K3"], candidate_perspectives: [{ perspective: "descriptive", value: "medium", reason: "decay law form is independently describable" }], recommended_perspectives: ["descriptive"], integrated_understanding: null },
    { knowledge_targets: ["KX"], candidate_perspectives: [{ perspective: "descriptive", value: "high", reason: "dangling" }], recommended_perspectives: ["descriptive"], integrated_understanding: null },
  ],
  excluded_knowledge_targets: [{ knowledge_target: "K2", reason: "study-specific fitted value" }],
};
const plan = normalizePlan(VALID_PLAN, inv, {});
check("视角规划：动态选择（K1 只推荐 relational/descriptive 各一项，不自动触发全部三视角）", plan.planItems.length === 5 && plan.planItems[0].recommendedPerspectives.join("+") === "relational");
check("视角规划：同一目标可出现在多个规划项（学习目标真正不同）、也可以零推荐", plan.planItems[1].knowledgeTargets.join("+") === "K1" && plan.planItems[1].recommendedPerspectives.join("+") === "descriptive" && plan.planItems[2].recommendedPerspectives.length === 0);
check("视角规划：integrative 项 ≥2 目标且带整合理解", plan.planItems[3].knowledgeTargets.join("+") === "K2+K3" && plan.planItems[3].recommendedPerspectives[0] === "integrative" && plan.planItems[3].integratedUnderstanding.includes("jointly shape"));
check("视角规划：非 integrative 项 integrated_understanding 归一为 null", plan.planItems[0].integratedUnderstanding === null && plan.planItems[4].integratedUnderstanding === null);
check("视角规划：引用不存在的知识 ID 的规划项整项剔除", !plan.planItems.some((i) => i.knowledgeTargets.includes("KX")));
check("视角规划：被独立排除的目标仍可作为 integrative 支撑目标（K2 在排除清单且在整合项中）", plan.excludedTargets.some((e) => e.knowledgeTarget === "K2") && plan.planItems[3].knowledgeTargets.includes("K2"));
check("视角规划：disposition 全覆盖时无 unplannedTargets", Array.isArray(plan.unplannedTargets) && plan.unplannedTargets.length === 0);
check("视角规划：integrative 项 <2 目标 → 整项剔除", (() => {
  const bad = normalizePlan({ perspective_plan: [{ knowledge_targets: ["K1"], candidate_perspectives: [{ perspective: "integrative", value: "high" }], recommended_perspectives: ["integrative"], integrated_understanding: "single target" }], excluded_knowledge_targets: [] }, inv, {});
  return bad.planItems.length === 0;
})());
check("视角规划：integrative 项缺 integrated_understanding → 整项剔除", (() => {
  const bad = normalizePlan({ perspective_plan: [{ knowledge_targets: ["K2", "K3"], candidate_perspectives: [{ perspective: "integrative", value: "high" }], recommended_perspectives: ["integrative"] }], excluded_knowledge_targets: [] }, inv, {});
  return bad.planItems.length === 0;
})());
check("视角规划：重复等价规划项剔除", (() => {
  const dup = normalizePlan({ perspective_plan: [VALID_PLAN.perspective_plan[0], { ...VALID_PLAN.perspective_plan[0] }], excluded_knowledge_targets: [] }, inv, {});
  return dup.planItems.length === 1;
})());
check("视角规划：漏报 disposition 的目标记入 unplannedTargets（不阻断）", (() => {
  const part = normalizePlan({ perspective_plan: [VALID_PLAN.perspective_plan[0]], excluded_knowledge_targets: [] }, inv, {});
  return part.unplannedTargets.sort().join("+") === "K2+K3" && part.planItems.length === 1;
})());
check("视角规划：无效视角名剔除", (() => {
  const bad = normalizePlan(
    { perspective_plan: [{ knowledge_targets: ["K1"], candidate_perspectives: [{ perspective: "formula", value: "high" }], recommended_perspectives: ["formula"], integrated_understanding: null }], excluded_knowledge_targets: [] },
    inv, {}
  );
  return bad.planItems[0].recommendedPerspectives.length === 0;
})());
check("视角规划：推荐必须在候选中", (() => {
  const bad = normalizePlan(
    { perspective_plan: [{ knowledge_targets: ["K1"], candidate_perspectives: [{ perspective: "descriptive", value: "high" }], recommended_perspectives: ["relational"], integrated_understanding: null }], excluded_knowledge_targets: [] },
    inv, {}
  );
  return bad.planItems[0].recommendedPerspectives.length === 0;
})());
check("视角规划：停用视角的候选/推荐被剔除", (() => {
  const s = { perspectives: [{ name: "descriptive", enabled: true }, { name: "relational", enabled: true }, { name: "integrative", enabled: false }] };
  const p2 = normalizePlan(VALID_PLAN, inv, s);
  return p2.planItems.every((i) => !i.recommendedPerspectives.includes("integrative"));
})());
check("视角规划：结构损坏报错", (() => {
  try { normalizePlan({ foo: 1 }, inv, {}); return false; } catch { return true; }
})());

console.log("== Stage 3 校验：候选问题（精确匹配规划项） ==");
const GEN_OK = [
  { perspective: "relational", knowledge_targets: ["K1"], question: "How does wind speed drive wave energy growth?" },
  { perspective: "descriptive", knowledge_targets: ["K1"], question: "What is the characteristic shape of the thermal growth curve?" },
  { perspective: "integrative", knowledge_targets: ["K2", "K3"], question: "How do growth and exponential decay jointly shape wave energy?" },
  { perspective: "descriptive", knowledge_targets: ["K3"], question: "What form does the wave decay law take?" },
];
check("候选问题：与规划项精确匹配（目标集合 × 视角）全部接受，track 由知识目标定量地位推导", (() => {
  const r = normalizeGeneratedQuestions(GEN_OK, inv, plan, {});
  return r.items.length === 4 && r.items[0].track === "non-math" && r.items[2].track === "math" && r.items[3].track === "math";
})());
check("候选问题：视角在全计划存在但未推荐给该目标集合 → 拒绝（K2 无 descriptive 推荐）", (() => {
  const r = normalizeGeneratedQuestions([{ perspective: "descriptive", knowledge_targets: ["K2"], question: "Describe the fitted growth rate value." }], inv, plan, {});
  return r.items.length === 0;
})());
check("候选问题：目标集合是某整合项的子集 → 不算匹配（K1+K3 组合无规划项）", (() => {
  const r = normalizeGeneratedQuestions([{ perspective: "relational", knowledge_targets: ["K1", "K3"], question: "How does the decay law modify growth?" }], inv, plan, {});
  return r.items.length === 0;
})());
check("候选问题：integrative 问题必须 ≥2 个知识目标", (() => {
  const r = normalizeGeneratedQuestions([{ perspective: "integrative", knowledge_targets: ["K1"], question: "Integrate the growth pattern alone." }], inv, plan, {});
  return r.items.length === 0;
})());
check("候选问题：引用不存在的知识 ID 被剔除", (() => {
  const r = normalizeGeneratedQuestions([{ perspective: "relational", knowledge_targets: ["KX"], question: "How does X relate to Y?" }], inv, plan, {});
  return r.items.length === 0;
})());
check("候选问题：无效视角名 / 空问题 / 同文本重复剔除", (() => {
  const r = normalizeGeneratedQuestions(
    [
      { perspective: "bogus", knowledge_targets: ["K1"], question: "How does wind speed drive wave energy growth?" },
      { perspective: "relational", knowledge_targets: ["K1"], question: "" },
      GEN_OK[0],
      GEN_OK[0],
    ],
    inv, plan, {}
  );
  return r.items.length === 1;
})());
check("候选问题：停用视角不得产出", (() => {
  const s = { perspectives: [{ name: "descriptive", enabled: false }, { name: "relational", enabled: true }, { name: "integrative", enabled: true }] };
  const p3 = normalizePlan(VALID_PLAN, inv, s);
  const r = normalizeGeneratedQuestions(GEN_OK.filter((g) => g.perspective !== "integrative"), inv, p3, s);
  return r.items.every((q) => q.perspective !== "integrative");
})());
check("候选问题：非数组输出报错", (() => {
  try { normalizeGeneratedQuestions({ foo: 1 }, inv, plan, {}); return false; } catch { return true; }
})());

console.log("== Step 1 扩展：evidence / anchors / relation metadata ==");
const invLogs = [];
const invExt = normalizeInventory({
  chunk_overview: { main_purpose: "x", scope: "x", main_topics: [] },
  knowledge_inventory: [{ id: "K1", proposition: "A proposition.", knowledge_type: "fact", scientific_significance: "high", generalizability: "general", quantitative_status: "qualitative", independent_value: true, source_evidence: ["A proposition.", "NOT IN SOURCE"], key_entities: ["ocean"], key_variables: ["rho"], key_processes: ["mixing"] }],
  knowledge_relations: [{ source: "K1", target: "K1", relationship: "self", relation_type: "dependency", direction: "A_TO_B", evidence: ["A proposition."] }],
}, { text: "A proposition.", log: (l) => invLogs.push(l) });
check("Step 1：evidence 逐字校验、锚点保留、关系元数据规范化", invExt.points[0].sourceEvidence.length === 1 && invExt.points[0].sourceEvidence[0] === "A proposition." && invExt.points[0].keyEntities[0] === "ocean" && invExt.points[0].keyVariables[0] === "rho" && invExt.relations[0].relationType === "dependency" && invExt.relations[0].direction === "A_TO_B" && invLogs.some((l) => l.includes("source_evidence")));
check("Step 1：不静默截断 proposition", (() => {
  const long = "P".repeat(2000);
  const r = normalizeInventory({ knowledge_inventory: [{ id: "K1", proposition: long, knowledge_type: "fact", scientific_significance: "high", generalizability: "general", quantitative_status: "qualitative", independent_value: true }], knowledge_relations: [] }, { text: long });
  return r.points[0].proposition.length === 2000;
})());

console.log("== 复杂度架构（Step 2/3/4/5/6/7-9 校验） ==");
const cxInventory = {
  overview: {}, points: [
    { id: "K1", proposition: "Rossby number measures inertial versus Coriolis forces.", knowledgeType: "definition", sourceEvidence: ["Rossby number measures inertial versus Coriolis forces."], keyEntities: ["ocean"], keyVariables: ["Rossby number"], keyProcesses: ["geostrophic balance"] },
    { id: "K2", proposition: "Rossby number constrains geostrophic balance.", knowledgeType: "relationship", sourceEvidence: ["Rossby number constrains geostrophic balance."], keyEntities: ["ocean"], keyVariables: ["Rossby number"], keyProcesses: ["geostrophic balance"] },
    { id: "K3", proposition: "Geostrophic balance relates pressure gradients and Coriolis acceleration.", knowledgeType: "principle", sourceEvidence: ["Geostrophic balance relates pressure gradients and Coriolis acceleration."], keyEntities: ["ocean"], keyVariables: ["pressure gradient"], keyProcesses: ["geostrophic balance"] },
    { id: "K4", proposition: "The cruise measured 21.3 cm/h.", knowledgeType: "fact", sourceEvidence: ["The cruise measured 21.3 cm/h."], keyEntities: [], keyVariables: [], keyProcesses: [] },
  ],
  relations: [{ source: "K1", target: "K2", relationship: "Rossby number constrains balance", relationType: "dependency", direction: "A_TO_B", evidence: ["Rossby number constrains geostrophic balance."] }],
};
const cxText = "Rossby number measures inertial versus Coriolis forces. Rossby number constrains geostrophic balance. Geostrophic balance relates pressure gradients and Coriolis acceleration. The cruise measured 21.3 cm/h.";
const cxAssessment = complexity.normalizeIndividualAssessment({ target_assessments: [
  { target_id: "K1", individual_question_eligible: true, individual_question_value: "high", individual_reason: "x", relationship_role: "core", relationship_reason: "x" },
  { target_id: "K2", individual_question_eligible: true, individual_question_value: "high", individual_reason: "x", relationship_role: "core", relationship_reason: "x" },
  { target_id: "K3", individual_question_eligible: true, individual_question_value: "high", individual_reason: "x", relationship_role: "core", relationship_reason: "x" },
  { target_id: "K4", individual_question_eligible: false, individual_question_value: "low", individual_reason: "incidental", relationship_role: "exclude", relationship_reason: "x" },
] }, cxInventory);
check("Step 2：每个目标恰好一个评估，个体资格与关系角色独立", cxAssessment.assessments.length === 4 && cxAssessment.individualTargets.length === 3 && cxAssessment.excludedTargets.join(",") === "K4" && cxAssessment.byId.get("K4").relationshipRole === "exclude");
check("Step 2：缺评估/非法枚举拒绝（不静默默认纳入）", (() => {
  try { complexity.normalizeIndividualAssessment({ target_assessments: [{ target_id: "K1", individual_question_eligible: true, individual_question_value: "high", relationship_role: "core" }] }, cxInventory); return false; } catch { return true; }
})());
// Step 3 全量穷举 + 4N 预算
const manyPoints = Array.from({ length: 14 }, (_, i) => ({ id: `K${i + 1}`, proposition: `Proposition ${i + 1} about ocean mixing and heat.`, keyEntities: ["ocean"], keyVariables: ["heat"], keyProcesses: ["mixing"] }));
const manyInv = { points: manyPoints, relations: [] };
const manyAssessment = complexity.normalizeIndividualAssessment({ target_assessments: manyPoints.map((p) => ({ target_id: p.id, individual_question_eligible: true, individual_question_value: "high", relationship_role: "core" })) }, manyInv);
const manyCandidates = complexity.generatePairwiseCandidates(manyInv, manyAssessment, {});
check("Step 3：取消 12 节点限制，14 节点穷举 91 对后按 4N 保留 56 对", manyCandidates.length === 56 && manyCandidates[0].candidateId !== undefined && manyCandidates.every((c) => c.candidateSources.includes("exhaustive_pair")));
check("Step 3：候选分完全由确定性代码产生（同输入同分同序）", (() => {
  const a = complexity.generatePairwiseCandidates(manyInv, manyAssessment, {});
  const b = complexity.generatePairwiseCandidates(manyInv, manyAssessment, {});
  return JSON.stringify(a.map((x) => [x.candidateId, x.candidateScore])) === JSON.stringify(b.map((x) => [x.candidateId, x.candidateScore]));
})());
check("Step 4：LLM 通过后按 2N 预算再次收缩，按 value 优先", (() => {
  const verdicts = Array.from({ length: 8 }, (_, i) => ({ candidateId: `P-K${i + 1}-K${i + 2}`, relationExists: true, graphEligible: true, pairwiseQuestionWorthy: true, value: i === 7 ? "low" : i < 4 ? "high" : "medium", candidateScore: 0.1 * i }));
  const out = complexity.selectTopPairVerdicts(verdicts, 4);
  return out.filter((v) => v.selectedForGraph).length === 4 && out.filter((v) => v.selectedForGraph).every((v) => v.value !== "low");
})());
const cxCandidates = complexity.generatePairwiseCandidates(cxInventory, cxAssessment, { pipeline: { relationshipAnalysis: { maxPairCandidates: 100, maxNeighborsPerTarget: 6 } } });
check("Step 3：小库存穷举 + Stage1 显式关系保留、排除节点不进入", cxCandidates.some((c) => c.candidateId === "P-K1-K2" && c.candidateSources.includes("stage1_relation")) && !cxCandidates.some((c) => c.targets.includes("K4")) && cxCandidates.length === 3);
const cxVerdicts = complexity.normalizePairwiseVerdicts({ pairwise_verdicts: cxCandidates.map((c) => ({ candidate_id: c.candidateId, relation_exists: true, relation_type: "dependency", direction: "A_TO_B", relationship: "x", evidence: ["Rossby number constrains geostrophic balance."], graph_eligible: true, pairwise_question_worthy: c.targets.every((t) => t !== "K4"), value: "high", reason: "x" })) }, cxCandidates, cxInventory, cxAssessment, { text: cxText });
const cxGraph = complexity.buildRelationshipGraph(cxInventory, cxVerdicts, cxAssessment);
check("Step 4：关系存在/图边/成对问题资格分离，evidence 保留", cxVerdicts.some((v) => v.graphEligible && v.pairwiseQuestionWorthy) && cxGraph.edges.length >= 2 && cxGraph.edges.every((e) => e.relationId.startsWith("R-")));
const cxGroups = complexity.generateMultiGroupCandidates(cxGraph, { maxGroupSize: 5, maxMultiGroups: 20 });
check("Step 5：从验证关系图发现 ≥3 节点连通组，不纳入孤立节点", cxGroups.length >= 1 && cxGroups.every((g) => g.knowledgeTargets.length >= 3 && !g.knowledgeTargets.includes("K4")));
const cxApproved = complexity.normalizeIntegrationVerdicts({ integration_verdicts: cxGroups.map((g) => ({ group_id: g.groupId, approved: true, approved_targets: g.knowledgeTargets, approved_edges: g.knowledgeTargets.slice(1).map((t, i) => `R-${g.knowledgeTargets[i]}-${t}`), integration_structure: "mechanistic_chain", integrated_understanding: "x", all_targets_necessary: true, distinct_from_pairwise_questions: true, question_value: "high", evidence: ["Rossby number constrains geostrophic balance."], reason: "x" })) }, cxGroups, cxGraph, cxInventory, { text: cxText });
check("Step 6：批准组至少 3 目标、边必须来自验证图", cxApproved.some((g) => g.approved) && cxApproved.every((g) => !g.approved || g.approvedTargets.length >= 3));
const cxPlans = complexity.buildPlans(cxInventory, cxAssessment, cxVerdicts, cxApproved);
check("Plan：L1/L2/L3 plan IDs 稳定且正确", cxPlans.individual.length === 3 && cxPlans.pairwise.length >= 1 && cxPlans.multi.length >= 1 && cxPlans.individual[0].planId === "I-K1");
const cxGen = complexity.normalizeGenerated(cxPlans.individual.map((p) => ({ plan_id: p.planId, question: "What does " + p.targetId + " describe?" })), cxPlans.individual, 1, cxInventory, cxAssessment, cxGraph);
check("Step 7：每 plan 一题、复杂度元数据与唯一目标", cxGen.items.length === 3 && cxGen.items.every((q) => q.complexityLevel === 1 && q.knowledgeTargets.length === 1 && q.planId.startsWith("I-")));
const cxPairGen = complexity.normalizeGenerated(cxPlans.pairwise.map((p) => ({ plan_id: p.planId, question: "How do " + p.targets.join(" and ") + " relate?" })), cxPlans.pairwise, 2, cxInventory, cxAssessment, cxGraph);
check("Step 8：成对题恰好两个目标并带 relationId", cxPairGen.items.length === cxPlans.pairwise.length && cxPairGen.items.every((q) => q.complexityLevel === 2 && q.knowledgeTargets.length === 2 && q.relationIds.length === 1));
const cxMultiGen = complexity.normalizeGenerated(cxPlans.multi.map((p) => ({ plan_id: p.planId, question: "How do " + p.targets.join(", ") + " jointly determine the outcome?" })), cxPlans.multi, 3, cxInventory, cxAssessment, cxGraph);
check("Step 9：多知识题至少三个目标并带 groupId", cxMultiGen.items.length === cxPlans.multi.length && cxMultiGen.items.every((q) => q.complexityLevel === 3 && q.knowledgeTargets.length >= 3 && q.groupId));

console.log("== 十步流程/提示词/复杂度参考 ==");
const refMd = buildPipelineReference({ stem: "doc", inputPath: "/tmp/doc-chunks.jsonl", settings: require("../server/state").loadState().settings });
check("十步参考：流程/LLM 步骤/三复杂度层级齐全", refMd.includes("## 1. 十步流程与依赖") && refMd.includes("Step 1") && refMd.includes("Step 9") && refMd.includes("Level 1") && refMd.includes("Level 2") && refMd.includes("Level 3") && refMd.includes("## 3. 当前 LLM 提示词"));
check("十步参考：不写问题/知识清单结果，只写流程与提示词", !refMd.includes("answer_pipeline") && !refMd.includes("## 4. 全部问题") && !refMd.includes("-q.jsonl"));

console.log("== Chunk 选择（默认全部，勾选才限定） ==");
const allChunksForSelect = [{ index: 1 }, { index: 2 }, { index: 3 }];
const selAll = selectChunksByIndex(allChunksForSelect, null);
const selNone = selectChunksByIndex(allChunksForSelect, []);
const selSub = selectChunksByIndex(allChunksForSelect, [3, 1, 3]);
const selMissing = selectChunksByIndex(allChunksForSelect, [99]);
check("chunk 选择：null/空数组默认全部", selAll.chunks.length === 3 && selNone.chunks.length === 3 && selAll.requested.length === 0);
check("chunk 选择：去重并按输入选择过滤", selSub.chunks.map((c) => c.index).join(",") === "1,3" && selSub.requested.join(",") === "1,3" && selSub.total === 3);
check("chunk 选择：不存在的 index 不匹配任何 chunk", selMissing.chunks.length === 0 && selMissing.requested.length === 1);

console.log("== 提示词库（十步架构 + 可选检查） ==");
const pvSettings = sanitizeSettings({});
const lib = listPromptLibrary(pvSettings);
const libKeys = lib.prompts.map((p) => p.key);
check("提示词库覆盖活动提示词（Step1/2/4/6/7/8/9 + 检查）", ["knowledge-extraction","individual-assessment","pair-validation","multi-validation","individual-generation","pairwise-generation","multi-generation","followup","overlap","overlap-global","format","qcheck","sample"].every((k) => libKeys.includes(k)) && lib.prompts.length === 13);
check("提示词库：旧视角/旧三阶段条目已退场", !libKeys.includes("knowledge-analysis") && !libKeys.includes("perspective-planning") && !libKeys.includes("knowledge-question-gen") && !libKeys.includes("perspectives-summary"));
check("提示词库每项都有标题/说明/内容/占位符信息", lib.prompts.every((p) => p.title && p.description && typeof p.content === "string" && p.content.length > 100 && Array.isArray(p.placeholders)));
check("提示词库：新提示词与运行时模板同源（Single Source of Truth）", (() => {
  const get = (k) => lib.prompts.find((x) => x.key === k);
  const prompts = require("../server/prompts");
  return get("knowledge-extraction").content === prompts.KNOWLEDGE_ANALYSIS_PROMPT_EN &&
    get("individual-assessment").content === prompts.INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN &&
    get("pair-validation").content === prompts.PAIRWISE_RELATION_VALIDATION_PROMPT_EN &&
    get("multi-validation").content === prompts.MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN &&
    get("individual-generation").content === prompts.INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN &&
    get("pairwise-generation").content === prompts.PAIRWISE_QUESTION_GENERATION_PROMPT_EN &&
    get("multi-generation").content === prompts.MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN;
})());
check("提示词库：重合度条目标记为可选/默认关闭", (() => {
  const ov = lib.prompts.find((x) => x.key === "overlap");
  return ov.status.includes("已关闭") && ov.description.includes("默认关闭") && ov.description.includes("手动");
})());

console.log("== 重合度预览（可选阶段；不再依赖 GA 分配） ==");
const pvChunks = [
  { index: 1, summary: "1 Intro", content: "Introduction text with definition of X.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
  { index: 2, summary: "2 Method", content: "We substitute: $a=b$ derivation. The flux is given by $a=b$ here.", role: "other", skipGen: false, premise: "[Eq (1) - quoted from Chunk 1]\na=b holds.", premiseRefs: [{ name: "Eq (1)", chunkIndex: 1 }] },
  { index: 3, summary: "Refs", content: "references", role: "backmatter", skipGen: true, premise: null, premiseRefs: [] },
];
const pv = buildPromptPreview({ stem: "doc", chunks: pvChunks, settings: pvSettings, profile: { flow: "research" } });
check("文献预览只保留重合度自查提示词（手动/可选口径）", pv.markdown.includes("Overlap Self-Check Prompt Preview") && pv.markdown.includes("within chunk") && pv.markdown.includes("cross-chunk") && pv.markdown.includes("提示词库") && pv.markdown.includes("默认") && !pv.markdown.includes("Per-GA prompts"));
check("文献预览返回两份重合度提示词（块内 + 跨块）", pv.sections.length === 2 && pv.sections.every((s) => s.kind === "overlap" && s.prompt.includes("overlap") && s.prompt.includes("keep=false") && s.prompt.includes("70")));
check("文献预览 info：流程/重合度信息", pv.info.flow === "knowledge-driven" && pv.info.overlap.enabled === false);

console.log("== 分块缓存（断点续跑，-q-parts：问题 + 知识/规划） ==");
const partsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cq-parts-"));
const partRows = [
  { id: "doc-q1", question: "q1?", gaPair: "relational", perspective: "relational", knowledgeTargets: ["K1"], chunkIndex: 2, chunkName: "n", chunkContent: "c", qOverlap: { overlap: 10, keep: true }, tempId: "t2-relational-1" },
  { id: "doc-q2", question: "q2?", gaPair: "integrative", perspective: "integrative", knowledgeTargets: ["K1", "K3"], chunkIndex: 2, chunkName: "n", chunkContent: "c", qOverlap: null, tempId: "t2-integrative-1" },
];
const partFile = path.join(partsTmp, partFileName(2, "CHUNK-BODY"));
const knowledgeFile = path.join(partsTmp, knowledgeCacheFileName(2, "CHUNK-BODY"));
check("缓存文件名含块号与内容哈希（内容变则名变）", partFileName(2, "CHUNK-BODY") === partFileName(2, "CHUNK-BODY") && partFileName(2, "OTHER") !== partFileName(2, "CHUNK-BODY") && /chunk-2-[0-9a-f]{8}-complexity-v2\.jsonl/.test(partFileName(2, "X")));
check("知识缓存文件名与问题缓存同哈希", knowledgeCacheFileName(2, "CHUNK-BODY") === knowledgeFile.split(path.sep).pop() && /knowledge-2-[0-9a-f]{8}-complexity-v2\.json/.test(knowledgeCacheFileName(2, "X")));
writePartRows(partFile, partRows);
const loadedPart = loadPartRows(partFile, 2);
check("问题缓存读写回环：行数与字段保真", loadedPart.length === 2 && loadedPart[0].tempId === "t2-relational-1" && loadedPart[0].knowledgeTargets.join("+") === "K1" && loadedPart[1].perspective === "integrative");
check("chunkIndex 不一致视为无缓存", loadPartRows(partFile, 3) === null);
fs.writeFileSync(partFile, '{"chunkIndex":2,"broken\n', "utf8");
check("损坏文件视为无缓存（重新生成）", loadPartRows(partFile, 2) === null);
writePartRows(partFile, []);
check("空缓存合法（标记该块已处理，重跑不再生成）", Array.isArray(loadPartRows(partFile, 2)) && loadPartRows(partFile, 2).length === 0);
check("缓存文件不存在返回 null", loadPartRows(path.join(partsTmp, "chunk-9-00000000.jsonl"), 9) === null);
writeKnowledgeCache(knowledgeFile, 2, { inventory: { points: [{ id: "K1" }] }, plan: { planItems: [{ knowledgeTargets: ["K1"] }] } });
const kc = loadKnowledgeCache(knowledgeFile, 2);
check("知识缓存回环：Stage 2 完成即落盘，重跑复用 Stage 1/2", kc && kc.inventory.points.length === 1 && kc.plan.planItems.length === 1);
check("知识缓存：chunkIndex 不一致 / 结构缺失 / 损坏 → null", loadKnowledgeCache(knowledgeFile, 3) === null && loadKnowledgeCache(knowledgeFile.replace("knowledge-", "knowledge-x"), 2) === null && (() => {
  fs.writeFileSync(knowledgeFile, "{broken", "utf8");
  return loadKnowledgeCache(knowledgeFile, 2) === null;
})());
fs.rmSync(partsTmp, { recursive: true, force: true });

console.log("== 模型服务预检（preflight） ==");
const { execFileSync } = require("child_process");
const { healthUrls } = require("../server/llm");
check("health URL 形态：/v1 结尾不重复补", JSON.stringify(healthUrls("http://127.0.0.1:8080/v1")) === JSON.stringify(["http://127.0.0.1:8080/v1/health"]));
check("health URL 形态：根路径补 /v1", JSON.stringify(healthUrls("http://127.0.0.1:8080/")) === JSON.stringify(["http://127.0.0.1:8080/health", "http://127.0.0.1:8080/v1/health"]));
check("预检：无 endpoint / 连接拒绝均返回失败且不抛错", (() => {
  try {
    execFileSync(
      process.execPath,
      [
        "-e",
        `const { preflightModel } = require(${JSON.stringify(path.join(__dirname, "..", "server", "llm.js"))});
         (async () => {
           const a = await preflightModel({});
           const b = await preflightModel({ endpoint: "http://127.0.0.1:9/v1" }, { timeoutMs: 3000 });
           process.exit(a && a.ok === false && b && b.ok === false ? 0 : 1);
         })().catch(() => process.exit(1));`,
      ],
      { timeout: 30000 }
    );
    return true;
  } catch {
    return false;
  }
})());

console.log("== 运行中分块缓存浏览（loadPartsQuestions） ==");
const { loadPartsQuestions } = require("../server/review");
const pbDir = fs.mkdtempSync(path.join(os.tmpdir(), "cq-partsbrowse-"));
fs.writeFileSync(
  path.join(pbDir, "chunk-1-abc.jsonl"),
  JSON.stringify({ question: "q1", gaPair: "descriptive", chunkIndex: 1, tempId: "t1-1" }) + "\n" +
  "这行损坏\n" +
  JSON.stringify({ question: "q2", gaPair: "relational", chunkIndex: 2, tempId: "t2-1" }) + "\n",
  "utf8"
);
const pbRows = loadPartsQuestions(pbDir);
check("缓存行读取：坏行跳过、fromParts/partFile 来源标记", pbRows.rows.length === 2 && pbRows.rows.every((r) => r.fromParts) && pbRows.rows[0].partFile === "chunk-1-abc.jsonl" && pbRows.rows[1].chunkIndex === 2);
check("不存在的缓存目录返回空", loadPartsQuestions(path.join(pbDir, "nope")).rows.length === 0);
fs.rmSync(pbDir, { recursive: true, force: true });

console.log("== 证据绑定（qutil） =");

const BODY = "The spectral model describes growth and decay of wave energy across frequencies. Ocean waves affect air-sea fluxes significantly in mid latitudes.";
check("证据验证：逐字子串通过", qutil.verifyEvidence("Ocean waves affect air-sea fluxes", BODY) === true);
check("证据验证：非子串/过短拒绝", qutil.verifyEvidence("not in the body at all", BODY) === false && qutil.verifyEvidence("short", BODY) === false);
check("证据回定位：关键词命中原句", (() => {
  const ev = qutil.autoEvidence("How do ocean waves affect air-sea fluxes in mid latitudes?", BODY);
  return ev && ev.includes("air-sea fluxes");
})());
check("保护性句子切分：小数与行内公式不误切", (() => {
  const parts = qutil.splitSentencesProtected("The value is 3.14 here. Inline $a+b=c$ stays whole. Next sentence.");
  return parts.length === 3 && parts[0].includes("3.14");
})());

console.log("== 前提附录（与 md-chunks 的分工） ==");
check("premiseAppendix 附加前提", qutil.premiseAppendix("PREM-Q").includes("PREM-Q") && qutil.premiseAppendix("X").includes("Premises quoted"));
check("appendToChunk 开：正文 + 前提附录", qutil.questionChunkContent("BODY", "PREM", true) === "BODY" + qutil.premiseAppendix("PREM"));
check("appendToChunk 关：纯正文", qutil.questionChunkContent("BODY", "PREM", false) === "BODY");
check("无前提：纯正文", qutil.questionChunkContent(" BODY ", null, true) === "BODY");

console.log("== 提示词与解析 ==");
check("Stage 1 提示词占位符与约束（软配额 + 不生成问题/答案/视角 + JSON 结构 + 枚举）", KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("{{number}}") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("{{text}}") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("soft extraction guideline") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("not a question-generation quota") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("Do not add questions") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("Do not add answers") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("Do not add perspectives") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes('"knowledge_inventory"') && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("study_specific") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("parameter_specific") && KNOWLEDGE_ANALYSIS_PROMPT_EN.includes("Knowledge Point Granularity"));
check("Stage 2 提示词占位符与约束（三视角 + 只规划不生成 + disposition + integrated_understanding）", PERSPECTIVE_PLANNING_PROMPT_EN.includes("{{perspectivesBlock}}") && PERSPECTIVE_PLANNING_PROMPT_EN.includes("{{inventory}}") && PERSPECTIVE_PLANNING_PROMPT_EN.includes("{{text}}") && PERSPECTIVE_PLANNING_PROMPT_EN.includes("You do NOT generate final questions") && PERSPECTIVE_PLANNING_PROMPT_EN.includes("Do not automatically assign all perspectives") && PERSPECTIVE_PLANNING_PROMPT_EN.includes("Every knowledge point must receive an explicit planning disposition") && PERSPECTIVE_PLANNING_PROMPT_EN.includes('"perspective_plan"') && PERSPECTIVE_PLANNING_PROMPT_EN.includes('"excluded_knowledge_targets"') && PERSPECTIVE_PLANNING_PROMPT_EN.includes("integrated_understanding"));
check("Stage 3 提示词占位符与约束（严格按规划执行 + 自包含 + 引用控制 + 三字段输出）", KNOWLEDGE_QUESTION_PROMPT_EN.includes("{{planBlock}}") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("{{inventory}}") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("{{contextPreamble}}") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("{{perspectivesBlock}}") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("The Perspective Plan is the authoritative generation specification") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("- Introduce new knowledge targets.") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("must be understandable without access to the original document") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("Generation Cardinality") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("- Evidence.") && !KNOWLEDGE_QUESTION_PROMPT_EN.includes('"evidence"'));
check("zh-CN 模板为英文别名（三阶段 + base 均无中文）", [KNOWLEDGE_ANALYSIS_PROMPT_ZH, PERSPECTIVE_PLANNING_PROMPT_ZH, KNOWLEDGE_QUESTION_PROMPT_ZH, QUESTION_PROMPT_ZH].every((t) => t === QUESTION_PROMPT_EN || !/[\u4e00-\u9fff]/.test(t)) && !/[\u4e00-\u9fff]/.test(KNOWLEDGE_ANALYSIS_PROMPT_EN + PERSPECTIVE_PLANNING_PROMPT_EN + KNOWLEDGE_QUESTION_PROMPT_EN));
check("模板填充", fillTemplate("N={{number}} L={{textLength}}", { number: 3, textLength: 900 }) === "N=3 L=900");
check("JSON 提取（围栏）", Array.isArray(extractJson('思考...\n```json\n["q1","q2"]\n```')) && extractJson('```json\n["q1","q2"]\n```').length === 2);
check("JSON 提取（杂讯）", Array.isArray(extractJson('前缀 ["a"] 后缀')));
check("JSON 提取（截断修复）", Array.isArray(extractJson('["q1","q2')));
check("Q 检查/重合度/抽样提示词占位符", QCHECK_PROMPT.includes("{{questions}}") && OVERLAP_PROMPT.includes("{{threshold}}") && SAMPLE_COMPARE_PROMPT.includes("{{local}}") && SAMPLE_COMPARE_PROMPT.includes("{{reference}}"));
check("重合度提示词：角色/知识目标/代表选择规则保留", OVERLAP_PROMPT.includes("Within-Chunk Question Overlap Auditor") && OVERLAP_PROMPT.includes("Compare the Information Required to Answer") && OVERLAP_GLOBAL_PROMPT.includes("Cross-Chunk Question Overlap Auditor") && OVERLAP_GLOBAL_PROMPT.includes("Compare Knowledge Targets"));
check("QCHECK 轮次感知（turn=2 相对上下文评判）", QCHECK_PROMPT.includes("Turn awareness") && QCHECK_PROMPT.includes("follow-ups"));
const cp = require("../server/prompts");
check("复杂度提示词：Step 2/4/6/7/8/9 占位符与角色齐全", [
  [cp.INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN, ["{{text}}","{{inventory}}","relationship_role"]],
  [cp.PAIRWISE_RELATION_VALIDATION_PROMPT_EN, ["{{candidate_pairs}}","{{assessments}}","pairwise_question_worthy"]],
  [cp.MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN, ["{{candidate_groups}}","{{validated_edges}}","approved_targets"]],
  [cp.INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN, ["{{individual_plans}}","{{question_language}}","plan_id"]],
  [cp.PAIRWISE_QUESTION_GENERATION_PROMPT_EN, ["{{pairwise_plans}}","{{validated_relations}}","plan_id"]],
  [cp.MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN, ["{{integration_plans}}","{{validated_relations}}","plan_id"]],
].every(([t, marks]) => marks.every((m) => t.includes(m))));
check("FOLLOWUP 提示词：四类角度定义", FOLLOWUP_PROMPT.includes("- premise:") && FOLLOWUP_PROMPT.includes("- whatif:") && FOLLOWUP_PROMPT.includes("- deepen:") && FOLLOWUP_PROMPT.includes("- transfer:"));
check("遗留模板：视角块注入（selfcorrect/sampleCheck 参考问题用）", (() => {
  const p = buildQuestionPrompt({ tpl: QUESTION_PROMPT_EN, lang: "en", pair: { name: "relational", prompt: "only relations" }, content: "TEXT", want: 1 });
  return p.includes("Questioning Perspective (GA)") && p.includes("only relations") && p.indexOf("Questioning Perspective") < p.indexOf("## Text to Analyze");
})());
check("遗留模板：general 视角不注入指令", !buildQuestionPrompt({ tpl: QUESTION_PROMPT_EN, lang: "en", pair: { name: "general", prompt: "", fallback: true }, content: "T", want: 1 }).includes("Questioning Perspective (GA)"));
check("applyGaInstruction 空块原样返回", applyGaInstruction("tpl {{gaInstruction}}", "") === "tpl {{gaInstruction}}");
check("前提块 en 文案（仅供理解 + 片段本身可答）", (() => {
  const b = contextPreambleBlock("PREMISE-Y", "en");
  return b.includes("PREMISE-Y") && b.includes("understanding only") && b.includes("information each question asks for must still be found in the text fragment");
})());
check("parseGenItems：对象与纯字符串两形态", (() => {
  const items = parseGenItems([{ question: "What does Q1 describe?", evidence: "E1" }, "Q2 here is long enough"]);
  return items.length === 2 && items[0].provided === true && items[0].evidence === "E1" && items[1].provided === false;
})());

console.log("== 问题行溯源（含知识驱动元数据） ==");
const row = toQuestionRow({ question: "q1", perspective: "relational", gaPair: "relational", knowledgeTargets: ["K1", "K3"], track: "math", chunkIndex: 3, chunkName: "Doc > Sec B", chunkContent: "c" }, 0, "doc");
check("问题行含 id/perspective/gaPair 镜像/knowledgeTargets/manualReview", row.id === "doc-q1" && row.perspective === "relational" && row.gaPair === "relational" && Array.isArray(row.knowledgeTargets) && row.knowledgeTargets.join("+") === "K1+K3" && row.manualReview === null && row.track === "math");
let rowThrew = false;
try {
  toQuestionRow({ question: "q", chunkName: "s" }, 0, "doc");
} catch {
  rowThrew = true;
}
check("缺 chunkContent 的问题行拒绝落盘", rowThrew);
const rowEx = toQuestionRow({ question: "q", chunkIndex: 1, chunkName: "n", chunkContent: "c", excluded: true, excludedBy: "overlap", qOverlap: { overlap: 90, keep: false } }, 0, "doc");
check("问题行携带剔除标记与检查字段", rowEx.excluded === true && rowEx.excludedBy === "overlap" && "qOverlap" in rowEx && "sampleCheck" in rowEx);
check("旧产物兼容：无 perspective 字段时回退 gaPair", toQuestionRow({ question: "q", gaPair: "fact", chunkIndex: 1, chunkName: "n", chunkContent: "c" }, 0, "doc").perspective === "fact");

console.log("== 选链与统计 ==");
check("选链：数学轨问题成链", chainEligible({ track: "math", evidence: { quote: "plain sentence" } }) === true);
check("选链：非数学轨引用文献（span cite）成链", chainEligible({ track: "non-math", evidence: { quote: 'as shown in <span cite="ref-3">Smith 2020</span>' } }) === true);
check("选链：非数学轨无引用不成链", chainEligible({ track: "non-math", evidence: { quote: "plain narrative sentence" } }) === false);
const s1 = seededShuffle([1, 2, 3, 4, 5, 6, 7, 8], "seed");
const s2 = seededShuffle([1, 2, 3, 4, 5, 6, 7, 8], "seed");
check("seededShuffle 可复现且不丢元素", JSON.stringify(s1) === JSON.stringify(s2) && [...s1].sort((a, b) => a - b).join() === [1, 2, 3, 4, 5, 6, 7, 8].join());

const tsStats = buildStats({
  questions: [
    { gaPair: "descriptive", perspective: "descriptive", manualReview: "accepted", track: "non-math", excluded: false, qOverlap: { keep: true, overlap: 20 }, qOverlapGlobal: { keep: true, overlap: 10 }, sampleCheck: { score: 5, covered: true } },
    { gaPair: "descriptive", perspective: "descriptive", manualReview: "rejected", track: "non-math", excluded: true, excludedBy: "manual", qOverlap: { keep: false, overlap: 90 }, qOverlapGlobal: { keep: true, overlap: 20 } },
    { gaPair: "relational", perspective: "relational", manualReview: "edited", track: "math", excluded: false, qOverlap: null, qOverlapGlobal: { keep: false, overlap: 88 } },
    { gaPair: "integrative", perspective: "integrative", track: "non-math", excluded: false },
  ],
  gaPairNames: ["descriptive", "relational", "integrative"],
  sampleSummary: { model: "j", sampledChunks: 1, totalChunks: 2, questionsScored: 1, meanScore: 5, coverageRate: 100, perChunk: [{ chunkIndex: 1, localCount: 2, referenceCount: 2, meanScore: 5, coverageRate: 100 }] },
});
check("统计：总数/保留/剔除/剔除来源（含人工拒绝）", tsStats.generated === 4 && tsStats.kept === 3 && tsStats.excluded === 1 && tsStats.excludedByManual === 1 && tsStats.excludedByQCheck === 0);
check("统计：byGa 分视角计数", tsStats.byGa.descriptive.generated === 2 && tsStats.byGa.descriptive.kept === 1 && tsStats.byGa.descriptive.overlapFlagged === 1 && tsStats.byGa.relational.overlapGlobalFlagged === 1 && tsStats.byGa.integrative.kept === 1);
check("统计：人工审阅计数（accepted/rejected/edited/pending）", tsStats.manualReview.accepted === 1 && tsStats.manualReview.rejected === 1 && tsStats.manualReview.edited === 1 && tsStats.manualReview.pending === 1);
check("统计：块内/跨块重合度分开计数", tsStats.overlapChecked === 2 && tsStats.overlapFlagged === 1 && tsStats.overlapGlobalChecked === 3 && tsStats.overlapGlobalFlagged === 1);
check("统计：byTrack 双轨计数（知识定量地位推导）", tsStats.byTrack["non-math"].generated === 3 && tsStats.byTrack["math"].generated === 1);
check("统计：抽样均分", tsStats.byGa.descriptive.sampleAvg === 5);

console.log("== 审阅产物（review） ==");
const tChunks = [
  { index: 1, summary: "Doc > Sec A", charLen: 12, content: "AAA content" },
  { index: 2, summary: "Doc > Sec B", charLen: 5, content: "BBB" },
];
const tQuestions = [
  { question: "q1", perspective: "relational", gaPair: "relational", knowledgeTargets: ["K1"], manualReview: "accepted", chunkIndex: 2, chunkName: "Doc > Sec B", chunkContent: "BBB", qCheck: { score: 5, keep: true, reason: "" } },
  { question: "q2", gaPair: "", chunkIndex: null, chunkName: "Doc > Sec A", chunkContent: "AAA content", qCheck: null }, // 旧产物：无 chunkIndex，靠 content 匹配
];
const grouped = review.groupQuestionsByChunk(tChunks, tQuestions);
check("问题按块归组（index + content 兜底）", grouped.byChunk.get(1).length === 1 && grouped.byChunk.get(2).length === 1 && grouped.orphans.length === 0);
const rv = review.reviewMarkdown({ stem: "doc", inputPath: "/x-chunks.jsonl", chunks: tChunks, questions: tQuestions, gaPairs: ["relational", "general"] });
check("审阅文件含复杂度/视角标注、知识目标与人工审阅标记", rv.includes("[relational]") && rv.includes("targets: K1") && rv.includes("✅ accepted"));
check("审阅文件含块内容与 Q 检查", rv.includes("AAA content") && rv.includes("score 5") && rv.includes("Chunk 2"));
const rvEx = review.reviewMarkdown({
  stem: "doc",
  inputPath: "/x-chunks.jsonl",
  chunks: [{ index: 1, summary: "S", charLen: 1, content: "c" }],
  questions: [rowEx],
  gaPairs: ["descriptive"],
  stats: tsStats,
});
check("审阅文件剔除问题带 ❌ 与统计表（含 manual 剔除来源与审阅统计）", rvEx.includes("❌") && rvEx.includes("excluded (overlap)") && rvEx.includes("## Statistics") && rvEx.includes("Manual review"));
const statsMd = review.statsMarkdown(tsStats);
check("统计表 md：抽样表与视角表", statsMd.includes("Sample comparison (j)") && statsMd.includes("| descriptive | 2 | 1 | 1 | 1 | 5 |") && statsMd.includes("Chunk 1"));

console.log("== 扫描与产物路径（问题侧，含知识/规划文件） ==");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cq-test-"));
// 造一个上游 md-chunks 产物目录
fs.mkdirSync(path.join(tmp, "doc-chunks"), { recursive: true });
const UPSTREAM = [
  { index: 1, summary: "Doc > Sec A", charLen: 12, content: "AAA content", role: "intro", premise: "PREM-A", premiseRefs: [{ name: "式 (1)", chunkIndex: 1 }] },
  { index: 2, summary: "Doc > Sec B", charLen: 5, content: "BBB", role: "backmatter", skipGen: true, premise: null, premiseRefs: [] },
];
const chunksPath = path.join(tmp, "doc-chunks", "doc-chunks.jsonl");
fs.writeFileSync(chunksPath, UPSTREAM.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
fs.writeFileSync(path.join(tmp, "doc-chunks", "doc-refs.json"), JSON.stringify([{ id: "ref-1", num: 1, display: "D", entry: "E", year: "2020" }]), "utf8");
fs.writeFileSync(path.join(tmp, "doc-chunks", "doc-chunks-meta.json"), JSON.stringify({ tool: "md-chunks", docProfile: { docType: "research", docLabel: "", flow: "research", source: "test" }, logicTree: [{ kind: "root", text: "T" }], refCount: 1 }), "utf8");

// 成对扫描：目录同时有 -chunks.md 与 -chunks.jsonl 才入队；默认输出 = 所在文件夹
fs.writeFileSync(path.join(tmp, "doc-chunks", "doc-chunks.md"), "# chunks md\n", "utf8");
const entries = scanFiles([chunksPath]);
check("文件模式：默认输出为所在文件夹下 <stem>-q 子文件夹", entries.length === 1 && entries[0].status === "ready" && entries[0].outDir === path.join(tmp, "doc-chunks", "doc-q"));
const scanned = scanRoot(tmp);
check("次级扫描：成对产物入队且输出=<stem>-q 子文件夹", scanned.length === 1 && scanned[0].inputPath === chunksPath && scanned[0].outDir === path.join(tmp, "doc-chunks", "doc-q") && scanned[0].status === "ready");
// 不成对（缺 -chunks.md）不入队
fs.mkdirSync(path.join(tmp, "lonely"), { recursive: true });
fs.writeFileSync(path.join(tmp, "lonely", "lonely-chunks.jsonl"), "{}\n", "utf8");
check("次级扫描：缺 -chunks.md 的 jsonl 不入队", scanRoot(tmp).length === 1);
// 显式输出目录覆盖默认
const entriesExplicit = scanFiles([chunksPath], path.join(tmp, "explicit-out"));
check("文件模式：显式输出目录覆盖默认", entriesExplicit[0].outDir === path.join(tmp, "explicit-out"));
const p = outputPaths(entries[0].outDir, "doc");
check("产物路径后缀（q/qAll/knowledge/plan/refs/stats/review/meta）", p.q.endsWith("doc-q.jsonl") && p.qAll.endsWith("doc-q-all.jsonl") && p.knowledge.endsWith("doc-q-knowledge.jsonl") && p.plan.endsWith("doc-q-plan.jsonl") && p.refs.endsWith("doc-q-refs.json") && p.stats.endsWith("doc-q-stats.json") && p.review.endsWith("doc-q-review.md") && p.meta.endsWith("doc-q-meta.json"), p);
check("产物路径含审计报告（md + json）", p.audit.endsWith("doc-q-audit.md") && p.auditJson.endsWith("doc-q-audit.json"), p);
check("产物路径含自查修正/精简状态/复核报告", p.correction.endsWith("doc-q-self-check-correction.md") && p.status.endsWith("doc-q-status.md") && p.crossCheck.endsWith("doc-q-cross-chunk-check.md") && p.withinCheck.endsWith("doc-q-within-chunk-check.md"), p);
fs.mkdirSync(entries[0].outDir, { recursive: true });
fs.writeFileSync(p.q, "{}\n");
const entriesDone = scanFiles([chunksPath]);
check("已存在 -q.jsonl 视为 done", entriesDone[0].status === "done");

console.log("== 上游分块读取（loadChunksInput） ==");
const loaded = loadChunksInput(chunksPath, () => {});
check("stem 解析（-chunks.jsonl → stem）", loaded.stem === "doc");
check("行结构规范化（gas/premiseRefs 数组保底；gas 仅旧字段透传）", loaded.chunkRows.length === 2 && Array.isArray(loaded.chunkRows[0].gas) && loaded.chunkRows[0].premise === "PREM-A");
check("meta 恢复 docProfile 与 logicTree", loaded.profile.flow === "research" && Array.isArray(loaded.upstreamLogicTree) && loaded.upstreamLogicTree.length === 1);
let missingThrew = false;
try {
  loadChunksInput(path.join(tmp, "gone", "gone-chunks.jsonl"), () => {});
} catch {
  missingThrew = true;
}
check("缺分块文件时明确报错（需先运行 md-chunks）", missingThrew);

console.log("== 设置与供应商（配额迁移：字符→问题 → 字符→知识点） ==");
const s = sanitizeSettings({ language: "zh-CN", bogus: 1, taskConfig: { knowledgePointLength: "1500" } });
check("设置白名单合并（旧 questionGenerationLength 键被丢弃）", s.language === "zh-CN" && s.bogus === undefined && s.taskConfig.knowledgePointLength === 1500 && s.taskConfig.questionGenerationLength === undefined);
check("旧配额迁移：questionGenerationLength → knowledgePointLength", sanitizeSettings({ taskConfig: { questionGenerationLength: 3000 } }).taskConfig.knowledgePointLength === 3000);
check("旧配额迁移：显式新值优先，不被旧值覆盖", sanitizeSettings({ taskConfig: { questionGenerationLength: 3000, knowledgePointLength: 800 } }).taskConfig.knowledgePointLength === 800);
check("问题侧设置不含切分侧键", !("docFlowOverride" in s) && !("textSplitMinLength" in s.taskConfig));
check("appendToChunk 默认开", sanitizeSettings({}).taskConfig.derivationContext.appendToChunk === true);
check("重合度自查默认关闭（Stage 4 人工审阅优先）", DEFAULT_SETTINGS.pipeline.qOverlap.enabled === false);
check("跨块轮默认仍为开（仅在 qOverlap 开启时生效）", DEFAULT_SETTINGS.pipeline.qOverlap.global === true);
check("questionGen 不再含 merged 键（合并生成模式移除）", !("merged" in sanitizeSettings({ pipeline: { questionGen: { merged: true } } }).pipeline.questionGen));
check("默认三视角（全部启用，无分配方式）", DEFAULT_PERSPECTIVES.length === 3 && DEFAULT_PERSPECTIVES.every((p) => p.enabled === true && !("mode" in p)) && DEFAULT_PERSPECTIVES.map((x) => x.name).join("+") === "descriptive+relational+integrative");
check("perspectives 清洗：去空名/杂物（sanitizeGaPairs 为兼容别名）", (() => {
  const cleaned = sanitizePerspectives([{ name: " descriptive ", prompt: " p ", enabled: false }, { prompt: "noname" }, "junk", { name: "relational" }]);
  return cleaned.length === 2 && cleaned[0].name === "descriptive" && cleaned[0].enabled === false && cleaned[1].enabled === true && sanitizeGaPairs === sanitizePerspectives;
})());
check("旧 gaPairs 键被白名单丢弃（11 GA 架构移除）", !("gaPairs" in sanitizeSettings({ gaPairs: [{ name: "fact" }] })));
check("默认双模型（primary 本地 + judge DeepSeek）", DEFAULT_SETTINGS.models.primary.endpoint.includes("127.0.0.1:8080") && DEFAULT_SETTINGS.models.judge.provider === "deepseek");
check("默认阶段配置存在", DEFAULT_SETTINGS.pipeline.sampleCheck.sampleChunks === 5 && DEFAULT_SETTINGS.pipeline.questionCheck.threshold === 4 && DEFAULT_SETTINGS.pipeline.multiTurn.series === true);
check("MODEL_PROVIDERS 含常见供应商", ["deepseek", "openai", "siliconflow", "zhipu", "moonshot", "openrouter"].every((id) => MODEL_PROVIDERS.some((pr) => pr.id === id)));
check("设置白名单接受 provider", sanitizeSettings({ models: { judge: { provider: "siliconflow" } } }).models.judge.provider === "siliconflow");
check("遗留提示词默认仍在设置中（selfcorrect/sampleCheck 后台使用）", sanitizeSettings({}).prompts.en.includes("Scientific Question Generation Expert"));
check("用户自定义提示词不被迁移覆盖", sanitizeSettings({ prompts: { en: "CUSTOM PROMPT with an evidence mention" } }).prompts.en === "CUSTOM PROMPT with an evidence mention");

console.log("== token 消耗统计 ==");
const ts = newTokenStats();
recordUsage(ts, "知识提取(块1)", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
recordUsage(ts, "知识提取(块1)", { prompt_tokens: 50, completion_tokens: 10 });
recordUsage(ts, "Q检查", null); // 响应未返回 usage
check("token 统计：调用数/缺 usage 计数", ts.calls === 3 && ts.missingUsage === 1);
check("token 统计：累计求和", ts.promptTokens === 150 && ts.completionTokens === 30 && ts.totalTokens === 180);
check("token 统计：分阶段", ts.byStage["知识提取(块1)"].calls === 2 && ts.byStage["知识提取(块1)"].totalTokens === 180 && ts.byStage["Q检查"].missingUsage === 1);
check("token 分摊到问题：均分且尾差归最后一个", (() => {
  const qs = [{}, {}, {}];
  assignQuestionShares({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }, qs);
  return qs[0].tokens.totalTokens === 36 && qs[1].tokens.totalTokens === 36 && qs[2].tokens.totalTokens === 38 &&
    qs[0].tokens.promptTokens === 33 && qs[2].tokens.promptTokens === 34 && qs[2].tokens.completionTokens === 4;
})());
check("token 分摊：usage 缺失不标记", (() => { const qs = [{}]; assignQuestionShares(null, qs); return qs[0].tokens === undefined; })());

console.log("== 问题格式自查（规则式，零 LLM） ==");
check("格式自查：in the passage 命中", formatCheckQuestion("What is geochemistry defined as in the passage?").ok === false);
check("格式自查：the passage state 命中", formatCheckQuestion("What does the passage state about carbon uptake?").ok === false);
check("格式自查：Figure 2.1 命中", formatCheckQuestion("What is shown in Figure 2.1?").ok === false);
check("格式自查：as mentioned above 命中", formatCheckQuestion("As mentioned above, why does k increase with wind speed?").ok === false);
check("格式自查：中文 文中 命中", formatCheckQuestion("文中如何定义生物地球化学？").ok === false);
check("格式自查：the passage of time 不误伤", formatCheckQuestion("What controls the passage of carbon into the deep ocean?").ok === true);
check("格式自查：正常问题通过", formatCheckQuestion("Why does the solubility of CO2 increase as water cools?").ok === true);
check("格式自查：批量写入 q.formatCheck", (() => { const qs = [{ question: "What is X?" }, { question: "In the text, what is X?" }]; runFormatCheck(qs); return qs[0].formatCheck.ok === true && qs[1].formatCheck.ok === false && qs[1].formatCheck.hits.length > 0; })());
check("格式规则：the passage characterize / Synthesizing the passage 被拒，科学 passage 保留", (() => {
  const a = formatCheckQuestion("How does the passage characterize the overall structure of carbon processing pathways?");
  const b = formatCheckQuestion("Synthesizing the passage, how do ingestion and digestion determine organic matter fate?");
  const c = formatCheckQuestion("How does flow through the Drake Passage affect the ACC?");
  const d = formatCheckQuestion("How does the passage of water through sediments change chemistry?");
  return a.ok === false && b.ok === false && c.ok === true && d.ok === true;
})());
check("格式 LLM 提示词：核心原则=脱离来源文本独立成立", (() => {
  return FORMAT_CHECK_PROMPT.includes("strict question-independence auditor") && FORMAT_CHECK_PROMPT.includes("stand completely alone") && FORMAT_CHECK_PROMPT.includes("NEVER seen the source") &&
    FORMAT_CHECK_PROMPT.includes("Explicit Source References") && FORMAT_CHECK_PROMPT.includes("Implicit Source Dependence") && FORMAT_CHECK_PROMPT.includes("Equivalent expressions in other languages");
})());
check("书目引用约束：Stage 3 内嵌引用控制（Martin curve 例外）+ 遗留模板注入独立规则", (() => {
  return KNOWLEDGE_QUESTION_PROMPT_EN.includes("Literature Citation Control") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("Martin curve") && KNOWLEDGE_QUESTION_PROMPT_EN.includes("Remove unnecessary attribution") &&
    QUESTION_PROMPT_EN.includes("Scientific knowledge vs. bibliographic attribution") && QUESTION_PROMPT_EN.includes("Redfield ratio") && !QUESTION_PROMPT_EN.toLowerCase().includes("evidence") &&
    BIBLIOGRAPHIC_ATTRIBUTION_RULE_EN.includes("Monod kinetics") && BIBLIOGRAPHIC_ATTRIBUTION_RULE_ZH === BIBLIOGRAPHIC_ATTRIBUTION_RULE_EN;
})());

console.log("== 生成审计报告（三阶段提示词 / 知识清单 / 全部问题 / 判定链） ==");
const auditSettings = sanitizeSettings({
  language: "en",
  taskConfig: { knowledgePointLength: 4000 },
  models: { primary: { apiKey: "SECRET-KEY", modelName: "gen-model" }, judge: { apiKey: "SECRET-KEY-2", modelName: "judge-model" } },
});
const auditChunks = [{ index: 1, summary: "1 Intro", charLen: 100, role: "other", skipGen: false, premiseRefs: [] }];
const auditRows = [
  {
    id: "doc-q1", question: "What is the stated carbon flux?", gaPair: "descriptive", perspective: "descriptive", knowledgeTargets: ["K1"], manualReview: null, track: "non-math", turn: 1, followTo: null,
    chunkIndex: 1, chunkName: "1 Intro", evidence: { id: "e1", quote: "Verbatim evidence one.", auto: false },
    formatCheck: { ok: true, hits: [] }, formatLlm: { keep: true, issue: "", reason: "" },
    qOverlap: { overlap: 85, dupOf: 2, keep: false, reason: "same target" }, qOverlapGlobal: null,
    qCheck: { score: 4, keep: true, reason: "ok" }, sampleCheck: { score: 4, covered: true, reason: "covered" },
    excluded: true, excludedBy: "overlap",
  },
  {
    id: "doc-q2", question: "How does the flux depend on wind speed?", gaPair: "relational", perspective: "relational", knowledgeTargets: ["K2"], manualReview: "accepted", track: "non-math", turn: 1, followTo: null,
    chunkIndex: 1, chunkName: "1 Intro", evidence: { id: "e2", quote: "Verbatim evidence two.", auto: true },
    formatCheck: { ok: true, hits: [] }, formatLlm: { keep: true, issue: "", reason: "" },
    qOverlap: { overlap: 10, dupOf: null, keep: true, reason: "unique" }, qOverlapGlobal: { overlap: 20, dupOfChunk: null, keep: true, reason: "unique" },
    qCheck: { score: 5, keep: true, reason: "ok" }, sampleCheck: { score: 4, covered: true, reason: "covered" },
    excluded: false, excludedBy: null,
  },
];
const auditKnowledgeRows = [
  {
    chunkIndex: 1, chunkName: "1 Intro", quota: 1,
    overview: { mainPurpose: "Describe carbon flux.", scope: "air-sea exchange", mainTopics: ["flux"] },
    points: [
      { id: "K1", proposition: "The carbon flux is 5 mol/m2/yr.", knowledgeType: "fact", scientificSignificance: "high", generalizability: "study_specific", quantitativeStatus: "quantitative", independentValue: true },
      { id: "K2", proposition: "Flux depends on wind speed.", knowledgeType: "relationship", scientificSignificance: "high", generalizability: "general", quantitativeStatus: "qualitative", independentValue: true },
    ],
    relations: [{ source: "K2", target: "K1", relationship: "wind speed controls the flux magnitude" }],
    planItems: [
      { knowledgeTargets: ["K1"], candidatePerspectives: [{ perspective: "descriptive", value: "high", reason: "quantitative fact" }], recommendedPerspectives: ["descriptive"] },
      { knowledgeTargets: ["K2"], candidatePerspectives: [{ perspective: "relational", value: "high", reason: "mechanism" }], recommendedPerspectives: ["relational"] },
    ],
    excludedTargets: [],
  },
];
const auditData = audit.buildAuditData({
  stem: "doc", inputPath: "/tmp/doc-chunks.jsonl", outDir: "/tmp/doc-q", createdAt: "2026-01-01T00:00:00.000Z", durationSec: 12,
  lang: "en", flow: "knowledge-driven", settings: auditSettings, chunks: auditChunks, rows: auditRows,
  stats: { byGa: { descriptive: { generated: 1, kept: 0, excluded: 1, overlapFlagged: 1, sampleAvg: 4 }, relational: { generated: 1, kept: 1, excluded: 0, overlapFlagged: 0, sampleAvg: 4 } }, manualReview: { accepted: 1, rejected: 0, edited: 0, pending: 1 } },
  tokens: { calls: 2, promptTokens: 100, completionTokens: 20, totalTokens: 120, missingUsage: 0, byStage: { "知识提取(块1)": { calls: 1, promptTokens: 50, completionTokens: 10, totalTokens: 60 } }, byChunk: { 1: { calls: 2, promptTokens: 100, completionTokens: 20, totalTokens: 120 } } },
  promptAudit: {
    stages: { knowledgeAnalysis: "KA {{number}} {{text}}", perspectivePlanning: "PP {{inventory}}", knowledgeGeneration: "KG {{planBlock}}" },
    instances: [{ chunkIndex: 1, stage: "知识提取", chars: 100, quota: 1, premiseChars: 0, md5: "abc123" }],
    samples: [{ key: "知识提取", chunkIndex: 1, prompt: "FULL INSTANTIATED PROMPT" }],
  },
  knowledgeRows: auditKnowledgeRows,
});
const auditMd = audit.auditMarkdown(auditData);
check("审计报告：十步提示词快照 + 重合度模板/实例", auditMd.includes("Step 1 — Knowledge analysis template") && auditMd.includes("Step 2 — Individual value assessment template") && auditMd.includes("Step 4 — Pairwise relationship validation template") && auditMd.includes("Step 7 — Individual question generation template") && auditMd.includes("Within-chunk template") && auditMd.includes("FULL INSTANTIATED PROMPT"));
check("审计报告：知识清单与视角规划（逐块表 + 推荐视角）", auditMd.includes("Knowledge inventory & perspective plan") && auditMd.includes("K1") && auditMd.includes("wind speed controls the flux magnitude") && auditMd.includes("descriptive(high)") && auditMd.includes("Knowledge points extracted: 2"));
check("审计报告：全部问题、证据、判定链与人工审阅闸门", auditMd.includes("What is the stated carbon flux?") && auditMd.includes("Verbatim evidence one.") && auditMd.includes("Decision chain") && auditMd.includes("人工审阅（Stage 4）") && auditMd.includes("targets: K2") && auditMd.includes("review: accepted"));
check("审计报告：重合度/最终结果可追溯", /overlap 85%/.test(auditMd) && auditMd.includes("剔除（块内重合度）") && auditMd.includes("✔ KEPT") && auditMd.includes("❌ EXCLUDED"));
check("审计报告：JSON 结构化且不泄露 API Key", auditData.questions.length === 2 && Array.isArray(auditData.questions[0].decision) && auditData.questions[0].final.verdict === "excluded" && auditData.questions[0].perspective === "descriptive" && !JSON.stringify(auditData).includes("SECRET-KEY"));

console.log("== 精简问题状态（含人工拒绝） ==");
const statusRows = buildStatusRows([
  { id: "d-q1", question: "Q1?", chunkIndex: 1, excluded: true, excludedBy: "overlap", qOverlap: { overlap: 90, dupOf: 2, keep: false, reason: "same target" } },
  { id: "d-q2", question: "Q2?", chunkIndex: 1, excluded: false, excludedBy: null },
  { id: "d-q3", question: "Q3?", chunkIndex: 2, excluded: true, excludedBy: "manual" },
]);
check("精简状态：只含 q/chunk/保留/剔除/重合对象，不含其他元数据", statusRows.length === 3 && Object.keys(statusRows[0]).sort().join(",") === "chunk,excludedBy,id,keep,overlapWith,question,reason" && !("chunkContent" in statusRows[0]) && !("gaPair" in statusRows[0]));
check("精简状态：重合剔除标记对应的 question 和 chunk", statusRows[0].keep === false && statusRows[0].excludedBy === "overlap" && statusRows[0].overlapWith && statusRows[0].overlapWith.id === "d-q2");
check("精简状态：人工拒绝进入剔除来源", statusRows[2].excludedBy === "manual" && statusRows[2].reason.includes("人工审阅拒绝"));
const statusMd = statusMarkdown([
  { id: "d-q1", question: "Q1?", chunkIndex: 1, excluded: true, excludedBy: "manual" },
  { id: "d-q2", question: "Q2?", chunkIndex: 1, excluded: false, excludedBy: null },
]);
check("精简状态 Markdown：人工审阅来源可见", statusMd.includes("| d-q1 | 1 | Q1? | 舍弃 | 人工审阅 |") && statusMd.includes("| d-q2 | 1 | Q2? | 保留 | — |"));

console.log("== Stage 4 人工审阅操作（reviewops：接受/拒绝/编辑/完成审阅） ==");
{
  const revTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cq-review-"));
  const revOutDir = path.join(revTmp, "doc-q");
  fs.mkdirSync(revOutDir, { recursive: true });
  const revRows = [
    { id: "doc-q1", question: "What is X?", gaPair: "descriptive", perspective: "descriptive", knowledgeTargets: ["K1"], manualReview: null, track: "non-math", turn: 1, followTo: null, followKind: null, series: null, seriesTurn: null, chunkIndex: 1, chunkName: "1 Intro", chunkContent: "AAA", evidence: null, qCheck: null, qOverlap: null, qOverlapGlobal: null, formatCheck: null, formatLlm: null, sampleCheck: null, tokens: null, excluded: false, excludedBy: null },
    { id: "doc-q2", question: "In the passage, what is Y?", gaPair: "relational", perspective: "relational", knowledgeTargets: ["K2"], manualReview: null, track: "non-math", turn: 1, followTo: null, followKind: null, series: null, seriesTurn: null, chunkIndex: 1, chunkName: "1 Intro", chunkContent: "AAA", evidence: null, qCheck: null, qOverlap: null, qOverlapGlobal: null, formatCheck: { ok: false, hits: ["in the passage"] }, formatLlm: null, sampleCheck: null, tokens: null, excluded: true, excludedBy: "format" },
  ];
  fs.writeFileSync(paths2(revOutDir, "doc-q-all.jsonl"), revRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  fs.writeFileSync(paths2(revOutDir, "doc-q-meta.json"), JSON.stringify({ tool: "chunks-q", createdAt: new Date().toISOString(), workflow: { status: "awaiting_manual_review", stages: {}, overlapAudit: null } }), "utf8");

  function paths2(dir, name) {
    return path.join(dir, name);
  }

  // accept：接受被自动剔除的问题（覆盖 excluded）
  const r1 = reviewops.applyManualReview({ inputPath: chunksPath, outDir: revOutDir, id: "doc-q2", action: "accept" });
  const all1 = JSON.parse(fs.readFileSync(paths2(revOutDir, "doc-q-all.jsonl"), "utf8").split("\n").filter(Boolean).pop());
  check("审阅接受：manualReview=accepted 且覆盖自动剔除（excluded=false）", r1.ok && r1.manualReview === "accepted" && r1.excluded === false && all1.id === "doc-q2" && all1.excluded === false && all1.manualReview === "accepted");
  // 重新加载（上面只读了最后一行做断言，写回逻辑按 rows 全量写）
  // reject：人工拒绝
  const r2 = reviewops.applyManualReview({ inputPath: chunksPath, outDir: revOutDir, id: "doc-q1", action: "reject" });
  check("审阅拒绝：excluded=true 且 excludedBy=manual", r2.ok && r2.excluded === true && r2.excludedBy === "manual");
  // edit：编辑问题文本并接受
  const r3 = reviewops.applyManualReview({ inputPath: chunksPath, outDir: revOutDir, id: "doc-q2", action: "edit", question: "What is the revised value of Y at standard pressure?" });
  check("审阅编辑：问题文本更新 + manualReview=edited", r3.ok && r3.question === "What is the revised value of Y at standard pressure?" && r3.manualReview === "edited");
  // 统计与状态文件同步
  const stats1 = JSON.parse(fs.readFileSync(paths2(revOutDir, "doc-q-stats.json"), "utf8")).stats;
  check("审阅后统计同步：manualReview 计数与 q.jsonl 只含保留问题", stats1.manualReview.accepted === 0 && stats1.manualReview.rejected === 1 && stats1.manualReview.edited === 1 && fs.existsSync(paths2(revOutDir, "doc-q.jsonl")) && fs.existsSync(paths2(revOutDir, "doc-q-status.md")) && fs.existsSync(paths2(revOutDir, "doc-q-review.md")));
  // 工作流状态推进
  const wf1 = reviewops.workflowStatus(outputPaths(revOutDir, "doc"));
  check("审阅后工作流状态仍在 awaiting_manual_review（含审阅计数）", wf1.status === "awaiting_manual_review" && wf1.stages.manual_review.accepted === 0 && wf1.stages.manual_review.rejected === 1 && wf1.stages.manual_review.edited === 1);
  const fin = reviewops.finalizeWorkflow({ inputPath: chunksPath, outDir: revOutDir });
  const wf2 = reviewops.workflowStatus(outputPaths(revOutDir, "doc"));
  check("完成审阅：工作流 → finalized（手动审阅是合法终点）", fin.ok && fin.workflow.status === "finalized" && wf2.status === "finalized" && wf2.stages.manual_review.status === "completed");
  // 错误处理
  let unknownId = false;
  try { reviewops.applyManualReview({ inputPath: chunksPath, outDir: revOutDir, id: "nope", action: "accept" }); } catch { unknownId = true; }
  let badAction = false;
  try { reviewops.applyManualReview({ inputPath: chunksPath, outDir: revOutDir, id: "doc-q1", action: "frobnicate" }); } catch { badAction = true; }
  check("审阅操作错误处理：未知问题/未知操作明确报错", unknownId && badAction);
  fs.rmSync(revTmp, { recursive: true, force: true });
}

console.log("== 自查修正（格式拒绝分组 / 报告；遗留模板重跑） ==");
const corrRows = [
  { id: "d-q1", question: "In the passage, what is X?", chunkIndex: 1, gaPair: "descriptive", turn: 1, excluded: true, excludedBy: "format", formatCheck: { ok: false, hits: ["in the passage"] }, formatLlm: null },
  { id: "d-q2", question: "What is given for Y?", chunkIndex: 1, gaPair: "descriptive", turn: 1, excluded: true, excludedBy: "formatLlm", formatCheck: { ok: true, hits: [] }, formatLlm: { keep: false, issue: "dangling source verb", reason: "given where?" } },
  { id: "d-q3", question: "Why does Z happen?", chunkIndex: 1, gaPair: "descriptive", turn: 2, excluded: false, excludedBy: null, formatCheck: { ok: true, hits: [] }, formatLlm: { keep: true } },
  { id: "d-q4", question: "What is the capital of France?", chunkIndex: 2, gaPair: "relational", turn: 1, excluded: true, excludedBy: "qCheck", formatCheck: { ok: true, hits: [] }, formatLlm: { keep: true }, qCheck: { score: 1, keep: false, reason: "off-topic" } },
];
const corrBlocks = collectCorrectionBlocks(corrRows);
check("自查修正：只收集 format/formatLlm 拒绝，按 chunk+视角分组", corrBlocks.length === 1 && corrBlocks[0].chunkIndex === 1 && corrBlocks[0].gaPair === "descriptive" && corrBlocks[0].rejected === 2 && corrBlocks[0].reasons.format === 1 && corrBlocks[0].reasons.formatLlm === 1 && corrBlocks[0].total === 3 && corrBlocks[0].firstRound === 2);
check("自查修正：Q 检查等其他拒绝不进入修正范围", !corrBlocks.some((b) => b.gaPair === "relational"));
const corrBefore = summarizeRows(corrRows);
const corrMd = correctionMarkdown({
  stem: "doc", createdAt: "2026-01-01T00:00:00.000Z", enabled: true,
  generationModel: "gen", judgeModel: "judge", generationPromptMd5: "abc", formatPromptMd5: "def", formatPrompt: "FORMAT {{questions}}",
  before: corrBefore,
  precheck: { ruleRejected: 1, llmChecked: 0, llmFlagged: 0, llmError: "judge 模型未配置接口（仅规则式）" },
  after: { generated: 3, kept: 2, excluded: 1, byExcluded: { formatLlm: 1 }, selfCheckRejected: 1 },
  blocks: [{ chunkIndex: 1, gaPair: "descriptive", total: 3, firstRound: 2, rejected: 2, reasons: { format: 1, formatLlm: 1 }, oldTotal: 3, want: 2, newTotal: 2, newKept: 1, newExcluded: 1, status: "replaced", tokens: { calls: 2, totalTokens: 120 }, error: "", note: "", newFailures: [{ question: "What is given?", excludedBy: "formatLlm", reason: "dangling" }] }],
});
check("自查修正报告：预检/统计/块表/重跑结果/未通过项/提示词齐全", corrMd.includes("本次预检") && corrMd.includes("judge 模型未配置接口") && corrMd.includes("自查修正报告") && corrMd.includes("修正前") && corrMd.includes("被自查拒绝的 chunk + GA") && corrMd.includes("整块重跑与复核结果") && corrMd.includes("重跑后仍然未通过自查的问题") && corrMd.includes("FORMAT {{questions}}") && corrMd.includes("What is given?"));
check("自查修正设置：自动修正默认关闭，可显式开启", sanitizeSettings({}).pipeline.selfCorrect.enabled === false && sanitizeSettings({ pipeline: { selfCorrect: { enabled: true } } }).pipeline.selfCorrect.enabled === true);
check("独立自查纠错模块可加载并导出入口", typeof selfcorrect.runStandaloneCorrection === "function" && typeof selfcorrect.runSelfCorrectionOnRows === "function");
check("独立重合度复核模块可加载并导出入口", typeof overlapcheck.runCrossChunkCheck === "function" && typeof overlapcheck.runWithinChunkCheck === "function" && typeof overlapcheck.runCrossChunkAudit === "function" && typeof overlapcheck.runWithinChunkAudit === "function");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
