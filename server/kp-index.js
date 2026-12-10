"use strict";

/**
 * 知识点索引：从产物目录附近自动发现上游 knowledge jsonl，
 * 解析 nodeId（<documentId>::<chunkId>::<id>）→ 知识点命题，供浏览详情展示。
 * 文件名不写死：递归扫描 <dir> 及其祖先，匹配 *-knowledge.jsonl。
 */

const fs = require("fs");
const path = require("path");

const SCAN_UP = 3;   // 从 outDir 向上找几层祖先
const SCAN_DOWN = 3; // 每层递归扫描深度

/** 收集待扫描目录：outDir 自身 + 最多 SCAN_UP 层祖先（去重）。 */
function scanRoots(outDirs) {
  const roots = new Set();
  for (const dir of outDirs) {
    let cur = path.resolve(dir);
    for (let up = 0; up <= SCAN_UP; up++) {
      roots.add(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return [...roots];
}

/** 递归列出 dir 下匹配 re 的文件（限深）。 */
function findFiles(dir, re, depth, acc) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const full = path.join(dir, e.name);
    if (e.isFile() && re.test(e.name)) acc.push(full);
    else if (e.isDirectory() && depth > 1) findFiles(full, re, depth - 1, acc);
  }
  return acc;
}

/** 自动发现知识点文件（每个 run 目录的祖先链）。返回 [{file, outDir}]。 */
function discoverKnowledgeFiles(outDirs) {
  const found = new Map(); // file -> 最近的 outDir
  for (const root of scanRoots(outDirs)) {
    for (const f of findFiles(root, /-knowledge\.jsonl$/i, SCAN_DOWN, [])) {
      if (!found.has(f)) found.set(f, root);
    }
  }
  return [...found.entries()].map(([file]) => file);
}

/** zero-padded chunkId 形态（chunk-001）。 */
function normChunkId(row) {
  if (row.chunkId && /^chunk-\d+$/.test(String(row.chunkId))) return String(row.chunkId);
  const i = Number(row.chunkIndex);
  return Number.isFinite(i) ? "chunk-" + String(i).padStart(3, "0") : String(row.chunkId ?? "");
}

/**
 * 解析知识点文件 → nodeId 映射。
 * @returns {{index: Map<string, {proposition,knowledgeType,documentId,chunkId,id}>, files: string[], parseErrors: string[]}}
 */
function buildKnowledgeIndex(files) {
  const index = new Map();
  const parseErrors = [];
  for (const file of files) {
    let lines;
    try { lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean); }
    catch (e) { parseErrors.push(`${path.basename(file)}: ${e.message}`); continue; }
    for (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const doc = row.documentId;
      const chunkId = normChunkId(row);
      if (!doc || !chunkId) continue;
      for (const k of row.knowledge || []) {
        if (!k || !k.id) continue;
        const nodeId = `${doc}::${chunkId}::${k.id}`;
        index.set(nodeId, {
          proposition: k.proposition || "",
          knowledgeType: k.knowledgeType || "",
          documentId: doc,
          chunkId,
          id: k.id,
        });
      }
    }
  }
  return { index, files, parseErrors };
}

/**
 * 为一次 browse 解析知识点索引；文件缺失时返回空索引（UI 降级显示原始 nodeId）。
 */
function loadKnowledgeIndex(outDirs) {
  const files = discoverKnowledgeFiles(outDirs);
  const { index, parseErrors } = buildKnowledgeIndex(files);
  return { index, files, parseErrors };
}

/** 只保留问题集合引用到的 nodeId（控制响应体积）。 */
function pruneIndex(index, rows) {
  const needed = new Set();
  for (const r of rows) for (const t of r.knowledgeTargets || []) needed.add(t);
  const out = {};
  for (const nodeId of needed) {
    const v = index.get(nodeId);
    if (v) out[nodeId] = v;
  }
  return out;
}

module.exports = { loadKnowledgeIndex, pruneIndex, discoverKnowledgeFiles, buildKnowledgeIndex };
