"use strict";

/**
 * chunks-q 下游问题生成管线：消费上游 chunks/knowledge/groups，
 * 生成 Individual / Within-group / Cross-group 问题。
 */

const fs = require("fs");
const path = require("path");
const { storePool } = require("./cachestore");
const basicDedup = require("./basic-dedup");
const qcoverage = require("./qcoverage");
const crypto = require("crypto");

const { chatCompletion, newTokenStats, recordUsage, preflightModel } = require("./llm");
const {
  FORMAT_CHECK_PROMPT, QCHECK_PROMPT, OVERLAP_PROMPT, OVERLAP_GLOBAL_PROMPT,
  SAMPLE_COMPARE_PROMPT, FOLLOWUP_PROMPT,
  INDIVIDUAL_GENERATION_PROMPT_EN,
  INDIVIDUAL_BASIC_GENERATION_PROMPT_EN, WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  extractJson, fillTemplate,
} = require("./prompts");
const { buildBasicQuestionPlans } = require("./basic-plans");
const { autoEvidence, verifyQuote, seededShuffle, batchesOf } = require("./qutil");
const { GENERATION_TYPE_ALIASES, ROLE_LABELS, trackForKnowledgeTargets } = require("./ga");
const { chunksStem, outputPaths } = require("./scanner");
const { loadChunksFile, loadQuestionsFile, writeReviewFile } = require("./review");
const { buildAuditData, writeAuditFiles } = require("./audit");
const { writeStatusFile } = require("./statusfile");
const { writeBrowseFile } = require("./browsemd");
const { sleep, nowIso } = require("./util");
const { loadInputSet } = require("./input/input-adapter");
const { buildIndividualContextPacket, buildGroupContextPacket, resolveGroupMembers, DEFAULT_CONTEXT_OPTIONS } = require("./input/source-resolver");
const {
  md5, modelSignature, assignQuestionShares,
  runIndividualGeneration, runGroupGeneration,
} = require("./generation");

function md5s(s) {
  return crypto.createHash("md5").update(String(s)).digest("hex");
}

const PIPELINE_VERSION = "downstream-qgen-v1";
const CACHE_VERSION = "qgen-v1";
const ANGLE_CYCLE = { math: ["premise", "whatif", "deepen"], "non-math": ["premise", "deepen", "transfer"] };

// ---------------------------------------------------------------------------
// 规则式格式自查（零 LLM）
// ---------------------------------------------------------------------------

const FORMAT_VIOLATION_PATTERNS = [
  { re: /\b(in|from|according to|based on)\s+the\s+(passage|text|textbook|book|chapter|section|paragraph|excerpt|fragment|article|paper|document|source|material)\b/i, label: "in/from the passage·text 等来源指向" },
  { re: /\b(this|that|above|following)\s+(passage|text|textbook|book|chapter|section|paragraph|excerpt|fragment)\b/i, label: "this/the passage·text 等来源指向" },
  { re: /\bthe\s+(passage|text|fragment|excerpt|article)\s+(state|states|describe|describes|mention|mentions|define|defines|explain|explains|say|says|note|notes|claim|claims|argue|argues|discuss|discusses|provide|provides|give|gives|indicate|indicates)\b/i, label: "the passage states 类表述" },
  { re: /\b(the|this|that)\s+passage\s+(characteriz\w*|portray\w*|summariz\w*|outlin\w*|present\w*|describ\w*|discuss\w*|explain\w*|state\w*|show\w*|indicat\w*|suggest\w*)\b/i, label: "the passage characterize/summarize 等文档指代" },
  { re: /\bsynthesiz\w*\s+(the|this|that)\s+passage\b/i, label: "synthesizing the passage" },
  { re: /\b(mentioned|described|stated|shown|discussed|defined)\s+(above|in the text|in the passage|earlier|previously)\b/i, label: "described above 类表述" },
  { re: /\b(according to|in)\s+(the\s+)?(author|authors|writer|paper|article|study|book|textbook)\b/i, label: "according to the paper/author 类表述" },
  { re: /\b(figure|fig\.?|table|equation|eq\.?|section|chapter)\s*\d+([\-.]\d+)?\b/i, label: "图表/公式/章节编号引用" },
  { re: /(文中|原文|本段|该段|这段文字|这段文本|如上所述|上述内容|上述文本|如前所述|下述|本书|本教材|教材中|本章|本节|该节|该章|章节中|图\s*\d|表\s*\d)/, label: "文中/本段/本章 等来源指向" },
];

function formatCheckQuestion(question) {
  const text = String(question || "");
  const hits = FORMAT_VIOLATION_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.label);
  return hits.length ? { ok: false, hits } : { ok: true };
}

function runFormatCheck(questions) {
  for (const q of questions || []) q.formatCheck = formatCheckQuestion(q.question);
}

// ---------------------------------------------------------------------------
// 行构造
// ---------------------------------------------------------------------------

function buildChunkContent(packet) {
  const byDoc = new Map();
  for (const c of packet.chunksUsed) {
    if (!byDoc.has(c.documentId)) byDoc.set(c.documentId, []);
    byDoc.get(c.documentId).push(c);
  }
  const parts = [];
  for (const [documentId, list] of byDoc) {
    const title = (packet.members.find((m) => m.documentId === documentId) || {}).documentTitle || documentId;
    for (const c of list) {
      const chap = c.chapterPath && c.chapterPath.length ? c.chapterPath.join(" > ") : "";
      parts.push([
        `--- Source Document: ${title} (documentId: ${documentId}) ---`,
        chap ? `[Chapter: ${chap}]` : "",
        `[chunkId: ${c.chunkId}]`,
        c.premise ? `[Premises from earlier sections]\n${c.premise}` : "",
        c.content,
        c.truncated ? `…[truncated, ${c.droppedChars} chars omitted]` : "",
      ].filter(Boolean).join("\n"));
    }
  }
  return parts.join("\n\n");
}

