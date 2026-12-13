"use strict";

/**
 * 基础问两级 LLM 去重（保守）：
 *   Level A（块内）：同一 chunk 的基础问互比；
 *   Level B（整本/本次运行范围）：跨 chunk 互比。
 * LLM 只做"重复判定与保留选择"，不改写问题、不静默丢弃——
 * 结果走既有 exclusion 机制（excluded=true / excludedBy / exclusionReason，保留在 -q-all.jsonl 供人工恢复）。
 */

const { chatCompletion, newTokenStats } = require("./llm");
const { extractJson } = require("./prompts");

const WITHIN_CHUNK_PROMPT_EN = `You are a conservative duplicate detector for basic (definition-style) exam questions.

You will receive a numbered list of basic questions from ONE textbook chunk. Each has an id, the concept it tests, and its text.

Identify groups of questions that are DUPLICATES of one another:
- They test the same underlying concept, AND
- Their expected answers are substantially the same, AND
- They differ mainly in wording, or one repeats a definition already fully covered by another.

Do NOT merge questions merely because they mention the same scientific term. Keep questions separate when they test different meanings, contexts, mechanisms, or expected answers (e.g., one asks the physical definition of the Ekman layer, another asks its role in momentum transport — both must be kept).

For each duplicate group, choose the ONE best version to keep: clearest scientific wording, strongest source grounding (prefer questions tied to a knowledge point over generic word-level ones). Drop the others.

Additionally, mark LOW-VALUE questions: those that merely ask about an ordinary, non-scientific word or a trivially generic phrase that does not represent a meaningful standalone scientific concept in this textbook (examples: "What is wind?", "What is the sea surface?", "What is a coast?"). Do NOT mark a question low-value merely because it is simple — questions about genuine scientific concepts (Coriolis force, eddy viscosity, Ekman transport, thermocline, wind stress, Richardson number, Sverdrup, wind-stress curl...) are valuable regardless of difficulty.

Return valid JSON only, without Markdown fences:
{
  "groups": [
    { "keep": "question id to keep", "drop": ["id1", "id2"], "reason": "same concept and expected answer as the kept question; wording variant" }
  ],
  "low_value": [
    { "id": "question id", "reason": "ordinary non-scientific word; not a meaningful standalone concept for this textbook" }
  ]
}
Return {"groups": [], "low_value": []} when nothing qualifies.`;

const WHOLE_BOOK_PROMPT_EN = `You are a conservative duplicate detector for basic (definition-style) exam questions across a whole textbook.

You will receive a numbered list of basic questions from DIFFERENT chunks. Each has an id, chunk number, the concept it tests, and its text.

Identify questions that are duplicates or near-duplicates of one another ACROSS the list:
- Same underlying concept and learning objective, AND
- Substantially the same expected answer, differing mainly in wording.

Keep questions separate when they test different meanings, scientific contexts, mechanisms, or expected answers, even if they mention the same term. Also keep a question when it is the only remaining representative of a concept in its local context.

For each duplicate group choose the ONE best version to keep (clearest scientific wording, strongest source grounding). Drop the others.

Return valid JSON only, without Markdown fences:
{
  "groups": [
    { "keep": "question id to keep", "drop": ["id1", "id2"], "reason": "..." }
  ]
}
Return {"groups": []} when nothing is a true duplicate.`;

function parseGroups(out) {
  const parsed = extractJson(out);
  const groups = (Array.isArray(parsed && parsed.groups) ? parsed.groups : [])
    .map((g) => ({
      keep: String((g && g.keep) || "").trim(),
      drop: (Array.isArray(g && g.drop) ? g.drop : []).map((x) => String(x || "").trim()).filter(Boolean),
      reason: String((g && g.reason) || "same concept and expected answer as the kept question"),
    }))
    .filter((g) => g.keep && g.drop.length);
  const lowValue = (Array.isArray(parsed && parsed.low_value) ? parsed.low_value : [])
    .map((v) => ({ id: String((v && v.id) || "").trim(), reason: String((v && v.reason) || "ordinary non-scientific word") }))
    .filter((v) => v.id);
  return { groups, lowValue };
}

