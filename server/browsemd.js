"use strict";

/**
 * 浏览导出 md（镜像 Web 浏览区「合并预览」的两种视角）：
 * - Part 1 · chunk 内问题（单 chunk 视角）：先列 chunk（标题 + 可折叠原文），
 *   其下列出该 chunk 的问题与对应知识点命题；
 * - Part 2 · 跨 chunk 问题（多 chunks 视角）：先列问题，再列知识点，再列来源 chunks。
 *
 * LaTeX：chunk 原文与命题按原文输出（不包代码围栏、不做转义），预览时 $...$/$$...$$ 公式
 * 可由渲染器（KaTeX / MathJax）正确编译。
 */

const path = require("path");
const { loadQuestionsFile } = require("./review");
const { loadKnowledgeIndex } = require("./kp-index");

const TYPE_TITLES = {
  individual: "Individual",
  within_document_group: "Within-document group",
  cross_document_group: "Cross-document group",
};

/** 问题覆盖的 chunk 键集合（<doc>::<chunk>），无 knowledgeTargets 时回退 sourceContexts。 */
function chunkKeysOf(q) {
  const keys = new Set((q.knowledgeTargets || []).map((t) => String(t).split("::").slice(0, 2).join("::")));
  if (!keys.size) for (const sc of q.sourceContexts || []) keys.add(`${sc.documentId}::${sc.chunkId}`);
  return keys;
}

/** 知识点序号（nodeId 末段 K 数字），用于 chunk 内排序。 */
function kpNumber(q) {
  const t = (q.knowledgeTargets || [])[0] || "";
  const m = String(t).match(/::K?(\d+)$/);
  return m ? Number(m[1]) : 9999;
}

function normKnowledgeMap(knowledgeMap) {
  const out = new Map();
  if (!knowledgeMap) return out;
  if (knowledgeMap instanceof Map) {
    for (const [k, v] of knowledgeMap) out.set(k, v);
    return out;
  }
  if (Array.isArray(knowledgeMap)) {
    for (const kp of knowledgeMap) if (kp && kp.id) out.set(kp.id, kp);
    return out;
  }
  for (const [k, v] of Object.entries(knowledgeMap)) out.set(k, v);
  return out;
}

/** 归一化知识点来源：显式传入的 map > 按 outDir 祖先链自动发现的上游 knowledge 文件。 */
function resolveKnowledgeMap(outDir, knowledgeMap) {
  const explicit = normKnowledgeMap(knowledgeMap);
  if (explicit.size) return explicit;
  const ki = loadKnowledgeIndex([outDir]);
  return ki.index instanceof Map ? ki.index : normKnowledgeMap(ki.index || {});
}

function markOf(q) {
  const parts = [];
  if (q.excluded) parts.push("❌ excluded");
  if (q.manualReview === "accepted") parts.push("✅ accepted");
  else if (q.manualReview === "rejected") parts.push("🚫 rejected (manual)");
  else if (q.manualReview === "edited") parts.push("✏️ edited");
  return parts.length ? " " + parts.join(" ") : "";
}

function kpLine(nodeId, kmap) {
  const kp = kmap.get(nodeId);
  if (!kp) return `- \`${nodeId}\` (proposition not found)`;
  const type = kp.knowledgeType ? `[${kp.knowledgeType}] ` : "";
  const chunkRef = kp.documentId && kp.chunkId ? ` · ${kp.documentId} / ${kp.chunkId}` : "";
  return `- ${type}\`${nodeId}\`${chunkRef} — ${kp.proposition || ""}`;
}

/** chunk 键 → 展示元数据（标题/章节/原文），取自任一覆盖该 chunk 的问题的 sourceContexts。 */
function chunkInfoOf(key, questions) {
  for (const q of questions) {
    const sc = (q.sourceContexts || []).find((s) => `${s.documentId}::${s.chunkId}` === key);
    if (sc) return sc;
  }
  const any = (questions[0] && questions[0].sourceContexts) || [];
  return any[0] || {};
}

function chunkContentBlock(info, indent = "") {
  const lines = [];
  if (!info || !info.content) return lines;
  lines.push(indent + "<details>");
  lines.push(indent + "<summary>Chunk source</summary>");
  lines.push("");
  lines.push(info.content);
  lines.push("");
  lines.push(indent + "</details>");
  return lines;
}

/**
 * 生成浏览导出 markdown。
 * @param {Object} p
 * @param {string} p.run
 * @param {Array}  p.rows 全部问题（含 excluded；与 review.md 一致）
 * @param {string} [p.outDir] 用于自动发现知识点文件
 * @param {Map|Array|Object} [p.knowledgeMap] nodeId → {proposition, knowledgeType, ...}
 */
