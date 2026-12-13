"use strict";

/**
 * Source Resolver & Context Builder：
 * Group/Node → Knowledge Nodes → Documents → Chunks → Context Packets。
 *
 * 铁律（指令 §5.2）：
 * - 只用稳定 ID（nodeId/chunkId/documentId）建立映射，禁止按文字/标题猜测来源；
 * - 找不到源 chunk 时标记 incomplete，不编造背景；
 * - 跨教材/教材内按解析结果判定，不静默转换；
 * - 上下文超预算时透明裁剪并记录，绝不静默丢弃知识群成员；裁剪后仍装不下 → context_overflow。
 */

const md5 = require("crypto").createHash;

function sha(s) {
  return md5("md5").update(String(s)).digest("hex");
}

/** 组内成员成员解析：nodeId → node → chunk；返回 {members, missingNodeIds, nodesWithoutChunk} */
function resolveGroupMembers(group, indexes) {
  const members = [];
  const missingNodeIds = [];
  const nodesWithoutChunk = [];
  const seen = new Set();
  for (const nodeId of group.nodeIds) {
    const node = indexes.nodes.get(nodeId);
    if (!node) {
      missingNodeIds.push(nodeId);
      continue;
    }
    const chunk =
      indexes.chunkByKey.get(`${node.documentId}::${node.chunkId}`) ||
      indexes.chunkByKey.get(`${node.documentId}::chunk-${String(node.chunkIndex).padStart(3, "0")}`) ||
      indexes.chunkByKey.get(`${node.documentId}::chunk-${node.chunkIndex}`) ||
      (typeof indexes.chunkByIndexKey?.get === "function" ? indexes.chunkByIndexKey.get(`${node.documentId}::idx:${node.chunkIndex}`) : null);
    if (!chunk) {
      nodesWithoutChunk.push(nodeId);
      continue;
    }
    if (seen.has(nodeId)) continue;
    seen.add(nodeId);
    const inlineRole = (group.members || []).find((m) => m.nodeId === nodeId);
    const roleEntry = (group.nodeRoles || []).find((r) => r.nodeId === nodeId);
    members.push({
      nodeId,
      documentId: node.documentId,
      documentTitle: node.documentTitle || chunk.documentTitle || "",
      chapterPath: node.chapterPath || chunk.chapterPath || [],
      chunkId: chunk.chunkId,
      chunkIndex: chunk.chunkIndex,
      proposition: node.proposition,
      knowledgeType: node.knowledgeType,
      sourceEvidence: node.sourceEvidence || [],
      keyEntities: node.keyEntities || [],
      keyVariables: node.keyVariables || [],
      keyProcesses: node.keyProcesses || [],
      role: (inlineRole && inlineRole.role) || (roleEntry && roleEntry.role) || null,
      rawEvidence: node.rawEvidence || null,
    });
  }
  return { members, missingNodeIds, nodesWithoutChunk };
}

