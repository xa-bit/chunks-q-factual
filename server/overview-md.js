"use strict";

// 总览 MD（chunks-q-factual · individual 版）：<run>-overview1.md, overview2.md…，每部 ≤ MAX_CHUNKS_PER_PART 块。
// 与 md-chunks-factual 的总览同构（编号×整体知识点表 + 完整内容×知识点高亮对照），
// 差异点：每个知识点 💡 笔记之后，就地附加由该知识点生成的 **基础问（individual_basic）** 与 **单个问（individual）**。
// 每部两节：
//   一、本部 Chunks 编号 × 整体知识点（表格，编号锚点跳转）
//   二、本部 Chunks 完整内容 × 单独知识点（就地对照）
// 高亮约定（知识点粒度，非块粒度）：
//   - 每个知识点循环使用 8 色调色板（块内按出现顺序交替）；
//   - 知识点原文依据（sourceEvidence 唯一验证命中区间）→ 彩色细边框；
//   - 问题原文依据（问题记录 evidenceQuotes 唯一验证命中区间，可多段不连续）→ 同色 inset 阴影；
//   - 两种依据可重叠（同句支撑知识点与问题 → 边框+阴影叠加），单次分段渲染、掩码内起点早者优先；
//   - 问题文本与 💡 笔记用知识点同色；依据无法唯一验证（歧义多次出现/仅前缀命中）一律不高亮；
//   - 知识点依据展示完全后，立即以同色 💡 引用行就地插入该段落之后。
// 定位策略：证据引文先精确子串匹配，失败后按空白归一化匹配（含位置回映射），二者均要求唯一出现；
// 仅前缀命中只记录、不高亮（修复旧实现按整句长度扩区间的隐患）；
// 完全无法定位的知识点收进块末「未能定位」小节。本模块自包含，输入缺失时降级生成。

const fs = require("fs");
const path = require("path");

const nowIso = () => new Date().toISOString();

const MAX_CHUNKS_PER_PART = 15;

