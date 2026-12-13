"use strict";

/**
 * 上游 knowledge points 适配器：<stem>-knowledge.jsonl → 全局 Knowledge Node Index。
 *
 * 已知上游组织方式：每行一个 chunk 的记录（含该 chunk 的知识点数组与关系）。
 * 字段拼写/嵌套尚未定稿，全部走别名解析；原始行保留在 raw，未识别字段不丢弃。
 *
 * nodeId 规则（稳定、可追溯，禁止随机生成）：
 * - 上游提供全局唯一 nodeId/knowledgeId → 直接使用；
 * - 否则 `<documentId>::<chunkId>::<rawId>`（rawId 为上游行内 id）；
 * - 行内也无 id → `<documentId>::<chunkId>::k<序号>`（按行内出现顺序，稳定可复现）。
 */

const { pick, pickList, asString, asStringList, normalizeEvidenceList } = require("./schema-normalizer");
const { readJsonl } = require("./chunk-adapter");

const POINT_ARRAY_ALIASES = ["knowledge", "knowledge_inventory", "knowledgeInventory", "knowledge_points", "knowledgePoints", "points", "items", "nodes"];
const RELATION_ARRAY_ALIASES = ["knowledge_relations", "knowledgeRelations", "relations", "relationships"];

function normalizePoint(row, rawPoint, seq, { documentId, chunkRecord }) {
  const rawId = asString(pick(rawPoint, ["nodeId", "node_id", "knowledgeId", "knowledge_id", "id", "k_id", "kp_id"]));
  // nodeId 全局规则（与上游 chunks-knowledge 的 groups.nodeIds 一致）：
  //   上游提供全局 nodeId → 直接使用；否则 <documentId>::<chunkId>::<rawId>；再否则序号兜底。
  const nodeId = asString(pick(rawPoint, ["globalNodeId", "global_node_id"]))
    || (rawId ? `${documentId}::${chunkRecord.chunkId}::${rawId}` : `${documentId}::${chunkRecord.chunkId}::k${seq}`);
  const proposition = asString(pick(rawPoint, ["proposition", "statement", "text", "description", "content", "claim"]));
  if (!proposition) {
    const err = new Error(`知识点缺少 proposition（nodeId=${nodeId}）`);
    err.code = "KNOWLEDGE_MISSING_PROPOSITION";
    err.nodeId = nodeId;
    throw err;
  }
  const chapterPath = pickList(rawPoint, ["chapterPath", "chapter_path", "chapter"]).map((x) => asString(typeof x === "object" && x ? pick(x, ["name", "title", "text"]) : x));
  return {
    nodeId,
    rawId,
    documentId: asString(pick(rawPoint, ["documentId", "document_id"])) || documentId,
    documentTitle: asString(pick(rawPoint, ["documentTitle", "document_title"])) || chunkRecord.documentTitle,
    chunkId: asString(pick(rawPoint, ["chunkId", "chunk_id"])) || chunkRecord.chunkId,
    chunkIndex: Number.isInteger(pick(rawPoint, ["chunkIndex", "chunk_index"])) ? Number(pick(rawPoint, ["chunkIndex", "chunk_index"])) : chunkRecord.chunkIndex,
    chapterPath: chapterPath.length ? chapterPath : chunkRecord.chapterPath,
    proposition,
    knowledgeType: asString(pick(rawPoint, ["knowledgeType", "knowledge_type", "type"])) || "fact",
    scientificSignificance: asString(pick(rawPoint, ["scientificSignificance", "scientific_significance", "significance", "significance_level"])) || "medium",
    generalizability: asString(pick(rawPoint, ["generalizability", "generalizability_level"])) || "typical_empirical",
    quantitativeStatus: asString(pick(rawPoint, ["quantitativeStatus", "quantitative_status", "quantitative"])) || "not_applicable",
    independentValue: pick(rawPoint, ["independentValue", "independent_value", "independent"]) !== false,
    sourceEvidence: normalizeEvidenceList(pickList(rawPoint, ["sourceEvidence", "source_evidence", "evidence", "evidence_quotes", "quotes"])),
    keyEntities: asStringList(pickList(rawPoint, ["keyEntities", "key_entities", "entities"])),
    keyVariables: asStringList(pickList(rawPoint, ["keyVariables", "key_variables", "variables"])),
    keyProcesses: asStringList(pickList(rawPoint, ["keyProcesses", "key_processes", "processes"])),
    // 上游已完成的独立价值验证（md-chunks-factual individualAssessment）：直接消费，本项目不再自行评估
    individualAssessment: (() => {
      const ia = pick(rawPoint, ["individualAssessment", "individual_assessment", "assessment"]);
      if (ia && typeof ia === "object") {
        const disposition = asString(pick(ia, ["disposition", "decision"])).toLowerCase();
        return {
          disposition: ["eligible", "conditional", "exclude"].includes(disposition) ? disposition : "conditional",
          reason: asString(pick(ia, ["reason", "rationale"])),
          raw: ia,
        };
      }
      return null; // 缺失时由管线按 conditional 兜底
    })(),
    raw: rawPoint,
    rawChunkRow: row, // 所属上游行也保留（关系可能挂在行级）
  };
}

