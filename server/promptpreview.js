"use strict";

/**
 * 问题生成提示词预览：对一篇文献按「当前设置 + 流程解析 + GA 分配」构建将原样发送给 LLM 的
 * 完整提示词（不做任何 LLM 调用），落盘 <stem>-q-prompts-preview.md 供人工查验。
 *
 * 内容：
 * - 头部：流程解析结果、模型、语言、merged/数学轨道开关、模板来源；
 * - GA 分配表：每块生效的 GA（research=角色分配 / factual=统一集 / math=内容触发）；
 * - Merged prompt（merged 模式）：每种不同的 GA 组合给出一份完整实例（用该组合的第一个块实例化）；
 * - Per-GA prompt（逐 GA 模式 / merged 失败回退）：每个 GA pair 一份完整实例（用首个命中块实例化）。
 * 提示词构建与 pipeline 完全同参（同模板、同数量目标、同前提注入、同角色引导规则）。
 *
 * 两种入口：
 * - 文献模式：buildPromptPreview（浏览页按钮，chunks 来自上游 -chunks.jsonl，落盘预览文件）；
 * - 示例模式：buildSamplePromptPreview（设置页按钮，无文献，用内置/自定义示例片段按当前设置
 *   实例化同一构建路径，不落盘），让用户在调参后立即看到将发送给 LLM 的提示词实际效果。
 */

const path = require("path");
const { contextPreambleBlock, roleGuideBlock, buildMergedQuestionPrompt } = require("./prompts");
const { questionChunkContent } = require("./qutil");

const INLINE_CAP = 120000; // UI 内联预览截断阈值（完整内容始终落盘）

/** 内置示例片段（英文，与人读产物一致）：带 display 公式与 defined as / denotes 触发词，
 *  可同时看到 factual 统一非数学 GA（fact+relation）与数学触发（formula+definition）的叠加效果。 */
const SAMPLE_CHUNK_TEXT = `## 2.3 Air–Sea CO2 Exchange

The exchange of carbon dioxide between the atmosphere and the surface ocean is defined as the air–sea CO2 flux,

$$F = k \\, K_0 \\left( pCO_2^{sea} - pCO_2^{atm} \\right)$$

where $K_0$ denotes the solubility of CO2 in seawater and $k$ is the gas transfer velocity. By convention the flux $F$ is positive when the ocean releases CO2 to the atmosphere and negative when it takes CO2 up.

The transfer velocity $k$ depends strongly on sea state. Field measurements show that $k$ increases roughly with the square of the wind speed at moderate winds, while at high winds bubble injection enhances the exchange further. Because the solubility of CO2 rises as water cools, cold high-latitude seas take up far more CO2 per unit area than warm tropical waters, and this contrast largely shapes the global pattern of oceanic carbon uptake.`;

/** 示例片段（设置页预览用）：单块 row，结构与上游 -chunks.jsonl 行一致（无前提包）。 */
function sampleChunk(text) {
  return {
    index: 1,
    summary: "Sample > built-in example chunk (air-sea CO2 exchange)",
    charLen: text.length,
    content: text,
    role: "other",
    skipGen: false,
    premise: null,
    premiseRefs: [],
  };
}

/**
 * 设置页提示词预览（示例模式，零 LLM 调用、不落盘）：用内置或自定义示例片段按当前设置
 * 构建将与流水线完全同参的完整提示词（assignChunkGas → buildPromptPreview）。
 * @param {Object} p
 * @param {Object} p.settings 当前设置（通常为前端表单直传后经 sanitizeSettings 收敛）
 * @param {string} [p.sampleText] 自定义示例片段（留空用内置）
 * @returns {{stem, markdown, info, sections, sampleSource:"builtin"|"custom"}}
 */
