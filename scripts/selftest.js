"use strict";

/**
 * chunks-q-factual 自测（不联网）：下游问题生成管线——上游输入适配、nodeId 全局规则、
 * 评估消费、引用校验、上下文包构建（截断/溢出）、生成归一化、格式自查、
 * 审阅/审计产物、人工审阅操作、设置白名单。运行: npm test
 */

const fs = require("fs");
const path = require("path");
const os = require("os");

const { loadInputSet, sanitizeDocumentId } = require("../server/input/input-adapter");
const { resolveGroupMembers, buildGroupContextPacket, buildIndividualContextPacket } = require("../server/input/source-resolver");
const { validateInputSet } = require("../server/input/input-validator");
const {
  INDIVIDUAL_ASSESSMENT_PROMPT_EN, INDIVIDUAL_GENERATION_PROMPT_EN, INDIVIDUAL_BASIC_GENERATION_PROMPT_EN,
  WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN, CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  QCHECK_PROMPT, OVERLAP_PROMPT, OVERLAP_GLOBAL_PROMPT, FORMAT_CHECK_PROMPT, SAMPLE_COMPARE_PROMPT, FOLLOWUP_PROMPT,
  extractJson, fillTemplate,
} = require("../server/prompts");
const ga = require("../server/ga");
const { buildBasicQuestionPlans, conceptSlotsOf } = require("../server/basic-plans");
const knowledge = require("../server/generation");
const { normalizeGenerated, knowledgeQuotaFor_removed } = {};
const {
  toQuestionRow, buildStats, runFormatCheck, formatCheckQuestion,
  buildChunkContent, loadQuestionRows, seededShuffle, PIPELINE_VERSION, questionsOnlyMarkdown,
} = require("../server/pipeline");
const { sanitizeSettings, DEFAULT_SETTINGS, MODEL_PROVIDERS } = require("../server/state");
const { chatUrls, normalizeEndpoint, newTokenStats, recordUsage, modelsUrls, parseModelList } = require("../server/llm");
const review = require("../server/review");
const audit = require("../server/audit");
const { collectCorrectionBlocks, summarizeRows } = require("../server/correction");
const { buildStatusRows, statusMarkdown } = require("../server/statusfile");
const reviewops = require("../server/reviewops");
const { listPromptLibrary } = require("../server/promptlibrary");
const { outputPaths, scanFiles, scanRoot } = require("../server/scanner");
const { GENERATION_TYPE_ALIASES, LEGACY_GA_MAPPING, trackForKnowledgeTargets } = ga;

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  ✔ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? "\n    " + String(extra).slice(0, 300) : "")); }
}

// ---------------------------------------------------------------------------
// 测试夹具（内存）：模拟上游输出（内部测试契约）
// ---------------------------------------------------------------------------
function writeJsonl(dir, name, rows) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return file;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cq-selftest-"));
fs.mkdirSync(path.join(tmp, "docA"), { recursive: true });