/** 数学知识目标归一化（上游 mathTargets/math_targets；逐字字段直接沿用——上游已做逐字校验） */
const MATH_TARGET_ARRAY_ALIASES = ["mathTargets", "math_targets", "math_targets"];
function normalizeMathTarget(rawTarget, seq, { documentId, chunkRecord }) {
  if (!rawTarget || typeof rawTarget !== "object") return null;
  const rawId = asString(pick(rawTarget, ["id", "targetId", "target_id"])) || `M${seq}`;
  const nodeId = `${documentId}::${chunkRecord.chunkId}::${rawId}`;
  const statement = asString(pick(rawTarget, ["statement", "description", "proposition", "text"]));
  const equations = (Array.isArray(rawTarget.equations) ? rawTarget.equations : [])
    .map((x) => asString(x)).filter(Boolean);
  const sourceEvidence = normalizeEvidenceList(pickList(rawTarget, ["sourceEvidence", "source_evidence", "evidence"]));
  if (!statement || (!equations.length && !sourceEvidence.length)) return null;
  return {
    nodeId,
    rawId,
    documentId,
    documentTitle: chunkRecord.documentTitle || "",
    chunkId: chunkRecord.chunkId,
    chunkIndex: chunkRecord.chunkIndex,
    chapterPath: chunkRecord.chapterPath || [],
    type: asString(pick(rawTarget, ["type", "mathType", "math_type"])) || "other_mathematical",
    statement,
    equations,
    variables: (Array.isArray(rawTarget.variables) ? rawTarget.variables : [])
      .map((v) => (v && typeof v === "object" ? { symbol: asString(pick(v, ["symbol", "name"])), meaning: asString(pick(v, ["meaning", "description", "definition"])) } : null))
      .filter((v) => v && v.symbol),
    assumptions: (Array.isArray(rawTarget.assumptions) ? rawTarget.assumptions : []).map((x) => asString(x)).filter(Boolean),
    derivationSteps: (Array.isArray(rawTarget.derivationSteps) ? rawTarget.derivationSteps : (Array.isArray(rawTarget.derivation_steps) ? rawTarget.derivation_steps : [])).map((x) => asString(x)).filter(Boolean),
    applicability: asString(pick(rawTarget, ["applicability", "validity", "conditions"])),
    linkedPoints: (Array.isArray(rawTarget.linkedPoints) ? rawTarget.linkedPoints : (Array.isArray(rawTarget.linked_points) ? rawTarget.linked_points : [])).map((x) => asString(x)).filter(Boolean),
    sourceEvidence,
    raw: rawTarget,
  };
}

/** 行级/点级关系的归一化（生成上下文用；本项目不再自行发现关系） */
function normalizeRelation(rawRel, { documentId, chunkRecord }) {
  if (!rawRel || typeof rawRel !== "object") return null;
  const source = asString(pick(rawRel, ["source", "sourceId", "source_id", "from"]));
  const target = asString(pick(rawRel, ["target", "targetId", "target_id", "to"]));
  if (!source || !target) return null;
  return {
    relationId: asString(pick(rawRel, ["relationId", "relation_id", "id", "edgeId"])) || `${documentId}::${chunkRecord.chunkId}::R-${source}-${target}`,
    source,
    target,
    relationType: asString(pick(rawRel, ["relationType", "relation_type", "type"])) || "other",
    direction: asString(pick(rawRel, ["direction"])) || "UNDIRECTED",
    relationship: asString(pick(rawRel, ["relationship", "description", "text"])),
    evidence: normalizeEvidenceList(pickList(rawRel, ["evidence", "evidence_quotes", "quotes"])),
    raw: rawRel,
  };
}

/**
 * @param {string} file knowledge jsonl 路径
 * @param {Object} opt { documentId, documentTitle, chunks: 标准化 chunk 数组（用于归属校验） }
 * @returns {{nodes: Map<nodeId, node>, nodesByChunk: Map<chunkId, node[]>, relations: Array, rawRows: Array, stats}}
 */
