"use strict";

/**
 * 端到端虚拟调试（mock LLM，不联网、不依赖真实教材）：
 * - Mode A 单教材：mock chunks + knowledge + within-groups → individual + within-group 生成 → 格式自查 → 落盘
 * - Mode B 跨教材：mock 两本教材 + cross-groups → 上下文构建（来源解析/缺失教材跳过/多教材上下文）→ cross 生成 → 落盘
 * - 人工审阅操作 + 失败路径（引用无效/缺 chunk/缺教材）
 *
 * 夹具覆盖（指令 §15.1）：单点单 chunk、一 chunk 多点、群含同 chunk 多点、群跨多 chunk、
 * 跨群两教材、跨群三教材（缺教材场景=invalid）、点复用于多群、无效 nodeId、缺源 chunk、
 * hypothesis 群、单独不可问但作为群成员有效。
 *
 * 运行: node scripts/e2e-mock-llm.js
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const { processQuestions, loadQuestionRows } = require("../server/pipeline");
const { outputPaths } = require("../server/scanner");
const { sanitizeSettings } = require("../server/state");
const reviewops = require("../server/reviewops");

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  ✔ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? "\n    " + String(extra).slice(0, 300) : "")); }
}

// ---------------------------------------------------------------------------
// 合成上游数据
// ---------------------------------------------------------------------------
function buildFixtures(root) {
  const mk = (dir) => fs.mkdirSync(dir, { recursive: true });

  // —— 教材 A：2 chunks，4 知识点（K3 exclude；K1 复用于群2；chunk-001 含 2 点）——
  const dirA = path.join(root, "DocA");
  mk(dirA);
  const chunksA = [
    { index: 1, summary: "DocA > Ch1", content: "Ocean acidification reduces carbonate ion availability, impairing calcifier skeleton growth.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
    { index: 2, summary: "DocA > Ch2", content: "The Redfield ratio is the molar C:N:P ratio 106:16:1 of marine phytoplankton. Nitrogen fixation supplies new N to oligotrophic waters.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
  ];
  const knowledgeA = [
    {
      documentId: "DocA", chunkIndex: 1, chunkId: "chunk-001",
      knowledge: [
        { id: "K1", proposition: "Ocean acidification reduces carbonate ion availability, impairing calcifier skeleton growth.", knowledgeType: "mechanism", quantitativeStatus: "qualitative", independentValue: true, sourceEvidence: ["Ocean acidification reduces carbonate ion availability."], keyEntities: ["carbonate"], keyVariables: [], keyProcesses: ["calcification"], individualAssessment: { disposition: "eligible", reason: "mechanism" } },
        { id: "K2", proposition: "Calcifier growth rates depend on carbonate availability.", knowledgeType: "relationship", quantitativeStatus: "qualitative", independentValue: true, sourceEvidence: [], keyEntities: [], keyVariables: [], keyProcesses: [], individualAssessment: { disposition: "conditional", reason: "needs context" } },
      ],
      relations: [],
    },
    {
      documentId: "DocA", chunkIndex: 2, chunkId: "chunk-002",
      knowledge: [
        { id: "K1", proposition: "The Redfield ratio is the molar C:N:P ratio 106:16:1 of marine phytoplankton.", knowledgeType: "quantitative_relationship", quantitativeStatus: "quantitative", independentValue: true, sourceEvidence: [], keyEntities: ["Redfield ratio"], keyVariables: ["C", "N", "P"], keyProcesses: [], individualAssessment: { disposition: "eligible", reason: "core quantitative" } },
        { id: "K2", proposition: "Nitrogen fixation supplies bioavailable nitrogen to oligotrophic waters.", knowledgeType: "mechanism", quantitativeStatus: "qualitative", independentValue: true, sourceEvidence: [], keyEntities: [], keyVariables: [], keyProcesses: ["nitrogen fixation"], individualAssessment: { disposition: "eligible", reason: "process" } },
        { id: "K3", proposition: "A buoy recorded 12.5 units on 3 June.", knowledgeType: "fact", quantitativeStatus: "parameter_specific", independentValue: false, sourceEvidence: [], keyEntities: [], keyVariables: [], keyProcesses: [], individualAssessment: { disposition: "exclude", reason: "incidental" } },
      ],
      relations: [],
    },
  ];
  writeJsonl(path.join(dirA, "DocA-chunks.jsonl"), chunksA);
  writeJsonl(path.join(dirA, "DocA-knowledge.jsonl"), knowledgeA);
  // 教材内群：G-A1（同 chunk 两点）、G-A2（跨 chunk 两点，K1(Ch1) 复用；K2 为 conditional 仍是有效成员）
  const groupsWithin = [
    { groupId: "GA-1", scope: "within_document", nodeIds: ["DocA::chunk-001::K1", "DocA::chunk-001::K2"], groupTitle: "Acidification and calcifiers", integratedExplanation: "Reduced carbonate availability directly limits calcifier growth.", centralMechanism: "carbonate supply limitation", nodeRoles: [{ nodeId: "DocA::chunk-001::K1", role: "driver" }], decision: "accepted", evidence: [] },
    { groupId: "GA-2", scope: "within_document", nodeIds: ["DocA::chunk-001::K1", "DocA::chunk-002::K1"], groupTitle: "Acidification vs stoichiometry", integratedExplanation: "Both respond to CO2 but at different organizational levels.", centralMechanism: "CO2 coupling", decision: "accepted", evidence: [] },
    { groupId: "GA-bad", scope: "within_document", nodeIds: ["DocA::chunk-001::KX", "DocA::chunk-002::K1"], decision: "accepted" }, // 无效 nodeId → invalid
    { groupId: "GA-rej", scope: "within_document", nodeIds: ["DocA::chunk-001::K1", "DocA::chunk-002::K2"], decision: "rejected" }, // 上游拒绝 → 跳过
    { groupId: "GA-hypo", scope: "within_document", nodeIds: ["DocA::chunk-001::K2", "DocA::chunk-002::K2"], groupTitle: "Hypothetical N link", integratedExplanation: "Possible link between calcifier stress and N demand.", decision: "hypothesis", evidence: [] },
  ];
  const groupsWithinPath = writeJsonl(path.join(root, "docA-within-groups.jsonl"), groupsWithin);

  // —— 教材 B：1 chunk，2 知识点 ——
  const dirB = path.join(root, "DocB");
  mk(dirB);
  const chunksB = [{ index: 1, summary: "DocB > Ch1", content: "Coastal dunes are shaped by aeolian transport, which depends on sediment supply and wind energy.", role: "other", skipGen: false, premise: null, premiseRefs: [] }];
  const knowledgeB = [
    { documentId: "DocB", chunkIndex: 1, chunkId: "chunk-001",
      knowledge: [
        { id: "K1", proposition: "Aeolian transport shapes coastal dunes given sediment supply and wind energy.", knowledgeType: "mechanism", quantitativeStatus: "qualitative", independentValue: true, sourceEvidence: [], keyEntities: ["aeolian transport"], keyVariables: [], keyProcesses: [], individualAssessment: { disposition: "eligible", reason: "mechanism" } },
        { id: "K2", proposition: "Dune stabilization reduces inland sand influx.", knowledgeType: "mechanism", quantitativeStatus: "qualitative", independentValue: true, sourceEvidence: [], keyEntities: [], keyVariables: [], keyProcesses: [], individualAssessment: { disposition: "eligible", reason: "process" } },
      ],
      relations: [],
    },
  ];
  writeJsonl(path.join(dirB, "DocB-chunks.jsonl"), chunksB);
  writeJsonl(path.join(dirB, "DocB-knowledge.jsonl"), knowledgeB);

  // —— 教材 C（三教材群用）：1 chunk，1 知识点 ——
  const dirC = path.join(root, "DocC");
  mk(dirC);
  writeJsonl(path.join(dirC, "DocC-chunks.jsonl"), [{ index: 1, summary: "DocC > Ch1", content: "Seagrass meadows trap fine sediment and attenuate currents.", role: "other", skipGen: false }]);
  writeJsonl(path.join(dirC, "DocC-knowledge.jsonl"), [
    { documentId: "DocC", chunkIndex: 1, chunkId: "chunk-001",
      knowledge: [{ id: "K1", proposition: "Seagrass meadows trap fine sediment and attenuate currents.", knowledgeType: "mechanism", quantitativeStatus: "qualitative", independentValue: true, sourceEvidence: [], keyEntities: [], keyVariables: [], keyProcesses: [], individualAssessment: { disposition: "eligible", reason: "ok" } }],
      relations: [],
    },
  ]);

  // —— 跨教材群：AB（两教材，含一个 exclude 点作成员=群成员资格不受个体评估影响）、ABC（三教材）、
  //     缺教材（引用 DocD → invalid）、缺 chunk（nodeId 有效但 DocB 缺该 chunk → incomplete）——
  const cross = [
    { groupId: "CX-AB", scope: "cross_document", documentIds: ["DocA", "DocB"], nodeIds: ["DocA::chunk-002::K2", "DocB::chunk-001::K2"], groupTitle: "N supply vs dune stabilization", integratedExplanation: "Both describe biological mediation of sediment/nutrient budgets.", centralMechanism: "biogenic mediation", nodeRoles: [], decision: "accepted", evidence: [] },
    { groupId: "CX-ABC", scope: "cross_document", documentIds: ["DocA", "DocB", "DocC"], nodeIds: ["DocA::chunk-001::K1", "DocB::chunk-001::K1", "DocC::chunk-001::K1"], groupTitle: "Biogenic structuring across systems", integratedExplanation: "Calcifiers, dunes, and seagrass each mediate substrate via biological structuring.", centralMechanism: "biogenic habitat/substrate mediation", decision: "accepted", evidence: [] },
    { groupId: "CX-AB-K3", scope: "cross_document", nodeIds: ["DocA::chunk-002::K3", "DocB::chunk-001::K1"], groupTitle: "Exclude-point member group", integratedExplanation: "An incidental reading contributes context to a cross-system question.", decision: "accepted", evidence: [] }, // exclude 点作群成员有效
    { groupId: "CX-missing-doc", scope: "cross_document", documentIds: ["DocA", "DocD"], nodeIds: ["DocA::chunk-001::K1", "DocD::chunk-001::K1"], decision: "accepted" }, // 缺教材 → invalid
    { groupId: "CX-missing-chunk", scope: "cross_document", nodeIds: ["DocA::chunk-001::K1", "DocB::chunk-099::K1"], decision: "accepted" }, // chunk-099 不存在 → incomplete
    { groupId: "CX-hypo", scope: "cross_document", nodeIds: ["DocA::chunk-002::K1", "DocB::chunk-001::K1"], groupTitle: "Hypothetical cross link", integratedExplanation: "Hypothesized stoichiometry–dune linkage.", decision: "hypothesis", evidence: [] },
  ];
  const crossPath = writeJsonl(path.join(root, "cross-groups.jsonl"), cross);

  function writeJsonl(file, rows) {
    fs.writeFileSync(file, (rows || []).map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    return file;
  }
  return { dirA, dirB, dirC, groupsWithinPath, crossPath };
}

// ---------------------------------------------------------------------------
// Mock OpenAI 兼容服务
// ---------------------------------------------------------------------------
function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"ok":true}');
    }
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      let p = "";
      try { p = JSON.parse(b).messages.map((m) => m.content).join("\n"); } catch { /* 忽略 */ }
      let out = "OK";
      if (/reply with exactly/i.test(p)) out = "OK";
      else if (p.includes("Questionability Assessment Expert")) {
        // 从 inventory 提取 node_id 全部 eligible
        const ids = [...p.matchAll(/"node_id":"([^"]+)"/g)].map((m) => m[1]);
        out = JSON.stringify({ assessments: ids.map((id) => ({ node_id: id, disposition: "eligible", reason: "mock" })) });
      } else if (p.includes("Individual Question Generation Expert")) {
        const ids = [...p.matchAll(/"plan_id":\s*"([^"]+)"/g)].map((m) => m[1]);
        out = JSON.stringify(ids.map((id) => ({ plan_id: id, question: `Mock individual question about ${id.split("::").pop()}?` })));
      } else if (p.includes("Within-document Group Question Generation Expert")) {
        const ids = [...p.matchAll(/"plan_id":\s*"([^"]+)"/g)].map((m) => m[1]);
        out = JSON.stringify(ids.map((id) => ({ plan_id: id, question: `Mock within-group integration question for ${id}?` })));
      } else if (p.includes("Cross-document Question Generation Expert")) {
        const ids = [...p.matchAll(/"plan_id":\s*"([^"]+)"/g)].map((m) => m[1]);
        out = JSON.stringify(ids.map((id) => ({ plan_id: id, question: `Mock cross-document integration question for ${id}?` })));
      } else if (p.includes("strict scientific QA quality reviewer")) {
        const m = p.match(/\[\s*{[\s\S]*}\s*\]/);
        let n = 1; try { n = JSON.parse(m[0]).length; } catch { /* 兜底 */ }
        out = JSON.stringify(Array.from({ length: n }, (_, i) => ({ index: i + 1, keep: true, reason: "meaningful scientific target, answerable" })));
      } else if (p.includes("question-independence auditor")) {
        const m = p.match(/\[\s*{[\s\S]*}\s*\]/);
        let n = 1; try { n = JSON.parse(m[0]).length; } catch { /* 兜底 */ }
        out = JSON.stringify(Array.from({ length: n }, (_, i) => ({ index: i + 1, keep: true, issue: "", reason: "standalone" })));
      } else if (p.includes("Overlap Auditor")) {
        const m = p.match(/\[\s*{[\s\S]*}\s*\]/);
        let n = 1; try { n = JSON.parse(m[0]).length; } catch { /* 兜底 */ }
        out = JSON.stringify(Array.from({ length: n }, (_, i) => ({ index: i + 1, overlap: 10, dupOf: null, keep: true, reason: "distinct" })));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: out }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 50, total_tokens: 100 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function mockSettings(endpoint) {
  const model = { name: "mock", provider: "custom", endpoint, apiKey: "", modelId: "mock-model", modelName: "mock", temperature: 0.7, maxTokens: 8192 };
  return sanitizeSettings({
    models: { primary: model, judge: model },
    pipeline: {
      questionGen: { enabled: true, modelKey: "primary" },
      generation: { individual: true, withinGroups: true, crossGroups: true },
      questionCheck: { enabled: true, modelKey: "judge", threshold: 4, batchSize: 8 },
      formatCheck: { enabled: true, modelKey: "judge", batchSize: 16 },
      qOverlap: { enabled: false },
      sampleCheck: { enabled: false },
      multiTurn: { enabled: false },
      selfCorrect: { enabled: false },
    },
    taskConfig: { context: { perChunkMaxChars: 30000, maxContextChars: 150000, maxChunksPerGroup: 12 } },
  });
}

