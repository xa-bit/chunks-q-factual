"use strict";

// 总览 MD（chunks-q-factual · individual 版）：<run>-overview1.md, overview2.md…，每部 ≤ MAX_CHUNKS_PER_PART 块。
// 与 md-chunks-factual 的总览同构（编号×整体知识点表 + 完整内容×知识点高亮对照），
// 差异点：每个知识点 💡 笔记之后，就地附加由该知识点生成的 **基础问（individual_basic）** 与 **单个问（individual）**。
// 每部两节：
//   一、本部 Chunks 编号 × 整体知识点（表格，编号锚点跳转）
//   二、本部 Chunks 完整内容 × 单独知识点（就地对照）
// 高亮约定（知识点粒度，非块粒度）：
//   - 每个知识点循环使用 8 色调色板（块内按出现顺序交替）；
//   - 正文只高亮知识点依赖的原文依据（sourceEvidence 命中区间），其余保持原样；
//   - 知识点依据展示完全后，立即以同色文字（💡 引用行）就地插入该段落之后。
// 定位策略：证据引文先精确子串匹配，失败后按空白归一化匹配（含位置回映射），再退步前缀匹配；
// 完全无法定位的知识点收进块末「未能定位」小节。本模块自包含，输入缺失时降级生成。

const fs = require("fs");
const path = require("path");

const nowIso = () => new Date().toISOString();

const MAX_CHUNKS_PER_PART = 15;

/** 8 色交替调色板：bg = 正文依据高亮背景；fg = 同色系深色（知识点文字用） */
const PALETTE = [
  { bg: "#FFF3B0", fg: "#8A6D00", name: "黄" },
  { bg: "#D9F2D9", fg: "#1E6B3A", name: "绿" },
  { bg: "#D9E8FB", fg: "#1D4F91", name: "蓝" },
  { bg: "#F6DCF3", fg: "#8A1F73", name: "紫" },
  { bg: "#FFE3CC", fg: "#A34A00", name: "橙" },
  { bg: "#D6F0F0", fg: "#0E6B6B", name: "青" },
  { bg: "#F0E6D6", fg: "#7A4A1F", name: "棕" },
  { bg: "#E3E3F0", fg: "#3D3D8F", name: "灰蓝" },
];
const colorOf = (i) => PALETTE[((i % PALETTE.length) + PALETTE.length) % PALETTE.length];

function readJsonlRows(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 证据定位：精确 → 空白归一化 → 前缀退步
// ---------------------------------------------------------------------------

/** 压缩空白：norm[i] 的原文字符位置 = map[i]；map 长度 = norm 长度 */
function buildNormMap(text) {
  let norm = "";
  const map = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      if (norm.endsWith(" ")) continue;
      norm += " ";
      map.push(i);
    } else {
      norm += ch;
      map.push(i);
    }
  }
  return { norm, map };
}

/** 在 content 中定位引文 → 原文区间 [start, end)；失败返回 null */
function findQuote(content, normInfo, quote) {
  const q = String(quote || "").replace(/\s+/g, " ").trim();
  if (!q) return null;
  if (content.includes(q)) {
    const at = content.indexOf(q);
    return [at, at + q.length];
  }
  const { norm, map } = normInfo;
  const nq = q;
  let at = norm.indexOf(nq);
  if (at < 0) at = norm.indexOf(nq.slice(0, 120));
  if (at < 0) at = norm.indexOf(nq.slice(0, 60));
  if (at < 0) at = norm.indexOf(nq.slice(0, 30));
  if (at < 0) return null;
  const len = Math.min(nq.length, map.length - at);
  return [map[at], map[at + len - 1] + 1];
}