function loadKnowledge(file, { documentId, documentTitle = "", chunks = [] } = {}) {
  const rawRows = readJsonl(file);
  const chunkByIndex = new Map(chunks.map((c) => [c.chunkIndex, c]));
  const chunkById = new Map(chunks.map((c) => [c.chunkId, c]));
  const nodes = new Map();
  const nodesByChunk = new Map();
  const mathTargets = new Map();
  const mathTargetsByChunk = new Map();
  const relations = [];
  const stats = { rows: rawRows.length, points: 0, relations: 0, mathTargets: 0, unknownChunkRefs: [] };

  rawRows.forEach((row, i) => {
    if (!row || typeof row !== "object") throw new Error(`knowledge 第 ${i + 1} 行不是对象: ${file}`);
    // 行级归属：优先行内 chunkIndex/chunkId；否则知识点内自带；最后按顺序回退到第 i 个 chunk
    const rowChunkIndex = pick(row, ["chunkIndex", "chunk_index", "index"]);
    const rowChunkId = asString(pick(row, ["chunkId", "chunk_id"]));
    let chunkRecord = null;
    if (rowChunkId && chunkById.has(rowChunkId)) chunkRecord = chunkById.get(rowChunkId);
    else if (Number.isInteger(rowChunkIndex) && chunkByIndex.has(Number(rowChunkIndex))) chunkRecord = chunkByIndex.get(Number(rowChunkIndex));
    else if (i < chunks.length) chunkRecord = chunks[i];
    if (!chunkRecord) {
      // 无法归属的知识行：保留原始行并记录，不静默丢弃
      stats.unknownChunkRefs.push({ line: i + 1, chunkIndex: rowChunkIndex ?? null, chunkId: rowChunkId || null });
    }
    const rowDocId = asString(pick(row, ["documentId", "document_id"])) || documentId;
    const points = pickList(row, POINT_ARRAY_ALIASES);
    points.forEach((rawPoint, pi) => {
      const node = normalizePoint(row, rawPoint, pi + 1, {
        documentId: rowDocId,
        chunkRecord: chunkRecord || { chunkId: `unresolved-row-${i + 1}`, chunkIndex: Number(rowChunkIndex) || i + 1, documentTitle, chapterPath: [] },
      });
      if (nodes.has(node.nodeId)) throw new Error(`knowledge nodeId 重复: ${node.nodeId}（${file}）`);
      nodes.set(node.nodeId, node);
      stats.points++;
      const key = node.chunkId;
      if (!nodesByChunk.has(key)) nodesByChunk.set(key, []);
      nodesByChunk.get(key).push(node);
      for (const rawRel of pickList(rawPoint, RELATION_ARRAY_ALIASES)) {
        const rel = normalizeRelation(rawRel, { documentId: rowDocId, chunkRecord: chunkRecord || { chunkId: node.chunkId, chunkIndex: node.chunkIndex } });
        if (rel) {
          relations.push(rel);
          stats.relations++;
        }
      }
    });
    // 行级数学知识目标（md-chunks-factual v5 起随行携带；旧上游无此字段 → 空）
    const rawMathTargets = pickList(row, MATH_TARGET_ARRAY_ALIASES);
    rawMathTargets.forEach((rawTarget, mi) => {
      const mt = normalizeMathTarget(rawTarget, mi + 1, {
        documentId: rowDocId,
        chunkRecord: chunkRecord || { chunkId: `unresolved-row-${i + 1}`, chunkIndex: Number(rowChunkIndex) || i + 1, documentTitle, chapterPath: [] },
      });
      if (!mt) return;
      if (mathTargets.has(mt.nodeId)) throw new Error(`mathTarget nodeId 重复: ${mt.nodeId}（${file}）`);
      mathTargets.set(mt.nodeId, mt);
      stats.mathTargets = (stats.mathTargets || 0) + 1;
      const ck = mt.chunkId;
      if (!mathTargetsByChunk.has(ck)) mathTargetsByChunk.set(ck, []);
      mathTargetsByChunk.get(ck).push(mt);
    });
    // 行级关系数组（有些上游把关系放在 chunk 行而不是点内）
    for (const rawRel of pickList(row, RELATION_ARRAY_ALIASES)) {
      const rel = normalizeRelation(rawRel, { documentId: rowDocId, chunkRecord: chunkRecord || { chunkId: `unresolved-row-${i + 1}`, chunkIndex: Number(rowChunkIndex) || i + 1 } });
      if (rel) {
        relations.push(rel);
        stats.relations++;
      }
    }
  });

  return { nodes, nodesByChunk, mathTargets, mathTargetsByChunk, relations, rawRows, stats };
}

module.exports = { loadKnowledge, normalizeMathTarget, POINT_ARRAY_ALIASES, RELATION_ARRAY_ALIASES, MATH_TARGET_ARRAY_ALIASES };
