"use strict";

/**
 * chunks-q 问题侧通用小工具（自 md-q/pipeline.js 与 derivation.js 迁出的问题侧部分）：
 * - 证据绑定：归一化比对（verifyEvidence）与关键词回定位（autoEvidence）
 * - 前提附录：premiseAppendix（md-chunks 只存 premise 字段；是否附加进 chunkContent
 *   由本项目的 questionChunkContent 决定）
 * - 保护性句子切分（autoEvidence 依赖）
 * - 可复现抽样（seededShuffle）、分批（batchesOf）
 */

// ---------------------------------------------------------------------------
// 证据绑定
// ---------------------------------------------------------------------------

/** 证据比对归一化：小写、压空白、去标点（模型引用与原文的空格/标点差异容忍） */
function normText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
}

/** 证据验证：证据句（归一化后）必须是片段内容的子串 */
function verifyEvidence(evidence, content) {
  const n = normText(evidence);
  return n.length >= 15 && normText(content).includes(n);
}

/**
 * 逐字引文验证（问题级证据契约）：返回 { ok, method }
 * method: "exact" 原样子串命中 / "norm" 空白归一化命中 / null 未命中。
 * 与总览渲染的 findQuote 使用同一空白归一化口径，保证「落库 verified ⇒ 总览可定位」。
 */
function verifyQuote(content, quote) {
  const q = String(quote || "").replace(/\s+/g, " ").trim();
  if (q.length < 10) return { ok: false, method: null };
  const c = String(content || "");
  if (c.includes(q)) return { ok: true, method: "exact" };
  if (c.replace(/\s+/g, " ").includes(q)) return { ok: true, method: "norm" };
  return { ok: false, method: null };
}

const EVIDENCE_STOPWORDS = new Set(
  ("what which whose how why does do is are was were the a an of in on for to and or with from by that this these those it its their there here be been being as at into than then when where who can could should would will may might must about between across per each other more most less least such very using used use based given this study paper research work also however therefore thus".split(" "))
);

/** 上下文包注入的元信息行（不是原文证据，autoEvidence 必须排除） */
const PACKET_META_LINE = /^(knowledge point \[|\[chunkid:|\[chapter:|--- source document|\[premises|\[truncated|…?\[truncated)/i;

/** 旧格式（纯字符串）问题的证据自动回定位：按问题关键词命中最多的原句 */
function autoEvidence(question, body) {
  const terms = [...new Set((String(question).toLowerCase().match(/[a-z\u4e00-\u9fff]{3,}/g) || []).filter((w) => !EVIDENCE_STOPWORDS.has(w)))];
  if (!terms.length) return null;
  const sentences = splitSentencesProtected(body).map((x) => x.trim()).filter((x) => x.length > 20 && !PACKET_META_LINE.test(x));
  let best = null;
  let bestHits = 0;
  for (const sen of sentences) {
    const low = sen.toLowerCase();
    const hits = terms.filter((t) => low.includes(t)).length;
    if (hits > bestHits) {
      bestHits = hits;
      best = sen;
    }
  }
  // 实词少的问题（如极短问题）降低命中要求，避免误判证据不足
  const need = terms.length >= 3 ? 2 : 1;
  return bestHits >= need && best ? best.slice(0, 300) : null;
}

// ---------------------------------------------------------------------------
// 前提附录（前提包本身由 md-chunks 在切分侧构建并存入 chunks.jsonl）
// ---------------------------------------------------------------------------

/** 保护性句子切分：句末终止符后须跟空白/结尾才断句（小数、缩写、行内公式不误切） */
function splitSentencesProtected(text) {
  const prot = [];
  const guarded = String(text).replace(
    /\$[^$\n]+\$|\\(?:eqref|ref|cite|tag)\{[^}]*\}|\d+\.\d+/g,
    (m) => {
      prot.push(m);
      return `\u0000${prot.length - 1}\u0000`;
    }
  );
  const parts = [];
  let start = 0;
  const re = /[.!?。！？]+/g;
  let m;
  while ((m = re.exec(guarded))) {
    const after = m.index + m[0].length;
    const c = guarded[after];
    if (c === undefined || /\s/.test(c)) {
      parts.push(guarded.slice(start, after));
      start = after;
    }
  }
  if (start < guarded.length) parts.push(guarded.slice(start));
  return parts.map((p) => p.replace(/\u0000(\d+)\u0000/g, (_, i) => prot[Number(i)]));
}

/** chunkContent 的前提附录（落盘进 q.jsonl，q-a 生成答案时上下文自含前提；产物统一纯英文） */
function premiseAppendix(premise) {
  return `\n\n---\n[Premises quoted from earlier sections of the same paper]\n${premise}\n`;
}

/** 问题侧的 chunkContent 组装：按设置决定前提是否附加进正文（保住溯源契约） */
function questionChunkContent(body, premise, appendToChunk) {
  const text = String(body || "").trim();
  if (premise && appendToChunk !== false) return text + premiseAppendix(premise);
  return text;
}

// ---------------------------------------------------------------------------
// 抽样与分批
// ---------------------------------------------------------------------------

/** 可复现的伪随机（同一文献每次抽样结果一致，便于复查） */
function seededShuffle(arr, seedStr) {
  let h = 2166136261;
  for (const ch of String(seedStr)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  const rand = () => {
    h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
    return ((h >>> 0) % 100000) / 100000;
  };
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function batchesOf(arr, size) {
  const out = [];
  const n = Math.max(1, size | 0);
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

module.exports = {
  normText,
  verifyEvidence,
  verifyQuote,
  autoEvidence,
  splitSentencesProtected,
  premiseAppendix,
  questionChunkContent,
  seededShuffle,
  batchesOf,
};
