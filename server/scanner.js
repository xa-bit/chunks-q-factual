"use strict";

// 目录扫描（chunks-q-factual 专用）：不按期刊/卷/PDF 文献库约定，而是对指定文件夹做
// 次级递归扫描——凡某个文件夹下【同时】存在 <stem>-chunks.md 与 <stem>-chunks.jsonl
// （上游 md-chunks 的成对产物，如 Middleburg2019_book_marineCarbonBGC-chunks.*），
// 即把该 -chunks.jsonl 加入任务队列；该文件夹同时默认作为输出保存文件夹（-q 产物
// 与 -q.jsonl 同名落在此处，不另建 <stem>-q/ 子目录）。

const fs = require("fs");
const path = require("path");

const CHUNKS_SUFFIX = "-chunks.jsonl"; // 上游 md-chunks 分块结果（输入）
const CHUNKS_MD_SUFFIX = "-chunks.md"; // 上游 md-chunks 人读版（成对存在才认定有效）
const Q_SUFFIX = "-q.jsonl";
const QMETA_SUFFIX = "-q-meta.json";
const QREFS_SUFFIX = "-q-refs.json";
const QREVIEW_SUFFIX = "-q-review.md";
const QALL_SUFFIX = "-q-all.jsonl"; // 全部问题（含被剔除的，带 excluded 标记，供浏览）
const QSTATS_SUFFIX = "-q-stats.json"; // 检查/自查/抽样统计表单
const PREVIEW_SUFFIX = "-q-prompts-preview.md"; // 问题生成提示词预览

/** 从 -chunks.jsonl 路径取文献 stem（<stem>-chunks.jsonl → <stem>） */
function chunksStem(inputPath) {
  return path.basename(inputPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
}

/**
 * 次级扫描：递归遍历 root（含 root 自身），收集「同目录同时存在 <stem>-chunks.md 与
 * <stem>-chunks.jsonl」的文件夹。每对产物生成一条任务：输入 = -chunks.jsonl，
 * 输出目录 = 该文件夹。status: done（-q.jsonl 已存在）| ready（可生成）。
 */
function scanRoot(root) {
  const entries = [];
  const stack = [root];
  const seenDirs = new Set();
  while (stack.length) {
    const dir = stack.pop();
    const key = path.resolve(dir);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // 该目录下的成对产物（同名 stem 同时有 -chunks.md 与 -chunks.jsonl）
    const jsonls = names.filter((e) => e.isFile() && /-chunks\.jsonl$/i.test(e.name));
    for (const j of jsonls) {
      const stem = chunksStem(j.name);
      const mdName = stem + CHUNKS_MD_SUFFIX;
      if (!names.some((e) => e.isFile() && e.name === mdName)) continue; // 必须成对存在
      const inputPath = path.join(dir, j.name);
      const outDir = path.join(dir, stem + "-q"); // 产物保存在 chunks 文件夹下的 <stem>-q/ 子文件夹
      const qPath = path.join(outDir, stem + Q_SUFFIX);
      entries.push({
        dir,
        relDir: path.relative(root, dir) || ".",
        journal: "",
        volume: "",
        stem,
        pdfPath: "",
        inputPath,
        outDir,
        qPath,
        status: fs.existsSync(qPath) ? "done" : "ready",
      });
    }
    // 继续下钻（跳过隐藏目录与 MinerU output）
    for (const ent of names) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".") || ent.name.toLowerCase() === "mineru output") continue;
      stack.push(path.join(dir, ent.name));
    }
  }
  entries.sort((a, b) => a.relDir.localeCompare(b.relDir) || a.stem.localeCompare(b.stem));
  entries.forEach((e, i) => (e.index = i + 1));
  return entries;
}

/** 文件模式：显式给出若干 -chunks.jsonl 路径；输出目录默认为各自所在文件夹下的 <stem>-q/ 子文件夹 */
function scanFiles(files, outputDir) {
  const entries = [];
  for (const inputPath of files) {
    const stem = chunksStem(inputPath);
    // 默认输出 = jsonl 所在文件夹下的 <stem>-q/ 子文件夹；显式给定 outputDir 时才覆盖
    const outDir = outputDir ? outputDir : path.join(path.dirname(inputPath), stem + "-q");
    const qPath = path.join(outDir, stem + Q_SUFFIX);
    const badInput = !isUpstreamChunksFile(inputPath);
    const chunksMd = path.join(path.dirname(inputPath), stem + CHUNKS_MD_SUFFIX);
    entries.push({
      dir: path.dirname(inputPath),
      relDir: path.dirname(inputPath),
      journal: "",
      volume: "",
      stem,
      pdfPath: "",
      inputPath,
      outDir,
      qPath,
      status: badInput ? "error" : fs.existsSync(qPath) ? "done" : fs.existsSync(inputPath) ? "ready" : "missing",
      skipReason: badInput
        ? "请提供 md-chunks 的 -chunks.jsonl；本项目产物（-q.jsonl / -q-all.jsonl）不能作为输入"
        : !fs.existsSync(chunksMd) && fs.existsSync(inputPath)
          ? "缺少成对的 -chunks.md（需 md-chunks 完整产物）"
          : undefined,
    });
  }
  entries.forEach((e, i) => (e.index = i + 1));
  return entries;
}

/** 输入必须是上游 md-chunks 的 -chunks.jsonl；本项目自身产物（-q.jsonl 等）不能回流 */
function isUpstreamChunksFile(inputPath) {
  return /-chunks\.jsonl$/i.test(String(inputPath || ""));
}

/** 输出目录中某文献的全部产物路径（与 -chunks.jsonl 同目录） */
function outputPaths(outDir, stem) {
  return {
    q: path.join(outDir, stem + Q_SUFFIX),
    meta: path.join(outDir, stem + QMETA_SUFFIX),
    refs: path.join(outDir, stem + QREFS_SUFFIX),
    review: path.join(outDir, stem + QREVIEW_SUFFIX),
    qAll: path.join(outDir, stem + QALL_SUFFIX),
    stats: path.join(outDir, stem + QSTATS_SUFFIX),
  };
}

module.exports = {
  CHUNKS_SUFFIX,
  CHUNKS_MD_SUFFIX,
  Q_SUFFIX,
  QMETA_SUFFIX,
  QREFS_SUFFIX,
  QREVIEW_SUFFIX,
  QALL_SUFFIX,
  QSTATS_SUFFIX,
  PREVIEW_SUFFIX,
  isUpstreamChunksFile,
  chunksStem,
  scanRoot,
  scanFiles,
  outputPaths,
};
