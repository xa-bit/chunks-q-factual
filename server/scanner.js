"use strict";

// 目录扫描（chunks-q-factual 专用）：不按期刊/卷/PDF 文献库约定，而是对指定文件夹做
// 次级递归扫描——凡某个文件夹下【同时】存在 <stem>-chunks.md 与 <stem>-chunks.jsonl
// （上游 md-chunks 的成对产物，如 Middleburg2019_book_marineCarbonBGC-chunks.*），
// 即把该 -chunks.jsonl 加入任务队列；默认输出目录按统一目录约定推导
// （见 server/outdirs.js：chunks 文件夹为 md-chunks-factual/ 时 → 同级教材文件夹下的
// chunks-q-factual/；否则所在目录下的 chunks-q-factual/）。

const fs = require("fs");
const path = require("path");
const { defaultQOutDir } = require("./outdirs");

const CHUNKS_SUFFIX = "-chunks.jsonl"; // 上游 md-chunks 分块结果（输入）
const CHUNKS_MD_SUFFIX = "-chunks.md"; // 上游 md-chunks 人读版（成对存在才认定有效）
const Q_SUFFIX = "-q.jsonl";
const QMETA_SUFFIX = "-q-meta.json";
const QREFS_SUFFIX = "-q-refs.json";
const QREVIEW_SUFFIX = "-q-review.md";
const QBROWSE_SUFFIX = "-q-browse.md"; // 浏览导出（镜像合并预览的单 chunk / 跨 chunk 两种视角）
const QALL_SUFFIX = "-q-all.jsonl"; // 全部问题（含被剔除的，带 excluded 标记，供浏览）
const QSTATS_SUFFIX = "-q-stats.json"; // 检查/自查/抽样统计表单
const QKNOWLEDGE_SUFFIX = "-q-knowledge.jsonl"; // Stage 1 知识清单（逐块：overview + inventory + relations）
const QPLAN_SUFFIX = "-q-plan.jsonl"; // Stage 2 视角规划（逐块：perspective_plan + excluded_targets）
const PREVIEW_SUFFIX = "-q-prompts-preview.md"; // 问题生成提示词预览
const AUDIT_SUFFIX = "-q-audit.md"; // 提示词 / 全部问题 / 保留判断链审计报告
const AUDIT_JSON_SUFFIX = "-q-audit.json"; // 审计报告结构化版本
const SELF_CORRECTION_SUFFIX = "-q-self-check-correction.md"; // 自查修正报告
const STATUS_SUFFIX = "-q-status.md"; // 精简问题状态（仅 q + 保留/剔除/重合对象）
const CROSS_CHECK_SUFFIX = "-q-cross-chunk-check.md"; // 跨块重合度复核报告
const WITHIN_CHECK_SUFFIX = "-q-within-chunk-check.md"; // 块内重合度复核报告
const PIPELINE_REF_SUFFIX = "-q-pipeline-prompts.md"; // 十步复杂度架构参考（流程/提示词/Level 定义）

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
      const outDir = defaultQOutDir(inputPath); // 统一目录约定：<教材文件夹>/chunks-q-factual/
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

/** 文件模式：显式给出若干 -chunks.jsonl 路径；输出目录按统一目录约定推导（server/outdirs.js） */
function scanFiles(files, outputDir) {
  const entries = [];
  for (const inputPath of files) {
    const stem = chunksStem(inputPath);
    // 默认输出 = 教材文件夹下的 chunks-q-factual/；显式给定 outputDir 时才覆盖
    const outDir = outputDir ? outputDir : defaultQOutDir(inputPath);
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

/**
 * 单个结果目录的探测信息：判断该目录是否存在某 stem 的 chunks-q 产物，
 * 并读取元数据中的 createdAt/counts；不存在返回 null。
 */
function resultLocationInfo(dir, stemHint) {
  const base = path.basename(dir);
  const stem = /^(.+)-q$/.test(base) ? base.slice(0, -2) : stemHint;
  const p = outputPaths(dir, stem);
  const present = [];
  let mtimeMs = 0;
  for (const [key, file] of Object.entries({
    q: p.q,
    qAll: p.qAll,
    stats: p.stats,
    meta: p.meta,
    review: p.review,
    audit: p.audit,
    auditJson: p.auditJson,
  })) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      present.push(key);
      if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
    } catch {
      /* 该产物不存在 */
    }
  }
  if (!present.length) return null;
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(p.meta, "utf8"));
  } catch {
    /* 无 meta 时只用 mtime */
  }
  const createdAt = (meta && meta.createdAt) || (mtimeMs ? new Date(mtimeMs).toISOString() : null);
  return {
    outDir: dir,
    stem,
    createdAt,
    mtimeMs,
    counts: (meta && meta.counts) || null,
    files: (meta && meta.files) || null,
    present,
  };
}

