"use strict";

/**
 * 基础问题计划（Basic batch，外部验证方案的正式化）：
 * 对单个知识点按「概念槽」确定性判定基础问数量——
 *   1. 概念槽 = keyEntities ∪ keyProcesses 中，去停用词词 ≥60% 出现在命题文本的
 *      锚点短语；泛指词（ocean/earth/fluid 等单语义词）不算槽，仅作零槽兜底；
 *   2. 配额 = clamp(槽数, 1, 3)：百科式基础问一问一概念，超过 3 个即开始
 *      侵入细节层，与"基础"定位冲突；
 *   3. LLM 落点在生成阶段（BASIC 提示词按计划逐条成问），钳制（跨点全局去重 /
 *      概念校验）由生成侧与既有 normalize 逻辑承担。
 * 一个概念槽 = 一个 basic plan（planId: bas::<nodeId>#<i>），保持「一计划一问」架构。
 */

const MAX_BASIC_PER_POINT = 3;
const SLOT_WORD_HIT_RATIO = 0.6;
const GENERIC_WORDS = new Set([
  // 泛指普通词：不足以构成独立科学基础问（用户回归审查点名：wind/coast/ice 等）
  "ocean", "oceans", "earth", "fluid", "water", "sea", "parcel", "element",
  "wind", "winds", "coast", "coasts", "coastal", "ice", "current", "currents", "surface",
  "hemisphere", "northern hemisphere", "southern hemisphere", "latitude", "depth", "layer",
  "bottom", "top", "surface current", "sea surface", "flow", "flows", "motion", "movement",
]);
const STOPWORDS = new Set([
  "of", "the", "in", "on", "a", "an", "and", "or", "to", "for", "with", "by", "from", "per", "is", "are",
]);

/** 概念槽判定：返回 { slots: 主槽列表, genericFallback: 泛指兜底列表 } */
function conceptSlotsOf(node) {
  const prop = String((node && node.proposition) || "").toLowerCase();
  const anchors = [...(node.keyEntities || []), ...(node.keyProcesses || [])];
  const slots = [];
  const genericFallback = [];
  const seen = new Set();
  for (const aRaw of anchors) {
    const a = String(aRaw || "").trim();
    if (!a) continue;
    const key = a.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const words = key.split(/[\s-]+/).filter((w) => !STOPWORDS.has(w));
    if (!words.length) continue;
    const hit = words.filter((w) => prop.includes(w)).length;
    if (words.length === 1 && GENERIC_WORDS.has(words[0])) {
      genericFallback.push(a);
      continue;
    }
    if (hit / words.length >= SLOT_WORD_HIT_RATIO) slots.push(a);
  }
  return { slots, genericFallback };
}

/**
 * 基础问计划构建：每个概念槽一个计划（零槽时用一个「命题核心主张」槽兜底）。
 * @returns {Array<{slotIdx: number, concept: string}>}
 */
function buildBasicQuestionPlans(node) {
  const { slots, genericFallback } = conceptSlotsOf(node);
  const list = slots.length ? slots : ["the core claim of this knowledge point"];
  void genericFallback; // 兜底概念仅用于生成提示词的补充候选（见 runIndividualGeneration）
  return list.slice(0, MAX_BASIC_PER_POINT).map((concept, i) => ({ slotIdx: i + 1, concept }));
}

module.exports = {
  MAX_BASIC_PER_POINT,
  SLOT_WORD_HIT_RATIO,
  GENERIC_WORDS,
  STOPWORDS,
  conceptSlotsOf,
  buildBasicQuestionPlans,
};