function toQuestionRow(q, i, run) {
  const alias = GENERATION_TYPE_ALIASES[q.generationType] || "general";
  const packet = q.packet;
  const primary = packet.members[0];
  return {
    id: `${run}-q${i + 1}`,
    question: q.question,
    aspect: q.aspect || null,
    mathTargetId: q.mathTargetId || null,
    label: "",
    gaPair: alias,
    perspective: alias,
    generationType: q.generationType,
    questionLevel: q.generationType === "individual_basic" ? "basic" : "advanced",
    scope: q.scope,
    groupSize: (q.knowledgeTargets || []).length,
    groupId: q.groupId || null,
    groupTitle: q.groupTitle || null,
    planId: q.planId,
    knowledgeTargets: q.knowledgeTargets || [],
    documentIds: q.documentIds || [],
    chunkRefs: packet.chunksUsed.map((c) => ({ documentId: c.documentId, chunkId: c.chunkId, chunkIndex: c.chunkIndex })),
    sourceContexts: packet.chunksUsed.map((c) => ({
      documentId: c.documentId,
      documentTitle: (packet.members.find((m) => m.documentId === c.documentId) || {}).documentTitle || c.documentId,
      chunkId: c.chunkId,
      chapterPath: c.chapterPath || [],
      content: c.content,
      truncated: !!c.truncated,
    })),
    manualReview: null,
    track: q.track || "non-math",
    turn: 1, followTo: null, followKind: null, series: null, seriesTurn: null, tempId: null,
    chunkIndex: primary.chunkIndex,
    chunkName: primary.chapterPath && primary.chapterPath.length ? primary.chapterPath.join(" > ") : `${primary.documentId} / ${primary.chunkId}`,
    chunkContent: q.chunkContent || "",
    evidence: q.evidence || null,
    evidenceQuotes: q.evidenceQuotes || null,
    qCheck: null, qOverlap: null, qOverlapGlobal: null,
    formatCheck: null, formatLlm: null, sampleCheck: null,
    tokens: q.tokens || null,
    excluded: false, excludedBy: null, exclusionReason: null,
  };
}

// ---------------------------------------------------------------------------
// 计划构建
// ---------------------------------------------------------------------------

function buildGenerationPlans(inputSet, settings) {
  const ctxOpt = { ...DEFAULT_CONTEXT_OPTIONS, ...(settings.taskConfig?.context || {}) };
  const plans = [];
  const packets = new Map();
  for (const [, node] of inputSet.nodes) {
    const plan = {
      planId: `ind::${node.nodeId}`, generationType: "individual", scope: "single_document",
      groupId: null, documentIds: [node.documentId], nodeIds: [node.nodeId],
      disposition: (node.individualAssessment && node.individualAssessment.disposition) || "conditional",
    };
    const packet = buildIndividualContextPacket({ plan, node, indexes: inputSet.indexes, options: ctxOpt });
    plans.push(plan);
    packets.set(plan.planId, packet);
    // 基础问计划（Basic batch）：每个概念槽一个计划，与个体问共享同一上下文包；
    // disposition 沿用知识点评估（生成阶段同样排除 exclude）。
    const disposition = (node.individualAssessment && node.individualAssessment.disposition) || "conditional";
    for (const slot of buildBasicQuestionPlans(node)) {
      const bPlan = {
        planId: `bas::${node.nodeId}#${slot.slotIdx}`, generationType: "individual_basic", scope: "single_document",
        groupId: null, documentIds: [node.documentId], nodeIds: [node.nodeId],
        basicConcept: slot.concept, disposition,
      };
      plans.push(bPlan);
      packets.set(bPlan.planId, packet);
    }
  }
  // 数学知识目标 → 多学习目标规划（aspect；确定性派生：源文本支撑什么方面才规划什么问题）
  const ASPECT_DIRECTIVES = {
    mathematical_expression: "Ask the learner to state or write the mathematical expression/formula itself and what relationship it asserts. The expected answer must contain the actual equation or its precise verbal equivalent, not only a conceptual description.",
    term_meaning: "Ask about the physical meaning of individual terms or symbols in the equation.",
    derivation: "Ask how this equation or result is derived — the key logical or mathematical steps leading to it.",
    assumptions: "Ask which assumptions or approximations the derivation or the relationship relies on.",
    applicability: "Ask under which conditions the relationship or model applies, and where it fails or must not be used.",
    variable_effects: "Ask how the variables quantitatively influence the predicted result (direction and scaling of the dependence).",
    limiting_case: "Ask about the simplified form or limiting case of the relationship and what it implies physically.",
  };
  const ASPECTS_BY_TYPE = {
    governing_equation: ["mathematical_expression", "term_meaning", "applicability"],
    quantitative_relationship: ["mathematical_expression", "variable_effects"],
    derivation: ["derivation"],
    assumption_set: ["assumptions"],
    applicability: ["applicability"],
    limiting_case: ["limiting_case"],
    empirical_relation: ["mathematical_expression", "applicability"],
    scaling_relation: ["mathematical_expression", "variable_effects"],
    other_mathematical: ["mathematical_expression"],
  };
  // aspect 优先级（超出上限时保高优先级）：表达式 > 推导 > 适用 > 项含义 > 变量影响 > 极限情形
  const ASPECT_PRIORITY = ["mathematical_expression", "derivation", "applicability", "assumptions", "term_meaning", "variable_effects", "limiting_case"];
  // 数学计划锚点：优先按证据/公式在 chunk 中的位置就近匹配知识点（上游 linked_points 偶有错标，
  // 位置邻近可自动校正——数学内容属于谁，由"它的公式出现在谁的证据旁边"决定）；
  // 无法定位时回退 linked_points → 块内首个知识点。
  const mathPlanNode = (mt) => {
    const chunk = inputSet.indexes.chunkByKey.get(`${mt.documentId}::${mt.chunkId}`);
    const content = chunk ? String(chunk.content || "") : "";
    const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
    // 归一化映射查找（证据/公式常跨行，原文 indexOf 归一化串必失败 → 建 norm 映射后定位再回映原位置）
    let normInfo = null;
    const normMapOf = () => {
      if (normInfo) return normInfo;
      let out = "";
      const map = [];
      for (let i = 0; i < content.length; i++) {
        const ch = content[i];
        if (/\s/.test(ch)) {
          if (out.endsWith(" ")) continue;
          out += " ";
          map.push(i);
        } else {
          out += ch;
          map.push(i);
        }
      }
      normInfo = { text: out, map };
      return normInfo;
    };
    const posAll = (quotes) => {
      const out = [];
      for (const q of quotes || []) {
        // sourceEvidence 元素经 schema 归一化为 { quote, ... } 对象（数学目标侧可能仍是纯字符串）
        const text = q && typeof q === "object" ? q.quote : q;
        const at = normMapOf().text.indexOf(norm(text));
        if (at >= 0) out.push(normMapOf().map[at]);
      }
      return out;
    };
    // 双向最小距离：M 的任一引用位置 vs KP 的任一证据位置取最近（用全部位置而非最早位置，
    // 避免多证据知识点（如 K7 的两条证据相距 1400 字符）因首条证据远而错判）
    const mPosList = posAll([...(mt.sourceEvidence || []), ...(mt.equations || [])]);
    if (mPosList.length) {
      let bestId = null;
      let bestDist = Infinity;
      for (const node of inputSet.nodesByChunk.get(mt.chunkId) || []) {
        for (const p of posAll(node.sourceEvidence || [])) {
          for (const m of mPosList) {
            const dist = Math.abs(p - m);
            if (dist < bestDist) {
              bestDist = dist;
              bestId = node.nodeId;
            }
          }
        }
      }
      if (bestId) return bestId;
    }
    for (const rid of mt.linkedPoints || []) {
      const nid = `${mt.documentId}::${mt.chunkId}::${rid}`;
      if (inputSet.nodes.has(nid)) return nid;
    }
    const first = (inputSet.nodesByChunk.get(mt.chunkId) || [])[0];
    return first ? first.nodeId : null;
  };
  for (const [, mt] of inputSet.mathTargets || new Map()) {
    const anchorNodeId = mathPlanNode(mt);
    if (!anchorNodeId) continue; // 该块没有任何知识点可锚定（罕见）：跳过，审计仍可见
    const anchor = inputSet.nodes.get(anchorNodeId);
    let aspects = [...(ASPECTS_BY_TYPE[mt.type] || ASPECTS_BY_TYPE.other_mathematical)];
    // 源文本展示了推导步 → 任何类型都派生 derivation（此前仅 type=derivation 派生，推导问稀缺的主因）
    if (mt.derivationSteps.length && !aspects.includes("derivation")) aspects.push("derivation");
    if (!mt.derivationSteps.length) aspects = aspects.filter((a) => a !== "derivation");
    if (!mt.assumptions.length) aspects = aspects.filter((a) => a !== "assumptions");
    if (!mt.equations.length) aspects = aspects.filter((a) => a !== "term_meaning");
    if (!mt.variables.length || mt.variables.length < 2) aspects = aspects.filter((a) => a !== "variable_effects");
    if (!mt.applicability) aspects = aspects.filter((a) => a !== "applicability");
    // 每目标 ≤3 个 aspect（按学习价值优先级保序，防止知识点名下问题过度展开）
    aspects = [...new Set(aspects)].sort((a, b) => ASPECT_PRIORITY.indexOf(a) - ASPECT_PRIORITY.indexOf(b)).slice(0, 3);
    for (const aspect of aspects) {
      const plan = {
        planId: `mt::${mt.nodeId}#${aspect}`, generationType: "individual", scope: "single_document",
        groupId: null, documentIds: [mt.documentId], nodeIds: [anchorNodeId],
        disposition: (anchor.individualAssessment && anchor.individualAssessment.disposition) || "conditional",
        aspect, mathTargetId: mt.nodeId,
        focusDirective: `${ASPECT_DIRECTIVES[aspect]} Mathematical target [${mt.rawId} · ${mt.type}]: ${mt.statement}${(mt.equations || []).length ? " Equations: " + mt.equations.join(" ; ") : ""}${(mt.assumptions || []).length ? " Assumptions: " + mt.assumptions.join(" ; ") : ""}${(mt.derivationSteps || []).length ? " Derivation steps: " + mt.derivationSteps.join(" -> ") : ""}${mt.applicability ? " Applicability: " + mt.applicability : ""}`,
      };
      plans.push(plan);
      packets.set(plan.planId, packets.get(`ind::${anchorNodeId}`) || buildIndividualContextPacket({ plan, node: anchor, indexes: inputSet.indexes, options: ctxOpt }));
    }
  }
  for (const g of inputSet.groups) {
    if (g.decision === "rejected" || !g.nodeIds || g.nodeIds.length < 2) continue;
    const members = resolveGroupMembers(g, inputSet.indexes);
    // generationType 按群 nodeIds 中嵌套的 documentId 前缀决定（不依赖 chunk 是否可解析）
    const nodeIdDocs = new Set();
    for (const nid of g.nodeIds) {
      const prefix = nid.split("::")[0];
      if (prefix) nodeIdDocs.add(prefix);
    }
    const gt = nodeIdDocs.size >= 2 ? "cross_document_group" : "within_document_group";
    const plan = { planId: `${gt === "cross_document_group" ? "cg" : "wg"}::${g.groupId}`, generationType: gt, scope: gt === "cross_document_group" ? "cross_document" : "within_document", groupId: g.groupId, groupTitle: g.groupTitle || "", documentIds: g.documentIds || memberDocs, nodeIds: g.nodeIds, decision: g.decision };
    if (members.missingNodeIds.length) {
      packets.set(plan.planId, { plan, group: g, status: "incomplete", reason: `引用了 ${members.missingNodeIds.length} 个无法解析的知识点` });
      plans.push(plan); continue;
    }
    const packet = buildGroupContextPacket({ plan, group: g, members: members.members, indexes: inputSet.indexes, options: ctxOpt });
    plans.push(plan);
    packets.set(plan.planId, packet);
  }
  return { plans, packets };
}

