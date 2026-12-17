#!/usr/bin/env node
"use strict";

/**
 * individual 总览导出（chunks-q-factual · 仿 md-chunks 总览）：
 * 以 <run>-q.jsonl（保留的问题）+ 上游 chunks/knowledge 文件为输入，
 * 生成 <run>-overview1.md, overview2.md…（每部 ≤15 块）：
 *   头部统计 → 一、本部 Chunks 编号 × 整体知识点 → 二、本部 Chunks 完整内容 × 单独知识点，
 *   每个知识点 💡 笔记后就地附加该知识点的基础问（individual_basic）与单个问（individual）。
 *
 * 用法：
 *   node scripts/export-individual-overview.js <q输出目录> [--run <run名>] [--chunks <…-chunks.jsonl>] [--max-per-part N]
 * run 名缺省时自动探测目录下的 *-q.jsonl（取最新）；chunks 路径缺省读 <run>-q-meta.json 的 input 记录。
 */

const fs = require("fs");
const path = require("path");
const { writeOverviewMd } = require("../server/overview-md");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--run") args.run = argv[++i];
    else if (a === "--chunks") args.chunks = argv[++i];
    else if (a === "--max-per-part") args.maxPerPart = Number(argv[++i]);
    else if (a === "--part") args.part = Number(argv[++i]);
    else args.qDir = a;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const qDir = args.qDir && path.resolve(String(args.qDir));
  if (!qDir || !fs.existsSync(qDir)) {
    console.log(fs.readFileSync(__filename, "utf8").split("/**")[1].replace(/\*\*/g, "").replace(/^ \* ?/gm, ""));
    process.exit(1);
  }
  // 探测 run：优先 --run，否则目录里最新的 *-q.jsonl（排除 -q-all）
  let run = args.run;
  if (!run) {
    const cands = fs
      .readdirSync(qDir)
      .filter((f) => /-q\.jsonl$/.test(f) && !/-q-all\.jsonl$/.test(f))
      .map((f) => ({ f, m: fs.statSync(path.join(qDir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    if (!cands.length) {
      console.error("✗ 目录中没有 *-q.jsonl（先运行问题生成）");
      process.exit(1);
    }
    run = cands[0].f.replace(/-q\.jsonl$/, "");
  }
  const qFile = path.join(qDir, `${run}-q.jsonl`);
  if (!fs.existsSync(qFile)) {
    console.error(`✗ 未找到 ${qFile}`);
    process.exit(1);
  }
  // meta → 上游 chunks 路径
  const metaFile = path.join(qDir, `${run}-q-meta.json`);
  let chunksPath = args.chunks;
  if (!chunksPath && fs.existsSync(metaFile)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      chunksPath = meta.input && meta.input.documents && meta.input.documents[0] && meta.input.documents[0].chunksPath;
    } catch { /* 忽略 */
    }
  }
  if (!chunksPath || !fs.existsSync(chunksPath)) {
    console.error("✗ 无法定位上游 chunks.jsonl（用 --chunks 显式指定）");
    process.exit(1);
  }
  // 构造 知识点→问题 映射：键 "<chunkIndex>::<KpId>"
  const qByKp = new Map();
  let kept = 0;
  for (const line of fs.readFileSync(qFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.excluded) continue;
    kept++;
    for (const t of Array.isArray(row.knowledgeTargets) ? row.knowledgeTargets : []) {
      const parts = String(t).split("::");
      if (parts.length < 3 || !/^chunk-\d+$/.test(parts[1])) continue;
      const chunkNum = /^chunk-(\d+)$/.exec(parts[1]);
      if (!chunkNum || !parts[2]) continue;
      const key = `${parseInt(chunkNum[1], 10)}::${parts[2]}`;
      if (!qByKp.has(key)) qByKp.set(key, []);
      // 问题级原文证据：只带模型返回并已验证的 evidenceQuotes；
      // 关键词自动匹配的 evidence.auto 不作语义证据传给总览（不绘制阴影）
      qByKp.get(key).push({
        type: row.generationType || "individual",
        question: row.question,
        evidenceQuotes: Array.isArray(row.evidenceQuotes) ? row.evidenceQuotes : null,
      });
    }
  }
  const stem = run;
  // 上游知识文件在 chunks.jsonl 所在目录（md-chunks-factual/）——显式传入
  const upDir = path.dirname(chunksPath);
  const knowledgePath = path.join(upDir, `${path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "")}-knowledge.jsonl`);
  const chunkKnowledgePath = path.join(upDir, `${path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "")}-chunk-knowledge.jsonl`);
  const out = writeOverviewMd({
    chunksPath,
    stem,
    documentTitle: stem,
    saveDir: qDir,
    log: (m) => console.log(`[${run}] ${m}`),
    qByKp,
    qRun: run,
    maxChunksPerPart: args.maxPerPart,
    onlyPart: args.part || 0,
    knowledgePath,
    chunkKnowledgePath,
  });
  if (!out) {
    console.error("✗ 生成失败（chunks 文件不可用）");
    process.exit(1);
  }
  console.log(`完成：${out.parts} 部 · 问题（保留）${kept} 条映射到 ${qByKp.size} 个知识点`);
}

main();
