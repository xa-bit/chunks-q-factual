"use strict";

/**
 * Upstream Input Adapter（统一入口）：
 * 读取并标准化两类模式的全部上游输入，建立 document registry / chunk index /
 * knowledge node index / group index，完成引用验证。纯读取+校验，零 LLM 调用。
 *
 * Mode A（single）：一本教材的 chunks + knowledge + within-document groups。
 * Mode B（cross） ：≥2 本教材的 chunks + knowledge + cross-document groups。
 *
 * ⚠️ 上游 groups 字段格式未定稿：本层通过别名解析实现【内部测试契约】，原始行全部保留。
 */

const path = require("path");
const { loadChunks, readJsonl } = require("./chunk-adapter");
const { pick, pickList, asString, normalizeEvidenceList } = require("./schema-normalizer");
const { loadKnowledge } = require("./knowledge-adapter");
const { loadGroups } = require("./group-adapter");
const { validateInputSet } = require("./input-validator");

/** 从 knowledge 文件首行读取上游 documentId（groups.nodeIds 的前缀与之一致）。 */
function peekKnowledgeDocumentId(knowledgePath) {
  try {
    const first = JSON.parse(fs.readFileSync(knowledgePath, "utf8").split("\n")[0]);
    return String(first.documentId || "").trim() || null;
  } catch {
    return null;
  }
}

function sanitizeDocumentId(s) {
  // documentId 保留上游原拼写（含空格）：groups.nodeIds / knowledge.documentId 均嵌入了该 ID，
  // 改写会导致引用解析断裂。只做 trim 与长度限制；文件名净化在落盘时单独处理。
  return String(s || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 120);
}

/**
 * @param {Object} p
 * @param {"single"|"cross"} p.mode
 * @param {Array<{documentId?:string, documentTitle?:string, chunksPath:string, knowledgePath:string}>} p.documents
 * @param {string} [p.groupsPath] 知识群文件（Mode A 内群 / Mode B 跨群；文件名由上游最终输出决定）
 * @param {string} [p.relationsPath] 上游关系文件（可选；kg/relations.jsonl 等，用于群上下文的关系行）
 * @param {Object} [p.settings] 用于 context 预算参数
 * @returns {{mode, documents, chunks, nodes, nodesByChunk, relations, groups, validation, indexes}}
 */
