"use strict";

/**
 * 端到端验证（mock LLM，不联网）：起一个 OpenAI 兼容 mock 服务，按知识驱动管线三阶段
 * 返回固定 JSON，跑通真实 processDocument 落盘 → 人工审阅（reviewops）→ 手动重合度复核
 * → 完成审阅（finalized）→ Stage 1 无效输出时的失败路径。运行: node scripts/e2e-mock-llm.js
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const { processDocument, loadQuestionRows } = require("../server/pipeline");
const { outputPaths } = require("../server/scanner");
const { sanitizeSettings } = require("../server/state");
const reviewops = require("../server/reviewops");
const overlapcheck = require("../server/overlapcheck");

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log("  ✔ " + name);
  } else {
    failed++;
    console.log("  ✗ " + name + (extra ? "\n    " + String(extra).slice(0, 400) : ""));
  }
}

// ---------------------------------------------------------------------------
// Mock OpenAI 兼容服务：按提示词里的阶段标记返回对应阶段的结构化 JSON
// ---------------------------------------------------------------------------

const INV_A = {
  chunk_overview: { main_purpose: "Explain air-sea CO2 flux controls.", scope: "air-sea gas exchange", main_topics: ["flux equation", "wind dependence"] },
  knowledge_inventory: [
    { id: "K1", proposition: "The air-sea CO2 flux is proportional to the product of gas transfer velocity and the CO2 partial pressure difference.", knowledge_type: "quantitative_relationship", scientific_significance: "high", generalizability: "general", quantitative_status: "formula_based", independent_value: true },
    { id: "K2", proposition: "The gas transfer velocity increases with wind speed via a quadratic parameterization.", knowledge_type: "relationship", scientific_significance: "high", generalizability: "typical_empirical", quantitative_status: "quantitative", independent_value: true },
    { id: "K3", proposition: "Cold seawater holds more CO2 than warm seawater because CO2 solubility rises as temperature falls.", knowledge_type: "mechanism", scientific_significance: "high", generalizability: "general", quantitative_status: "qualitative", independent_value: true },
    { id: "K4", proposition: "The cruise measured a transfer velocity of 21.3 cm/h.", knowledge_type: "empirical_finding", scientific_significance: "low", generalizability: "study_specific", quantitative_status: "parameter_specific", independent_value: false },
  ],
  knowledge_relations: [
    { source: "K2", target: "K1", relationship: "wind speed controls the transfer velocity factor in the flux equation" },
    { source: "K3", target: "K1", relationship: "solubility controls the partial pressure difference term" },
  ],
};
const PLAN_A = {
  perspective_plan: [
    { knowledge_targets: ["K1"], candidate_perspectives: [{ perspective: "descriptive", value: "medium", reason: "formula structure describable" }, { perspective: "relational", value: "high", reason: "quantitative relationship worth reasoning about" }], recommended_perspectives: ["relational"], integrated_understanding: null },
    { knowledge_targets: ["K2"], candidate_perspectives: [{ perspective: "relational", value: "high", reason: "empirical dependence" }], recommended_perspectives: ["relational"], integrated_understanding: null },
    { knowledge_targets: ["K1", "K3"], candidate_perspectives: [{ perspective: "integrative", value: "high", reason: "two controls jointly set the flux" }], recommended_perspectives: ["integrative"], integrated_understanding: "Wind-driven transfer velocity and solubility-driven partial pressure difference jointly determine the flux." },
    { knowledge_targets: ["K3"], candidate_perspectives: [{ perspective: "descriptive", value: "medium", reason: "mechanism can be described" }], recommended_perspectives: ["descriptive"], integrated_understanding: null },
  ],
  excluded_knowledge_targets: [{ knowledge_target: "K4", reason: "study-specific incidental measurement" }],
};
const ASSESS_A = {
  target_assessments: [
    { target_id: "K1", individual_question_eligible: true, individual_question_value: "high", individual_reason: "core flux relationship", relationship_role: "core", relationship_reason: "central node" },
    { target_id: "K2", individual_question_eligible: true, individual_question_value: "high", individual_reason: "wind dependence", relationship_role: "core", relationship_reason: "controls transfer velocity" },
    { target_id: "K3", individual_question_eligible: true, individual_question_value: "high", individual_reason: "solubility mechanism", relationship_role: "core", relationship_reason: "controls partial pressure" },
    { target_id: "K4", individual_question_eligible: false, individual_question_value: "low", individual_reason: "incidental measurement", relationship_role: "exclude", relationship_reason: "no broader role" },
  ],
};
const ASSESS_B = {
  target_assessments: [
    { target_id: "K1", individual_question_eligible: true, individual_question_value: "high", individual_reason: "definition", relationship_role: "core", relationship_reason: "definition" },
  ],
};
const PAIR_EVIDENCE_A = "The air-sea CO2 flux is governed by the gas transfer velocity and the CO2 partial pressure difference across the interface.";
const GROUP_EVIDENCE_A = "The transfer velocity depends on wind speed through a quadratic parameterization.";
const QUESTIONS_A = [
  { perspective: "relational", knowledge_targets: ["K1"], question: "How do the gas transfer velocity and the CO2 partial pressure difference jointly determine the air-sea CO2 flux?" },
  { perspective: "relational", knowledge_targets: ["K2"], question: "Why does the gas transfer velocity increase steeply at high wind speeds under the quadratic parameterization?" },
  { perspective: "integrative", knowledge_targets: ["K1", "K3"], question: "How do solubility-driven partial pressure differences and wind-driven transfer velocity combine to set the air-sea CO2 flux?" },
  { perspective: "descriptive", knowledge_targets: ["K3"], question: "What happens to CO2 solubility in seawater as temperature decreases, and why?" },
  { perspective: "bogus-perspective", knowledge_targets: ["K1"], question: "This invalid question should be dropped by validation." },
  { perspective: "descriptive", knowledge_targets: ["KX"], question: "This dangling-target question should also be dropped." },
];
const QUESTIONS_B = [
  { perspective: "descriptive", knowledge_targets: ["K3"], question: "What is the definition of CO2 solubility in seawater?" },
];
const FOLLOWUPS = [{ index: 1, question: "Which premise of the quadratic wind-speed parameterization fails at very low wind speeds?" }];
const INV_B = {
  chunk_overview: { main_purpose: "Define solubility terms.", scope: "gas solubility", main_topics: ["solubility"] },
  knowledge_inventory: [{ id: "K1", proposition: "CO2 solubility in seawater decreases with rising temperature and salinity.", knowledge_type: "fact", scientific_significance: "medium", generalizability: "general", quantitative_status: "qualitative", independent_value: true }],
  knowledge_relations: [],
};
const PLAN_B = {
  perspective_plan: [{ knowledge_targets: ["K1"], candidate_perspectives: [{ perspective: "descriptive", value: "high", reason: "clean definition" }], recommended_perspectives: ["descriptive"], integrated_understanding: null }],
  excluded_knowledge_targets: [],
};

function stageReply(prompt) {
  const p = String(prompt || "");
  if (/reply with exactly/i.test(p)) return "OK"; // preflightModel 降级探测
  const parseBlock = (marker) => {
    const i = p.indexOf(marker);
    if (i < 0) return null;
    const start = p.indexOf("[", i);
    if (start < 0) return null;
    let depth = 0;
    for (let j = start; j < p.length; j++) {
      if (p[j] === "[") depth++;
      else if (p[j] === "]") { depth--; if (!depth) { try { return JSON.parse(p.slice(start, j + 1)); } catch { return null; } } }
    }
    return null;
  };
  if (p.includes("Scientific Knowledge Value Assessment Expert")) {
    return JSON.stringify(p.includes("wind speed") ? ASSESS_A : ASSESS_B);
  }
  if (p.includes("Scientific Pairwise Relationship Validation Expert")) {
    const ids = [...new Set((p.match(/P-K\d+-K\d+/g) || []))];
    return JSON.stringify({ pairwise_verdicts: ids.map((id) => ({ candidate_id: id, relation_exists: true, relation_type: "dependency", direction: "A_TO_B", relationship: "source-supported relation", evidence: [PAIR_EVIDENCE_A], graph_eligible: true, pairwise_question_worthy: true, value: "high", reason: "mock validated relation" })) });
  }
  if (p.includes("Scientific Multi-knowledge Integration Validation Expert")) {
    const groups = parseBlock("Candidate Integration Groups") || [];
    return JSON.stringify({ integration_verdicts: groups.map((g) => {
      const targets = g.knowledgeTargets || [];
      return { group_id: g.groupId, approved: true, approved_targets: targets, approved_edges: (g.knowledgeTargets || []).slice(1).map((t, i) => `R-${targets[i]}-${t}`), integration_structure: "mechanistic_chain", integrated_understanding: "The targets form a connected scientific mechanism.", all_targets_necessary: true, distinct_from_pairwise_questions: true, question_value: "high", evidence: [GROUP_EVIDENCE_A], reason: "mock approved group" };
    }) });
  }
  if (p.includes("Scientific Individual Question Generation Expert")) {
    const plans = parseBlock("Approved Individual Question Plans") || [];
    const list = Array.isArray(plans) ? plans : (plans.individual_plans || []);
    return JSON.stringify(list.map((x) => ({ plan_id: x.planId || x.plan_id, question: `What does the scientific proposition ${x.targetId || x.target_id} establish?` })));
  }
  if (p.includes("Scientific Pairwise Relationship Question Generation Expert")) {
    const plans = parseBlock("Approved Pairwise Question Plans") || [];
    const list = Array.isArray(plans) ? plans : (plans.pairwise_plans || []);
    return JSON.stringify(list.map((x) => ({ plan_id: x.planId || x.plan_id, question: "How are the two validated scientific propositions related?" })));
  }
  if (p.includes("Scientific Multi-knowledge Integration Question Generation Expert")) {
    const plans = parseBlock("Approved Multi-knowledge Integration Plans") || [];
    const list = Array.isArray(plans) ? plans : (plans.integration_plans || []);
    return JSON.stringify(list.map((x) => ({ plan_id: x.planId || x.plan_id, question: "How do the connected scientific processes jointly determine the outcome?" })));
  }
  if (p.includes("Scientific Content Analysis and Knowledge Mapping Expert")) {
    return JSON.stringify(p.includes("wind speed") ? INV_A : INV_B);
  }
  if (p.includes("Scientific Question Perspective Planning Expert")) {
    return JSON.stringify(p.includes("wind speed") ? PLAN_A : PLAN_B);
  }
  if (p.includes("Perspective Plan (execute ONLY the recommended items; JSON)")) {
    return JSON.stringify(p.includes("wind speed") ? QUESTIONS_A : QUESTIONS_B);
  }
  if (p.includes("strict reviewer of fine-tuning QA data")) {
    // 从 payload 数出问题条数，全部 keep、score 5
    const m = p.match(/\[\s*{[\s\S]*}\s*\]/);
    let n = 1;
    try { n = JSON.parse(m[0]).length; } catch { /* 兜底 1 */ }
    return JSON.stringify(Array.from({ length: n }, (_, i) => ({ index: i + 1, score: 5, keep: true, reason: "clean" })));
  }
  if (p.includes("question-independence auditor")) {
    const m = p.match(/\[\s*{[\s\S]*}\s*\]/);
    let n = 1;
    try { n = JSON.parse(m[0]).length; } catch { /* 兜底 1 */ }
    return JSON.stringify(Array.from({ length: n }, (_, i) => ({ index: i + 1, keep: true, issue: "", reason: "standalone" })));
  }
  if (p.includes("follow-up questions")) {
    return JSON.stringify(FOLLOWUPS);
  }
  if (p.includes("auditing questions generated by a local model")) {
    const local = JSON.parse(p.match(/Local questions to audit \(JSON\):\n([\s\S]*?)\n\nReference/)[1]);
    return JSON.stringify(local.map((q) => ({ index: q.index, score: 5, covered: true, reason: "covered" })));
  }
  // 遗留通用模板（抽样参考问题 / 自查修正重跑）：基础生成模板
  if (p.includes("Scientific Question Generation Expert")) {
    const m = p.match(/Generate up to (\d+)/);
    const want = m ? Number(m[1]) : 2;
    return JSON.stringify(
      Array.from({ length: Math.max(1, want) }, (_, i) => ({ question: `Reference question ${i + 1} about the supplied text content.` }))
    );
  }
  if (p.includes("Cross-Chunk Question Overlap Auditor") || p.includes("Within-Chunk Question Overlap Auditor")) {
    const m = p.match(/\[\s*{[\s\S]*}\s*\]/);
    let n = 1;
    try { n = JSON.parse(m[0]).length; } catch { /* 兜底 1 */ }
    return JSON.stringify(Array.from({ length: n }, (_, i) => ({ index: i + 1, overlap: 10, dupOf: null, keep: true, reason: "distinct" })));
  }
  throw new Error("mock: 无法识别的提示词阶段: " + p.slice(0, 120));
}

