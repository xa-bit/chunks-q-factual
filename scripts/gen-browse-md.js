"use strict";

/**
 * 回溯生成浏览导出 md：对已有运行记录（*-q-all.jsonl）补写 <run>-q-browse.md。
 *
 * 用法：
 *   node scripts/gen-browse-md.js --dir <目录> [--dir <目录> ...] [--run <run名>]
 *
 * 每个 --dir 会递归扫描（含自身）下方全部含 *-q-all.jsonl 的产物目录；
 * 不带 --dir 时默认扫描项目外 ../try（不存在则报错）。
 * 零 LLM：只读 jsonl + 自动发现附近的上游 knowledge 文件。
 */

const fs = require("fs");
const path = require("path");
const { outputPaths } = require("../server/scanner");
const { loadQuestionsFile } = require("../server/review");
const { writeBrowseFile } = require("../server/browsemd");

function parseArgs(argv) {
  const dirs = [];
  let run = "";
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--dir") dirs.push(argv[++i]);
    else if (argv[i] === "--run") run = argv[++i];
    else if (!argv[i].startsWith("--")) dirs.push(argv[i]);
  }
  return { dirs, run };
}

/** 递归发现含 *-q-all.jsonl 的目录（跳过隐藏目录与 -parts 缓存）。 */
function discoverProductDirs(root) {
  const out = new Set();
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const dir = stack.pop();
    const key = path.resolve(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    if (names.some((e) => e.isFile() && /-q-all\.jsonl$/i.test(e.name))) out.add(dir);
    for (const e of names) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith(".") || e.name.toLowerCase() === "node_modules" || /-q-parts$/i.test(e.name)) continue;
      stack.push(path.join(dir, e.name));
    }
  }
  return [...out];
}

function main() {
  const { dirs, run } = parseArgs(process.argv);
  const roots = dirs.length ? dirs : [path.resolve(__dirname, "..", "..", "..", "try")];
  let generated = 0;
  let skipped = 0;
  for (const root of roots) {
    if (!fs.existsSync(root)) { console.log(`跳过（不存在）：${root}`); continue; }
    for (const outDir of discoverProductDirs(root)) {
      let runs = fs.readdirSync(outDir).filter((f) => /-q-all\.jsonl$/i.test(f)).map((f) => f.replace(/-q-all\.jsonl$/i, "")).sort();
      if (run) runs = runs.filter((r) => r === run);
      for (const r of runs) {
        const paths = outputPaths(outDir, r);
        const rows = loadQuestionsFile(paths.qAll);
        if (!rows.length) { console.log(`跳过（无问题）：${r}`); skipped++; continue; }
        const file = writeBrowseFile(paths, { run: r, rows, outDir });
        console.log(`已生成：${file}（${rows.length} 问）`);
        generated++;
      }
    }
  }
  console.log(`完成：生成 ${generated} 个 browse md，跳过 ${skipped} 个。`);
}

main();