/** Level A：块内去重。rows = 本次运行的基础问行（含 id/question/basicConcept/nodeId/chunkIndex）；就地打 exclusion 标记 */
async function dedupWithinChunk({ rowsByChunk, model, settings, tokens, log = () => {}, stop = { stopped: false }, signal }) {
  const cfg = (settings.taskConfig && settings.taskConfig.basicDedup) || {};
  const droppedInfo = [];
  for (const [chunkKey, rows] of rowsByChunk) {
    if (stop.stopped) break;
    const kept = rows.filter((r) => !r.excluded);
    if (kept.length < 2) continue;
    try {
      const list = kept.map((r, i) => ({ n: i + 1, id: r.id, concept: r.basicConcept || "", question: r.question }));
      const out = await chatCompletion({ ...model, maxTokens: Math.min(8192, 600 + kept.length * 140) }, WITHIN_CHUNK_PROMPT_EN + "\n\nQuestions:\n" + list.map((x) => `${x.n}. [id:${x.id}] (concept: ${x.concept}) ${x.question}`).join("\n"), { timeoutMs: 300000, retries: 1, signal, tokens, stage: "基础问块内去重" });
      const { groups, lowValue } = parseGroups(out);
      const byId = new Map(kept.map((r) => [r.id, r]));
      let dropped = 0;
      let lowValued = 0;
      for (const g of groups) {
        if (!byId.has(g.keep)) continue;
        for (const id of g.drop) {
          const r = byId.get(id);
          if (!r || r.excluded || id === g.keep) continue;
          r.excluded = true;
          r.excludedBy = "basic_dedup_chunk";
          r.exclusionReason = `块内重复：与 ${g.keep} 同概念同答案（${g.reason}）`;
          droppedInfo.push({ level: "A", chunkKey, keptId: g.keep, droppedId: id, reason: g.reason });
          dropped++;
        }
      }
      // 质量判断（与重复判断分离）：普通词/临时描述词的低价值基础问，独立标记可人工恢复
      for (const v of lowValue) {
        const r = byId.get(v.id);
        if (!r || r.excluded) continue;
        r.excluded = true;
        r.excludedBy = "basic_low_value";
        r.exclusionReason = `低价值概念：${v.reason}`;
        droppedInfo.push({ level: "A-lowvalue", chunkKey, droppedId: v.id, reason: v.reason });
        lowValued++;
      }
      if (dropped || lowValued) log(`  基础问块内去重 ${chunkKey}：重复剔除 ${dropped} · 低价值剔除 ${lowValued}/${kept.length}`);
    } catch (e) {
      log(`  基础问块内去重失败（${chunkKey}，保留全部）：${e.message}`);
    }
  }
  return { droppedInfo };
}

/** Level B：整本（本次运行范围）去重 */
async function dedupWholeBook({ rows, model, settings, tokens, log = () => {}, stop = { stopped: false }, signal }) {
  const cfg = (settings.taskConfig && settings.taskConfig.basicDedup) || {};
  const batchSize = Math.max(10, Number(cfg.batchSize) || 40);
  const droppedInfo = [];
  let kept = rows.filter((r) => !r.excluded);
  if (kept.length < 2) return { droppedInfo };
  // 粗分组预筛：同 basicConcept 直接成组送 LLM 判定，减少跨概念噪声与批次体积
  const byConcept = new Map();
  for (const r of kept) {
    const k = String(r.basicConcept || r.question.slice(0, 40)).toLowerCase();
    if (!byConcept.has(k)) byConcept.set(k, []);
    byConcept.get(k).push(r);
  }
  const batches = [];
  for (const [, group] of byConcept) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i += batchSize) batches.push(group.slice(i, i + batchSize));
  }
  for (const batch of batches) {
    if (stop.stopped) break;
    try {
      const list = batch.map((r, i) => ({ n: i + 1, id: r.id, chunk: r.chunkIndex, concept: r.basicConcept || "", question: r.question }));
      const out = await chatCompletion({ ...model, maxTokens: Math.min(8192, 600 + batch.length * 120) }, WHOLE_BOOK_PROMPT_EN + "\n\nQuestions:\n" + list.map((x) => `${x.n}. [id:${x.id}] [chunk ${x.chunk}] (concept: ${x.concept}) ${x.question}`).join("\n"), { timeoutMs: 300000, retries: 1, signal, tokens, stage: "基础问整本去重" });
      const { groups } = parseGroups(out); // 整本层只做重复判定（低价值概念已在 Level A 处理）
      const byId = new Map(batch.map((r) => [r.id, r]));
      for (const g of groups) {
        if (!byId.has(g.keep)) continue;
        for (const id of g.drop) {
          const r = byId.get(id);
          if (!r || r.excluded || id === g.keep) continue;
          // 整本层不剔除与保留项同 chunk 的（块内层已处理过同块重复——跨块同概念才算整本重复）
          if (r.chunkIndex === (byId.get(g.keep) || {}).chunkIndex) continue;
          r.excluded = true;
          r.excludedBy = "basic_dedup_book";
          r.exclusionReason = `整本重复：与 ${g.keep}（chunk ${(byId.get(g.keep) || {}).chunkIndex}）同概念同学习目标（${g.reason}）`;
          droppedInfo.push({ level: "B", keptId: g.keep, droppedId: id, reason: g.reason });
        }
      }
    } catch (e) {
      log(`  基础问整本去重失败（批次 ${batch.length} 条，保留全部）：${e.message}`);
    }
  }
  return { droppedInfo };
}

module.exports = { dedupWithinChunk, dedupWholeBook, parseGroups, WITHIN_CHUNK_PROMPT_EN, WHOLE_BOOK_PROMPT_EN };
