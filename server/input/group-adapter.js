"use strict";

/**
 * 上游 knowledge groups 适配器：教材内 / 教材间知识群文件 → 标准化 group 记录。
 *
 * ⚠️ 上游知识群输出格式尚未最终确认：本文件实现的是【内部测试契约】（指令 §4.3/§4.4），
 * 通过别名解析容忍常见拼写；原始行保留在 raw。禁止把该契约当作正式上游接口。
 *
 * scope 判定（不猜测）：
 * - 显式 scope 字段优先（within_document / cross_document，容忍 within/cross 单词）；
 * - 未提供时按成员解析出的 documentId 集合判定：≥2 个不同文档 → cross_document，否则 within_document。
 *   该判定只发生在成员引用全部可解析之后；引用无效的群先标记 invalid，不参与 scope 推断。
 */

const { pick, pickList, asString, asStringList, normalizeEvidenceList } = require("./schema-normalizer");
const { readJsonl } = require("./chunk-adapter");

const NODE_ID_ALIASES = ["nodeId", "node_id", "knowledgeId", "knowledge_id", "id", "kp_id"];
const GROUP_ARRAY_ALIASES = ["groups", "knowledge_groups", "knowledgeGroups", "items", "records"];
const DECISION_ALIASES = ["decision", "status", "state", "approval"];

function normalizeMemberRef(raw) {
  if (raw == null) return null;
  if (typeof raw === "string") return { nodeId: raw.trim(), raw };
  if (typeof raw === "object") {
    const nodeId = asString(pick(raw, NODE_ID_ALIASES));
    if (!nodeId) return { nodeId: "", raw };
    return { nodeId, role: asString(pick(raw, ["role", "nodeRole"])) || null, raw };
  }
  return { nodeId: "", raw };
}

function normalizeDecision(raw) {
  const v = asString(typeof raw === "object" && raw ? pick(raw, ["decision", "status"]) : raw).toLowerCase();
  if (!v) return "accepted";
  if (["accepted", "approved", "validated", "confirmed", "verified"].includes(v)) return "accepted";
  if (["hypothesis", "hypothesized", "tentative", "unverified", "candidate"].includes(v)) return "hypothesis";
  if (["rejected", "excluded", "discarded"].includes(v)) return "rejected";
  return v; // 未识别的状态原样保留，由验证阶段决定是否放行
}

function normalizeGroup(rawGroup, i, defaultScope) {
  const groupId = asString(pick(rawGroup, ["groupId", "group_id", "id", "name"]));
  const members = pickList(rawGroup, ["nodeIds", "node_ids", "members", "knowledgeIds", "knowledge_ids", "knowledgePoints", "knowledge_points", "nodes"])
    .map(normalizeMemberRef)
    .filter(Boolean);
  const nodeIds = [...new Set(members.map((m) => m.nodeId).filter(Boolean))];
  const explicitScope = asString(pick(rawGroup, ["scope", "scopeType", "scope_type"])).toLowerCase();
  const scope = ["cross_document", "cross-document", "cross", "inter_document"].includes(explicitScope)
    ? "cross_document"
    : ["within_document", "within-document", "within", "intra_document", "single_document"].includes(explicitScope)
      ? "within_document"
      : defaultScope;
  const rolesRaw = pickList(rawGroup, ["nodeRoles", "node_roles", "memberRoles", "roles"]);
  const nodeRoles = rolesRaw
    .map((r) => {
      if (r && typeof r === "object") {
        const nodeId = asString(pick(r, NODE_ID_ALIASES));
        const role = asString(pick(r, ["role", "nodeRole", "type"]));
        if (nodeId) return { nodeId, role: role || null, raw: r };
        return null;
      }
      const t = asString(r);
      return t ? { nodeId: "", role: t, raw: r } : null;
    })
    .filter(Boolean);
  return {
    groupId: groupId || `group-${i + 1}`,
    scope,
    explicitScopeProvided: Boolean(explicitScope),
    documentIds: [...new Set(pickList(rawGroup, ["documentIds", "document_ids", "documents", "docIds"]).map((d) => asString(typeof d === "object" && d ? pick(d, ["documentId", "document_id", "id"]) : d)).filter(Boolean))],
    nodeIds,
    members, // 保留成员原始形态（含 nodeRole 内联）
    relationIds: pickList(rawGroup, ["relationIds", "relation_ids", "relations", "edges"]).map((r) => asString(typeof r === "object" && r ? pick(r, ["relationId", "relation_id", "id"]) : r)).filter(Boolean),
    rawRelations: pickList(rawGroup, ["relations", "edges"]).filter((r) => r && typeof r === "object"), // 内联关系对象原样保留
    groupTitle: asString(pick(rawGroup, ["groupTitle", "group_title", "title", "name"])),
    integratedExplanation: asString(pick(rawGroup, ["integratedExplanation", "integrated_explanation", "explanation", "integration_understanding", "integratedUnderstanding", "summary"])),
    centralMechanism: asString(pick(rawGroup, ["centralMechanism", "central_mechanism", "mechanism"])),
    integrationNecessity: asString(pick(rawGroup, ["integrationNecessity", "integration_necessity", "necessity"])),
    groupStructure: asString(pick(rawGroup, ["groupStructure", "group_structure", "structure"])) || null,
    limitations: asStringList(pickList(rawGroup, ["limitations", "limitation"])),
    reviewStatus: asString(pick(rawGroup, ["reviewStatus", "review_status"])) || null,
    nodeRoles,
    evidence: normalizeEvidenceList(pickList(rawGroup, ["evidence", "evidence_quotes", "quotes"])),
    decision: normalizeDecision(pick(rawGroup, DECISION_ALIASES)),
    confidence: asString(pick(rawGroup, ["confidence", "confidenceLevel"])),
    sourceReferences: pickList(rawGroup, ["sourceReferences", "source_references", "references", "sources"]).map((r) => r), // 原样保留
    raw: rawGroup,
  };
}

/**
 * @param {string} file 知识群文件路径（文件名不写死，由用户/调用方指定）
 * @param {Object} opt { expectScope: "within_document"|"cross_document"|null, nodes: Map（用于 scope 推断，可为 null） }
 * @returns {{groups: Array, rawRows: Array}}
 */
function loadGroups(file, { expectScope = null, nodes = null } = {}) {
  const rawRows = readJsonl(file);
  const groups = [];
  rawRows.forEach((row, i) => {
    if (!row || typeof row !== "object") throw new Error(`groups 第 ${i + 1} 行不是对象: ${file}`);
    const list = pickList(row, GROUP_ARRAY_ALIASES);
    if (list.length) {
      // 包装行：{groups: [...]} 形态
      list.forEach((g, gi) => groups.push(normalizeGroup(g, `${i + 1}.${gi + 1}`, null)));
      return;
    }
    // 先按显式 scope 归一（成员解析后再推断缺失 scope）
    const g = normalizeGroup(row, i + 1, null);
    if (!g.explicitScopeProvided && nodes) {
      const docs = new Set();
      for (const nid of g.nodeIds) {
        const n = nodes.get(nid);
        if (n) docs.add(n.documentId);
      }
      g.scope = docs.size >= 2 ? "cross_document" : docs.size === 1 ? "within_document" : g.scope;
    }
    if (expectScope && !g.explicitScopeProvided) g.scope = expectScope; // 文件级期望（用户显式指定了该文件是哪种群）
    groups.push(g);
  });
  return { groups, rawRows };
}

module.exports = { loadGroups };