/** 一个块的全部知识点 → 字符级归属数组 + 每个知识点的插入位置（其最后一条依据的区间末端） */
function locateKnowledge(content, kps) {
  const assign = new Int32Array(content.length).fill(-1);
  const spans = []; // {kp, start, end}
  for (let ki = 0; ki < kps.length; ki++) {
    const kp = kps[ki];
    const seen = new Set();
    for (const ev of Array.isArray(kp.sourceEvidence) ? kp.sourceEvidence : []) {
      const span = findQuote(content, locateKnowledge._norm(content), ev);
      if (!span) continue;
      const key = `${span[0]}:${span[1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      spans.push({ kp: ki, start: span[0], end: span[1] });
    }
  }
  // 优先级：起点早者优先占据字符（重叠区间后到者让位，其插入位置仍按自身最后依据计）
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const charCount = new Array(kps.length).fill(0);
  for (const s of spans) {
    for (let i = s.start; i < s.end && i < assign.length; i++) {
      if (assign[i] === -1) {
        assign[i] = s.kp;
        charCount[s.kp]++;
      }
    }
  }
  const lastEnd = new Array(kps.length).fill(-1);
  const firstStart = new Array(kps.length).fill(Infinity);
  for (const s of spans) {
    if (s.end > lastEnd[s.kp]) lastEnd[s.kp] = s.end;
    if (s.start < firstStart[s.kp]) firstStart[s.kp] = s.start;
  }
  return { assign, lastEnd, firstStart, charCount };
}
// 每块只建一次 norm 映射（缓存在闭包参数上）
locateKnowledge._normCache = null;
locateKnowledge._norm = (content) => {
  if (!locateKnowledge._normCache || locateKnowledge._normCache.content !== content) {
    locateKnowledge._normCache = { content, info: buildNormMap(content) };
  }
  return locateKnowledge._normCache.info;
};

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

const bgSpan = (text, c) => `<span style="background-color:${c.bg}; border-radius:3px; padding:0 3px;">${text}</span>`;
const kpSpan = (text, c) => `<span style="background-color:${c.bg}; color:${c.fg}; border-radius:3px; padding:1px 4px;">${text}</span>`;

/** 按空行切块（保留原文偏移，供证据区间与笔记插入定位） */
function splitBlocks(text) {
  const blocks = [];
  const re = /\n{2,}/g;
  let start = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > start) blocks.push({ start, end: m.index });
    start = re.lastIndex;
  }
  if (start < text.length) blocks.push({ start, end: text.length });
  return blocks.filter((b) => text.slice(b.start, b.end).trim());
}

/** 结构块（表格/标题/引用/代码/HTML）不高亮，避免破坏渲染 */
function isStructural(blockText) {
  const lines = blockText.split("\n").filter((l) => l.trim());
  if (!lines.length) return true;
  const first = lines[0];
  if (/^(#{1,6} |\||>|```|<|!\[)/.test(first.trim())) return true;
  if (lines.every((l) => /^\s*\|/.test(l))) return true;
  return false;
}

/** 列表块：所有非空行都是列表项（逐项高亮，标记符留在 span 外以保持列表渲染） */
function isListBlock(blockText) {
  const lines = blockText.split("\n").filter((l) => l.trim());
  return lines.length > 0 && lines.every((l) => /^\s*([-*+] |\d+\. )/.test(l));
}

/** 公式块：$$ … $$（整块 div 高亮；KaTeX/MathJax 在最终 DOM 上自动渲染，div 不影响定界符识别） */
function isMathBlock(blockText) {
  const lines = blockText.split("\n").filter((l) => l.trim());
  return lines.length > 0 && lines[0].trim().startsWith("$$");
}

/** 区间内占据字符最多的知识点（-1 = 无归属） */
function dominantOwner(assign, start, end) {
  const counts = new Map();
  for (let i = start; i < end && i < assign.length; i++) {
    const o = assign[i];
    if (o >= 0) counts.set(o, (counts.get(o) || 0) + 1);
  }
  let best = -1;
  let bestN = 0;
  for (const [o, n] of counts) {
    if (n > bestN) {
      best = o;
      bestN = n;
    }
  }
  return best;
}

/** 叙述块内按字符归属插入高亮 span（颜色 = colorByKp[归属知识点]，与 💡 笔记同色） */
function renderNarrative(blockText, blockStart, assign, colorByKp) {
  let out = "";
  let cur = -1;
  for (let i = 0; i < blockText.length; i++) {
    const owner = assign[blockStart + i];
    if (owner !== cur) {
      if (cur !== -1) out += "</span>";
      cur = owner;
      if (cur !== -1) out += `<span style="background-color:${colorByKp[cur].bg}; border-radius:3px; padding:0 3px;">`;
    }
    out += blockText[i];
  }
  if (cur !== -1) out += "</span>";
  return out;
}

function kpLabel(kp) {
  const tags = [`〔${kp.knowledgeType || "knowledge"}〕`];
  const d = kp.individualAssessment && kp.individualAssessment.disposition;
  if (d) tags.push(`〔${d}〕`);
  return `**${kp.id}** ${tags.join("")} `;
}

/** 知识点笔记（💡 引用行，同色文字） */
function kpNoteLine(kp, c, suffix) {
  return `> 💡 ${kpSpan(`${kpLabel(kp)}${kp.proposition}${suffix || ""}`, c)}`;
}

/**
 * 知识点的问题行（individual 版扩展）：基础问（individual_basic）与单个问（individual），
 * 以 blockquote 子行紧随 💡 笔记之后。
 * @param {Function|undefined} qFor (kp) => string[] 问题行数组（由 buildOverviewParts 构造）
 */
function kpQuestionLines(kp, qFor) {
  if (typeof qFor !== "function") return [];
  const lines = qFor(kp);
  return lines.length ? ["", ...lines] : [];
}

/** 单块正文渲染：列表逐项套色 / 公式块整块 div / 结构块原样 / 叙述块套色；每块后接就地知识点笔记 */
function renderChunkContent(content, kps, assign, lastEnd, colorByKp, charCount, firstStart, chunkIndex, qFor) {
  const blocks = splitBlocks(content);
  const out = [];
  for (const b of blocks) {
    const text = content.slice(b.start, b.end);
    if (isListBlock(text)) {
      // 列表逐项高亮：标记符（- / * / 1.）留在 span 外，项内正文按字符归属套色
      let off = b.start;
      const rendered = text.split("\n").map((line) => {
        const m = /^(\s*)([-*+] |\d+\. )(.*)$/.exec(line);
        let r;
        if (m) {
          const restStart = off + m[1].length + m[2].length;
          r = m[1] + m[2] + renderNarrative(m[3], restStart, assign, colorByKp);
        } else {
          r = renderNarrative(line, off, assign, colorByKp);
        }
        off += line.length + 1;
        return r;
      });
      out.push(rendered.join("\n"));
    } else if (isMathBlock(text)) {
      // 公式块整块 div 高亮（主导归属色）；无归属保持原样
      const owner = dominantOwner(assign, b.start, b.end);
      out.push(owner >= 0 ? `<div style="background-color:${colorByKp[owner].bg}; border-radius:4px; padding:2px 8px; margin:4px 0;">\n\n${text}\n\n</div>` : text);
    } else if (isStructural(text)) {
      out.push(text);
    } else {
      out.push(renderNarrative(text, b.start, assign, colorByKp));
    }
    // 本块区间内收尾的知识点 → 就地插入笔记（按区间末端排序，稳定美观）
    const due = [];
    for (let ki = 0; ki < kps.length; ki++) {
      if (lastEnd[ki] >= b.start && lastEnd[ki] <= b.end) due.push(ki);
    }
    if (due.length) {
      out.push("");
      // 证据被前序知识点占位（完全相同引文，起点早者胜）→ 笔记标注依据归属，避免读者困惑
      const noteOf = (ki) => {
        let suffix = "";
        if (charCount && charCount[ki] === 0 && Number.isFinite(firstStart[ki])) {
          const owner = assign[firstStart[ki]];
          if (owner >= 0 && owner !== ki && kps[owner]) suffix = `（依据与 ${kps[owner].id} 相同）`;
        }
        return kpNoteLine(kps[ki], colorByKp[ki], suffix);
      };
      out.push(due.sort((a, z) => lastEnd[a] - lastEnd[z]).map((ki) => [noteOf(ki), ...kpQuestionLines(kps[ki], qFor)].join("\n")).join("\n"));
    }
    out.push("");
  }
  // 无原文锚点的知识点 → 块末统一展示（区分：上游未提供证据 / 提供了但与正文不完全匹配）
  const unlocated = [];
  for (let ki = 0; ki < kps.length; ki++) {
    if (lastEnd[ki] < 0) unlocated.push(ki);
  }
  if (unlocated.length) {
    const noEvidence = unlocated.filter((ki) => !Array.isArray(kps[ki].sourceEvidence) || !kps[ki].sourceEvidence.length);
    const unmatched = unlocated.filter((ki) => !noEvidence.includes(ki));
    out.push("");
    if (unmatched.length) {
      out.push(`> ⚠️ 以下 ${unmatched.length} 条提供了来源证据但未能定位到正文（证据与正文不完全匹配）：`);
      out.push("");
      for (const ki of unmatched) out.push([kpNoteLine(kps[ki], colorByKp[ki], "（未能定位原文依据）"), ...kpQuestionLines(kps[ki], qFor)].join("\n"));
    }
    if (noEvidence.length) {
      out.push("");
      out.push(`> 📎 以下 ${noEvidence.length} 条上游未提供来源证据（无从高亮，列于块末）：`);
      out.push("");
      for (const ki of noEvidence) out.push([kpNoteLine(kps[ki], colorByKp[ki]), ...kpQuestionLines(kps[ki], qFor)].join("\n"));
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function chapterLabel(row) {
  const s = row && row.sections;
  if (s && Array.isArray(s.chapterPath) && s.chapterPath.length) return s.chapterPath.join(" > ");
  if (s && typeof s.chapter === "string" && s.chapter) return s.chapter;
  const summary = String((row && row.summary) || "");
  return summary.split(" > ")[0] || "";
}

/** 单块渲染（第二节的 chunk 小节） */
function renderChunkSection({ ch, holistic, krow, hasPoints, chunkIndex, qFor }) {
  const idx = ch.index;
  const id = `chunk-${String(idx).padStart(3, "0")}`;
  const kps = (krow && Array.isArray(krow.knowledge) ? krow.knowledge : []).filter((k) => k && k.proposition);
  const L = [];
  L.push(`<a id="ck-${String(idx).padStart(3, "0")}"></a>`);
  L.push("");
  L.push(`### ${id} · ${chapterLabel(ch) || chapterLabel(holistic) || "（无章节信息）"}`);
  L.push("");
  if (holistic && holistic.holisticKnowledgePoint) {
    L.push(`> **整体知识点**：${holistic.holisticKnowledgePoint}`);
    L.push("");
  }
  const body = String(ch.content || "");
  if (!body.trim()) {
    L.push("_（空块 / 跳过生成）_");
    L.push("");
    return L.join("\n");
  }
  if (!hasPoints || !kps.length) {
    if (hasPoints && krow && krow.extractionStatus === "failed") {
      L.push(`> ⚠️ 本块知识点提取失败：${String(krow.extractionError || "").slice(0, 160)}`);
      L.push("");
    } else if (hasPoints) {
      L.push("> （本块暂无知识点：正文不高亮）");
      L.push("");
    } else {
      L.push("> （单独知识点未生成：正文原样展示，无高亮）");
      L.push("");
    }
    L.push(body);
    L.push("");
    return L.join("\n");
  }
  // 知识点按出现顺序上色（循环 8 色）：先定位，再按首个依据起点排序
  const { assign, lastEnd, firstStart, charCount } = locateKnowledge(body, kps);
  const order = kps.map((_, ki) => ki).sort((a, z) => firstStart[a] - firstStart[z]);
  const colorByKp = new Array(kps.length);
  order.forEach((ki, seq) => (colorByKp[ki] = colorOf(seq)));
  L.push(renderChunkContent(body, kps, assign, lastEnd, colorByKp, charCount, firstStart, ch.index, qFor));
  L.push("");
  return L.join("\n");
}

// ---------------------------------------------------------------------------
// 分部生成：每部 ≤ MAX_CHUNKS_PER_PART 块
// ---------------------------------------------------------------------------

/**
 * 生成总览（多部）。
 * @param {object} p { chunksPath, stem, documentTitle, saveDir, now?, maxChunksPerPart? }
 * @returns {{ parts: [{markdown, file, partIndex, chunksFrom, chunksTo, chunkCount}], total, holistic, points, ok }}
 */
function buildOverviewParts({ chunksPath, stem, documentTitle, saveDir, now = nowIso(), maxChunksPerPart = MAX_CHUNKS_PER_PART, qByKp = null, qRun = "", knowledgePath = "", chunkKnowledgePath = "" }) {
  const chunks = readJsonlRows(chunksPath).filter((r) => r && typeof r.content === "string");
  const byIndex = (rows) => {
    const m = new Map();
    for (const r of rows || []) if (r && Number.isFinite(r.chunkIndex)) m.set(r.chunkIndex, r);
    return m;
  };
  // 知识文件：显式路径优先（chunks-q 场景上游在 md-chunks-factual 目录），否则按 saveDir 统一约定推导
  const ckPathEff = chunkKnowledgePath || path.join(saveDir, `${stem}-chunk-knowledge.jsonl`);
  const kPathEff = knowledgePath || path.join(saveDir, `${stem}-knowledge.jsonl`);
  const holisticRows = byIndex(readJsonlRows(ckPathEff));
  const pointRows = byIndex(readJsonlRows(kPathEff));

  let totalPoints = 0;
  for (const r of pointRows.values()) totalPoints += (r.knowledge || []).length;
  // individual 问题统计与查询器：键 = "<chunkIndex>::<KpId>"
  const qMap = qByKp instanceof Map ? qByKp : null;
  let qBasic = 0;
  let qSingle = 0;
  if (qMap) {
    for (const arr of qMap.values()) {
      for (const q of arr) {
        if (q.type === "individual_basic") qBasic++;
        else qSingle++;
      }
    }
  }
  const qFor = (chunkIdx) => (kp) => {
    if (!qMap) return [];
    const arr = qMap.get(`${chunkIdx}::${kp.id}`) || [];
    const lines = [];
    let b = 0;
    let s = 0;
    for (const q of arr) {
      const text = String(q.question || "").replace(/\s*\n\s*/g, " ").trim();
      if (!text) continue;
      if (q.type === "individual_basic") lines.push(`>   - 📗 基础问${++b > 1 ? ` ${b}` : ""}：${text}`);
      else lines.push(`>   - 📕 单个问${++s > 1 ? ` ${s}` : ""}：${text}`);
    }
    return lines;
  };
  const hasHolistic = holisticRows.size > 0;
  const hasPoints = pointRows.size > 0;
  const partSize = Math.max(1, Number(maxChunksPerPart) || MAX_CHUNKS_PER_PART);
  const nParts = Math.max(1, Math.ceil(chunks.length / partSize));
  const srcBase = path.basename(chunksPath);

  const parts = [];
  for (let p = 0; p < nParts; p++) {
    const slice = chunks.slice(p * partSize, (p + 1) * partSize);
    if (!slice.length) continue;
    const from = slice[0].index;
    const to = slice[slice.length - 1].index;
    const L = [];

    // ---- 头部 ----
    L.push(`# ${documentTitle || stem} · 分块 × 知识点 总览${nParts > 1 ? `（第 ${p + 1}/${nParts} 部）` : ""}`);
    L.push("");
    L.push(`> 生成时间：${now}  `);
    L.push(`> 来源：\`${srcBase}\`（共 ${chunks.length} 块）` + (hasHolistic ? ` · \`<stem>-chunk-knowledge.jsonl\`（整体知识点 ${holisticRows.size} 块）` : " · 整体知识点未生成") + (hasPoints ? ` · \`<stem>-knowledge.jsonl\`（单独知识点 ${totalPoints} 条）` : " · 单独知识点未生成"));
    L.push(`> 本部覆盖 chunks ${from}–${to}${nParts > 1 ? `（每部 ≤ ${partSize} 块，防预览卡顿）` : ""}`);
    if (qMap) L.push(`> individual 问题：单个问 ${qSingle} 条 + 基础问 ${qBasic} 条${qRun ? `（run: \`${qRun}\`）` : ""}，随各知识点 💡 笔记就地展示`);
    if (nParts > 1) {
      const nav = [];
      for (let q = 0; q < nParts; q++) nav.push(q === p ? `**第 ${q + 1} 部**` : `第 ${q + 1} 部（${stem}-overview${q + 1}.md）`);
      L.push(`> 其他各部：${nav.join(" · ")}`);
    }
    L.push("");

    // ---- 一、编号 × 整体知识点 ----
    L.push("## 一、本部 Chunks 编号与整体知识点");
    L.push("");
    L.push("| # | chunkId | 章节 | 类型 | 关键概念 | 整体知识点 |");
    L.push("|---|---------|------|------|----------|------------|");
    for (const ch of slice) {
      const idx = ch.index;
      const h = holisticRows.get(idx);
      const kind = h && h.chunkKind ? `\`${h.chunkKind}\`` : "—";
      const concepts = h && Array.isArray(h.keyConcepts) && h.keyConcepts.length ? h.keyConcepts.map((x) => `\`${x}\``).join(" · ") : "—";
      const point = h && h.holisticKnowledgePoint ? h.holisticKnowledgePoint.replace(/\|/g, "\\|") : "（未生成）";
      const chap = (chapterLabel(ch) || chapterLabel(h) || "—").replace(/\|/g, "\\|");
      L.push(`| [${idx}](#ck-${String(idx).padStart(3, "0")}) | chunk-${String(idx).padStart(3, "0")} | ${chap} | ${kind} | ${concepts} | ${point} |`);
    }
    L.push("");
    L.push("> 点击编号可跳转到本部「二、完整内容」中对应块；整体知识点为该块一段式概括，服务跨块配对预判。");
    L.push("");

    // ---- 二、完整内容 × 单独知识点 ----
    L.push("## 二、本部 Chunks 完整内容 × 单独知识点");
    L.push("");
    if (!hasPoints) {
      L.push("> ⚠️ 单独知识点清单尚未生成，本节原样展示块内容（无高亮）。");
      L.push("");
    } else {
      L.push("> 🎨 **配色说明**：正文**高亮段 = 该知识点的原文依据**（未依据部分保持原样）；每个知识点一种颜色，块内按出现顺序循环 8 色（" + PALETTE.map((c) => `${c.name}`).join(" · ") + "）；知识点依据展示完全后，立即以 💡 同色引用行**就地**插在依据段落之后。");
      L.push("");
    }
    for (const ch of slice) {
      L.push(renderChunkSection({ ch, holistic: holisticRows.get(ch.index), krow: pointRows.get(ch.index), hasPoints, chunkIndex: ch.index, qFor: qFor(ch.index) }));
      L.push("---");
      L.push("");
    }
    while (L.length && (L[L.length - 1] === "" || L[L.length - 1] === "---")) L.pop();
    L.push("");
    parts.push({ markdown: L.join("\n"), file: `${stem}-overview${p + 1}.md`, partIndex: p + 1, chunksFrom: from, chunksTo: to, chunkCount: slice.length });
  }
  return { parts, total: chunks.length, holistic: holisticRows.size, points: totalPoints, ok: hasHolistic || hasPoints };
}

/** 生成并写出全部总览分部；清理旧 overview*.md（含旧版单文件）。返回 null 表示 chunks 文件不可用 */
function writeOverviewMd({ chunksPath, stem, documentTitle, saveDir, log = () => {}, qByKp = null, qRun = "", knowledgePath = "", chunkKnowledgePath = "" }) {
  if (!fs.existsSync(chunksPath)) return null;
  const probe = readJsonlRows(chunksPath).filter((r) => r && typeof r.content === "string");
  if (!probe.length) return null;
  const stemEff = stem || path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
  const { parts, total, holistic, points } = buildOverviewParts({ chunksPath, stem: stemEff, documentTitle, saveDir, qByKp, qRun, knowledgePath, chunkKnowledgePath });
  fs.mkdirSync(saveDir, { recursive: true });
  // 清理旧总览（overview*.md，含旧版无编号单文件）
  const staleRe = new RegExp(`^${stemEff.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-overview\\d*\\.md$`);
  for (const f of fs.readdirSync(saveDir)) {
    if (staleRe.test(f)) {
      try {
        fs.rmSync(path.join(saveDir, f));
      } catch { /* 清理失败不阻塞 */ }
    }
  }
  for (const part of parts) {
    fs.writeFileSync(path.join(saveDir, part.file), part.markdown, "utf8");
  }
  log(`总览已写出：${parts.length} 部（${parts.map((p) => `overview${p.partIndex}: chunks ${p.chunksFrom}–${p.chunksTo}`).join("；")}）· 共 ${total} 块 · 整体知识点 ${holistic} · 单独知识点 ${points} 条`);
  return { outPaths: parts.map((p) => path.join(saveDir, p.file)), parts: parts.length, chunks: total, holistic, points };
}

module.exports = { buildOverviewParts, writeOverviewMd, PALETTE, MAX_CHUNKS_PER_PART, locateKnowledge, splitBlocks };