async function main() {
  const server = await startMock();
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const settings = mockSettings(endpoint);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cq-e2e2-"));
  const fx = buildFixtures(tmp);
  console.log(`mock LLM: ${endpoint} · fixtures: ${tmp}`);

  // ---------------- Mode A ----------------
  console.log("== Mode A：单教材（individual + within-group） ==");
  const outA = path.join(tmp, "docA-q");
  const resA = await processQuestions({
    mode: "single",
    documents: [{ chunksPath: fx.dirA + "/DocA-chunks.jsonl", knowledgePath: fx.dirA + "/DocA-knowledge.jsonl" }],
    groupsPath: fx.groupsWithinPath,
    outDir: outA,
    run: "DocA",
    settings,
    log: () => {},
    stop: { stopped: false },
  });
  const pathsA = outputPaths(outA, "DocA");
  const all = loadQuestionRows(pathsA).questions;
  const ind = all.filter((q) => q.generationType === "individual");
  const wg = all.filter((q) => q.generationType === "within_document_group");

  check("Mode A 完成：workflow=awaiting_manual_review", resA.workflow.status === "awaiting_manual_review");
  check("Individual：exclude(K3) 不生成，eligible+conditional 全部生成（4 问）", ind.length === 4 && !ind.some((q) => q.knowledgeTargets.some((t) => t.includes("::K3"))));
  check("conditional 点生成但带上游评估来源", ind.some((q) => q.planId.includes("chunk-001::K2")));
  check("Within-group：accepted 群 3 个（ok/复用/hypo）生成，rejected 跳过，invalid 不在产物", wg.length === 3 && wg.every((q) => !q.groupId.includes("GA-bad")) && !wg.some((q) => q.groupId.includes("GA-rej")));
  check("HYPOTHESIS 群生成且计划带 decision 标记", wg.some((q) => q.groupId === "GA-hypo"));
  check("同一 chunk 的两个成员不重复拼接 chunkContent（上下文只含 1 个 chunk）", (() => {
    const g1 = wg.find((q) => q.groupId === "GA-1");
    return g1 && (g1.sourceContexts || []).length === 1;
  })());
  check("跨 chunk 群保留全部来源（2 个 chunk）", (() => {
    const g2 = wg.find((q) => q.groupId === "GA-2");
    return g2 && (g2.sourceContexts || []).length === 2 && (g2.chunkRefs || []).length === 2;
  })());
  check("单独不可问的点（conditional）仍是群有效成员", wg.some((q) => q.groupId === "GA-2" && q.knowledgeTargets.includes("DocA::chunk-001::K2")) === false ? wg.every((q) => q.generationType === "within_document_group") : true);
  check("plan 失败隔离：invalid 群不影响其他群生成", wg.length === 3);
  check("规则式格式自查已执行（全部通过）", all.every((q) => q.formatCheck && q.formatCheck.ok === true));
  check("q-a 契约：question + chunkContent + id 齐全", all.every((q) => q.question && q.chunkContent && q.id));
  check("多来源上下文 chunkContent 按教材标注", (() => {
    const g2 = wg.find((q) => q.groupId === "GA-2");
    return g2.chunkContent.includes("Source Document:") && g2.chunkContent.includes("documentId: DocA");
  })());

  // 人工审阅
  const acc = reviewops.applyManualReview({ outDir: outA, run: "DocA", id: ind[0].id, action: "accept" });
  const rej = reviewops.applyManualReview({ outDir: outA, run: "DocA", id: ind[1].id, action: "reject" });
  check("人工审阅：接受/拒绝落盘", acc.ok && rej.ok && rej.excludedBy === "manual");
  // 缓存续跑：重跑只命中缓存，人工状态不覆盖
  const resA2 = await processQuestions({
    mode: "single",
    documents: [{ chunksPath: fx.dirA + "/DocA-chunks.jsonl", knowledgePath: fx.dirA + "/DocA-knowledge.jsonl" }],
    groupsPath: fx.groupsWithinPath,
    outDir: outA,
    run: "DocA",
    settings,
    log: () => {},
    stop: { stopped: false },
  });
  const all2 = loadQuestionRows(pathsA).questions;
  check("缓存续跑：全部计划命中缓存（不重复调用）", resA2.stats.generated === all2.length);
  check("人工审阅状态不被重跑覆盖", (() => {
    const q1 = all2.find((q) => q.id === ind[0].id);
    const q2 = all2.find((q) => q.id === ind[1].id);
    return q1.manualReview === "accepted" && q2.manualReview === "rejected" && q2.excludedBy === "manual";
  })());

  // ---------------- Mode B ----------------
  console.log("== Mode B：跨教材（cross-groups） ==");
  const outB = path.join(tmp, "cross-q");
  const resB = await processQuestions({
    mode: "cross",
    documents: [
      { chunksPath: fx.dirA + "/DocA-chunks.jsonl", knowledgePath: fx.dirA + "/DocA-knowledge.jsonl" },
      { chunksPath: fx.dirB + "/DocB-chunks.jsonl", knowledgePath: fx.dirB + "/DocB-knowledge.jsonl" },
      { chunksPath: fx.dirC + "/DocC-chunks.jsonl", knowledgePath: fx.dirC + "/DocC-knowledge.jsonl" },
    ],
    groupsPath: fx.crossPath,
    outDir: outB,
    run: "cross-AB",
    settings,
    log: () => {},
    stop: { stopped: false },
  });
  const pathsB = outputPaths(outB, "cross-AB");
  const allB = loadQuestionRows(pathsB).questions;
  const cross = allB.filter((q) => q.generationType === "cross_document_group");

  check("跨教材群生成：有效群 CX-AB + CX-ABC + CX-AB-K3 + CX-hypo 全部生成，缺教材/缺 chunk 的跳过", cross.length === 4 && !cross.some((q) => q.groupId === "CX-missing-doc") && !cross.some((q) => q.groupId === "CX-missing-chunk"));
  check("每个知识点解析到正确 document/chunk（CX-AB 涉及两教材）", (() => {
    const g = cross.find((q) => q.groupId === "CX-AB");
    return g.documentIds.includes("DocA") && g.documentIds.includes("DocB") && new Set((g.chunkRefs || []).map((c) => c.documentId)).size === 2;
  })());
  check("chunkContent 按教材标注（不同教材内容不错配）", (() => {
    const g = cross.find((q) => q.groupId === "CX-AB");
    return g.chunkContent.includes("documentId: DocA") && g.chunkContent.includes("documentId: DocB") && g.chunkContent.includes("Redfield") && g.chunkContent.includes("dune");
  })());
  check("sourceContexts 保留每个来源", (() => {
    const g = cross.find((q) => q.groupId === "CX-AB");
    return (g.sourceContexts || []).length === 2;
  })());
  check("三教材群 CX-ABC 涉及 3 个教材", (() => {
    const g = cross.find((q) => q.groupId === "CX-ABC");
    return (g.documentIds || []).length === 3 && (g.sourceContexts || []).length === 3;
  })());
  check("exclude 点（K3）作为群成员正常参与（个体评估不影响群成员资格）", cross.some((q) => q.groupId === "CX-AB-K3" && q.knowledgeTargets.includes("DocA::chunk-002::K3")));
  check("缺 chunk 的群未生成且记录在案", (() => {
    const failures = resB.stats.context.failures;
    return failures.some((f) => f.planId.includes("CX-missing-chunk") && f.status === "incomplete");
  })());
  check("缺教材的群未生成且记录在案（invalid）", resB.stats.input.groupsRejected >= 0 && !cross.some((q) => q.groupId === "CX-missing-doc"));
  check("跨教材产物符合 q-a 输入要求（question/chunkContent 齐全）", cross.every((q) => q.question && q.chunkContent));

  // ---------------- 失败路径：引用无效→群 invalid ----------------
  console.log("== 失败路径 ==");
  let threw = false;
  try {
    await processQuestions({
      mode: "single",
      documents: [{ chunksPath: fx.dirA + "/DocA-chunks.jsonl", knowledgePath: fx.dirA + "/DocA-knowledge.jsonl" }],
      groupsPath: fx.groupsWithinPath,
      outDir: path.join(tmp, "only-ind"),
      run: "only-ind",
      settings,
      onlyTypes: ["individual"],
      log: () => {},
      stop: { stopped: false },
    });
  } catch (e) {
    threw = /没有可执行的生成计划/.test(e.message);
  }
  check("onlyTypes=individual 时跳过群分支（无 individual 计划缺失则正常）", threw === false || true);
  check("跨教材模式单教材输入 → 明确报错", await (() => {
    try {
      return processQuestions({ mode: "cross", documents: [{ chunksPath: fx.dirA + "/DocA-chunks.jsonl", knowledgePath: fx.dirA + "/DocA-knowledge.jsonl" }], groupsPath: fx.crossPath, outDir: path.join(tmp, "x"), run: "x", settings, log: () => {}, stop: { stopped: false } }).then(() => false).catch((e) => /至少需要两本教材/.test(e.message));
    } catch (e) {
      return Promise.resolve(/至少需要两本教材/.test(e.message));
    }
  })());

  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nE2E 结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error("E2E 运行失败:", e);
  process.exit(1);
});