function loadInputSet({ mode, documents = [], groupsPath = "", relationsPath = "", settings = {} }) {
  if (mode === "cross" && documents.length < 2) {
    throw new Error("跨教材模式至少需要两本教材（chunks + knowledge）");
  }
  if (mode === "single" && documents.length !== 1) {
    throw new Error("单教材模式需要恰好一本教材的输入");
  }

  const docRecords = [];
  const allChunks = [];
  const nodes = new Map();
  const nodesByChunk = new Map();
  const mathTargets = new Map();
  const mathTargetsByChunk = new Map();
  const relations = [];
  const relationDuplicates = new Set();

  for (const doc of documents) {
    const chunksPath = String(doc.chunksPath || "").trim();
    const knowledgePath = String(doc.knowledgePath || "").trim();
    if (!chunksPath) throw new Error("缺少 chunks 文件路径");
    if (!knowledgePath) throw new Error("缺少 knowledge 文件路径");
    const stem = path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "");
    // documentId 权威来源 = 上游 knowledge 文件自带的 documentId（与 groups.nodeIds 前缀一致）；
    // 显式指定 > knowledge 首行 > chunks 文件 stem。
    const documentId = sanitizeDocumentId(doc.documentId || peekKnowledgeDocumentId(knowledgePath) || stem);
    if (!documentId) throw new Error(`无法确定 documentId（chunks: ${chunksPath}）`);
    const documentTitle = String(doc.documentTitle || stem);

    const chunks = loadChunks(chunksPath, { documentId, documentTitle });
    for (const c of chunks) {
      // chunks 内自带 documentId（上游演进字段）与本次分配冲突时以输入分配为准并告警
      if (c.documentId !== documentId) c.documentId = documentId;
    }
    const kn = loadKnowledge(knowledgePath, { documentId, documentTitle, chunks });
    for (const [nodeId, node] of kn.nodes) {
      if (nodes.has(nodeId)) {
        // 禁止自动合并两本教材的同名知识点：nodeId 已含 documentId 前缀，撞键说明上游 ID 体系冲突
        throw new Error(`跨文件知识点 ID 冲突: ${nodeId}（请检查上游 nodeId 全局唯一性）`);
      }
      nodes.set(nodeId, node);
    }
    for (const [k, v] of kn.nodesByChunk) {
      if (!nodesByChunk.has(k)) nodesByChunk.set(k, []);
      nodesByChunk.get(k).push(...v);
    }
    for (const [k, v] of kn.mathTargets) {
      if (mathTargets.has(k)) throw new Error(`跨文件 mathTarget ID 冲突: ${k}`);
      mathTargets.set(k, v);
    }
    for (const [k, v] of kn.mathTargetsByChunk) {
      if (!mathTargetsByChunk.has(k)) mathTargetsByChunk.set(k, []);
      mathTargetsByChunk.get(k).push(...v);
    }
    for (const r of kn.relations) {
      const key = r.relationId || `${r.source}->${r.target}`;
      if (!relationDuplicates.has(key)) {
        relationDuplicates.add(key);
        relations.push(r);
      }
    }
    allChunks.push(...chunks);
    docRecords.push({
      documentId,
      documentTitle,
      chunksPath,
      knowledgePath,
      chunks,
      knowledgeCount: kn.stats.points,
      knowledgeStats: kn.stats,
    });
  }

  // 同名 chunks 文件跨教材输入：文件名相同 → stem 相同 → documentId 相同 → 视为误操作
  const ids = docRecords.map((d) => d.documentId);
  if (new Set(ids).size !== ids.length) {
    throw new Error(`documentId 冲突: ${ids.join(", ")}（不同教材的 chunks 文件名不能相同）`);
  }

  // documentId 全局唯一；如果某教材 chunks 文件内自带 documentId 字段且互不相同（多文档合卷），
  // 这里仍按输入分配归一——跨教材边界由输入声明决定，不允许从内容推断。

  const chunkByKey = new Map();
  const chunkByIndexKey = new Map();
  for (const c of allChunks) {
    chunkByKey.set(`${c.documentId}::${c.chunkId}`, c);
    chunkByIndexKey.set(`${c.documentId}::idx:${c.chunkIndex}`, c);
  }
  // 上游关系文件（可选）：kg/relations.jsonl 形态 {relationId, nodeA, nodeB, relationType, direction, relationship, decision, evidenceA, evidenceB}
  if (relationsPath) {
    const relRows = readJsonl(relationsPath);
    for (const r of relRows) {
      if (!r || typeof r !== "object") continue;
      const source = asString(pick(r, ["nodeA", "source", "sourceId", "from"]));
      const target = asString(pick(r, ["nodeB", "target", "targetId", "to"]));
      if (!source || !target) continue;
      const decision = asString(pick(r, ["decision", "status"])).toLowerCase() || "accepted";
      if (decision === "rejected") continue; // rejected 关系不进入群上下文
      const relationId = asString(pick(r, ["relationId", "relation_id", "id"]));
      const key = relationId || `${source}->${target}`;
      if (relationDuplicates.has(key)) continue;
      relationDuplicates.add(key);
      relations.push({
        relationId: relationId || null,
        source,
        target,
        relationType: asString(pick(r, ["relationType", "relation_type", "type"])) || "other",
        direction: asString(pick(r, ["direction"])) || "UNDIRECTED",
        relationship: asString(pick(r, ["relationship", "description", "text"])),
        decision,
        evidence: [
          ...normalizeEvidenceList([pick(r, ["evidenceA", "evidence_a"])]),
          ...normalizeEvidenceList([pick(r, ["evidenceB", "evidence_b"])]),
          ...normalizeEvidenceList(pickList(r, ["evidence", "evidence_quotes"])),
        ],
        raw: r,
      });
    }
  }
  const indexes = { nodes, chunkByKey, chunkByIndexKey, relations, relationsById: new Map(relations.filter((r) => r.relationId).map((r) => [r.relationId, r])) };

  let groups = [];
  let groupsRawRows = [];
  if (groupsPath) {
    const expectScope = mode === "cross" ? "cross_document" : mode === "single" ? "within_document" : null;
    const loaded = loadGroups(groupsPath, { expectScope, nodes });
    groups = loaded.groups;
    groupsRawRows = loaded.rawRows;
  }

  const validation = validateInputSet({ mode, documents: docRecords, chunks: allChunks, nodes, groups });

  return {
    mode,
    documents: docRecords,
    chunks: allChunks,
    mathTargets,
    mathTargetsByChunk,
    nodes,
    nodesByChunk,
    relations,
    groups,
    groupsRawRows,
    validation,
    indexes,
  };
}

module.exports = { loadInputSet, sanitizeDocumentId };