function buildSamplePromptPreview({ settings, sampleText }) {
  const pipeline = require("./pipeline");
  const text = String(sampleText || "").trim().slice(0, 60000);
  const sampleSource = text ? "custom" : "builtin";
  const chunk = sampleChunk(text || SAMPLE_CHUNK_TEXT);
  const flowInfo = pipeline.assignChunkGas([chunk], settings);
  flowInfo.source = sampleSource === "builtin" ? "sample (built-in example chunk, settings only)" : "sample (custom example text, settings only)";
  const preview = buildPromptPreview({
    stem: sampleSource === "builtin" ? "SAMPLE (built-in example chunk)" : "SAMPLE (custom example text)",
    chunks: [chunk],
    settings,
    profile: { docType: "textbook", docLabel: "", flow: "factual", source: "sample" },
    flowInfo,
  });
  return { stem: "SAMPLE", sampleSource, markdown: preview.markdown, info: preview.info, sections: preview.sections };
}

/**
 * 构建提示词预览。
 * @param {Object} p
 * @param {Array} p.chunks 已完成 GA 分配的块（assignChunkGas 之后）
 * @param {Object} p.settings
 * @param {Object} p.profile 上游 docProfile
 * @param {Object} p.flowInfo {flow, source, mathOn}
 * @returns {{markdown:string, info:{flow, flowSource, gaUsed, chunkCount, merged, mathOn, lang}, sections:Array<{title,meta,prompt}>}}
 */
