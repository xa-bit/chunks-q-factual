"use strict";

/**
 * 输入完整性验证（只读，零 LLM）：
 * - 每个 group 的 nodeId 必须能解析到知识点（否则该群 invalid，不发给 LLM）；
 * - 每个知识点必须能定位源 chunk（否则相关 plan 标记 incomplete，默认不生成）；
 * - 跨教材群必须覆盖 ≥2 个已输入的不同 documentId；声明的教材缺失 → invalid，不静默忽略；
 * - 文档 ID 不明确 → cross 模式拒绝运行（提示用户修复映射）；
 * - 决策为 rejected 的群跳过；hypothesis 群放行但打标（提示词按假设表述）。
 */

function validateInputSet({ mode, documents, chunks, nodes, groups }) {
  const chunkByKey = new Map();
  for (const c of chunks) chunkByKey.set(`${c.documentId}::${c.chunkId}`, c);
  const nodeDocs = new Map(); // nodeId → documentId（来自节点本身）
  const nodeWithoutChunk = [];
  for (const [nodeId, node] of nodes) {
    nodeDocs.set(nodeId, node.documentId);
    const hasChunk = [...chunkByKey.keys()].includes(`${node.documentId}::${node.chunkId}`);
    if (!hasChunk) nodeWithoutChunk.push(nodeId);
  }

  const documentIds = documents.map((d) => d.documentId);
  const invalidGroups = [];
  const validGroups = [];
  for (const g of groups) {
    const problems = [];
    const missingNodeIds = g.nodeIds.filter((nid) => !nodes.has(nid));
    if (missingNodeIds.length) problems.push({ code: "missing_nodes", detail: `引用了 ${missingNodeIds.length} 个不存在的知识点`, missingNodeIds });
    const resolvedDocs = [...new Set(g.nodeIds.map((nid) => nodeDocs.get(nid)).filter(Boolean))];
    if (g.documentIds.length) {
      const missing = g.documentIds.filter((d) => !documentIds.includes(d));
      if (missing.length) problems.push({ code: "missing_documents", detail: `声明的教材未输入: ${missing.join(", ")}`, missingDocuments: missing });
    }
    if (mode === "cross") {
      if (resolvedDocs.length < 2) problems.push({ code: "scope_mismatch", detail: `跨教材群成员只解析出 ${resolvedDocs.length} 个教材（${resolvedDocs.join(", ") || "无"}）` });
      else if (g.scope !== "cross_document") problems.push({ code: "scope_mismatch", detail: `文件标记为跨教材群，但成员均属同一教材` });
    }
    if (mode === "single") {
      const foreign = resolvedDocs.filter((d) => !documentIds.includes(d));
      if (foreign.length) problems.push({ code: "foreign_documents", detail: `成员引用了未输入的教材: ${foreign.join(", ")}` });
    }
    if (g.decision === "rejected") problems.push({ code: "rejected_upstream", detail: "上游决策为 rejected，跳过生成" });
    const packetLevel = [];
    for (const nid of g.nodeIds) {
      if (nodes.has(nid) && nodeWithoutChunk.includes(nid)) packetLevel.push(nid);
    }
    if (packetLevel.length) problems.push({ code: "missing_source_chunks", detail: `${packetLevel.length} 个知识点找不到源 chunk`, nodeIds: packetLevel });
    const entry = { groupId: g.groupId, scope: g.scope, decision: g.decision, nodeCount: g.nodeIds.length, problems };
    if (problems.some((p) => ["missing_nodes", "missing_documents", "scope_mismatch", "foreign_documents"].includes(p.code))) {
      invalidGroups.push({ ...entry, valid: false });
    } else {
      validGroups.push({ ...entry, valid: problems.length === 0, warnings: problems.map((p) => p.detail) });
    }
  }

  const incompleteNodes = [...nodeWithoutChunk];
  return {
    documentIds,
    documents: documents.map((d) => ({
      documentId: d.documentId,
      documentTitle: d.documentTitle,
      chunks: d.chunks.length,
      knowledgePoints: d.knowledgeCount,
      knowledgeFile: d.knowledgePath,
      chunksFile: d.chunksPath,
    })),
    counts: {
      documents: documents.length,
      chunks: chunks.length,
      knowledgePoints: nodes.size,
      groupsInput: groups.length,
      groupsValid: validGroups.filter((g) => g.valid).length,
      groupsValidWithWarnings: validGroups.filter((g) => !g.valid).length,
      groupsInvalid: invalidGroups.length,
      nodesWithoutChunk: incompleteNodes.length,
    },
    invalidGroups,
    groupChecks: [...validGroups, ...invalidGroups],
    incompleteNodes,
    ok: mode === "cross" ? documents.length >= 2 && invalidGroups.length < groups.length : true,
  };
}

module.exports = { validateInputSet };