// ---------------------------------------------------------------------------
// 计划缓存
// ---------------------------------------------------------------------------

function planCacheKey(o) {
  return md5s([CACHE_VERSION, o.plan.generationType, o.plan.planId, o.packet && o.packet.contextHash ? o.packet.contextHash : "nc", o.promptMd5s[o.plan.generationType] || "", o.modelSig, PIPELINE_VERSION, o.run].join("|"));
}
function planCacheFile(dir, key) { return path.join(dir, `plan-${key}-${CACHE_VERSION}.json`); }
// 计划缓存合并（统一目录约定）：<partsDir>/plans-cache.jsonl（不再产生 plan-<key>-<版本>.json 单文件；旧单文件只读回退）
const planCacheStores = storePool();
function planStore(dir) { return planCacheStores(dir, "plans-cache.jsonl", "planKey"); }
function writePlanCache(dir, key, d) { planStore(dir).put({ planKey: key, ...d }); }
function readPlanCache(dir, key) {
  const rec = planStore(dir).get(key);
  if (rec && rec.status === "completed" && rec.question) return rec;
  // 旧版单文件只读回退
  try { const f = JSON.parse(fs.readFileSync(planCacheFile(dir, key), "utf8")); return f && f.status === "completed" && f.question ? f : null; } catch { return null; }
}

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------