/** 8 色交替调色板：bg = 正文依据高亮背景；fg = 同色系深色（知识点文字用） */
const PALETTE = [
  { bg: "#FFF3B0", fg: "#8A6D00", name: "yellow" },
  { bg: "#D9F2D9", fg: "#1E6B3A", name: "green" },
  { bg: "#D9E8FB", fg: "#1D4F91", name: "blue" },
  { bg: "#F6DCF3", fg: "#8A1F73", name: "purple" },
  { bg: "#FFE3CC", fg: "#A34A00", name: "orange" },
  { bg: "#D6F0F0", fg: "#0E6B6B", name: "teal" },
  { bg: "#F0E6D6", fg: "#7A4A1F", name: "brown" },
  { bg: "#E3E3F0", fg: "#3D3D8F", name: "slate" },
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
// 证据定位：精确 → 空白归一化 →（前缀只报告、绝不高亮）
// 保守契约：
//   - exact / norm 且全文中只出现一次 → verified，返回真实命中的区间；
//   - 同一引文出现多次（歧义，无 offsets 可消歧）→ verified=false，不高亮；
//   - 仅较短前缀命中 → verified=false + partial，绝不把区间扩展到整句长度、绝不高亮；
//   - 完全找不到 → null。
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

/**
 * 在 content 中定位引文。
 * @returns {{start:number,end:number,method:string,occurrences:number,verified:boolean,partial?:boolean}|null}
 *   verified=true 时 start/end 为原文区间 [start, end)；verified=false 时 start=end=-1（调用方不得高亮）；完全找不到返回 null。
 */
function findQuote(content, normInfo, quote) {
  const q = String(quote || "").replace(/\s+/g, " ").trim();
  if (!q) return null;
  // 1. 精确子串（唯一出现才采信）
  {
    let n = 0;
    let first = -1;
    for (let i = content.indexOf(q); i >= 0; i = content.indexOf(q, i + 1)) { n++; if (first < 0) first = i; }
    if (n === 1) return { start: first, end: first + q.length, method: "exact", occurrences: 1, verified: true };
    if (n > 1) return { start: -1, end: -1, method: "ambiguous", occurrences: n, verified: false };
  }
  const { norm, map } = normInfo;
  const countInNorm = (needle) => {
    let n = 0;
    let first = -1;
    for (let i = norm.indexOf(needle); i >= 0; i = norm.indexOf(needle, i + 1)) { n++; if (first < 0) first = i; }
    return { n, first };
  };
  // 2. 空白归一化全句匹配（唯一出现才采信）
  {
    const { n, first } = countInNorm(q);
    if (n === 1) return { start: map[first], end: map[first + q.length - 1] + 1, method: "norm", occurrences: 1, verified: true };
    if (n > 1) return { start: -1, end: -1, method: "ambiguous", occurrences: n, verified: false };
  }
  // 3. 前缀退步：只标记「部分命中」，区间不扩展、不高亮（修复旧实现按整句长度扩区间的大面积误高亮隐患）
  for (const p of [120, 60, 30]) {
    const { n } = countInNorm(q.slice(0, p));
    if (n >= 1) return { start: -1, end: -1, method: `prefix${p}`, occurrences: n, verified: false, partial: true };
  }
  return null;
}

/** 一个块的全部知识点 → 字符级归属数组 + 每个知识点的插入位置（其最后一条依据的区间末端） */
function locateKnowledge(content, kps) {
  const assign = new Int32Array(content.length).fill(-1);
  const spans = []; // {kp, start, end}
  const unverified = []; // 定位失败/歧义/部分命中的证据（诊断用）
  for (let ki = 0; ki < kps.length; ki++) {
    const kp = kps[ki];
    const seen = new Set();
    for (const ev of Array.isArray(kp.sourceEvidence) ? kp.sourceEvidence : []) {
      const r = findQuote(content, locateKnowledge._norm(content), ev);
      if (!r) continue;
      if (!r.verified) { unverified.push({ kp: ki, method: r.method, occurrences: r.occurrences }); continue; }
      const key = `${r.start}:${r.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      spans.push({ kp: ki, start: r.start, end: r.end });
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
  return { assign, lastEnd, firstStart, charCount, spans, unverified };
}

/**
 * 问题级原文证据定位（独立掩码，与知识点掩码可重叠）：
 * questionsByKp[ki] = [{ evidenceQuotes: [...] }]。返回 { assign, located }，
 * located[ki][qi]：true=有已验证区间；false=提供了引文但无法定位；null=未提供引文。
 * 掩码内确定性归属：起点早者优先（与知识点掩码同规则）。
 */
function locateQuestionEvidence(content, questionsByKp) {
  const assign = new Int32Array(content.length).fill(-1);
  const spans = [];
  const located = questionsByKp.map((qs) => qs.map((q) => (Array.isArray(q.evidenceQuotes) && q.evidenceQuotes.length ? false : null)));
  questionsByKp.forEach((qs, ki) => {
    qs.forEach((q, qi) => {
      const quotes = Array.isArray(q.evidenceQuotes) ? q.evidenceQuotes : [];
      const seen = new Set();
      for (const raw of quotes) {
        const quote = typeof raw === "string" ? raw : (raw && raw.quote) || "";
        const r = findQuote(content, locateKnowledge._norm(content), quote);
        if (!r || !r.verified) continue;
        const key = `${r.start}:${r.end}`;
        if (seen.has(key)) continue;
        seen.add(key);
        spans.push({ kp: ki, start: r.start, end: r.end });
        located[ki][qi] = true;
      }
    });
  });
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  for (const s of spans) {
    for (let i = s.start; i < s.end && i < assign.length; i++) {
      if (assign[i] === -1) assign[i] = s.kp;
    }
  }
  return { assign, located };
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

// ---------------------------------------------------------------------------
// 两类证据的样式（同色四要素：K 依据边框 / 💡 笔记 / 问题文本 / 问题依据阴影）
// ---------------------------------------------------------------------------

/** 知识点原文依据：细边框（无大面积填充） */
const K_BORDER_STYLE = (c) => `border:1.5px solid ${c.fg}; border-radius:3px; padding:0 2px;`;
/** 问题原文依据：同色 inset 阴影（底部半高淡影，区别于 K 的边框） */
const Q_SHADOW_STYLE = (c) => `box-shadow: inset 0 -0.6em 0 ${c.bg}; border-radius:2px;`;

/**
 * 单次分段渲染：按（K 归属, Q 归属）状态切分段落，一段一个 span。
 * K 依据=边框，Q 依据=同色阴影，重叠=边框+阴影叠加；无归属保持原样。
 * 不做嵌套 span、不做全局串替换；标签在每块内严格平衡。
 */
function renderSegmented(blockText, blockStart, kAssign, qAssign, colorByKp) {
  let out = "";
  let curK = -1;
  let curQ = -1;
  for (let i = 0; i < blockText.length; i++) {
    const k = kAssign ? kAssign[blockStart + i] : -1;
    const q = qAssign ? qAssign[blockStart + i] : -1;
    if (k !== curK || q !== curQ) {
      if (curK !== -1 || curQ !== -1) out += "</span>";
      curK = k;
      curQ = q;
      if (curK !== -1 || curQ !== -1) {
        const kc = curK !== -1 ? colorByKp[curK] : null;
        const qc = curQ !== -1 ? colorByKp[curQ] : null;
        const style = [kc ? K_BORDER_STYLE(kc) : "", qc ? Q_SHADOW_STYLE(qc) : ""].filter(Boolean).join(" ");
        out += `<span style="${style}">`;
      }
    }
    out += blockText[i];
  }
  if (curK !== -1 || curQ !== -1) out += "</span>";
  return out;
}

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

/** 知识点的问题行（individual 版扩展）：基础问（individual_basic）与单个问（individual），
 * 以 blockquote 子行紧随 💡 笔记之后。问题文本用知识点同色（fg）；
 * locatedFlags[qi]===true 表示该问原文依据已在正文定位（同色阴影），否则追加「依据未定位」小注。
 * @param {Function|undefined} qFor (kp) => [{type, question, evidenceQuotes?}]（由 buildOverviewParts 构造）
 */
function kpQuestionLines(kp, qFor, c, locatedFlags) {
  if (typeof qFor !== "function") return [];
  const entries = qFor(kp);
  if (!entries || !entries.length) return [];
  const lines = [];
  let b = 0;
  let s = 0;
  entries.forEach((q, qi) => {
    const text = String((q && q.question) || "").replace(/\s*\n\s*/g, " ").trim();
    if (!text) return;
    const colored = `<span style="color:${c.fg};">${text}</span>`;
    const miss = locatedFlags && locatedFlags[qi] !== true ? ` <span style="color:#999999; font-size:0.85em;">(source evidence not located)</span>` : "";
    if (q.type === "individual_basic") lines.push(`>   - 📗 Basic question${++b > 1 ? ` ${b}` : ""}: ${colored}${miss}`);
    else lines.push(`>   - 📕 Individual question${++s > 1 ? ` ${s}` : ""}: ${colored}${miss}`);
  });
  return lines.length ? ["", ...lines] : [];
}

function kpLabel(kp) {
  const tags = [`[${kp.knowledgeType || "knowledge"}]`];
  const d = kp.individualAssessment && kp.individualAssessment.disposition;
  if (d) tags.push(`[${d}]`);
  return `**${kp.id}** ${tags.join("")} `;
}

/** 知识点笔记（💡 引用行，同色文字） */
function kpNoteLine(kp, c, suffix) {
  return `> 💡 ${kpSpan(`${kpLabel(kp)}${kp.proposition}${suffix || ""}`, c)}`;
}

/** 单块正文渲染：列表逐项套色 / 公式块整块 div / 结构块原样 / 叙述块分段渲染；每块后接就地知识点笔记 */
function renderChunkContent(content, kps, kAssign, qAssign, lastEnd, colorByKp, charCount, firstStart, chunkIndex, qFor, qLocated) {
  const blocks = splitBlocks(content);
  const out = [];
  for (const b of blocks) {
    const text = content.slice(b.start, b.end);
    if (isListBlock(text)) {
      // 列表逐项渲染：标记符（- / * / 1.）留在 span 外，项内正文按双掩码分段渲染
      let off = b.start;
      const rendered = text.split("\n").map((line) => {
        const m = /^(\s*)([-*+] |\d+\. )(.*)$/.exec(line);
        let r;
        if (m) {
          const restStart = off + m[1].length + m[2].length;
          r = m[1] + m[2] + renderSegmented(m[3], restStart, kAssign, qAssign, colorByKp);
        } else {
          r = renderSegmented(line, off, kAssign, qAssign, colorByKp);
        }
        off += line.length + 1;
        return r;
      });
      out.push(rendered.join("\n"));
    } else if (isMathBlock(text)) {
      // 公式块整块 div：K 主导→边框，Q 主导→同色阴影，两者皆有→叠加；无归属保持原样
      const kOwner = dominantOwner(kAssign, b.start, b.end);
      const qOwner = qAssign ? dominantOwner(qAssign, b.start, b.end) : -1;
      const style = [kOwner >= 0 ? K_BORDER_STYLE(colorByKp[kOwner]) : "", qOwner >= 0 ? Q_SHADOW_STYLE(colorByKp[qOwner]) : ""].filter(Boolean).join(" ");
      out.push(style ? `<div style="${style} padding:2px 8px; margin:4px 0;">\n\n${text}\n\n</div>` : text);
    } else if (isStructural(text)) {
      out.push(text);
    } else {
      out.push(renderSegmented(text, b.start, kAssign, qAssign, colorByKp));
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
          const owner = kAssign[firstStart[ki]];
          if (owner >= 0 && owner !== ki && kps[owner]) suffix = ` (evidence shared with ${kps[owner].id})`;
        }
        return kpNoteLine(kps[ki], colorByKp[ki], suffix);
      };
      out.push(due.sort((a, z) => lastEnd[a] - lastEnd[z]).map((ki) => [noteOf(ki), ...kpQuestionLines(kps[ki], qFor, colorByKp[ki], qLocated && qLocated[ki])].join("\n")).join("\n"));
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
      out.push(`> ⚠️ ${unmatched.length} knowledge point(s) provide source evidence that could not be uniquely verified in the chunk text (ambiguous repeated matches or prefix-only hits; not highlighted per contract):`);
      out.push("");
      for (const ki of unmatched) out.push([kpNoteLine(kps[ki], colorByKp[ki], " (source evidence not located)"), ...kpQuestionLines(kps[ki], qFor, colorByKp[ki], qLocated && qLocated[ki])].join("\n"));
    }
    if (noEvidence.length) {
      out.push("");
      out.push(`> 📎 ${noEvidence.length} knowledge point(s) have no upstream source evidence (cannot be highlighted; listed at the end of the chunk):`);
      out.push("");
      for (const ki of noEvidence) out.push([kpNoteLine(kps[ki], colorByKp[ki]), ...kpQuestionLines(kps[ki], qFor, colorByKp[ki], qLocated && qLocated[ki])].join("\n"));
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
  L.push(`### ${id} · ${chapterLabel(ch) || chapterLabel(holistic) || "(no section information)"}`);
  L.push("");
  if (holistic && holistic.holisticKnowledgePoint) {
    L.push(`> **Holistic knowledge point**: ${holistic.holisticKnowledgePoint}`);
    L.push("");
  }
  const body = String(ch.content || "");
  if (!body.trim()) {
    L.push("_(empty chunk / generation skipped)_");
    L.push("");
    return L.join("\n");
  }
  if (!hasPoints || !kps.length) {
    if (hasPoints && krow && krow.extractionStatus === "failed") {
      L.push(`> ⚠️ Knowledge extraction failed for this chunk: ${String(krow.extractionError || "").slice(0, 160)}`);
      L.push("");
    } else if (hasPoints) {
      L.push("> (No knowledge points for this chunk: text is not highlighted)");
      L.push("");
    } else {
      L.push("> (Individual knowledge points not generated: chunk text shown as-is, without highlighting)");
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
  // 问题级原文证据：独立掩码（与知识点掩码可重叠，单次分段渲染叠加两种样式）
  const questionsByKp = typeof qFor === "function" ? kps.map((kp) => qFor(kp) || []) : kps.map(() => []);
  const { assign: qAssign, located: qLocated } = locateQuestionEvidence(body, questionsByKp);
  L.push(renderChunkContent(body, kps, assign, qAssign, lastEnd, colorByKp, charCount, firstStart, ch.index, qFor, qLocated));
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
    return qMap.get(`${chunkIdx}::${kp.id}`) || [];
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
    L.push(`# ${documentTitle || stem} · Chunks × Knowledge Points Overview${nParts > 1 ? ` (Part ${p + 1}/${nParts})` : ""}`);
    L.push("");
    L.push(`> Generated: ${now}  `);
    L.push(`> Source: \`${srcBase}\` (${chunks.length} chunks)` + (hasHolistic ? ` · \`<stem>-chunk-knowledge.jsonl\` (holistic knowledge for ${holisticRows.size} chunks)` : " · holistic knowledge not generated") + (hasPoints ? ` · \`<stem>-knowledge.jsonl\` (${totalPoints} individual knowledge points)` : " · individual knowledge points not generated"));
    L.push(`> This part covers chunks ${from}–${to}${nParts > 1 ? ` (≤ ${partSize} chunks per part to keep the preview responsive)` : ""}`);
    if (qMap) L.push(`> Individual questions: ${qSingle} individual + ${qBasic} basic${qRun ? ` (run: \`${qRun}\`)` : ""}, shown inline after each knowledge point's 💡 note`);
    if (nParts > 1) {
      const nav = [];
      for (let q = 0; q < nParts; q++) nav.push(q === p ? `**Part ${q + 1}**` : `Part ${q + 1} (${stem}-overview${q + 1}.md)`);
      L.push(`> Other parts: ${nav.join(" · ")}`);
    }
    L.push("");

    // ---- 一、编号 × 整体知识点 ----
    L.push("## 1. Chunk index and holistic knowledge points in this part");
    L.push("");
    L.push("| # | chunkId | Section | Type | Key concepts | Holistic knowledge point |");
    L.push("|---|---------|------|------|----------|------------|");
    for (const ch of slice) {
      const idx = ch.index;
      const h = holisticRows.get(idx);
      const kind = h && h.chunkKind ? `\`${h.chunkKind}\`` : "—";
      const concepts = h && Array.isArray(h.keyConcepts) && h.keyConcepts.length ? h.keyConcepts.map((x) => `\`${x}\``).join(" · ") : "—";
      const point = h && h.holisticKnowledgePoint ? h.holisticKnowledgePoint.replace(/\|/g, "\\|") : "(not generated)";
      const chap = (chapterLabel(ch) || chapterLabel(h) || "—").replace(/\|/g, "\\|");
      L.push(`| [${idx}](#ck-${String(idx).padStart(3, "0")}) | chunk-${String(idx).padStart(3, "0")} | ${chap} | ${kind} | ${concepts} | ${point} |`);
    }
    L.push("");
    L.push("> Click an index to jump to that chunk in section 2 below. The holistic knowledge point is a one-paragraph summary of the chunk, used to anticipate cross-chunk pairing.");
    L.push("");

    // ---- 二、完整内容 × 单独知识点 ----
    L.push("## 2. Full chunk content and individual knowledge points in this part");
    L.push("");
    if (!hasPoints) {
      L.push("> ⚠️ The individual knowledge-point list has not been generated yet; chunk content is shown as-is without highlighting.");
      L.push("");
    } else {
      L.push("> 🎨 **Legend**: a **colored thin border in the text marks the source evidence for a knowledge point**; a **same-color bottom shadow marks the source evidence for questions generated from that knowledge point** (evidence for one question may span several non-contiguous passages; border and shadow together mean the sentence supports both the knowledge point and a question). The four same-color elements (evidence border, 💡 note, question text, question-evidence shadow) belong to the same knowledge point; colors cycle through 8 shades within each chunk in order of appearance (" + PALETTE.map((c) => `${c.name}`).join(" · ") + "). A \"(source evidence not located)\" note after a question means no verified source quote is available for that question yet (no shadow is drawn).");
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

/** 生成并写出总览分部。
 * 默认：清理旧 overview*.md（含旧版单文件）后写出全部部。
 * onlyPart=N（定向重建）：只重写 overviewN.md，绝不删除/改动其他部。
 * 返回 null 表示 chunks 文件不可用 */
function writeOverviewMd({ chunksPath, stem, documentTitle, saveDir, log = () => {}, qByKp = null, qRun = "", knowledgePath = "", chunkKnowledgePath = "", maxChunksPerPart, onlyPart = 0 }) {
  if (!fs.existsSync(chunksPath)) return null;
  const probe = readJsonlRows(chunksPath).filter((r) => r && typeof r.content === "string");
  if (!probe.length) return null;
  const stemEff = stem || path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
  const { parts, total, holistic, points } = buildOverviewParts({ chunksPath, stem: stemEff, documentTitle, saveDir, qByKp, qRun, knowledgePath, chunkKnowledgePath, maxChunksPerPart });
  fs.mkdirSync(saveDir, { recursive: true });
  const only = Number(onlyPart) || 0;
  if (only > 0) {
    const part = parts.find((p) => p.partIndex === only);
    if (!part) throw new Error(`Targeted rebuild failed: part ${only} does not exist (${parts.length} parts total)`);
    // 不清理其他部，只覆写目标部
    fs.writeFileSync(path.join(saveDir, part.file), part.markdown, "utf8");
    log(`Overview targeted rebuild: only ${part.file} (chunks ${part.chunksFrom}–${part.chunksTo}); other parts unchanged`);
    return { outPaths: [path.join(saveDir, part.file)], parts: 1, chunks: total, holistic, points };
  }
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
  log(`Overview written: ${parts.length} parts (${parts.map((p) => `overview${p.partIndex}: chunks ${p.chunksFrom}–${p.chunksTo}`).join("; ")}) · ${total} chunks · ${holistic} holistic knowledge points · ${points} individual knowledge points`);
  return { outPaths: parts.map((p) => path.join(saveDir, p.file)), parts: parts.length, chunks: total, holistic, points };
}

module.exports = { buildOverviewParts, writeOverviewMd, PALETTE, MAX_CHUNKS_PER_PART, locateKnowledge, locateQuestionEvidence, findQuote, buildNormMap, renderSegmented, splitBlocks };