function buildPromptPreview({ stem, chunks, settings, profile, flowInfo }) {
  const { lang, tpl } = require("./pipeline").questionTemplateFor(settings);
  const mergedMode = settings.pipeline.questionGen?.merged !== false;
  const genLength = Math.max(200, settings.taskConfig.questionGenerationLength | 0 || 2000);
  const appendToChunk = settings.taskConfig?.derivationContext?.appendToChunk !== false;
  const flow = flowInfo.flow;
  const qModel = settings.models[settings.pipeline.questionGen.modelKey || "primary"] || {};

  const genChunks = chunks.filter((c) => !c.skipGen && String(c.content || "").trim());
  const gaUsed = [...new Set(genChunks.flatMap((c) => (c.gas || []).map((g) => g.name)))];

  const lines = [];
  lines.push(`# chunks-q Question-Generation Prompt Preview: ${stem}`);
  lines.push("");
  lines.push(`- Flow: ${flow}${flow === "factual" ? " (textbook/narrative: ALL chunks share ONE prompt set)" : " (research: per-role GA assignment + math triggers)"} · source: ${flowInfo.source}`);
  lines.push(`- Model: ${qModel.modelName || "?"} (${qModel.endpoint || "?"}) · language: ${lang} · merged mode: ${mergedMode ? "on" : "off"} · math track: ${flowInfo.mathOn ? "on" : "off"}`);
  lines.push(`- Template source: ${lang === "zh-CN" ? "settings.prompts['zh-CN']" : "settings.prompts.en"}${settings.prompts && settings.prompts.en && lang === "en" ? " (editable in Settings)" : ""}`);
  lines.push(`- Chunks: ${genChunks.length} generate questions (${chunks.length - genChunks.length} skipped) · ~1 question per ${genLength} chars · premise injected: ${settings.taskConfig?.derivationContext?.appendToChunk !== false ? "into prompt AND chunkContent" : "prompt only"}`);
  lines.push(`- GA used across document: ${gaUsed.length ? gaUsed.join(", ") : "(none)"}`);
  lines.push("");
  lines.push("## GA assignment per chunk");
  lines.push("");
  lines.push("| Chunk | Sections | GAs |");
  lines.push("|---|---|---|");
  for (const c of genChunks) {
    lines.push(`| ${c.index} | ${(c.summary || "").split(" > ").pop().slice(0, 60)} | ${(c.gas || []).map((g) => g.name).join(", ") || "—"} |`);
  }
  lines.push("");

  const fenceFor = (t) => {
    const runs = String(t || "").match(/`{3,}/g) || [];
    return "`".repeat(Math.max(3, runs.reduce((m, x) => Math.max(m, x.length), 0) + 1));
  };
  const sections = []; // 结构化输出：每份完整提示词一条（UI 设置页逐份渲染实际提示词）
  const emitPrompt = (title, meta, prompt) => {
    sections.push({ title, meta, prompt });
    lines.push(`## ${title}`);
    lines.push("");
    lines.push(meta);
    lines.push("");
    const fence = fenceFor(prompt);
    lines.push(fence);
    lines.push(prompt);
    lines.push(fence);
    lines.push("");
  };

  // —— Merged prompts：按不同 GA 组合各出一份完整实例（该组合的首个块实例化）——
  const comboFirst = new Map(); // "fact+relation" -> chunk
  for (const c of genChunks) {
    const key = (c.gas || []).map((g) => g.name).join("+") || "general";
    if (!comboFirst.has(key)) comboFirst.set(key, c);
  }
  if (mergedMode) {
    lines.push(`## Merged prompts (${comboFirst.size} distinct GA combination(s); one call per chunk covers all its GAs)`);
    lines.push("");
    for (const [key, c] of comboFirst) {
      const body = String(c.content || "").trim();
      const preamble = c.premise ? contextPreambleBlock(c.premise, lang) : "";
      const roleGuide = flow === "research" ? roleGuideBlock(c.role, lang) : "";
      const want = Math.max(1, Math.ceil(body.length / genLength));
      const prompt = buildMergedQuestionPrompt({
        lang,
        gas: c.gas,
        content: body,
        want,
        contextPreamble: preamble,
        roleGuide,
        textLength: body.length,
      });
      emitPrompt(
        `Merged prompt — GA: ${key} (shown with Chunk ${c.index})`,
        `- Instantiated with Chunk ${c.index} (${body.length} chars, target ≥${want} questions, premises: ${(c.premiseRefs || []).length}). Other chunks of the same combination differ only in the injected text/premises.`,
        prompt
      );
    }
  }

  // —— Per-GA prompts：每个 GA pair 一份完整实例（merged 关闭或失败回退时逐 GA 调用）——
  lines.push("## Per-GA prompts (fallback / per-GA mode)");
  lines.push("");
  const gaFirst = new Map(); // gaName -> chunk
  for (const c of genChunks) {
    for (const g of c.gas || []) {
      if (!gaFirst.has(g.name)) gaFirst.set(g.name, { chunk: c, pair: g });
    }
  }
  for (const [name, { chunk: c, pair }] of gaFirst) {
    const body = String(c.content || "").trim();
    const preamble = c.premise ? contextPreambleBlock(c.premise, lang) : "";
    const roleGuide = flow === "research" ? roleGuideBlock(c.role, lang) : "";
    const totalWant = Math.max(1, Math.ceil(body.length / genLength));
    const perPair = Math.max(1, Math.ceil(totalWant / (c.gas || []).length));
    const prompt = require("./pipeline").buildQuestionPrompt({ tpl, lang, pair, content: body, want: perPair, contextPreamble: preamble, roleGuide });
    emitPrompt(
      `Per-GA prompt — "${name}" [${pair.track}] (shown with Chunk ${c.index})`,
      `- Instantiated with Chunk ${c.index} (${body.length} chars, target ≥${perPair} questions). The template is identical for every chunk assigned this GA; only the injected text/premises differ.`,
      prompt
    );
  }

  return {
    markdown: lines.join("\n"),
    info: { flow, flowSource: flowInfo.source, gaUsed, chunkCount: genChunks.length, merged: mergedMode, mathOn: flowInfo.mathOn, lang },
    sections,
  };
}

/** 预览文件路径（<stem>-q-prompts-preview.md，与人读产物同目录） */
function previewPath(outDir, stem) {
  return path.join(outDir, stem + "-q-prompts-preview.md");
}

module.exports = { buildPromptPreview, buildSamplePromptPreview, sampleChunk, SAMPLE_CHUNK_TEXT, previewPath, INLINE_CAP };