function buildStats({ rows = [], plans = [], packets = new Map(), inputSet = {}, contextFailures = 0, sampleSummary = null }) {
  const byGenerationType = {};
  for (const type of ["individual", "individual_basic", "within_document_group", "cross_document_group"]) {
    byGenerationType[type] = { plans: 0, generated: 0, kept: 0, excluded: 0, failed: 0 };
  }
  for (const p of plans) { if (byGenerationType[p.generationType]) byGenerationType[p.generationType].plans++; }
  for (const r of rows) {
    const g = byGenerationType[r.generationType];
    if (!g) continue;
    g.generated++;
    if (r.excluded) g.excluded++; else g.kept++;
  }
  const docQC = {};
  for (const r of rows) {
    if (r.excluded) continue;
    for (const d of new Set(r.documentIds || [])) docQC[d] = (docQC[d] || 0) + 1;
  }
  const mr = { accepted: 0, rejected: 0, edited: 0, pending: 0 };
  for (const r of rows) { const k = r.manualReview || "pending"; if (mr[k] !== undefined) mr[k]++; }
  const ps = {};
  for (const [, p] of packets) ps[p.status] = (ps[p.status] || 0) + 1;
  return {
    mode: inputSet.mode || "single",
    input: {
      documents: (inputSet.documents || []).map((d) => ({ documentId: d.documentId, chunks: d.chunks ? d.chunks.length : 0, knowledgePoints: d.knowledgeCount || 0 })),
      chunks: (inputSet.chunks || []).length,
      knowledgePoints: inputSet.nodes ? inputSet.nodes.size : 0,
      groupsInput: (inputSet.groups || []).length,
      groupsAccepted: (inputSet.groups || []).filter((g) => g.decision === "accepted").length,
      groupsRejected: (inputSet.groups || []).filter((g) => g.decision === "rejected").length,
      relationsLoaded: (inputSet.relations || []).length,
    },
    plans: { total: (plans || []).length },
    context: { packetStatuses: ps, failures: contextFailures },
    generated: (rows || []).length,
    kept: (rows || []).filter((q) => !q.excluded).length,
    excluded: (rows || []).filter((q) => q.excluded).length,
    excludedByFormat: (rows || []).filter((q) => q.excludedBy === "format").length,
    excludedByFormatLlm: (rows || []).filter((q) => q.excludedBy === "formatLlm").length,
    excludedByQCheck: (rows || []).filter((q) => q.excludedBy === "qCheck").length,
    excludedByOverlap: (rows || []).filter((q) => q.excludedBy === "overlap").length,
    excludedByOverlapGlobal: (rows || []).filter((q) => q.excludedBy === "overlapGlobal").length,
    excludedByManual: (rows || []).filter((q) => q.excludedBy === "manual").length,
    excludedByOrphan: (rows || []).filter((q) => q.excludedBy === "orphan").length,
    byGenerationType,
    documents: docQC,
    manualReview: mr,
    sampleCheck: sampleSummary || null,
  };
}

// ---------------------------------------------------------------------------
// 两个精简审阅 md
// ---------------------------------------------------------------------------

function fenceForMd(content) {
  const runs = String(content || "").match(/`{3,}/g) || [];
  const longest = runs.reduce((m, x) => Math.max(m, x.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

function questionsOnlyMarkdown(run, rows) {
  const basic = (rows || []).filter((r) => r.questionLevel === "basic");
  const advanced = (rows || []).filter((r) => r.questionLevel !== "basic");
  if (!basic.length) {
    const lines = [`# Questions: ${run}`, ""];
    advanced.forEach((r, i) => lines.push(`${i + 1}. ${r.question}`));
    lines.push("");
    return lines.join("\n") + "\n";
  }
  const lines = [`# Questions: ${run}`, "", `## Basic（基础问 · ${basic.length}）`, ""];
  basic.forEach((r, i) => lines.push(`B${i + 1}. ${r.question}`));
  lines.push("", `## Advanced（进阶问 · ${advanced.length}）`, "");
  advanced.forEach((r, i) => lines.push(`${i + 1}. ${r.question}`));
  lines.push("");
  return lines.join("\n") + "\n";
}