function startMockServer() {
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    if (req.method === "GET" && (url === "/health" || url === "/v1/health")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"ok":true}');
    }
    if (req.method === "GET" && (url === "/models" || url === "/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
    }
    if (req.method === "POST" && (url === "/chat/completions" || url === "/v1/chat/completions")) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let prompt = "";
        try {
          const j = JSON.parse(body);
          prompt = (j.messages || []).map((m) => m.content).join("\n");
        } catch {
          /* 忽略解析失败 */
        }
        let content;
        try {
          content = stageReply(prompt);
        } catch (e) {
          res.writeHead(500, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: e.message } }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100 + Math.floor(prompt.length / 10), completion_tokens: 200, total_tokens: 300 + Math.floor(prompt.length / 10) },
          })
        );
      });
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---------------------------------------------------------------------------
// E2E 主流程
// ---------------------------------------------------------------------------

async function main() {
  const server = await startMockServer();
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}`;
  console.log(`mock LLM: ${endpoint}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cq-e2e-"));
  const chunksDir = path.join(tmp, "doc-chunks");
  fs.mkdirSync(chunksDir, { recursive: true });
  const chunks = [
    { index: 1, summary: "Doc > Gas exchange", charLen: 800, content: "The air-sea CO2 flux is governed by the gas transfer velocity and the CO2 partial pressure difference across the interface. The transfer velocity depends on wind speed through a quadratic parameterization. Cold seawater holds more CO2 than warm seawater because CO2 solubility rises as temperature falls. The cruise measured a transfer velocity of 21.3 cm/h.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
    { index: 2, summary: "Doc > Solubility", charLen: 300, content: "CO2 solubility in seawater decreases with rising temperature and salinity.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
    { index: 3, summary: "Doc > Refs", charLen: 20, content: "references", role: "backmatter", skipGen: true, premise: null, premiseRefs: [] },
  ];
  const chunksPath = path.join(chunksDir, "doc-chunks.jsonl");
  fs.writeFileSync(chunksPath, chunks.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(chunksDir, "doc-chunks.md"), "# doc\n", "utf8");
  fs.writeFileSync(path.join(chunksDir, "doc-refs.json"), JSON.stringify([{ id: "ref-1", num: 1, display: "Ref D", entry: "E", year: "2020" }]), "utf8");

  const outDir = path.join(chunksDir, "doc-q");
  const settings = sanitizeSettings({
    taskConfig: { knowledgePointLength: 300 },
    models: {
      primary: { name: "mock", provider: "custom", endpoint, apiKey: "", modelId: "mock-model", modelName: "mock-model", temperature: 0.7, maxTokens: 4096 },
      judge: { name: "mock-judge", provider: "custom", endpoint, apiKey: "", modelId: "mock-model", modelName: "mock-judge", temperature: 0.3, maxTokens: 4096 },
    },
    pipeline: {
      questionGen: { enabled: true, modelKey: "primary" },
      questionCheck: { enabled: true, modelKey: "judge", threshold: 4, batchSize: 8 },
      formatCheck: { enabled: true, modelKey: "judge", batchSize: 16 },
      qOverlap: { enabled: false, modelKey: "primary", threshold: 70, global: true, globalBatchSize: 30 },
      sampleCheck: { enabled: true, modelKey: "judge", sampleChunks: 2 },
      multiTurn: { enabled: true, nonMath: true, series: true, maxRounds: 1 },
      selfCorrect: { enabled: false },
    },
  });

  const logs = [];
  const result = await processDocument({
    chunksPath,
    outDir,
    settings,
    log: (l) => {
      logs.push(l);
    },
  });
  const paths = outputPaths(outDir, "doc");
  const { questions } = loadQuestionRows(paths);
  console.log("== 管线执行与产物 ==");
  check("processDocument 成功完成（无生成失败块）", result.ok === true && result.workflow !== undefined);
  check("Stage 1 知识清单落盘（-q-knowledge.jsonl，2 个生成块）", fs.existsSync(paths.knowledge) && fs.readFileSync(paths.knowledge, "utf8").split("\n").filter(Boolean).length === 2);
  check("Step 2-6 复杂度计划落盘（-q-plan.jsonl，含 assessments/pairs/groups）", fs.existsSync(paths.plan) && (() => {
    const plan = JSON.parse(fs.readFileSync(paths.plan, "utf8").split("\n").filter(Boolean)[0]);
    return Array.isArray(plan.individualAssessments) && Array.isArray(plan.pairwiseCandidates) && Array.isArray(plan.pairwiseRelations) && Array.isArray(plan.multiGroupCandidates) && Array.isArray(plan.integratedGroups) && plan.individualAssessments.some((a) => a.targetId === "K4" && a.relationshipRole === "exclude");
  })());
  const knowledgeRows = fs.readFileSync(paths.knowledge, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  check("知识点按配额提取（块1 内容约 500 字符 / 300 每点 → 2 个知识点以上）", knowledgeRows.length === 2 && knowledgeRows[0].points.length >= 2 && knowledgeRows[0].quota === Math.max(1, Math.round(chunks[0].content.length / 300)));
  check("无效视角 / 悬空知识目标的问题被校验剔除（不进入产物）", questions.every((q) => ["descriptive", "relational", "integrative"].includes(q.perspective)) && questions.every((q) => (q.knowledgeTargets || []).every((t) => ["K1", "K2", "K3", "K4"].includes(t) || /^K\d+$/.test(t))));
  check("问题行携带 complexity/planId/perspective 兼容别名/knowledgeTargets", questions.length > 0 && questions.every((q) => [1, 2, 3].includes(q.complexityLevel) && q.complexityType && q.planId && q.perspective && q.gaPair === q.perspective && Array.isArray(q.knowledgeTargets) && q.manualReview === null));
  check("Level 1/2/3 三个分支均有问题", [1, 2, 3].every((level) => questions.some((q) => q.complexityLevel === level)));
  check("低价值目标 K4 未被推荐视角（配额是引导而非硬性要求）", !questions.some((q) => q.knowledgeTargets.includes("K4")));
  check("重合度自查未自动运行（qOverlap 默认关闭，无 qOverlap 标记）", questions.every((q) => q.qOverlap === null));
  check("Q 检查运行（judge 全部保留）", questions.every((q) => q.qCheck && q.qCheck.keep === true));
  check("多轮追问运行（math 轨问题成链）", questions.some((q) => q.turn > 1 || q.series));
  check("统计文件存在且 byComplexity / byGa 同时记录", fs.existsSync(paths.stats) && (() => {
    const st = JSON.parse(fs.readFileSync(paths.stats, "utf8")).stats;
    return st.manualReview && st.byComplexity && st.byComplexity.level1_individual.generated >= 1 && st.byComplexity.level2_pairwise.generated >= 1 && st.byComplexity.level3_multi_knowledge.generated >= 1 && Object.keys(st.byGa).every((k) => ["descriptive", "relational", "integrative"].includes(k));
  })());
  check("审阅文件/审计文件/精简状态/参考文献转发齐全", fs.existsSync(paths.review) && fs.existsSync(paths.audit) && fs.existsSync(paths.auditJson) && fs.existsSync(paths.status) && fs.existsSync(paths.refs) && fs.existsSync(paths.correction) === false);
  const auditMd = fs.readFileSync(paths.audit, "utf8");
  check("审计报告含十步提示词/复杂度计划/知识清单", auditMd.includes("Step 1 — Knowledge analysis template") && auditMd.includes("Step 2 — Individual value assessment template") && auditMd.includes("Complexity Relationship Plan") && auditMd.includes("K4"));
  const meta = JSON.parse(fs.readFileSync(paths.meta, "utf8"));
  check("meta：工作流状态=awaiting_manual_review + 复杂度管线", meta.workflow && meta.workflow.status === "awaiting_manual_review" && meta.quota && meta.quota.mode === "character-to-knowledge-point" && meta.pipeline === "complexity-driven" && meta.version === 3);
  check("meta：十步提示词 md5 + 分支状态记录", meta.promptMd5 && meta.promptMd5.knowledgeExtraction && meta.promptMd5.individualAssessment && meta.promptMd5.pairValidation && meta.promptMd5.multiValidation && meta.promptMd5.individualGeneration && meta.promptMd5.pairwiseGeneration && meta.promptMd5.multiGeneration && meta.workflow.stages.individual_generation);
  check("分块缓存已清理（全部块合并成功）", !fs.existsSync(path.join(outDir, "doc-q-parts")));
  check("分块缓存目录清理后，运行日志含工作流提示", logs.some((l) => l.includes("awaiting_manual_review")));

  console.log("== Stage 4 人工审阅（reviewops） ==");
  const all1 = fs.readFileSync(paths.qAll, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const firstId = all1[0].id;
  const acc = reviewops.applyManualReview({ inputPath: chunksPath, outDir, id: firstId, action: "accept" });
  check("人工接受：manualReview=accepted 且写回 q/q-all", acc.ok && acc.manualReview === "accepted" && acc.excluded === false);
  const rej = reviewops.applyManualReview({ inputPath: chunksPath, outDir, id: all1[1].id, action: "reject" });
  check("人工拒绝：excluded=true / excludedBy=manual 且 q.jsonl 收缩", rej.ok && rej.excludedBy === "manual" && loadQuestionRows(paths).questions.filter((q) => !q.excluded).length === acc.counts.kept - 1);
  const edit = reviewops.applyManualReview({ inputPath: chunksPath, outDir, id: all1[2].id, action: "edit", question: "How does the edited question still test the flux relationship?" });
  check("人工编辑：问题文本更新 + manualReview=edited", edit.ok && edit.question.startsWith("How does the edited question") && edit.manualReview === "edited");

  console.log("== 手动重合度复核与完成审阅（工作流推进） ==");
  const auditRes = await overlapcheck.runOverlapCheck({ scope: "global", inputPath: chunksPath, outDir, settings, log: () => {}, stop: { stopped: false } });
  const wf1 = reviewops.workflowStatus(paths);
  check("手动跨块复核运行（mock 无判重）→ 工作流 overlap_audit_completed", auditRes.ok && auditRes.flagged === 0 && wf1.status === "overlap_audit_completed" && wf1.overlapAudit && wf1.overlapAudit.scope === "global");
  const fin = reviewops.finalizeWorkflow({ inputPath: chunksPath, outDir });
  const wf2 = reviewops.workflowStatus(paths);
  check("完成审阅 → finalized（手动审阅为合法终点）", fin.ok && wf2.status === "finalized" && wf2.stages.manual_review.status === "completed");
  check("finalized 后 q.jsonl 与 stats 仍一致（下游 q-a 契约完好）", (() => {
    const kept = loadQuestionRows(paths);
    const stats = JSON.parse(fs.readFileSync(paths.stats, "utf8")).stats;
    return kept.questions.filter((q) => !q.excluded).length === stats.kept;
  })());

  console.log("== 失败路径：Stage 1 无效 JSON 不得静默进入 Stage 2 ==");
  // 起一个只返回纯文本垃圾的 mock：Stage 1 校验应抛错，块标记失败，不产出问题
  const badServer = http.createServer((req, res) => {
    if (req.method === "GET" && req.url.includes("health")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"ok":true}');
    }
    if (req.method === "POST") {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Sorry, I cannot help with that." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }));
      });
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise((r) => badServer.listen(0, "127.0.0.1", r));
  const badPort = badServer.address().port;
  const badDir = path.join(tmp, "bad-q");
  let failedAsExpected = false;
  let failMsg = "";
  try {
    await processDocument({
      chunksPath,
      outDir: badDir,
      settings: { ...settings, models: { ...settings.models, primary: { ...settings.models.primary, endpoint: `http://127.0.0.1:${badPort}` } } },
      log: () => {},
    });
  } catch (e) {
    failedAsExpected = true;
    failMsg = e.message;
  }
  check("Stage 1 输出无效时整次运行明确失败（不产出半成品）", failedAsExpected && !fs.existsSync(path.join(badDir, "doc-q.jsonl")), failMsg);
  badServer.close();

  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nE2E 结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error("E2E 运行失败:", e);
  process.exit(1);
});
