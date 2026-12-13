"use strict";

// 统一目录约定（try 教材流水线）：
//   <教材文件夹>/md-clean/ → <教材文件夹>/md-chunks-factual/ → <教材文件夹>/chunks-knowledge-groups/ → <教材文件夹>/chunks-q-factual/
//   教材间输出：<公共父目录>/cross book/chunks-q-factual/<教材A__教材B>/

const path = require("path");

/**
 * 教材内默认输出目录：输入 -chunks.jsonl 位于 md-chunks-factual/（旧版 <stem>-chunks/）内时，
 * 产物落到其同级教材文件夹下的 chunks-q-factual/；否则落到输入所在目录下的 chunks-q-factual/。
 */
function defaultQOutDir(inputPath) {
  const dir = path.dirname(path.resolve(String(inputPath)));
  const base = path.basename(dir);
  const bookDir = /^md-chunks-factual$/.test(base) || /^md-clean$/.test(base) || /-chunks$/i.test(base)
    ? path.dirname(dir)
    : dir;
  return path.join(bookDir, "chunks-q-factual");
}

/** 若干目录的最长公共父目录 */
function commonParentDir(dirs) {
  const abs = dirs.map((d) => path.resolve(String(d)));
  if (!abs.length) return process.cwd();
  let base = abs[0].split(path.sep);
  for (const d of abs.slice(1)) {
    const parts = d.split(path.sep);
    let i = 0;
    while (i < base.length && i < parts.length && base[i] === parts[i]) i++;
    base = base.slice(0, i);
    if (!base.length) break;
  }
  return base.join(path.sep) || path.sep;
}

/** 教材间运行签名：各 stem 去掉 -processed 后以 __ 连接并净化 */
function crossRunSignature(stems) {
  const list = (stems || []).map((s) => String(s || "").replace(/-processed$/i, "")).filter(Boolean);
  const joined = list.join("__").replace(/[^A-Za-z0-9._-]+/g, "-");
  return (joined || `q-cross-${Date.now()}`).slice(0, 120);
}

/**
 * 教材间默认输出目录：<公共父目录>/cross book/chunks-q-factual/<教材A__教材B>/
 * @param {string[]} chunksPaths 各教材的 -chunks.jsonl 路径
 */
function defaultCrossQOutDir(chunksPaths) {
  const dirs = (chunksPaths || []).map((p) => path.dirname(path.resolve(String(p))));
  const stems = (chunksPaths || []).map((p) => path.basename(String(p)).replace(/-chunks\.jsonl$/i, ""));
  return path.join(commonParentDir(dirs), "cross book", "chunks-q-factual", crossRunSignature(stems));
}

module.exports = { defaultQOutDir, defaultCrossQOutDir, crossRunSignature, commonParentDir };