function browseMarkdown({ run, rows, outDir = "", knowledgeMap = null }) {
  const list = rows || [];
  const kmap = resolveKnowledgeMap(outDir, knowledgeMap);
  const kept = list.filter((q) => !q.excluded).length;

  // 分组：单 chunk / 跨 chunk
  const singleGroups = new Map(); // key -> questions[]
  const multi = [];
  for (const q of list) {
    const keys = chunkKeysOf(q);
    if (keys.size <= 1) {
      const key = keys.size ? [...keys][0] : "—::—";
      if (!singleGroups.has(key)) singleGroups.set(key, []);
      singleGroups.get(key).push(q);
    } else {
      multi.push(q);
    }
  }
  const singleTotal = [...singleGroups.values()].reduce((n, a) => n + a.length, 0);
  const sortedGroups = [...singleGroups.entries()].sort((a, b) => {
    const [da, ca] = a[0].split("::");
    const [db, cb] = b[0].split("::");
    return String(da).localeCompare(String(db)) || String(ca).localeCompare(String(cb), undefined, { numeric: true });
  });

  const L = [];
  L.push(`# chunks-q-factual Browse Export: ${run}`);
  L.push("");
  L.push(`- ${list.length} questions (${kept} kept, ${list.length - kept} excluded)`);
  L.push(`- Part 1 groups the ${singleTotal} chunk-internal question(s) by chunk (chunk → questions → knowledge points).`);
  L.push(`- Part 2 lists the ${multi.length} cross-chunk question(s) (question → knowledge points → source chunks).`);
  L.push("- Chunk sources and knowledge propositions are reproduced verbatim so that LaTeX ($...$ / $$...$$) renders in preview.");
  L.push("");

  // ---- Part 1：chunk 内问题 ----
  L.push("---");
  L.push("");
  L.push(`## Part 1 · Chunk-internal questions (single-chunk view) — ${singleTotal} question(s) in ${sortedGroups.length} chunk(s)`);
  L.push("");
  if (!sortedGroups.length) {
    L.push("*(no chunk-internal questions)*");
    L.push("");
  }
  for (const [key, qs] of sortedGroups) {
    qs.sort((a, b) => kpNumber(a) - kpNumber(b) || String(a.id).localeCompare(String(b.id)));
    const info = chunkInfoOf(key, qs);
    const doc = key.split("::")[0];
    const chunkId = key.split("::")[1];
    const title = info.documentTitle || info.documentId || doc;
    const chap = (info.chapterPath || []).join(" > ");
    L.push(`### 📄 ${title} · ${chunkId || "(chunk unknown)"}${chap ? ` · ${chap}` : ""}`);
    L.push("");
    L.push(`<span class="hint">${qs.length} question(s) · documentId: ${doc}</span>`);
    L.push("");
    L.push(...chunkContentBlock(info));
    if (info.content) L.push("");
    qs.forEach((q, i) => {
      L.push(`${i + 1}. **${q.question}**${markOf(q)}`);
      const targets = q.knowledgeTargets || [];
      if (targets.length) {
        for (const t of targets) L.push(`   ${kpLine(t, kmap)}`);
      } else {
        L.push(`   - *(no knowledge targets)*`);
      }
    });
    L.push("");
  }

  // ---- Part 2：跨 chunk 问题 ----
  L.push("---");
  L.push("");
  L.push(`## Part 2 · Cross-chunk questions (multi-chunk view) — ${multi.length} question(s)`);
  L.push("");
  if (!multi.length) {
    L.push("*(no cross-chunk questions)*");
    L.push("");
  }
  multi.forEach((q, i) => {
    L.push(`### Q${i + 1}. ${q.question}${markOf(q)}`);
    L.push("");
    const meta = [];
    meta.push(`type: ${TYPE_TITLES[q.generationType] || q.generationType || "—"}`);
    if (q.groupId) meta.push(`group: ${q.groupId}${q.groupTitle ? ` (${q.groupTitle})` : ""}`);
    meta.push(`documents: ${(q.documentIds || []).join(", ") || "—"}`);
    L.push(`- ${meta.join(" · ")}`);
    L.push("");
    const targets = q.knowledgeTargets || [];
    if (targets.length) {
      L.push(`**Knowledge points (${targets.length}):**`);
      L.push("");
      for (const t of targets) L.push(kpLine(t, kmap));
      L.push("");
    }
    const scs = q.sourceContexts || [];
    if (scs.length) {
      L.push(`**Source chunks (${scs.length}):**`);
      L.push("");
      for (const sc of scs) {
        const chap = (sc.chapterPath || []).join(" > ");
        L.push(`#### ${sc.chunkId} · ${sc.documentTitle || sc.documentId}${chap ? ` · ${chap}` : ""}`);
        L.push("");
        L.push(...chunkContentBlock(sc));
        L.push("");
      }
    }
    L.push("---");
    L.push("");
  });

  return L.join("\n") + "\n";
}

function writeBrowseFile(paths, args) {
  const file = (paths && paths.browse) || path.join(path.dirname(paths.qAll), args.run + "-q-browse.md");
  const md = browseMarkdown({ run: args.run, rows: args.rows, outDir: args.outDir || path.dirname(file), knowledgeMap: args.knowledgeMap || null });
  require("fs").writeFileSync(file, md, "utf8");
  return file;
}

module.exports = { browseMarkdown, writeBrowseFile, chunkKeysOf, kpNumber };
