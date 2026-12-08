"use strict";

/**
 * 上游 chunks 适配器：<stem>-chunks.jsonl → 标准化 chunk 记录。
 * 以当前 md-chunks 输出为准（{index, summary, content, role, skipGen, premise, premiseRefs}），
 * 同时容忍上游后续演进字段（chunkId/documentId/chapterPath 等）。原始行始终保留在 raw。
 */

const fs = require("fs");
const { pick, pickList, asString, asStringList } = require("./schema-normalizer");

function readJsonl(file) {
  const text = fs.readFileSync(file, "utf8");
  const rows = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    rows.push(JSON.parse(t)); // 解析失败直接抛错：上游文件损坏不允许静默跳过
  }
  return rows;
}

/**
 * @param {string} file chunks jsonl 路径
 * @param {Object} opt { documentId, documentTitle } 由调用方（input-adapter）确定
 */
function loadChunks(file, { documentId, documentTitle = "" } = {}) {
  const rawRows = readJsonl(file);
  if (!Array.isArray(rawRows) || !rawRows.length) throw new Error(`chunks 文件为空: ${file}`);
  const chunks = [];
  rawRows.forEach((row, i) => {
    if (!row || typeof row !== "object") throw new Error(`chunks 第 ${i + 1} 行不是对象: ${file}`);
    const content = asString(pick(row, ["content", "text", "body", "chunk_text"]));
    if (!content) throw new Error(`chunks 第 ${i + 1} 行缺少正文 content: ${file}`);
    const chunkIndex = Number.isInteger(pick(row, ["chunkIndex", "index", "chunk_index", "seq"]))
      ? Number(pick(row, ["chunkIndex", "index", "chunk_index", "seq"]))
      : i + 1;
    const heading = asString(pick(row, ["summary", "heading", "title", "section"]));
    const sections = pick(row, ["sections"]);
    let chapterPath = pickList(row, ["chapterPath", "chapter_path", "chapter"])
      .map((x) => asString(typeof x === "object" && x ? pick(x, ["name", "title", "text"]) : x))
      .filter(Boolean);
    if (!chapterPath.length && sections && typeof sections === "object") {
      chapterPath = [pick(sections, ["chapter"]), ...pickList(sections, ["sectionPath", "section_path"])]
        .map((x) => asString(x))
        .filter(Boolean);
    }
    if (!chapterPath.length && pickList(row, ["headings", "heading_list"]).length) {
      chapterPath = pickList(row, ["headings"]).map((x) => asString(typeof x === "object" && x ? pick(x, ["text", "name", "title"]) : x)).filter(Boolean).slice(0, 3);
    }
    const chapter = chapterPath.length ? chapterPath : heading ? [heading] : [`Chunk ${chunkIndex}`];
    const premiseRefs = pickList(row, ["premiseRefs", "premise_refs", "premises"]).map((r) => {
      if (r && typeof r === "object") {
        return { name: asString(pick(r, ["name", "id", "label"])), chunkIndex: pick(r, ["chunkIndex", "chunk_index", "index"]), raw: r };
      }
      return { name: asString(r), chunkIndex: null, raw: r };
    });
    chunks.push({
      documentId: asString(pick(row, ["documentId", "document_id", "docId"])) || documentId,
      documentTitle: asString(pick(row, ["documentTitle", "document_title", "docTitle"])) || documentTitle,
      // 默认 chunkId 与上游 knowledge/groups 的约定对齐（chunk-001 三位补零）
      chunkId: asString(pick(row, ["chunkId", "chunk_id", "id"])) || `chunk-${String(chunkIndex).padStart(3, "0")}`,
      chunkIndex,
      heading,
      chapterPath: chapter,
      content,
      charLen: content.length,
      role: asString(pick(row, ["role"])) || "other",
      skipGen: pick(row, ["skipGen", "skip_gen", "skip"]) === true,
      premise: asString(pick(row, ["premise", "premises_text"])) || null,
      premiseRefs,
      raw: row, // 原始记录保留（审计与上游契约确认后回补）
    });
  });
  // chunkIndex 冲突检查：同文档内 chunkIndex/chunkId 必须唯一（稳定引用的前提）
  const seenIndex = new Map();
  const seenId = new Map();
  for (const c of chunks) {
    if (seenIndex.has(c.chunkIndex)) throw new Error(`chunks 内 chunkIndex 重复: ${c.chunkIndex}（${file}）`);
    if (seenId.has(c.chunkId)) throw new Error(`chunks 内 chunkId 重复: ${c.chunkId}（${file}）`);
    seenIndex.set(c.chunkIndex, c);
    seenId.set(c.chunkId, c);
  }
  return chunks;
}

module.exports = { loadChunks, readJsonl };