const chunksA = [
  { index: 1, summary: "DocA > Ch 1", charLen: 100, content: "Ocean acidification reduces carbonate ion availability. Calcifiers such as corals build skeletons from calcium carbonate.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
  { index: 2, summary: "DocA > Ch 2", charLen: 80, content: "The Redfield ratio describes the consistent molar ratio of C:N:P in marine phytoplankton at 106:16:1.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
  { index: 3, summary: "DocA > Ch 3", charLen: 40, content: "A monitoring buoy recorded 12.5 units on 3 June 2019.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
];
const docIdA = "DocA-processed";
writeJsonl(path.join(tmp, "docA"), "DocA-processed-chunks.jsonl", chunksA);
const knowledgeA = chunksA.map((c, i) => ({
  schemaVersion: 1,
  documentId: docIdA,
  chunkIndex: c.index,
  chunkId: `chunk-${String(c.index).padStart(3, "0")}`,
  knowledge: [
    { id: "K1", proposition: "Ocean acidification lowers carbonate ion concentration, impairing calcifier skeleton growth.", knowledgeType: "mechanism", scientificSignificance: "high", generalizability: "general", quantitativeStatus: "qualitative", independentValue: true, sourceEvidence: ["Ocean acidification reduces carbonate ion availability."], keyEntities: ["carbonate"], keyVariables: [], keyProcesses: ["calcification"], individualAssessment: { disposition: "eligible", reason: "clear mechanism" } },
    { id: "K2", proposition: "The Redfield ratio is the molar C:N:P ratio of marine phytoplankton at 106:16:1.", knowledgeType: "quantitative_relationship", scientificSignificance: "high", generalizability: "typical_empirical", quantitativeStatus: "quantitative", independentValue: true, sourceEvidence: [], keyEntities: ["Redfield ratio"], keyVariables: ["C", "N", "P"], keyProcesses: [], individualAssessment: { disposition: "eligible", reason: "quantitative core" } },
    { id: "K3", proposition: "A buoy recorded 12.5 units.", knowledgeType: "fact", scientificSignificance: "low", generalizability: "incidental", quantitativeStatus: "parameter_specific", independentValue: false, sourceEvidence: [], keyEntities: [], keyVariables: [], keyProcesses: [], individualAssessment: { disposition: "exclude", reason: "incidental reading" } },
  ],
  relations: [{ source: "K1", target: "K2", relationship: "carbonate chemistry constrains phytoplankton stoichiometry", relationType: "conditional", direction: "A_TO_B", evidence: [] }],
}));
writeJsonl(path.join(tmp, "docA"), "DocA-processed-knowledge.jsonl", knowledgeA);
const groupsA = [
  { groupId: "G-ok", scope: "within_document", documentIds: [docIdA], nodeIds: [`${docIdA}::chunk-001::K1`, `${docIdA}::chunk-002::K2`], relationIds: [], groupTitle: "Carbonate chemistry and plankton stoichiometry", integratedExplanation: "Carbonate availability constrains the nutrient stoichiometry expressed by the Redfield ratio.", centralMechanism: "carbonate chemistry coupling", nodeRoles: [{ nodeId: `${docIdA}::chunk-001::K1`, role: "driver" }], evidence: [], decision: "accepted" },
  { groupId: "G-bad", scope: "within_document", nodeIds: [`${docIdA}::chunk-001::KX`], decision: "accepted" },
  { groupId: "G-rej", scope: "within_document", nodeIds: [`${docIdA}::chunk-001::K1`, `${docIdA}::chunk-002::K2`], decision: "rejected" },
  { groupId: "G-hypo", scope: "within_document", nodeIds: [`${docIdA}::chunk-001::K1`, `${docIdA}::chunk-002::K2`], decision: "hypothesis" },
];
writeJsonl(path.join(tmp, "docA"), "groups.jsonl", groupsA);

const inputSet = loadInputSet({
  mode: "single",
  documents: [{ chunksPath: path.join(tmp, "docA", "DocA-processed-chunks.jsonl"), knowledgePath: path.join(tmp, "docA", "DocA-processed-knowledge.jsonl") }],
  groupsPath: path.join(tmp, "docA", "groups.jsonl"),
});

console.log("== 输入适配 ==");
check("documentId 保留上游拼写（含空格）", typeof sanitizeDocumentId("Marine Carbon-processed") === "string" && sanitizeDocumentId("Marine Carbon-processed") === "Marine Carbon-processed");
check("知识点全部解析且 nodeId 为全局 ID（docId::chunkId::rawId）", inputSet.nodes.size === 9 && [...inputSet.nodes.keys()].every((k) => k.startsWith(docIdA + "::chunk-")));
check("上游 individualAssessment 直接消费（eligible/exclude 映射）", (() => {
  const d = [...inputSet.nodes.values()].map((n) => n.individualAssessment && n.individualAssessment.disposition);
  return d.filter((x) => x === "eligible").length === 6 && d.filter((x) => x === "exclude").length === 3;
})());
check("chunk 归属：每知识点可定位源 chunk（含 chunk-001 补零对齐）", (() => {
  for (const [, n] of inputSet.nodes) {
    const ok = inputSet.indexes.chunkByKey.get(`${n.documentId}::${n.chunkId}`) || inputSet.indexes.chunkByIndexKey.get(`${n.documentId}::idx:${n.chunkIndex}`);
    if (!ok) return false;
  }
  return true;
})());
check("群解析：accepted 解析成功；引用不存在 node 的群标记 invalid", (() => {
  const v = inputSet.validation;
  return v.counts.groupsInput === 4 && v.counts.groupsInvalid === 1 && v.invalidGroups[0].groupId === "G-bad" && v.invalidGroups[0].problems.some((p) => p.code === "missing_nodes");
})());
check("rejected 群进入告警（生成阶段跳过）", inputSet.validation.groupChecks.some((g) => g.groupId === "G-rej" && g.problems.some((p) => p.code === "rejected_upstream")));
check("原始行保留（raw 不丢弃未知字段）", (() => {
  const n = [...inputSet.nodes.values()][0];
  return n.raw && typeof n.raw === "object" && Object.keys(n.raw).length >= 8;
})());

console.log("== 上下文包构建 ==");
const okGroup = inputSet.groups.find((g) => g.groupId === "G-ok");
const members = resolveGroupMembers(okGroup, inputSet.indexes);
check("群成员跨 chunk 解析（2 成员来自不同 chunk）", members.members.length === 2 && new Set(members.members.map((m) => m.chunkId)).size === 2);
const packet = buildGroupContextPacket({ plan: { planId: "wg::G-ok" }, group: okGroup, members: members.members, indexes: inputSet.indexes, options: { perChunkMaxChars: 50, maxContextChars: 4000, includePremise: true } });
check("上下文按教材分节且内容透明截断", packet.status === "ready" && packet.contextText.includes("Source Document A:") && packet.chunksUsed.every((c) => c.content.length <= 50) && packet.truncatedAny === true);
check("上下文包含群元数据（integratedExplanation/mechanism）", packet.contextText.includes("Carbonate availability constrains") && packet.contextText.includes("carbonate chemistry coupling"));
check("HYPOTHESIS 群在上下文打标", (() => {
  const hypo = inputSet.groups.find((g) => g.groupId === "G-hypo");
  const m = resolveGroupMembers(hypo, inputSet.indexes);
  const p = buildGroupContextPacket({ plan: { planId: "x" }, group: hypo, members: m.members, indexes: inputSet.indexes, options: {} });
  return p.status === "ready" && p.contextText.includes("HYPOTHESIS");
})());
check("chunk 数超上限 → context_overflow（不丢成员）", (() => {
  const m = resolveGroupMembers(okGroup, inputSet.indexes);
  const p = buildGroupContextPacket({ plan: { planId: "x" }, group: okGroup, members: m.members, indexes: inputSet.indexes, options: { maxChunksPerGroup: 1, maxContextChars: 100000, perChunkMaxChars: 50 } });
  return p.status === "context_overflow";
})());
check("知识点找不到源 chunk → incomplete（chunkId/chunkIndex 均未命中）", (() => {
  const orphan = JSON.parse(JSON.stringify([...inputSet.nodes.values()][0]));
  orphan.chunkId = "chunk-999";
  orphan.chunkIndex = 999;
  const idx = { ...inputSet.indexes, chunkByKey: new Map([...inputSet.indexes.chunkByKey]), chunkByIndexKey: new Map([...(inputSet.indexes.chunkByIndexKey || [])]) };
  idx.chunkByKey.delete(`${orphan.documentId}::${orphan.chunkId}`);
  idx.chunkByIndexKey.delete(`${orphan.documentId}::idx:${orphan.chunkIndex}`);
  const p = buildIndividualContextPacket({ plan: { planId: "x" }, node: orphan, indexes: idx, options: {} });
  return p.status === "incomplete";
})());

console.log("== 提示词（生成/评估 + 检查类，单一事实源） ==");
check("四类生成/评估提示词存在且占位符正确", (() => {
  const A = INDIVIDUAL_ASSESSMENT_PROMPT_EN, I = INDIVIDUAL_GENERATION_PROMPT_EN, W = WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN, C = CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN;
  return A.includes("{{contextText}}") && A.includes("{{inventory}}") && ["eligible", "conditional", "exclude"].every((x) => A.includes(`"${x}"`)) &&
    I.includes("{{plans}}") && I.includes("{{contextText}}") && I.includes("{{question_language}}") &&
    W.includes("{{plans}}") && W.includes("HYPOTHESIS") &&
    C.includes("genuinely requires integrating knowledge from multiple distinct textbooks") && C.includes("HYPOTHESIS") && C.includes("NOT be answerable by restating one textbook");
})());
check("提示词库覆盖全部运行时提示词（11 项，无知识发现类）", (() => {
  const lib = listPromptLibrary(DEFAULT_SETTINGS);
  const keys = lib.prompts.map((p) => p.key);
  return ["individual-assessment", "individual-generation", "individual-basic-generation", "within-group-generation", "cross-group-generation", "followup", "overlap", "overlap-global", "format", "qcheck", "sample"].every((k) => keys.includes(k)) &&
    !keys.some((k) => /knowledge-analysis|pairwise|multi-group/.test(k));
})());
console.log("== 基础问（Basic batch）：计划构建 / 提示词 / level 标签 / 分节 ==");
check("基础问提示词：占位符齐全且含 batch 定位与禁导航/禁答案泄漏约束", INDIVIDUAL_BASIC_GENERATION_PROMPT_EN.includes("{{plans}}") && INDIVIDUAL_BASIC_GENERATION_PROMPT_EN.includes("{{inventory}}") && INDIVIDUAL_BASIC_GENERATION_PROMPT_EN.includes("{{contextText}}") && INDIVIDUAL_BASIC_GENERATION_PROMPT_EN.includes("{{question_language}}") && INDIVIDUAL_BASIC_GENERATION_PROMPT_EN.includes("BASIC foundational question") && INDIVIDUAL_BASIC_GENERATION_PROMPT_EN.includes("according to the passage") && INDIVIDUAL_BASIC_GENERATION_PROMPT_EN.includes("Do not reveal") && INDIVIDUAL_BASIC_GENERATION_PROMPT_EN.includes("never invent concepts"));
check("概念槽：非泛指锚点 ≥60% 词命中才成槽；泛指词只兜底；不足阈值排除", (() => {
  const n = { proposition: "The Boussinesq approximation treats density as constant except where it multiplies gravity, making oceanic flow effectively incompressible.", keyEntities: ["ocean", "Boussinesq approximation"], keyProcesses: ["incompressibility approximation", "gravity adjustment"] };
  const { slots, genericFallback } = conceptSlotsOf(n);
  return JSON.stringify(slots) === JSON.stringify(["Boussinesq approximation"]) && genericFallback.includes("ocean") && !slots.includes("ocean") && !slots.includes("incompressibility approximation");
})());
check("数量判定：clamp(槽数,1,3)；零槽兜底命题核心主张", (() => {
  const many = { proposition: "a b c d e f g h", keyEntities: ["a", "b", "c", "d", "e"], keyProcesses: [] };
  const none = { proposition: "The ocean is vast.", keyEntities: [], keyProcesses: [] };
  return buildBasicQuestionPlans(many).length === 3 && buildBasicQuestionPlans(none).length === 1 && buildBasicQuestionPlans(none)[0].concept === "the core claim of this knowledge point";
})());
check("questionsOnlyMarkdown：基础问独立小节（B 前缀），无基础问保持扁平清单", (() => {
  const mixed = [
    { question: "What is X?", questionLevel: "basic" },
    { question: "How does X regulate Y?", questionLevel: "advanced" },
  ];
  const md = questionsOnlyMarkdown("run-x", mixed);
  const flat = questionsOnlyMarkdown("run-x", [{ question: "How does X regulate Y?", questionLevel: "advanced" }]);
  return md.includes("## Basic（基础问 · 1）") && md.includes("B1. What is X?") && md.includes("## Advanced（进阶问 · 1）") && flat.startsWith("# Questions: run-x") && !flat.includes("## Basic");
})());
check("Q 检查（二元质量判定）占位符与四维标准", QCHECK_PROMPT.includes("{{questions}}") && QCHECK_PROMPT.includes("strict binary decision") && ["Scientific Value", "Semantic Self-containedness", "Answerability", "Non-duplication"].every((x) => QCHECK_PROMPT.includes(x)) && !/score 1-5/i.test(QCHECK_PROMPT));

console.log("== 兼容层 ==");
check("generationType 兼容别名（gaPair/perspective）与旧映射", GENERATION_TYPE_ALIASES.individual === "descriptive" && GENERATION_TYPE_ALIASES.cross_document_group === "integrative" && LEGACY_GA_MAPPING.fact === "descriptive");
check("track 推导（quantitative/formula_based → math）", trackForKnowledgeTargets(new Map([["K1", { quantitativeStatus: "formula_based" }]]), ["K1"]) === "math" && trackForKnowledgeTargets(new Map([["K1", { quantitativeStatus: "qualitative" }]]), ["K1"]) === "non-math");

console.log("== 问题行与统计 ==");
const row = toQuestionRow({
  question: "How does carbonate chemistry constrain plankton stoichiometry?",
  generationType: "within_document_group",
  scope: "within_document",
  groupId: "G-ok",
  groupTitle: "T",
  planId: "wg::G-ok",
  knowledgeTargets: members.members.map((m) => m.nodeId),
  documentIds: [docIdA],
  track: "non-math",
  chunkContent: "MERGED",
  packet,
  evidence: null,
  tokens: null,
}, 0, "DocA-processed-within-group");
check("问题行：id/q-a 契约（question+chunkContent）+ 新元数据（generationType/scope/sourceContexts）", row.id === "DocA-processed-within-group-q1" && row.question && typeof row.chunkContent === "string" && row.generationType === "within_document_group" && row.scope === "within_document" && Array.isArray(row.sourceContexts) && row.sourceContexts.length === 2 && row.perspective === "relational" && row.gaPair === "relational" && row.manualReview === null);
check("问题行：chunkRefs 与 groupSize", row.chunkRefs.length === 2 && row.groupSize === 2);
const stats = buildStats({
  rows: [row, { ...row, id: "x-q2", excluded: true, excludedBy: "format", exclusionReason: "hits", generationType: "individual" }],
  plans: [
    { planId: "wg::G-ok", generationType: "within_document_group" },
    { planId: "ind::a", generationType: "individual" },
  ],
  packets: new Map([["wg::G-ok", { status: "ready" }], ["ind::a", { status: "ready" }]]),
  inputSet,
  contextFailures: [{ planId: "ind::b", status: "context_overflow" }],
});
check("统计：输入/计划/分类/上下文失败/manualReview", stats.input.knowledgePoints === 9 && stats.byGenerationType.within_document_group.plans === 1 && stats.byGenerationType.individual.generated === 1 && stats.context.failures.length === 1 && stats.manualReview.pending === 2);

console.log("== 格式自查（规则式，零 LLM） ==");
check("in the passage 命中 / 正常科学问题通过 / Drake Passage 不误伤", formatCheckQuestion("What is defined in the passage?").ok === false && formatCheckQuestion("Why does calcification slow under high CO2?").ok === true && formatCheckQuestion("How does flow through the Drake Passage affect the ACC?").ok === true);
const fq = [{ question: "In the text, what is X?" }];
runFormatCheck(fq);
check("批量写入 formatCheck", fq[0].formatCheck.ok === false);

console.log("== 生成归一化（missing 计划检测） ==");
check("normalizeGenerated：未知 plan_id 剔除、重复剔除、missing 统计", (() => {
  const plans = [{ planId: "a" }, { planId: "b" }];
  const r = knowledge.normalizeGenerated([{ plan_id: "a", question: "Valid question one?" }, { plan_id: "zz", question: "Unknown plan?" }, { plan_id: "a", question: "Valid question one?" }], plans, {});
  return r.items.length === 1 && r.missing.length === 1 && r.missing[0] === "b";
})());

console.log("== 人工审阅（reviewops） ==");
{
  const revOut = path.join(tmp, "run-q");
  fs.mkdirSync(revOut, { recursive: true });
  const rows2 = [
    { id: "run-q1", question: "Q1?", generationType: "individual", scope: "single_document", gaPair: "descriptive", perspective: "descriptive", knowledgeTargets: ["K1"], manualReview: null, track: "non-math", turn: 1, followTo: null, followKind: null, series: null, seriesTurn: null, chunkIndex: 1, chunkName: "n", chunkContent: "c", evidence: null, qCheck: null, qOverlap: null, qOverlapGlobal: null, formatCheck: null, formatLlm: null, sampleCheck: null, tokens: null, excluded: false, excludedBy: null, exclusionReason: null, planId: "ind::K1", groupId: null, groupSize: 1, groupIdTitle: null, documentIds: ["D"], chunkRefs: [], sourceContexts: [] },
    { id: "run-q2", question: "Q2?", generationType: "individual", scope: "single_document", gaPair: "descriptive", perspective: "descriptive", knowledgeTargets: ["K2"], manualReview: null, track: "non-math", turn: 1, followTo: null, followKind: null, series: null, seriesTurn: null, chunkIndex: 1, chunkName: "n", chunkContent: "c", evidence: null, qCheck: null, qOverlap: null, qOverlapGlobal: null, formatCheck: null, formatLlm: null, sampleCheck: null, tokens: null, excluded: true, excludedBy: "format", exclusionReason: "hits", planId: "ind::K2", groupId: null, groupSize: 1, documentIds: ["D"], chunkRefs: [], sourceContexts: [], formatCheck: { ok: false, hits: ["x"] }, formatLlm: null, sampleCheck: null, tokens: null },
  ];
  const paths2 = outputPaths(revOut, "run");
  fs.writeFileSync(paths2.qAll, rows2.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  fs.writeFileSync(paths2.meta, JSON.stringify({ workflow: { status: "awaiting_manual_review", stages: {} } }), "utf8");
  const acc = reviewops.applyManualReview({ outDir: revOut, run: "run", id: "run-q2", action: "accept" });
  check("审阅接受：manualReview=accepted 覆盖自动剔除", acc.ok && acc.manualReview === "accepted" && acc.excluded === false);
  const rej = reviewops.applyManualReview({ outDir: revOut, run: "run", id: "run-q1", action: "reject" });
  check("审阅拒绝：excluded=true / excludedBy=manual", rej.ok && rej.excludedBy === "manual" && rej.excluded === true);
  const fin = reviewops.finalizeWorkflow({ outDir: revOut, run: "run" });
  const wf = reviewops.workflowStatus(paths2);
  check("完成审阅：工作流 → finalized（手动审阅为合法终点）", fin.ok && wf.status === "finalized");
}

console.log("== 审阅/审计/状态产物 ==");
const md = review.reviewMarkdown({ run: "docA-run", inputPaths: ["/x-chunks.jsonl"], groupsPath: "/g.jsonl", rows: [row, { ...row, id: "docA-run-q2", excluded: true, excludedBy: "format", manualReview: null, exclusionReason: "hits", generationType: "individual", scope: "single_document", groupId: null, groupTitle: null, planId: "ind::K1", perspective: "descriptive", gaPair: "descriptive", complexityLevel: 1 }], stats, inputSet: { counts: inputSet.validation.counts } });
check("审阅 md：按 generationType 分节 + ❌ + 来源标注", md.includes("Individual questions") && md.includes("Within-document group questions") && md.includes("❌") && md.includes("(documentId:") && md.includes("Inputs:"));

console.log("== 浏览导出 md（browsemd） ==");
{
  const browse = require("../server/browsemd");
  const singleQ = {
    id: "run-q1", question: "What is $\\alpha$?", generationType: "individual",
    knowledgeTargets: ["D::chunk-001::K1"], documentIds: ["D"],
    sourceContexts: [{ documentId: "D", documentTitle: "Doc D", chunkId: "chunk-001", chapterPath: ["Ch 1"], content: "text with $\\beta$ math" }],
    excluded: false, manualReview: null, groupId: null, groupTitle: null,
  };
  const crossQ = {
    id: "run-q2", question: "Cross $E=mc^2$?", generationType: "cross_document_group",
    knowledgeTargets: ["D::chunk-001::K1", "D::chunk-002::K2"], documentIds: ["D"],
    groupId: "G1", groupTitle: "T",
    sourceContexts: [
      { documentId: "D", documentTitle: "Doc D", chunkId: "chunk-001", chapterPath: ["Ch 1"], content: "c1 $$x^2$$" },
      { documentId: "D", documentTitle: "Doc D", chunkId: "chunk-002", chapterPath: ["Ch 2"], content: "c2" },
    ],
    excluded: true, excludedBy: "format", manualReview: null,
  };
  const kps = [{ id: "D::chunk-001::K1", proposition: "P one with $\\gamma$", knowledgeType: "fact", documentId: "D", chunkId: "chunk-001" }];
  const bmd = browse.browseMarkdown({ run: "run", rows: [singleQ, crossQ], knowledgeMap: kps });
  check("browse md：Part1 按 chunk 分组 + 知识点行", bmd.includes("Part 1 · Chunk-internal") && bmd.includes("📄 Doc D · chunk-001") && bmd.includes("P one with"));
  check("browse md：Part2 问题→知识点→来源 chunks", bmd.includes("Part 2 · Cross-chunk") && bmd.includes("Knowledge points (2)") && bmd.includes("Source chunks (2)") && bmd.includes("#### chunk-002"));
  check("browse md：LaTeX 原样保留（$...$ / $$...$$ 不被转义）", bmd.includes("$\\alpha$") && bmd.includes("$\\beta$") && bmd.includes("$$x^2$$") && !bmd.includes("\\$"));
  check("browse md：excluded 问题标记保留", bmd.includes("❌ excluded"));
  const bp = outputPaths(path.join(tmp, "bout"), "run");
  fs.mkdirSync(path.dirname(bp.browse), { recursive: true });
  browse.writeBrowseFile(bp, { run: "run", rows: [singleQ], knowledgeMap: kps });
  check("writeBrowseFile 写出 -q-browse.md", fs.existsSync(bp.browse) && bp.browse.endsWith("-q-browse.md"));
}
const auditData = audit.buildAuditData({
  run: "docA-run", mode: "single", inputPaths: ["/x"], groupsPath: "/g", outDir: "/tmp", createdAt: "2026-01-01T00:00:00.000Z", durationSec: 5,
  settings: DEFAULT_SETTINGS, rows: [row], stats, tokens: { calls: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  promptAudit: { samples: [{ key: "within_document_group", prompt: "PROMPT-SNAPSHOT" }], instances: [{ key: "within_document_group", groupId: "G-ok", md5: "abc", chars: 10 }] },
  planRecords: [{ planId: "wg::G-ok", status: "completed", produced: 1 }], contextFailures: [{ planId: "ind::x", status: "incomplete", reason: "no chunk" }],
  inputSummary: { counts: inputSet.validation.counts },
  promptMd5s: { individual: "m1" },
});
const auditMd = audit.auditMarkdown(auditData);
check("审计 md：决策链 + 上下文失败 + 提示词快照", auditMd.includes("Decision chain") && auditMd.includes("Context build failures") && auditMd.includes("PROMPT-SNAPSHOT") && auditMd.includes("no chunk"));
check("精简状态含人工审阅来源", (() => {
  const sr = buildStatusRows([{ id: "q1", question: "Q", chunkIndex: 1, excluded: true, excludedBy: "manual" }]);
  return sr[0].excludedBy === "manual" && sr[0].reason.includes("人工审阅拒绝");
})());

console.log("== 设置与供应商 ==");
check("设置白名单：旧键（knowledgePointLength/gaPairs/prompts）自动废弃", (() => {
  const s = sanitizeSettings({ taskConfig: { knowledgePointLength: 500 }, gaPairs: [], prompts: { en: "x" }, pipeline: { relationshipAnalysis: {} } });
  return s.taskConfig.knowledgePointLength === undefined && s.gaPairs === undefined && s.prompts === undefined && s.pipeline.relationshipAnalysis === undefined;
})());
check("上下文预算可配置", sanitizeSettings({ taskConfig: { context: { perChunkMaxChars: 999 } } }).taskConfig.context.perChunkMaxChars === 999);
check("默认检查类阶段关闭（人工审阅优先）", DEFAULT_SETTINGS.pipeline.questionCheck.enabled === false && DEFAULT_SETTINGS.pipeline.qOverlap.enabled === false && DEFAULT_SETTINGS.pipeline.formatCheck.enabled === false);
check("MODEL_PROVIDERS 常见供应商", ["deepseek", "openai", "zhipu"].every((id) => MODEL_PROVIDERS.some((p) => p.id === id)));

console.log("== token 统计 ==");
const ts = newTokenStats();
recordUsage(ts, "个体生成", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
recordUsage(ts, "Q检查", null);
check("token 统计：调用数/缺 usage 计数/分阶段", ts.calls === 2 && ts.missingUsage === 1 && ts.byStage["个体生成"].totalTokens === 120);

console.log("== 端点归一化（离线） ==");
check("chatUrls/modelsUrls 归一化", JSON.stringify(chatUrls("http://0.0.0.0:8080")) === JSON.stringify(["http://127.0.0.1:8080/chat/completions", "http://127.0.0.1:8080/v1/chat/completions"]) && JSON.stringify(modelsUrls("http://127.0.0.1:8080/v1")) === JSON.stringify(["http://127.0.0.1:8080/v1/models"]) && parseModelList({ data: [{ id: "a" }, { id: "a" }, { id: "b" }] }).join(",") === "a,b" && normalizeEndpoint("http://0.0.0.0:8080") === "http://127.0.0.1:8080");

console.log("== 产物路径 ==");
const p = outputPaths(path.join(tmp, "out"), "docA-processed-individual");
check("产物路径统一 <run>-q* 命名", p.q.endsWith("docA-processed-individual-q.jsonl") && p.qAll.endsWith("docA-processed-individual-q-all.jsonl") && p.plan.endsWith("docA-processed-individual-q-plan.jsonl") && p.review.endsWith("docA-processed-individual-q-review.md") && p.meta.endsWith("docA-processed-individual-q-meta.json"), p);

fs.rmSync(tmp, { recursive: true, force: true });
// == individual 总览（overview 分部 + 知识点后附基础问/单个问） ==
console.log("== individual 总览 ==");
{
  const ov = require("../server/overview-md");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cqf-ov-selftest-"));
  fs.writeFileSync(path.join(dir, "docA-processed-chunks.jsonl"),
    JSON.stringify({ index: 1, summary: "C1", charLen: 40, content: "Alpha body sentence.\n\nBeta plain tail.", documentTitle: "DocA" }) + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "docA-processed-knowledge.jsonl"),
    JSON.stringify({ schemaVersion: 1, documentId: "docA-processed", chunkIndex: 1, chunkId: "chunk-001", sections: { chapterPath: ["Ch1"], chapter: "Ch1" }, extractionStatus: "success", knowledge: [
      { id: "K1", proposition: "alpha point", knowledgeType: "fact", sourceEvidence: ["Alpha body sentence."] },
      { id: "K2", proposition: "beta point", knowledgeType: "fact", sourceEvidence: [] },
    ] }) + "\n", "utf8");
  const qByKp = new Map([
    ["1::K1", [
      { type: "individual", question: "What does the alpha sentence claim?" },
      { type: "individual_basic", question: "Define the alpha concept." },
    ]],
    ["1::K2", [{ type: "individual", question: "Ask about beta." }]],
  ]);
  const ovRes = ov.buildOverviewParts({ chunksPath: path.join(dir, "docA-processed-chunks.jsonl"), stem: "docA-processed", documentTitle: "DocA", saveDir: dir, qByKp, qRun: "docA-processed-individual" });
  const text = ovRes.parts[0].markdown;
  check("总览(individual)：头部含问题统计行", text.includes("Individual questions: 2 individual + 1 basic"));
  check("总览(individual)：知识点笔记后就地附 📕 单个问与 📗 基础问（知识点同色文本）", text.includes(">   - 📕 Individual question: <span style=\"color:") && text.includes(">   - 📗 Basic question: <span style=\"color:") && text.includes("What does the alpha sentence claim?") && text.includes("Define the alpha concept."));
  check("总览(individual)：无证据块末知识点同样附问题", text.includes("Ask about beta."));
  const ovOut = ov.writeOverviewMd({ chunksPath: path.join(dir, "docA-processed-chunks.jsonl"), stem: "docA-processed-individual", documentTitle: "DocA", saveDir: dir, qByKp, qRun: "docA-processed-individual", log: () => {} });
  check("总览(individual)：writeOverviewMd 落盘 <run>-overview1.md", ovOut && fs.existsSync(ovOut.outPaths[0]) && ovOut.outPaths[0].endsWith("docA-processed-individual-overview1.md"));
}

// == 证据定位契约与 K 边框 / 问题阴影双掩码渲染（任务回归 14 项） ==
console.log("== 证据定位与双掩码渲染 ==");
{
  const ov = require("../server/overview-md");
  const C = ov.PALETTE[0]; // 单知识点 → 固定第一色
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cqf-ev-selftest-"));
  const content = "Alpha body sentence. Middle shared words here. Gamma ending sentence.\n\nDelta second paragraph.";
  fs.writeFileSync(path.join(dir, "docA-processed-chunks.jsonl"),
    JSON.stringify({ index: 1, summary: "C1", charLen: content.length, content, documentTitle: "DocA" }) + "\n", "utf8");
  const kp = { id: "K1", proposition: "alpha point", knowledgeType: "fact", sourceEvidence: ["Alpha body sentence. Middle shared words here."] };
  fs.writeFileSync(path.join(dir, "docA-processed-knowledge.jsonl"),
    JSON.stringify({ schemaVersion: 1, documentId: "docA-processed", chunkIndex: 1, chunkId: "chunk-001", sections: { chapterPath: ["Ch1"] }, extractionStatus: "success", knowledge: [kp] }) + "\n", "utf8");
  const chunksPath = path.join(dir, "docA-processed-chunks.jsonl");
  const build = (qEntries) => ov.buildOverviewParts({ chunksPath, stem: "docA-processed", documentTitle: "DocA", saveDir: dir, qByKp: new Map([["1::K1", qEntries]]), qRun: "t" }).parts[0].markdown;

  // 1. K 依据渲染为边框而非旧填充背景
  const md1 = build([{ type: "individual", question: "Q one?", evidenceQuotes: ["Gamma ending sentence."] }]);
  check("K 依据用边框（无旧式填充背景包裹证据句）", md1.includes(`<span style="border:1.5px solid ${C.fg}; border-radius:3px; padding:0 2px;">Alpha body sentence.`) && !new RegExp(`background-color:${C.bg}; border-radius:3px; padding:0 3px;\">Alpha body`).test(md1));
  // 2. 问题依据渲染为阴影
  check("问题依据用同色 inset 阴影", md1.includes(`box-shadow: inset 0 -0.6em 0 ${C.bg}; border-radius:2px;">Gamma ending sentence.`));
  // 3. 四要素同色：边框 fg / 笔记 fg+bg / 问题文本 fg / 问题阴影 bg
  check("同色四要素（K 边框·笔记·问题文本·问题阴影）", md1.includes(`border:1.5px solid ${C.fg}`) && md1.includes(`background-color:${C.bg}; color:${C.fg}`) && md1.includes(`<span style="color:${C.fg};">Q one?</span>`) && md1.includes(`inset 0 -0.6em 0 ${C.bg}`));
  // 4. K/Q 依据部分重叠 → 重叠段边框+阴影叠加
  const md4 = build([{ type: "individual", question: "Q overlap?", evidenceQuotes: ["Middle shared words here. Gamma ending sentence."] }]);
  check("K/Q 部分重叠段同时带边框与阴影", /<span style="border:1\.5px solid [^"]*box-shadow: inset 0 -0\.6em 0 [^"]*">Middle shared words here\.<\/span>/.test(md4));
  // 5. K/Q 依据完全相同 → 正常渲染且标签平衡
  const md5 = build([{ type: "individual", question: "Q same?", evidenceQuotes: ["Alpha body sentence. Middle shared words here."] }]);
  check("K/Q 完全相同可渲染且 span 标签平衡", (() => { const o = (md5.match(/<span/g) || []).length; const c = (md5.match(/<\/span>/g) || []).length; return o === c && o > 0; })());
  // 6. 问题依据多段不连续
  const md6 = build([{ type: "individual", question: "Q multi?", evidenceQuotes: ["Alpha body sentence.", "Gamma ending sentence."] }]);
  check("问题依据支持多段不连续区间", (md6.match(/box-shadow: inset 0 -0\.6em 0/g) || []).length >= 2);
  // 7. 短前缀命中不产生长误高亮
  {
    const norm = ov.buildNormMap(content);
    const fake = "Alpha body sentence. Middle shared WORDS DIFFER completely fabricated continuation that is not in the source text at all and goes on and on beyond one hundred twenty chars.";
    const r = ov.findQuote(content, norm, fake);
    check("仅前缀命中 → 标记 partial 且不给区间", !!r && r.verified === false && r.partial === true && r.start === -1);
    const lk = ov.locateKnowledge(content, [{ id: "K1", proposition: "p", sourceEvidence: [fake] }]);
    check("仅前缀命中的知识点不产生任何高亮字符", lk.charCount[0] === 0 && lk.lastEnd[0] === -1);
  }
  // 8. 歧义重复引文不任意定位
  {
    const dup = `${content}\n\nAlpha body sentence. Middle shared words here.`;
    const r = ov.findQuote(dup, ov.buildNormMap(dup), "Alpha body sentence.");
    check("多次出现的引文判为歧义且不高亮", !!r && r.verified === false && r.method === "ambiguous" && r.occurrences === 2);
  }
  // 9. 缺问题证据 → 正文不造阴影，问题行带小注
  const md9 = build([{ type: "individual", question: "Q no evidence?" }]);
  check("缺问题依据：不绘制阴影且追加「依据未定位」小注", !md9.includes("box-shadow") && md9.includes("(source evidence not located)") && md9.includes("Q no evidence?"));
  // 10. sourceContexts 全文绝不作问题证据
  const md10 = build([{ type: "individual", question: "Q ctx?", sourceContexts: [{ content }], evidenceQuotes: null }]);
  check("sourceContexts[].content 不被当作问题依据（无阴影）", !md10.includes("box-shadow"));
  // 11. 复杂夹具下 HTML 标签平衡
  {
    const rich = "# Heading One\n\nIntro paragraph with *emphasis* and `inline code` words here.\n\n$$\n u = f v \\\\\\ v = g u \n$$\n\n- list item one about alpha\n- list item two about beta\n\n| col A | col B |\n|---|---|\n| x | y |\n\n> quoted block line\n\nFinal tail paragraph stays plain.";
    fs.writeFileSync(path.join(dir, "docB-processed-chunks.jsonl"), JSON.stringify({ index: 1, summary: "C", charLen: rich.length, content: rich, documentTitle: "DocB" }) + "\n", "utf8");
    fs.writeFileSync(path.join(dir, "docB-processed-knowledge.jsonl"), JSON.stringify({ schemaVersion: 1, documentId: "docB-processed", chunkIndex: 1, chunkId: "chunk-001", sections: { chapterPath: ["C"] }, extractionStatus: "success", knowledge: [{ id: "K1", proposition: "list alpha", knowledgeType: "fact", sourceEvidence: ["list item one about alpha"] }] }) + "\n", "utf8");
    const mdR = ov.buildOverviewParts({ chunksPath: path.join(dir, "docB-processed-chunks.jsonl"), stem: "docB-processed", documentTitle: "DocB", saveDir: dir, qByKp: new Map([["1::K1", [{ type: "individual", question: "Q rich?", evidenceQuotes: ["list item two about beta"] }]]]), qRun: "t" }).parts[0].markdown;
    const opens = (mdR.match(/<span/g) || []).length, closes = (mdR.match(/<\/span>/g) || []).length;
    const dOpens = (mdR.match(/<div/g) || []).length, dCloses = (mdR.match(/<\/div>/g) || []).length;
    check("HTML 标签平衡（span/div）", opens === closes && dOpens === dCloses);
    // 12. 公式/列表/标题/表格/行内代码/引用可读性
    check("公式 $$ 定界符与列表标记保留（标记符在 span 外）", (mdR.match(/\$\$/g) || []).length === 2 && /^- <span style="border:1\.5px solid [^"]+">list item one about alpha<\/span>$/m.test(mdR) && mdR.includes("# Heading One") && mdR.includes("| col A | col B |") && mdR.includes("`inline code`") && mdR.includes("> quoted block line"));
    check("列表项内 K 边框与 Q 阴影并存于各自项", mdR.includes("border:1.5px solid") && mdR.includes("box-shadow: inset"));
  }
  // 13. 长块样式不泄漏到证据区间之外
  {
    const tail = "TAILPLAIN ".repeat(200).trim();
    const long = `Lead evidence sentence here. ${tail}`;
    const kAssign = new Int32Array(long.length).fill(-1);
    for (let i = 0; i < 28; i++) kAssign[i] = 0;
    const html = ov.renderSegmented(long, 0, kAssign, null, ov.PALETTE);
    check("长块渲染：span 只覆盖证据区间、尾部纯文本无样式泄漏", html.endsWith(tail.slice(40)) && (html.match(/<span/g) || []).length === 1 && html.indexOf("</span>") < html.indexOf("TAILPLAIN"));
  }
  // 14. 定向重建 overview2 不动其他部
  {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "cqf-ov-part-"));
    const rows5 = [];
    for (let i = 1; i <= 5; i++) rows5.push({ index: i, summary: `C${i}`, charLen: 30, content: `Chunk ${i} body sentence alpha.`, documentTitle: "DocP" });
    fs.writeFileSync(path.join(dir2, "docP-processed-chunks.jsonl"), rows5.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    fs.writeFileSync(path.join(dir2, "docP-processed-knowledge.jsonl"), rows5.map((r) => JSON.stringify({ schemaVersion: 1, documentId: "docP-processed", chunkIndex: r.index, chunkId: `chunk-${String(r.index).padStart(3, "0")}`, sections: { chapterPath: ["C"] }, extractionStatus: "success", knowledge: [{ id: "K1", proposition: `p${r.index}`, knowledgeType: "fact", sourceEvidence: ["body sentence alpha"] }] })).join("\n") + "\n", "utf8");
    const cp = path.join(dir2, "docP-processed-chunks.jsonl");
    const q0 = new Map([["3::K1", [{ type: "individual", question: "Old question three?" }]]]);
    ov.writeOverviewMd({ chunksPath: cp, stem: "docP-processed", documentTitle: "P", saveDir: dir2, qByKp: q0, maxChunksPerPart: 2, log: () => {} });
    const before1 = fs.readFileSync(path.join(dir2, "docP-processed-overview1.md"), "utf8");
    const before3 = fs.readFileSync(path.join(dir2, "docP-processed-overview3.md"), "utf8");
    const q1 = new Map([["3::K1", [{ type: "individual", question: "New question three revised?" }]]]);
    ov.writeOverviewMd({ chunksPath: cp, stem: "docP-processed", documentTitle: "P", saveDir: dir2, qByKp: q1, maxChunksPerPart: 2, onlyPart: 2, log: () => {} });
    check("定向重建：overview1/3 原样保留、overview2 更新", fs.readFileSync(path.join(dir2, "docP-processed-overview1.md"), "utf8") === before1 && fs.readFileSync(path.join(dir2, "docP-processed-overview3.md"), "utf8") === before3 && fs.readFileSync(path.join(dir2, "docP-processed-overview2.md"), "utf8").includes("New question three revised?"));
  }
}

// == 数学目标规划 / 基础问去重 / 覆盖审计 ==
console.log("== 数学目标 · 去重 · 覆盖 ==");
{
  const { buildGenerationPlans } = require("../server/pipeline");
  const dedup = require("../server/basic-dedup");
  const qcov = require("../server/qcoverage");
  const node = { nodeId: "doc::chunk-001::K1", documentId: "doc", documentTitle: "D", chunkId: "chunk-001", chunkIndex: 1, chapterPath: ["C1"], proposition: "waves balance", knowledgeType: "mechanism", individualAssessment: { disposition: "eligible" }, sourceEvidence: [] };
  const mt = { nodeId: "doc::chunk-001::M1", rawId: "M1", documentId: "doc", documentTitle: "D", chunkId: "chunk-001", chunkIndex: 1, chapterPath: ["C1"], type: "governing_equation", statement: "Ekman balance", equations: ["$$u=fv$$"], variables: [{ symbol: "u", meaning: "vel" }, { symbol: "v", meaning: "vel2" }], assumptions: ["steady flow"], derivationSteps: [], applicability: "deep water", linkedPoints: ["K1"], sourceEvidence: ["$$u=fv$$"] };
  const inputSet = {
    chunks: [{ documentId: "doc", chunkId: "chunk-001", chunkIndex: 1, chapterPath: ["C1"], content: "Body text with $$u=fv$$ inside.", premise: null }],
    nodes: new Map([[node.nodeId, node]]),
    nodesByChunk: new Map([["chunk-001", [node]]]),
    mathTargets: new Map([[mt.nodeId, mt]]),
    mathTargetsByChunk: new Map([["chunk-001", [mt]]]),
    groups: [],
    indexes: { chunkByKey: new Map([["doc::chunk-001", { documentId: "doc", chunkId: "chunk-001", chunkIndex: 1, chapterPath: ["C1"], content: "Body text with $$u=fv$$ inside.", premise: null }]]) },
  };
  const { plans } = buildGenerationPlans(inputSet, {});
  const mathPlans = plans.filter((p) => p.aspect);
  check("数学规划：governing_equation→expression+term_meaning+applicability（假设/适用/变量齐备）", mathPlans.length === 3 && mathPlans.some((p) => p.aspect === "mathematical_expression" && p.planId === "mt::doc::chunk-001::M1#mathematical_expression") && mathPlans.every((p) => p.mathTargetId === mt.nodeId && p.focusDirective.includes("Ekman balance")));
  const mtNoDeriv = { ...mt, type: "derivation", derivationSteps: [], assumptions: [], applicability: "" };
  const inputSet2 = { ...inputSet, mathTargets: new Map([[mtNoDeriv.nodeId, mtNoDeriv]]), mathTargetsByChunk: new Map([["chunk-001", [mtNoDeriv]]]) };
  const plans2 = buildGenerationPlans(inputSet2, {}).plans.filter((p) => p.aspect);
  check("数学规划：源不支撑的 aspect 不派生（无推导步→不规划 derivation）", plans2.length === 0);
  check("去重解析：groups JSON → keep/drop/reason + low_value", (() => { const { groups, lowValue } = dedup.parseGroups('{"groups":[{"keep":"q1","drop":["q2","q3"],"reason":"same"}],"low_value":[{"id":"q9","reason":"ordinary word"}]}'); return groups.length === 1 && groups[0].keep === "q1" && groups[0].drop.length === 2 && lowValue.length === 1 && lowValue[0].id === "q9"; })());
  const cov = qcov.buildCoverageReport(inputSet, [{ chunkRefs: [{ documentId: "doc", chunkId: "chunk-001" }], excluded: false, aspect: "mathematical_expression", mathTargetId: mt.nodeId }]);
  check("覆盖审计：全部公式覆盖且数学目标有问 → 无遗漏 chunks", cov.stats.chunks === 1 && cov.stats.omissionChunks === 0 && cov.stats.formulasDetected === 1 && cov.stats.mathTargetsNoQuestion === 0);
  const cov2 = qcov.buildCoverageReport(inputSet, [{ chunkRefs: [{ documentId: "doc", chunkId: "chunk-001" }], excluded: false }]);
  // 修订: aspect 上限3(优先级保序) + 推导通用派生
  const mt2 = { ...mt, type: "governing_equation", derivationSteps: ["step one"], variables: [{ symbol: "u" }, { symbol: "v" }], assumptions: [], applicability: "" };
  const inputSet3 = { ...inputSet, mathTargets: new Map([[mt2.nodeId, mt2]]), mathTargetsByChunk: new Map([["chunk-001", [mt2]]]) };
  const plans3 = buildGenerationPlans(inputSet3, {}).plans.filter((p) => p.aspect);
  check("数学规划修订：有推导步的任何类型都派生 derivation 且 aspect ≤3", plans3.some((p) => p.aspect === "derivation") && plans3.length <= 3);
  // 修订: 同 plan 多问拦截
  const ng = require("../server/generation");
  const norm2 = ng.normalizeGenerated([{ plan_id: "p1", question: "First question here?" }, { plan_id: "p1", question: "Different question entirely?" }], [{ planId: "p1" }], { log: () => {} });
  check("生成归一化：同 plan 多问只收首问", norm2.items.length === 1 && norm2.items[0].question === "First question here?" && norm2.dropped.some((d) => d.includes("同 plan 多问")));
  // 证据契约：evidence_quotes 透传（截断/限量/去空）
  const norm3 = ng.normalizeGenerated([{ plan_id: "p1", question: "First question here?", evidence_quotes: ["  A verbatim source sentence.  ", "", "x".repeat(900), null] }], [{ planId: "p1" }], { log: () => {} });
  check("生成归一化：evidence_quotes 透传（去空·限量·截断）", norm3.items.length === 1 && norm3.items[0].evidenceQuotes.length === 2 && norm3.items[0].evidenceQuotes[0] === "A verbatim source sentence." && norm3.items[0].evidenceQuotes[1].length === 800);
  // autoEvidence 不捕获上下文包注入的元信息行
  const { autoEvidence } = require("../server/qutil");
  const ctxJunk = "Knowledge Point [doc::chunk-001::K8]: Ekman theory validity limited by idealized assumptions about winds and oscillations.\n\nInertial currents are caused by rapid changes of wind at the sea surface.";
  const evQ = autoEvidence("What produces the largest inertial oscillations when winds change rapidly?", ctxJunk);
  check("autoEvidence 排除上下文包元信息行（Knowledge Point […] 不作证据）", !!evQ && !evQ.startsWith("Knowledge Point [") && evQ.includes("Inertial currents"));
  // 修订: 锚点按证据位置就近校正
  const kA = { ...node, nodeId: "doc::chunk-001::KA", sourceEvidence: ["alpha beginning text"] };
  const kB = { ...node, nodeId: "doc::chunk-001::KB", sourceEvidence: ["omega ending text"] };
  const mtNear = { ...mt, linkedPoints: ["KA"], sourceEvidence: ["omega ending text"] };
  const inputSet4 = {
    chunks: [{ documentId: "doc", chunkId: "chunk-001", chunkIndex: 1, content: "alpha beginning text middle words omega ending text" }],
    nodes: new Map([[kA.nodeId, kA], [kB.nodeId, kB]]),
    nodesByChunk: new Map([["chunk-001", [kA, kB]]]),
    mathTargets: new Map([[mtNear.nodeId, mtNear]]),
    mathTargetsByChunk: new Map([["chunk-001", [mtNear]]]),
    groups: [],
    indexes: { chunkByKey: new Map([["doc::chunk-001", { documentId: "doc", chunkId: "chunk-001", chunkIndex: 1, content: "alpha beginning text middle words omega ending text" }]]) },
  };
  const plans4 = buildGenerationPlans(inputSet4, {}).plans.filter((p) => p.aspect);
  check("数学规划修订：锚点按证据位置就近校正（linked 错标 KA → 位置就近选 KB）", plans4.length > 0 && plans4.every((p) => p.nodeIds[0] === "doc::chunk-001::KB"));
  check("覆盖审计：数学目标无问 → 识别遗漏", cov2.stats.mathTargetsNoQuestion === 1 && cov2.stats.omissionChunks === 1 && cov2.markdown.includes("没有任何问题"));
}

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
