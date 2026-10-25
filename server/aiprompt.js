"use strict";

/**
 * AI 对比验证提示词：按当前设置生成一段可直接发给任意大模型（网页版
 * ChatGPT / Claude / DeepSeek 等）的提示词——用户把 md 文件连同该提示词一起提交，
 * 让外部 AI 按与 chunks-q 一致的双轨方法论（非数学轨道按角色分配 + 数学轨道全文触发 +
 * 证据绑定 + 跨轨去重）生成问题，返回结果与本项目生成的问题对比，人工验证质量。
 */

/** 全部 GA 定义（内置 11 个 + settings.gaPairs 覆盖/停用），标注轨道 */
function gaLibrary(settings) {
  const { BUILTIN_GA_DEFS } = require("./ga");
  const pairs = (settings.gaPairs || []).filter((p) => p && String(p.name || "").trim());
  const names = new Set(pairs.map((p) => p.name));
  return [
    ...pairs.map((p) => {
      const builtin = BUILTIN_GA_DEFS.find((b) => b.name === p.name);
      return { name: p.name, prompt: p.prompt || (builtin && builtin.prompt) || "", enabled: p.enabled !== false, track: builtin ? builtin.track : "non-math" };
    }),
    ...BUILTIN_GA_DEFS.filter((b) => !names.has(b.name)).map((b) => ({ name: b.name, prompt: b.prompt, enabled: true, track: b.track })),
  ];
}

/** 与 chunks-q 一致的双轨方法论（英文，外部模型提示词统一用英文保证遵从度） */
function methodBlock(settings) {
  const qgl = Math.max(200, Number(settings.taskConfig?.questionGenerationLength) || 2000);
  const factualNames = (settings.pipeline?.factualFlow?.gaNames || require("./ga").FACTUAL_DEFAULT_GAS).map((n) => `"${n}"`).join(" + ");
  return [
    "## Method (identical to the chunks-q pipeline — dual-track GA model)",
    "",
    "### Track 1 — non-math GA, THE SAME SET for every chunk (textbook/factual mode)",
    `1. Every chunk (textbook section) gets the SAME non-math angles: ${factualNames}.`,
    "2. Textbook conventions: definitions, worked examples, boxes (Box x.y), and figures/tables carry key facts — cover them.",
    "3. Do NOT vary angles by section role; no role-based strategy.",
    "",
    "### Track 2 — math GA, triggered anywhere in the document",
    "Scan EVERY unit; enable the corresponding math GA when its trigger appears:",
    '- "formula": display math ($$...$$ / equation environments), or phrases "defined as / expressed as / given by", or ≥2 inline formulas with 2+ symbols',
    '- "derive": derive, substitute, simplify, reduce to, obtain, yields, leads to, follows from, inserting, combining, rearranging',
    '- "limit": limit, asymptotic, tends to, →, scale/scaling, in the limit, for large, for small, power law',
    '- "assumption": assume/assumption, given that, under the condition, neglect, ignore, approximate, valid for, holds when',
    '- "definition": defined as, is called, denotes, represents, refers to, "where X is"',
    "",
    "### Quantities",
    `Per unit total ≈ ceil(unit_chars ÷ ${qgl}) questions, distributed evenly across the unit's GAs (at least 1 per GA).`,
    "",
    "### Exclusions & boundaries",
    "- Appendix / acknowledgements / data availability / figure-table captions: NO questions.",
    "- Math GAs are strictly orthogonal: formula asks what an equation IS; derive asks HOW it is obtained; limit asks what it BECOMES in extreme cases; assumption asks WHAT premises it relies on; definition asks what a mathematical object is DEFINED to be.",
    "- If a derivation step depends on earlier symbols/equations/assumptions, you may ask about that premise, but the answer must be derivable from the unit's own content.",
  ].join("\n");
}

/** 全部 GA 定义（含停用标注） */
function angleList(settings) {
  return gaLibrary(settings)
    .map((p, i) => `${i + 1}. "${p.name}" [${p.track}]${p.enabled ? "" : " (disabled — do NOT generate)"}: ${p.prompt || "(no extra instruction)"}`)
    .join("\n");
}

function buildAiVerifyPrompt(settings, { inputPath } = {}) {
  const fileLine = inputPath ? ` (file to analyze: ${inputPath.split(/[\\/]/).pop()})` : "";
  return [
    "# Role: Textbook question generation expert (fine-tuning dataset construction, factual mode)",
    "",
    `## Task${fileLine}`,
    "Read the attached academic paper (Markdown) and generate high-quality fine-tuning questions following the method below. Your method mirrors the local chunks-q pipeline exactly; the output will be compared against that pipeline's results for quality evaluation.",
    "",
    methodBlock(settings),
    "",
    "## GA library (all configured ones listed)",
    angleList(settings),
    "",
    "## Constraints",
    "1. Every question must be grounded strictly in the paper; no external information or hypothetical scenarios;",
    "2. Cover diverse themes; within a unit, math-track and non-math-track questions must not duplicate each other — when both would ask the same thing, keep only the more specific math-track question;",
    "3. Do not ask about meta information (authors, journal, section numbers, table of contents, etc.);",
    '4. Avoid phrases such as "in the paper/article/literature/table"; questions must read naturally and be fully self-contained;',
    "5. Every question MUST include an evidence field: a sentence copied VERBATIM from the paper supporting it. If you cannot find such evidence, do NOT output that question;",
    "6. Tag each question with its GA (gaPair), track (math/non-math), and section.",
    "",
    "## Output Format",
    "Return ONLY a valid JSON array (no extra text), fields in English double quotes:",
    "```",
    '[{"gaPair": "GA name", "track": "math|non-math", "section": "section number and title", "question": "...", "evidence": "verbatim supporting sentence"}, ...]',
    "```",
  ].join("\n");
}

module.exports = { buildAiVerifyPrompt, gaLibrary };