function questionsWithKnowledgeMarkdown(run, rows, knowledgeRows) {
  const lines = [`# Questions with Knowledge Traceability: ${run}`, ""];
  const kpByNode = new Map();
  if (knowledgeRows) {
    for (const kp of knowledgeRows) {
      kpByNode.set(kp.id, { proposition: kp.proposition, knowledgeType: kp.knowledgeType, chunkName: (kp.documentId || '') + ' / ' + (kp.chunkId || '') });
    }
  }
  (rows || []).forEach((r, i) => {
    lines.push(`## Q${i + 1}`);
    lines.push("");
    lines.push(r.question);
    lines.push("");
    const meta = [];
    meta.push(`generationType: ${r.generationType || "—"}`);
    if (r.questionLevel) meta.push(`level: ${r.questionLevel}`);
    if (r.groupId) meta.push(`group: ${r.groupId}${r.groupTitle ? `（${r.groupTitle}）` : ""}`);
    meta.push(`documents: ${(r.documentIds || []).join(", ") || "—"}`);
    meta.push(`chunks: ${(r.chunkRefs || []).map((c) => c.chunkId).join(", ") || "—"}`);
    lines.push(meta.join(" · "));
    lines.push("");
    const targets = r.knowledgeTargets || [];
    if (targets.length) {
      lines.push(`**Knowledge points (${targets.length}):**`);
      lines.push("");
      for (const t of targets) {
        const kp = kpByNode.get(t);
        if (kp) {
          lines.push(`- **${t}**: ${kp.proposition}`);
          lines.push(`  - type: ${kp.knowledgeType} · chunk: ${kp.chunkName}`);
        } else {
          lines.push(`- **${t}**: (proposition not found)`);
        }
      }
      lines.push("");
    }
    const scs = r.sourceContexts || [];
    if (scs.length) {
      lines.push(`**Source contexts (${scs.length}):**`);
      lines.push("");
      for (const sc of scs) {
        const fence = fenceForMd(sc.content);
        lines.push(`- ${sc.documentTitle || sc.documentId} · chunk ${sc.chunkId} · ${(sc.chapterPath || []).join(" > ") || "—"}`);
        lines.push("");
        lines.push(fence + "markdown");
        lines.push(sc.content);
        lines.push(fence);
        lines.push("");
      }
    }
    lines.push("---");
    lines.push("");
  });
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------

function loadQuestionRows(paths) {
  let questions = loadQuestionsFile(paths.qAll);
  let questionsFrom = "all";
  if (!questions.length && fs.existsSync(paths.q)) { questions = loadQuestionsFile(paths.q); questionsFrom = "kept"; }
  return { questions, questionsFrom };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function processQuestions({ mode, documents, groupsPath = "", relationsPath = "", outDir, run, settings, log = () => {}, stop = { stopped: false }, force = false, onlyTypes, onlyChunks = null }) {
  const started = Date.now();
  const paths = outputPaths(outDir, run);
  fs.mkdirSync(outDir, { recursive: true });
  const partsDir = path.join(outDir, run + "-q-parts");
  fs.mkdirSync(partsDir, { recursive: true });
  const signal = stop && stop.abort ? stop.abort.signal : undefined;
  const tokens = newTokenStats();
  const model = settings.models[settings.pipeline.questionGen?.modelKey || "primary"];
  if (!model) throw new Error("生成模型缺失");
  const judgeModel = settings.models[settings.pipeline.questionCheck?.modelKey] || settings.models.judge;
  const overlapModel = settings.models[settings.pipeline.qOverlap?.modelKey] || model;
  const sampleModel = settings.models[settings.pipeline.sampleCheck?.modelKey] || judgeModel;

  // 1. 输入适配
  log(`读取上游输入（mode=${mode}）…`);
  const inputSet = loadInputSet({ mode, documents, groupsPath, relationsPath, settings });
  const v = inputSet.validation;
  log(`输入完整性：${v.counts.documents} 教材 · ${v.counts.chunks} chunks · ${v.counts.knowledgePoints} 知识点 · 群 ${v.counts.groupsInput}（有效 ${v.counts.groupsValid}）`);
  if (mode === "cross" && documents.length < 2) throw new Error("跨教材模式至少需要两本教材");
  if (v.counts.knowledgePoints === 0) throw new Error("上游知识点为空");

  // 2. 计划构建
  const { plans, packets } = buildGenerationPlans(inputSet, settings);
  const typeEnabled = {
    individual: onlyTypes ? onlyTypes.includes("individual") : settings.pipeline.generation?.individual !== false,
    individual_basic: onlyTypes ? onlyTypes.includes("individual_basic") : settings.pipeline.generation?.individualBasic !== false,
    within_document_group: onlyTypes ? onlyTypes.includes("within_document_group") : mode === "single" ? settings.pipeline.generation?.withinGroups !== false : false,
    cross_document_group: onlyTypes ? onlyTypes.includes("cross_document_group") : mode === "cross",
  };
  const executable = plans.filter((p) => typeEnabled[p.generationType]);
  const readyPlans = executable.filter((p) => packets.get(p.planId) && packets.get(p.planId).status === "ready");
  const statusCounts = {};
  for (const p of executable) {
    const st = (packets.get(p.planId) || {}).status || "no_packet";
    statusCounts[st] = (statusCounts[st] || 0) + 1;
  }
  log(`生成计划：${executable.length} 个；就绪 ${statusCounts.ready || 0}，incomplete ${statusCounts.incomplete || 0}，overflow ${statusCounts.context_overflow || 0}`);
  if (!readyPlans.length) throw new Error("没有可执行的生成计划");

  // 定向重跑模式（onlyChunks）：只有目标 chunk 的 individual/individual_basic 计划参与生成与缓存，
  // 其余计划的问题行从既有 -q-all.jsonl 按 planId 原样携带（保留人工审阅与剔除状态）。
  const onlySet = Array.isArray(onlyChunks) && onlyChunks.length ? new Set(onlyChunks.map((n) => Number(n))) : null;
  const planChunkNum = (p) => {
    const m = /::chunk-(\d+)(?::|$)/i.exec(String((p.nodeIds && p.nodeIds[0]) || p.planId || ""));
    return m ? parseInt(m[1], 10) : null;
  };
  const isTargetPlan = (p) => !onlySet || ((p.generationType === "individual" || p.generationType === "individual_basic") && onlySet.has(planChunkNum(p)));
  if (onlySet) log(`定向重跑：仅 chunks ${[...onlySet].sort((a, b) => a - b).join(",")} 的 individual 计划重新生成，其余计划沿用既有问题行`);

  // 3. 预检
  log(`模型服务预检：${model.endpoint} …`);
  const probe = await preflightModel(model, { signal });
  if (!probe.ok) throw new Error(`模型服务预检失败（${probe.detail}）`);
  log(`模型服务预检通过`);

  // 4. 计划缓存
  const promptMd5s = {
    individual: md5s(INDIVIDUAL_GENERATION_PROMPT_EN),
    individual_basic: md5s(INDIVIDUAL_BASIC_GENERATION_PROMPT_EN),
    within_document_group: md5s(WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN),
    cross_document_group: md5s(CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN),
  };
  const modelSig = modelSignature(model);
  const cached = new Map();
  let cacheHits = 0;
  for (const plan of readyPlans) {
    if (!isTargetPlan(plan)) continue; // 定向模式：非目标计划不生成、不查缓存
    const packet = packets.get(plan.planId);
    const key = planCacheKey({ plan, packet, run, settings, model, modelSig, promptMd5s });
    if (!force) {
      const hit = readPlanCache(partsDir, key);
      if (hit) { cached.set(plan.planId, { ...hit, key, packet, plan, aspect: plan.aspect || null, mathTargetId: plan.mathTargetId || null }); cacheHits++; }
    }
  }
  const toGenerate = readyPlans.filter((p) => isTargetPlan(p) && !cached.has(p.planId));
  log(`计划缓存：命中 ${cacheHits}，需生成 ${toGenerate.length}`);

  // 5. 生成
  const individualPlans = toGenerate.filter((p) => p.generationType === "individual" && p.disposition !== "exclude");
  const basicPlans = toGenerate.filter((p) => p.generationType === "individual_basic" && p.disposition !== "exclude");
  const basicExcluded = toGenerate.filter((p) => p.generationType === "individual_basic" && p.disposition === "exclude");
  if (basicExcluded.length) log(`上游评估 exclude：${basicExcluded.length} 个基础问计划不生成（随知识点）`);
  const withinPlans = toGenerate.filter((p) => p.generationType === "within_document_group");
  const crossPlans = toGenerate.filter((p) => p.generationType === "cross_document_group");
  const excludedByAssessment = toGenerate.filter((p) => p.generationType === "individual" && p.disposition === "exclude");
  if (excludedByAssessment.length) log(`上游评估 exclude：${excludedByAssessment.length} 个知识点不生成`);

  const items = [];
  const planRecords = [];
  const promptAudit = { samples: [], instances: [] };
  const recordPrompt = (entry) => {
    if (!promptAudit.samples.some((s) => s.key === entry.key)) promptAudit.samples.push(entry);
    promptAudit.instances.push({ key: entry.key, groupId: entry.groupId || null, chunkKey: entry.chunkKey || null, md5: md5s(entry.prompt), chars: entry.prompt.length });
  };

  if (individualPlans.length) {
    log(`Individual 生成：${individualPlans.length} 个计划…`);
    const packetsById = new Map(individualPlans.map((p) => [p.planId, packets.get(p.planId)]));
    const r = await runIndividualGeneration({ plans: individualPlans, packets: packetsById, model, settings, tokens, log, stop, signal, onPrompt: recordPrompt });
    items.push(...r.items);
    for (const rec of r.planRecords) planRecords.push({ generationType: "individual", ...rec });
    for (const pr of r.prompts) recordPrompt(pr);
    for (const it of r.items) {
      const key = planCacheKey({ plan: it.plan, packet: it.packet, run, settings, model, modelSig, promptMd5s });
      writePlanCache(partsDir, key, { planId: it.planId, generationType: "individual", question: it.question, tokens: it.tokens || null, status: "completed", completedAt: nowIso(), aspect: it.plan.aspect || null, mathTargetId: it.plan.mathTargetId || null });
    }
  }
  if (basicPlans.length) {
    log(`Basic 生成：${basicPlans.length} 个基础问计划…`);
    const packetsById = new Map(basicPlans.map((p) => [p.planId, packets.get(p.planId)]));
    const r = await runIndividualGeneration({ plans: basicPlans, packets: packetsById, model, settings, tokens, log, stop, signal, onPrompt: recordPrompt, basic: true });
    items.push(...r.items);
    for (const rec of r.planRecords) planRecords.push({ generationType: "individual_basic", ...rec });
    for (const pr of r.prompts) recordPrompt(pr);
    for (const it of r.items) {
      const key = planCacheKey({ plan: it.plan, packet: it.packet, run, settings, model, modelSig, promptMd5s });
      writePlanCache(partsDir, key, { planId: it.planId, generationType: "individual_basic", question: it.question, tokens: it.tokens || null, status: "completed", completedAt: nowIso() });
    }
  }
  if (withinPlans.length) {
    log(`Within-group 生成：${withinPlans.length} 个群…`);
    const packetsById = new Map(withinPlans.map((p) => [p.planId, packets.get(p.planId)]));
    const r = await runGroupGeneration({ plans: withinPlans, packets: packetsById, model, generationType: "within_document_group", tokens, log, stop, signal, onPrompt: recordPrompt });
    items.push(...r.items);
    for (const rec of r.planRecords) planRecords.push({ generationType: "within_document_group", ...rec });
    for (const pr of r.prompts) recordPrompt(pr);
    for (const it of r.items) {
      const key = planCacheKey({ plan: it.plan, packet: it.packet, run, settings, model, modelSig, promptMd5s });
      writePlanCache(partsDir, key, { planId: it.planId, generationType: "within_document_group", question: it.question, tokens: it.tokens || null, status: "completed", completedAt: nowIso() });
    }
  }
  if (crossPlans.length) {
    log(`Cross-group 生成：${crossPlans.length} 个群…`);
    const packetsById = new Map(crossPlans.map((p) => [p.planId, packets.get(p.planId)]));
    const r = await runGroupGeneration({ plans: crossPlans, packets: packetsById, model, generationType: "cross_document_group", tokens, log, stop, signal, onPrompt: recordPrompt });
    items.push(...r.items);
    for (const rec of r.planRecords) planRecords.push({ generationType: "cross_document_group", ...rec });
    for (const pr of r.prompts) recordPrompt(pr);
    for (const it of r.items) {
      const key = planCacheKey({ plan: it.plan, packet: it.packet, run, settings, model, modelSig, promptMd5s });
      writePlanCache(partsDir, key, { planId: it.planId, generationType: "cross_document_group", question: it.question, tokens: it.tokens || null, status: "completed", completedAt: nowIso() });
    }
  }
  if (stop.stopped) throw new Error("已停止：计划缓存保留，重跑可续");

  // 6. 上下文失败清单
  const contextFailures = [];
  for (const p of executable) {
    const packet = packets.get(p.planId);
    if (packet && packet.status !== "ready") contextFailures.push({ planId: p.planId, generationType: p.generationType, status: packet.status, reason: packet.reason || "" });
  }
  if (contextFailures.length) log(`上下文构建失败：${contextFailures.length} 个计划未生成`);

  // 7. 行构造
  let quotesVerified = 0;
  let quotesDropped = 0;
  const rows = items.map((it, i) => {
    const plan = it.plan;
    const packet = it.packet;
    const primaryDoc = packet.members[0];
    const primaryContent = primaryDoc.chunkId ? (inputSet.indexes.chunkByKey.get(`${primaryDoc.documentId}::${primaryDoc.chunkId}`) || {}).content || "" : "";
    const ev = autoEvidence(it.question, primaryContent) || autoEvidence(it.question, packet.contextText);
    // 问题级原文证据（模型返回的逐字引文）：落库前逐条对原始 chunk 正文验证；
    // 验证失败即丢弃（不复制知识点 sourceEvidence、不用整段上下文顶替）
    const evidenceQuotes = [];
    for (const raw of Array.isArray(it.evidenceQuotes) ? it.evidenceQuotes : []) {
      const quote = String(raw || "").replace(/\s+/g, " ").trim();
      if (!quote) continue;
      const v = verifyQuote(primaryContent, quote);
      if (v.ok) evidenceQuotes.push({ quote, verified: true, method: v.method });
      else quotesDropped++;
    }
    quotesVerified += evidenceQuotes.length;
    const track = trackForKnowledgeTargets(inputSet.nodes, plan.nodeIds);
    return toQuestionRow({
      question: it.question, generationType: plan.generationType, scope: plan.scope,
      groupId: plan.groupId, groupTitle: plan.groupTitle || "", planId: plan.planId,
      knowledgeTargets: plan.nodeIds, documentIds: packet.documentIds, track,
      aspect: plan.aspect || null, mathTargetId: plan.mathTargetId || null,
      chunkContent: buildChunkContent(packet), packet,
      evidence: ev ? { quote: ev, auto: true } : null,
      evidenceQuotes: evidenceQuotes.length ? evidenceQuotes : null, tokens: it.tokens || null,
    }, i, run);
  });
  if (quotesVerified || quotesDropped) log(`问题级证据引文验证：通过 ${quotesVerified} 条，剔除未命中 ${quotesDropped} 条`);

  // 定向重跑合并：非目标计划（及目标计划中本次未产出者）沿用既有 -q-all 行
  let newPlanIds = new Set(rows.map((r) => r.planId));
  if (onlySet) {
    const existingAll = loadQuestionsFile(paths.qAll);
    const existingByPlan = new Map(existingAll.filter((r) => r.planId).map((r) => [r.planId, r]));
    const newByPlan = new Map(rows.map((r) => [r.planId, r]));
    const merged = [];
    const carriedOld = { kept: 0, missing: 0, reusedFailedTarget: 0 };
    for (const p of executable) {
      if (newByPlan.has(p.planId)) { merged.push(newByPlan.get(p.planId)); continue; }
      const old = existingByPlan.get(p.planId);
      if (old) {
        if (isTargetPlan(p)) carriedOld.reusedFailedTarget++;
        else carriedOld.kept++;
        merged.push(old);
      } else if (!isTargetPlan(p)) {
        carriedOld.missing++;
      }
    }
    // 陈旧行（计划已不存在于本次计划集）原样保留，防静默丢失
    const inPlans = new Set(executable.map((p) => p.planId));
    for (const r of existingAll) if (r.planId && !inPlans.has(r.planId)) merged.push(r);
    log(`定向重跑合并：新行 ${newByPlan.size}，沿用既有 ${carriedOld.kept}（目标 chunk 未产出沿用旧行 ${carriedOld.reusedFailedTarget}，无既有行跳过 ${carriedOld.missing}）`);
    rows.length = 0;
    rows.push(...merged);
    newPlanIds = new Set(newByPlan.keys());
  }
  if (!rows.length) throw new Error("未生成任何问题");

  // 8. 规则式格式自查
  runFormatCheck(rows);
  const fmtBad = rows.filter((r) => r.formatCheck && r.formatCheck.ok === false);
  if (fmtBad.length) log(`格式自查：${fmtBad.length} 问命中来源指向表述，将剔除`);

  // 9. 汇总剔除标记（定向模式：只重判新行，沿用行的人工/剔除状态原样保留）
  for (const r of rows) {
    if (onlySet && !newPlanIds.has(r.planId)) continue;
    if (r.formatCheck && r.formatCheck.ok === false) {
      r.excluded = true; r.excludedBy = "format"; r.exclusionReason = (r.formatCheck.hits || []).join("；");
    }
  }
  const keptRows = rows.filter((r) => !r.excluded);
  log(`检查汇总：保留 ${keptRows.length}，剔除 ${rows.length - keptRows.length}`);

  // 9.5 基础问两级 LLM 去重（保守；走 exclusion 机制：保留在 -q-all 供人工恢复，原因可追溯）
  const dedupCfg = (settings.taskConfig && settings.taskConfig.basicDedup) || {};
  const dedupModelKey = dedupCfg.modelKey || "primary";
  const dedupModel = (settings.models && settings.models[dedupModelKey] && settings.models[dedupModelKey].endpoint) ? settings.models[dedupModelKey] : model;
  let dedupInfo = [];
  const basicRows = rows.filter((r) => r.generationType === "individual_basic");
  if (dedupCfg.enabled !== false && basicRows.length) {
    if (dedupCfg.withinChunk !== false) {
      const byChunk = new Map();
      for (const r of basicRows) {
        if (onlySet && !newPlanIds.has(r.planId)) continue; // 定向模式：只对目标 chunk 的新基础问去重
        const ref = (r.chunkRefs && r.chunkRefs[0]) || {};
        const ck = `${ref.documentId}::${ref.chunkId}`;
        if (!byChunk.has(ck)) byChunk.set(ck, []);
        byChunk.get(ck).push(r);
      }
      if (byChunk.size) {
        log(`基础问块内去重：${byChunk.size} 块 / ${[...byChunk.values()].reduce((n, a) => n + a.length, 0)} 问`);
        const resA = await basicDedup.dedupWithinChunk({ rowsByChunk: byChunk, model: dedupModel, settings, tokens, log, stop, signal });
        dedupInfo.push(...resA.droppedInfo);
      }
    }
    if (dedupCfg.wholeBook !== false && !stop.stopped && !onlySet) { // 定向模式跳过整本去重（其余 chunk 行原样沿用）
      const keptCount = basicRows.filter((r) => !r.excluded).length;
      log(`基础问整本去重：${keptCount} 问`);
      const resB = await basicDedup.dedupWholeBook({ rows: basicRows, model: dedupModel, settings, tokens, log, stop, signal });
      dedupInfo.push(...resB.droppedInfo);
    } else if (onlySet) {
      log(`定向重跑：跳过整本去重（非目标 chunk 沿用行保持既有剔除状态）`);
    }
    const droppedTotal = basicRows.filter((r) => r.excluded).length;
    if (droppedTotal) log(`基础问去重完成：剔除 ${droppedTotal}/${basicRows.length}（原因随行保留于 -q-all）`);
  }

  // 9.9 去重后重算保留集（人工审阅与落盘均以去重后状态为准）
  const keptRowsAfterDedup = rows.filter((r) => !r.excluded);

  // 10. 人工审阅状态保留
  const existing = loadQuestionsFile(paths.qAll);
  if (existing.length) {
    const byPlan = new Map(existing.filter((r) => r.planId).map((r) => [r.planId, r]));
    let preserved = 0;
    for (const r of rows) {
      const old = byPlan.get(r.planId);
      if (old && old.manualReview) {
        r.manualReview = old.manualReview;
        if (old.manualReview === "edited" && old.question) r.question = old.question;
        preserved++;
      }
    }
    if (preserved) log(`人工审阅状态保留：${preserved} 问`);
  }
  for (const r of rows) {
    if (r.manualReview === "rejected") { r.excluded = true; r.excludedBy = "manual"; r.exclusionReason = "人工审阅拒绝"; }
    else if (r.manualReview === "accepted" || r.manualReview === "edited") { r.excluded = false; r.excludedBy = null; r.exclusionReason = null; }
  }
  const keptRowsFinal = rows.filter((r) => !r.excluded);

  // 11. 统计 + 落盘
  const fullStats = buildStats({ rows, plans: executable, packets, inputSet, contextFailures });
  fullStats.tokens = { ...tokens, byStage: { ...tokens.byStage } };
  const writeJsonl = (file, list) => fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
  writeStatusFile(paths.status, rows);
  writeJsonl(paths.qAll, rows);
  writeJsonl(paths.q, keptRowsFinal);
  // 定向模式：计划记录与既有计划文件合并（目标 chunk 的 individual 记录以本次为准，其余沿用）
  let planRecordsOut = planRecords;
  if (onlySet) {
    const targetChunkRe = /::chunk-(\d+)(?::|$)/i;
    const isTargetRec = (rec) => {
      if (rec.generationType !== "individual" && rec.generationType !== "individual_basic") return false;
      const s = String(rec.planId || rec.chunkKey || "");
      const m = targetChunkRe.exec(/::chunk-\d+::/.test(s) ? s : s + "::");
      return m ? onlySet.has(parseInt(m[1], 10)) : false;
    };
    let oldPlanRecs = [];
    try {
      oldPlanRecs = fs.readFileSync(paths.plan, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !isTargetRec(r));
    } catch { /* 无旧计划文件 */ }
    planRecordsOut = [...oldPlanRecs, ...planRecords];
  }
  writeJsonl(paths.plan, planRecordsOut);

  // 两个精简审阅文件
  const runBase = path.join(outDir, run);
  fs.writeFileSync(runBase + "-q-questions-only.md", questionsOnlyMarkdown(run, keptRowsFinal), "utf8");
  fs.writeFileSync(runBase + "-q-with-knowledge.md", questionsWithKnowledgeMarkdown(run, keptRowsFinal, buildKnowledgeTraceData(inputSet)), "utf8");
  log(`已写出审阅精简版：${run}-q-questions-only.md · ${run}-q-with-knowledge.md`);

  // refs 转发
  if (mode === "single" && documents[0] && documents[0].chunksPath) {
    const refsSrc = path.join(path.dirname(documents[0].chunksPath), path.basename(documents[0].chunksPath).replace(/-chunks\.jsonl$/i, "") + "-refs.json");
    if (fs.existsSync(refsSrc)) fs.copyFileSync(refsSrc, paths.refs);
  }
  fs.writeFileSync(paths.stats, JSON.stringify({ run, createdAt: nowIso(), pipeline: PIPELINE_VERSION, stats: fullStats }, null, 2), "utf8");
  writeReviewFile(paths, { run, inputPaths: documents.map((d) => d.chunksPath), groupsPath, rows, stats: fullStats, inputSet: { counts: v.counts, documents: v.documents } });
  writeBrowseFile(paths, { run, rows, outDir, knowledgeMap: buildKnowledgeTraceData(inputSet) });
  log(`已写出浏览导出：${path.basename(paths.browse)}`);

  // 审计
  const durationSec = Math.round((Date.now() - started) / 1000);
  try {
    const auditData = buildAuditData({ run, mode, inputPaths: documents.map((d) => d.chunksPath), groupsPath, outDir, createdAt: nowIso(), durationSec, settings, rows, stats: fullStats, tokens: fullStats.tokens, promptAudit, planRecords, contextFailures, inputSummary: { counts: v.counts, documents: v.documents }, promptMd5s });
    writeAuditFiles(paths, auditData);
  } catch (e) { log(`审计报告生成失败：${e.message}`); }

  // meta
  const workflow = {
    status: "awaiting_manual_review",
    stages: {
      input_validation: { status: "completed", counts: v.counts },
      plan_building: { status: "completed", total: executable.length, ready: statusCounts.ready || 0, incomplete: statusCounts.incomplete || 0, contextOverflow: statusCounts.context_overflow || 0 },
      generation: { status: "completed", produced: rows.length, cached: cacheHits },
      manual_review: { status: "pending" },
    },
    overlapAudit: null, updatedAt: nowIso(),
  };
  fs.writeFileSync(paths.meta, JSON.stringify({
    tool: "chunks-q-factual", version: 3, pipeline: "downstream-qgen", pipelineVersion: PIPELINE_VERSION, cacheVersion: CACHE_VERSION,
    run, mode, input: { documents, groupsPath: groupsPath || null, relationsPath: relationsPath || null, inputFilesHash: md5s(JSON.stringify([documents, groupsPath, relationsPath])) },
    createdAt: nowIso(), durationSec, models: { generation: model.modelName, judge: judgeModel && judgeModel.modelName },
    promptMd5: promptMd5s, quota: null,
    counts: { questions: rows.length, kept: keptRowsFinal.length, excluded: rows.length - keptRowsFinal.length },
    workflow,
    ...(onlySet ? { partialRegen: { chunks: [...onlySet].sort((a, b) => a - b), at: nowIso(), note: "定向重跑：仅目标 chunks 的 individual/individual_basic 计划重新生成（含问题级原文证据引文），其余 chunk 问题行沿用 -q-all" } } : {}),
    files: { questions: path.basename(paths.q), questionsAll: path.basename(paths.qAll), plan: path.basename(paths.plan), stats: path.basename(paths.stats), review: path.basename(paths.review), browse: path.basename(paths.browse), audit: path.basename(paths.audit), auditJson: path.basename(paths.auditJson), status: path.basename(paths.status) },
  }, null, 2), "utf8");

  // 源-问题覆盖审计（确定性）：识别遗漏（数学目标无问、公式无代表），不自动补问
  try {
    const cov = qcoverage.writeCoverageReport(outDir, run, inputSet, rows);
    log(`覆盖审计已写出：${path.basename(cov.file)}（数学目标无问 ${cov.stats.mathTargetsNoQuestion} · 公式未覆盖 ${cov.stats.formulasDetected - cov.stats.formulasCovered}）`);
  } catch (e) {
    log(`覆盖审计失败（不影响产物）：${e.message}`);
  }
  fullStats.basicDedup = { dropped: basicRows.filter((r) => r.excluded).length, total: basicRows.length, groups: dedupInfo.length };
  fullStats.mathQuestions = { total: rows.filter((r) => r.aspect).length, byAspect: rows.filter((r) => r.aspect).reduce((acc, r) => { acc[r.aspect] = (acc[r.aspect] || 0) + 1; return acc; }, {}) };
  log(`已写出：${path.basename(paths.q)}（保留 ${keptRowsFinal.length}/${rows.length} 问）等 → ${outDir}`);
  log(`工作流状态：awaiting_manual_review`);
  try { fs.rmSync(partsDir, { recursive: true, force: true }); } catch { /* 忽略 */ }

  return { ok: true, run, outDir, paths, stats: fullStats, workflow };
}

function buildKnowledgeTraceData(inputSet) {
  const out = [];
  if (inputSet && inputSet.nodes) {
    for (const [, node] of inputSet.nodes) {
      out.push({ id: node.nodeId, proposition: node.proposition, knowledgeType: node.knowledgeType, documentId: node.documentId, chunkId: node.chunkId });
    }
  }
  return out;
}

module.exports = {
  processQuestions,
  buildGenerationPlans,
  loadQuestionRows,
  toQuestionRow,
  runFormatCheck,
  formatCheckQuestion,
  buildChunkContent,
  buildStats,
  questionsOnlyMarkdown,
  questionsWithKnowledgeMarkdown,
  buildKnowledgeTraceData,
  PIPELINE_VERSION,
  CACHE_VERSION,
  seededShuffle,
};