/**
 * 发现同一 -chunks.jsonl 可能对应的多个结果位置：
 * - 显式 outDir（文件模式可把产物写到任意目录）；
 * - chunks 同目录（显式输出到该目录，最新一次常见于此）；
 * - 教材文件夹下 chunks-q-factual/（统一目录约定，见 server/outdirs.js）；
 * - chunks 同目录下 <stem>-q/（旧默认约定）；
 * - 上一级目录下 <stem>-q/（输出到文献库父级的更旧布局）。
 * 只返回真实存在 chunks-q 产物的目录，并按 createdAt/mtime 从新到旧排序。
 */
function discoverResultLocations(inputPath, explicitOutDir = "") {
  const dir = path.dirname(inputPath);
  const stem = chunksStem(inputPath);
  const candidates = new Set();
  const add = (d) => {
    if (!d) return;
    candidates.add(path.resolve(d));
  };
  add(explicitOutDir);
  add(dir);
  add(defaultQOutDir(inputPath));
  add(path.join(dir, stem + "-q"));
  add(path.join(path.dirname(dir), stem + "-q"));
  const out = [];
  for (const d of candidates) {
    const info = resultLocationInfo(d, stem);
    if (info) out.push(info);
  }
  const defaultDir = path.resolve(defaultQOutDir(inputPath));
  for (const info of out) info.isDefault = info.outDir === defaultDir;
  out.sort((a, b) => {
    const at = Date.parse(a.createdAt || "") || a.mtimeMs || 0;
    const bt = Date.parse(b.createdAt || "") || b.mtimeMs || 0;
    return bt - at;
  });
  out.forEach((info, i) => {
    info.isLatest = i === 0;
  });
  return out;
}

/** 输出目录中某文献的全部产物路径（与 -chunks.jsonl 同目录） */
function outputPaths(outDir, stem) {
  return {
    q: path.join(outDir, stem + Q_SUFFIX),
    meta: path.join(outDir, stem + QMETA_SUFFIX),
    refs: path.join(outDir, stem + QREFS_SUFFIX),
    review: path.join(outDir, stem + QREVIEW_SUFFIX),
    browse: path.join(outDir, stem + QBROWSE_SUFFIX),
    qAll: path.join(outDir, stem + QALL_SUFFIX),
    stats: path.join(outDir, stem + QSTATS_SUFFIX),
    knowledge: path.join(outDir, stem + QKNOWLEDGE_SUFFIX),
    plan: path.join(outDir, stem + QPLAN_SUFFIX),
    audit: path.join(outDir, stem + AUDIT_SUFFIX),
    auditJson: path.join(outDir, stem + AUDIT_JSON_SUFFIX),
    correction: path.join(outDir, stem + SELF_CORRECTION_SUFFIX),
    status: path.join(outDir, stem + STATUS_SUFFIX),
    crossCheck: path.join(outDir, stem + CROSS_CHECK_SUFFIX),
    withinCheck: path.join(outDir, stem + WITHIN_CHECK_SUFFIX),
    pipelineRef: path.join(outDir, stem + PIPELINE_REF_SUFFIX),
  };
}

module.exports = {
  CHUNKS_SUFFIX,
  CHUNKS_MD_SUFFIX,
  Q_SUFFIX,
  QMETA_SUFFIX,
  QREFS_SUFFIX,
  QREVIEW_SUFFIX,
  QBROWSE_SUFFIX,
  QALL_SUFFIX,
  QSTATS_SUFFIX,
  QKNOWLEDGE_SUFFIX,
  QPLAN_SUFFIX,
  PREVIEW_SUFFIX,
  AUDIT_SUFFIX,
  AUDIT_JSON_SUFFIX,
  SELF_CORRECTION_SUFFIX,
  STATUS_SUFFIX,
  CROSS_CHECK_SUFFIX,
  WITHIN_CHECK_SUFFIX,
  PIPELINE_REF_SUFFIX,
  isUpstreamChunksFile,
  chunksStem,
  scanRoot,
  scanFiles,
  resultLocationInfo,
  discoverResultLocations,
  outputPaths,
};