/** 组内关系行：优先群自带内联关系；再从知识文件关系索引中取成员间关系（按 relationIds 或端点匹配）。 */
function collectGroupRelations(group, members, indexes) {
  const memberIds = new Set(members.map((m) => m.nodeId));
  const out = [];
  const seen = new Set();
  const push = (r) => {
    if (!r) return;
    const key = r.relationId || `${r.source}->${r.target}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ relationId: r.relationId || null, source: r.source, target: r.target, relationType: r.relationType || "other", direction: r.direction || "UNDIRECTED", relationship: r.relationship || "", evidence: r.evidence || [] });
  };
  for (const raw of group.rawRelations || []) {
    const source = String(raw.source ?? raw.sourceId ?? raw.from ?? "").trim();
    const target = String(raw.target ?? raw.targetId ?? raw.to ?? "").trim();
    if (!source || !target) continue;
    push({
      relationId: raw.relationId || raw.relation_id || null,
      source,
      target,
      relationType: raw.relationType || raw.relation_type || raw.type || "other",
      direction: raw.direction || "UNDIRECTED",
      relationship: raw.relationship || raw.description || "",
      evidence: (raw.evidence || []).map((e) => (typeof e === "string" ? { quote: e } : e)).filter((e) => e.quote),
    });
  }
  for (const rid of group.relationIds || []) {
    const r = indexes.relationsById.get(rid);
    if (r) push(r);
  }
  // 成员两两之间的知识文件显式关系（不推断，只取上游已给出的边）
  for (const r of indexes.relations) {
    if (memberIds.has(r.source) && memberIds.has(r.target)) push(r);
  }
  return out;
}

/** 按 §7.5 版面组装上下文文本（教材分节，成员知识点与证据跟在所属 chunk 后）。 */
function assembleContextText({ group, members, chunksUsed, relations, options }) {
  const lines = [];
  const byDoc = new Map();
  for (const m of members) {
    if (!byDoc.has(m.documentId)) byDoc.set(m.documentId, []);
    byDoc.get(m.documentId).push(m);
  }
  let docLetter = 0;
  for (const [documentId, docMembers] of byDoc) {
    docLetter++;
    const tag = String.fromCharCode(64 + docLetter); // A, B, C...
    const chunkList = chunksUsed.filter((c) => c.documentId === documentId);
    const docTitle = docMembers[0].documentTitle || documentId;
    lines.push(`Source Document ${tag}: ${docTitle} (documentId: ${documentId})`);
    lines.push("");
    for (const c of chunkList) {
      const chap = c.chapterPath && c.chapterPath.length ? c.chapterPath.join(" > ") : `(chapter unknown)`;
      lines.push(`Chapter / Section: ${chap}`);
      lines.push(`Chunk ${tag}${c.seq} (chunkId: ${c.chunkId}):`);
      if (c.premise) {
        lines.push("Premises from earlier sections of the same document (for understanding only):");
        lines.push(c.premise);
        lines.push("");
      }
      lines.push("Original Content:");
      lines.push(c.content);
      if (c.truncated) lines.push(`…[content truncated, ${c.droppedChars} characters omitted by the context budget]`);
      lines.push("");
    }
    for (const m of docMembers) {
      const c = chunksUsed.find((x) => x.documentId === m.documentId && x.chunkId === m.chunkId);
      const tag2 = c ? `${tag}${c.seq}` : m.chunkId;
      lines.push(`Knowledge Point ${tag2} [${m.nodeId}]${m.role ? ` (role: ${m.role})` : ""}:`);
      lines.push(m.proposition);
      if (m.sourceEvidence.length) {
        lines.push("Evidence:");
        for (const e of m.sourceEvidence) lines.push(`- ${e.quote}`);
      }
      lines.push("");
    }
  }
  if (relations.length) {
    lines.push(`Validated Relations within the Group (provided by upstream):`);
    for (const r of relations) {
      lines.push(`- ${r.source} → ${r.target} (${r.relationType}${r.direction && r.direction !== "UNDIRECTED" ? `, ${r.direction}` : ""})${r.relationship ? `: ${r.relationship}` : ""}`);
      for (const e of r.evidence) lines.push(`  Evidence: ${e.quote}`);
    }
    lines.push("");
  }
  lines.push(`Knowledge Group ${group.groupId}`);
  if (group.groupTitle) lines.push(`Group Title: ${group.groupTitle}`);
  if (group.integratedExplanation) lines.push(`Integrated Explanation: ${group.integratedExplanation}`);
  if (group.centralMechanism) lines.push(`Central Mechanism: ${group.centralMechanism}`);
  if (group.decision === "hypothesis") {
    lines.push(`Upstream Status: HYPOTHESIS — the cross-document relationship described above is an unverified hypothesis, not an established conclusion.`);
  }
  for (const r of group.nodeRoles || []) {
    if (r.nodeId && r.role) lines.push(`Node Role: ${r.nodeId} — ${r.role}`);
  }
  return lines.join("\n").trim();
}

const DEFAULT_CONTEXT_OPTIONS = {
  perChunkMaxChars: 30000, // 每个 chunk 正文上限（超出截断并记录；与 state.js 默认对齐，防两处漂移）
  maxContextChars: 48000, // 整包上下文上限
  maxChunksPerGroup: 12, // 成员 chunk 数上限（超出 → context_overflow）
  includePremise: true,
  includeFullEvidence: true,
};

/**
 * 构建知识群 Context Packet。
 * @returns {packet} 见下方字段；失败形态：{status:"incomplete"|"context_overflow", ...}
 */
function buildGroupContextPacket({ plan, group, members, indexes, options = {} }) {
  const opt = { ...DEFAULT_CONTEXT_OPTIONS, ...(options || {}) };
  const documentIds = [...new Set(members.map((m) => m.documentId))].sort();

  // 1) 成员 chunk 去重收集（同一 chunk 被多个成员引用只保留一份）
  const chunkMap = new Map();
  for (const m of members) {
    const key = `${m.documentId}::${m.chunkId}`;
    if (!chunkMap.has(key)) {
      const chunk = indexes.chunkByKey.get(key);
      chunkMap.set(key, {
        documentId: m.documentId,
        chunkId: m.chunkId,
        chunkIndex: chunk ? chunk.chunkIndex : m.chunkIndex,
        chapterPath: chunk ? chunk.chapterPath : m.chapterPath,
        content: chunk ? chunk.content : "",
        premise: opt.includePremise && chunk ? chunk.premise : null,
        rawLen: chunk ? chunk.content.length : 0,
      });
    }
  }
  let chunkList = [...chunkMap.values()];
  if (chunkList.length > opt.maxChunksPerGroup) {
    return { plan, group, status: "context_overflow", reason: `成员 chunk 数 ${chunkList.length} 超过上限 ${opt.maxChunksPerGroup}` };
  }

  // 2) 逐 chunk 截断 + 总预算透明收缩（绝不丢成员 chunk）
  let truncatedAny = false;
  const applyBudget = (perChunk) => {
    let total = 0;
    chunkList.forEach((c, i) => {
      c.seq = i + 1;
      if (c.rawLen > perChunk) {
        c.content = c.rawLen ? c.content.slice(0, perChunk) : "";
        c.truncated = true;
        c.droppedChars = c.rawLen - perChunk;
        truncatedAny = true;
      } else {
        c.truncated = false;
        c.droppedChars = 0;
      }
      total += c.content.length + 400; // 400 ≈ 版面开销（标题/知识点/证据行）估计
      if (c.premise) total += c.premise.length;
    });
    return total;
  };
  let estimated = applyBudget(opt.perChunkMaxChars);
  if (estimated > opt.maxContextChars) {
    const perChunk = Math.max(2000, Math.floor((opt.maxContextChars - chunkList.length * 400) / chunkList.length));
    estimated = applyBudget(perChunk);
    if (estimated > opt.maxContextChars) {
      return { plan, group, status: "context_overflow", reason: `上下文 ${estimated} 字符仍超预算 ${opt.maxContextChars}（${chunkList.length} 个成员 chunk）` };
    }
  }
  const chunksUsed = chunkList.map((c) => ({ ...c }));

  // 3) 关系与正文组装
  const relations = collectGroupRelations(group, members, indexes);
  const contextText = assembleContextText({ group, members, chunksUsed, relations, options: opt });
  const sourceDocuments = documentIds.map((documentId) => ({
    documentId,
    documentTitle: (members.find((m) => m.documentId === documentId) || {}).documentTitle || documentId,
    chunkIds: chunksUsed.filter((c) => c.documentId === documentId).map((c) => c.chunkId),
  }));

  return {
    plan,
    group,
    status: "ready",
    members,
    relations,
    chunksUsed,
    sourceDocuments,
    documentIds,
    contextText,
    contextChars: contextText.length,
    contextHash: sha(contextText),
    truncatedAny,
    warnings: members.some((m) => !m.chunkId) ? ["部分成员 chunkId 缺失"] : [],
  };
}

/** Individual 上下文包：单知识点 + 其源 chunk。chunk 缺失 → incomplete（禁止编造背景）。 */
function buildIndividualContextPacket({ plan, node, indexes, options = {} }) {
  const opt = { ...DEFAULT_CONTEXT_OPTIONS, ...(options || {}) };
  const key = `${node.documentId}::${node.chunkId}`;
  const chunk =
    indexes.chunkByKey.get(key) ||
    indexes.chunkByKey.get(`${node.documentId}::chunk-${String(node.chunkIndex).padStart(3, "0")}`) ||
    indexes.chunkByKey.get(`${node.documentId}::chunk-${node.chunkIndex}`) ||
    (typeof indexes.chunkByIndexKey?.get === "function" ? indexes.chunkByIndexKey.get(`${node.documentId}::idx:${node.chunkIndex}`) : null);
  if (!chunk) {
    return { plan, node, status: "incomplete", reason: `知识点 ${node.nodeId} 找不到源 chunk（${key}）` };
  }
  let content = chunk.content;
  let truncated = false;
  let droppedChars = 0;
  if (content.length > opt.perChunkMaxChars) {
    droppedChars = content.length - opt.perChunkMaxChars;
    content = content.slice(0, opt.perChunkMaxChars);
    truncated = true;
  }
  const evidenceLines = (node.sourceEvidence || []).slice(0, opt.includeFullEvidence ? undefined : 1).map((e) => `- ${e.quote}`);
  const contextText = [
    `Source Document: ${node.documentTitle || node.documentId} (documentId: ${node.documentId})`,
    `Chapter / Section: ${(node.chapterPath || chunk.chapterPath || []).join(" > ") || "(chapter unknown)"}`,
    `Chunk (chunkId: ${chunk.chunkId}):`,
    chunk.premise && opt.includePremise ? `Premises from earlier sections of the same document (for understanding only):\n${chunk.premise}\n` : "",
    "Original Content:",
    content,
    truncated ? `…[content truncated, ${droppedChars} characters omitted by the context budget]` : "",
    "",
    `Knowledge Point [${node.nodeId}]:`,
    node.proposition,
    evidenceLines.length ? "Evidence:" : "",
    ...evidenceLines,
  ]
    .filter((x) => x !== "")
    .join("\n")
    .trim();
  return {
    plan,
    node,
    status: "ready",
    members: [
      {
        nodeId: node.nodeId,
        documentId: node.documentId,
        documentTitle: node.documentTitle || "",
        chapterPath: node.chapterPath || chunk.chapterPath || [],
        chunkId: chunk.chunkId,
        chunkIndex: chunk.chunkIndex,
        proposition: node.proposition,
        sourceEvidence: node.sourceEvidence || [],
        keyEntities: node.keyEntities || [],
        keyVariables: node.keyVariables || [],
        keyProcesses: node.keyProcesses || [],
        role: null,
      },
    ],
    relations: [],
    chunksUsed: [{ documentId: node.documentId, chunkId: chunk.chunkId, chunkIndex: chunk.chunkIndex, chapterPath: chunk.chapterPath, content, premise: opt.includePremise ? chunk.premise : null, seq: 1, truncated, droppedChars, rawLen: chunk.content.length }],
    sourceDocuments: [{ documentId: node.documentId, documentTitle: node.documentTitle || node.documentId, chunkIds: [chunk.chunkId] }],
    documentIds: [node.documentId],
    contextText,
    contextChars: contextText.length,
    contextHash: sha(contextText),
    truncatedAny: truncated,
    warnings: [],
  };
}

module.exports = { buildGroupContextPacket, buildIndividualContextPacket, resolveGroupMembers, collectGroupRelations, DEFAULT_CONTEXT_OPTIONS };
