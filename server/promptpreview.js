"use strict";

/**
 * 文献级重合度自查预览：只展示 qOverlap 的块内 + 跨块提示词（用示例 payload 实例化），
 * 落盘 <stem>-q-prompts-preview.md。其余全部运行时提示词集中在设置页「提示词库」下拉预览。
 *
 * 说明：运行时 payload 是实际生成的问题；预览用示例问题展示模板结构与占位符填充效果，
 * 不做任何 LLM 调用。重合度自查已退出默认生产流程（Stage 4 先人工审阅），
 * 本预览对应「手动重合度复核 / 显式启用 qOverlap」时实际发送的提示词。
 */
const path = require("path");
const { OVERLAP_PROMPT, OVERLAP_GLOBAL_PROMPT, fillTemplate } = require("./prompts");
const { PERSPECTIVES } = require("./ga");

const INLINE_CAP = 120000;

const SAMPLE_OVERLAP_QUESTIONS = [
  { index: 1, question: "What does the air–sea CO2 flux equation express?", ga: "relational", track: "math" },
  { index: 2, question: "How does the gas transfer velocity depend on wind speed?", ga: "relational", track: "non-math" },
  { index: 3, question: "Why does cold seawater take up more CO2 than warm seawater?", ga: "relational", track: "non-math" },
  { index: 4, question: "What does K0 denote in the air–sea CO2 flux equation?", ga: "descriptive", track: "non-math" },
];

function previewPath(outDir, stem) {
  return path.join(outDir, stem + "-q-prompts-preview.md");
}

/**
 * 构建文献级重合度自查预览。
 * @param {Object} p
 * @param {string} p.stem
 * @param {Array} p.chunks 已读取的上游分块
 * @param {Object} p.settings
 * @param {Object} p.profile
 * @returns {{markdown:string, info:Object, sections:Array}}
 */
function buildPromptPreview({ stem, chunks, settings, profile }) {
  const qOverlap = settings.pipeline.qOverlap || {};
  const overlapEnabled = qOverlap.enabled === true; // 默认关闭：手动复核 / 显式启用才运行
  const overlapGlobal = qOverlap.global !== false;
  const threshold = Math.max(10, Math.min(100, Number(qOverlap.threshold) || 70));
  const overlapModel = settings.models[qOverlap.modelKey || "primary"] || {};
  const genChunks = (chunks || []).filter((c) => !c.skipGen && String(c.content || "").trim());

  const lines = [];
  lines.push(`# chunks-q Overlap Self-Check Prompt Preview: ${stem}`);
  lines.push("");
  lines.push(`- Pipeline: knowledge-driven (Stage 1 knowledge extraction → Stage 2 perspective planning → Stage 3 question generation → Stage 4 manual review)`);
  lines.push(`- Overlap model: ${overlapModel.modelName || overlapModel.modelId || "?"} · threshold: ${threshold}% · within-chunk: ${overlapEnabled ? "on (non-default)" : "off (default)"} · cross-chunk: ${overlapGlobal ? "on" : "off"}`);
  lines.push(`- Chunks: ${genChunks.length} generate questions · perspectives: ${PERSPECTIVES.map((p) => p.name).join(", ")} (dynamically selected by Stage 2 per knowledge target)`);
  lines.push(`- Batch: within-chunk = one chunk; cross-chunk = ${Math.max(2, Math.min(200, Number(qOverlap.globalBatchSize) || 30))} questions`);
  lines.push("");
  lines.push("> 重合度自查已退出默认生产流程：问题生成完成后先人工审阅（Stage 4），重合度复核可在浏览区手动运行或显式启用 qOverlap。");
  lines.push("> 本文件只保留重合度自查提示词。知识提取 / 视角规划 / 问题生成等全部运行时提示词，请在网页「设置 → 提示词库」用下拉框查看。");
  lines.push("> 下方 payload 为示例问题；运行时替换为该块/该批次实际生成的问题。");
  lines.push("");

  const fenceFor = (t) => {
    const runs = String(t || "").match(/`{3,}/g) || [];
    return "`".repeat(Math.max(3, runs.reduce((m, x) => Math.max(m, x.length), 0) + 1));
  };
  const sections = [];
  const emit = (title, meta, prompt, kind = "overlap") => {
    sections.push({ title, meta, prompt, kind });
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

  const withinPayload = SAMPLE_OVERLAP_QUESTIONS.map((q) => ({ ...q }));
  const withinPrompt = fillTemplate(OVERLAP_PROMPT, {
    questions: JSON.stringify(withinPayload, null, 1),
    threshold,
  });
  emit(
    "Overlap self-check — within chunk",
    `- Stage: qOverlap · model: ${overlapModel.modelName || overlapModel.modelId || "?"} · threshold: ${threshold}% · status: ${overlapEnabled ? "enabled (manual/optional)" : "disabled (default; run manually from the browse panel)"}\n- Payload is illustrative; the manual audit uses the actual generated questions of the chunk.`,
    withinPrompt
  );

  const globalPayload = SAMPLE_OVERLAP_QUESTIONS.map((q, i) => ({ ...q, chunk: i < 2 ? 1 : 2 }));
  const globalPrompt = fillTemplate(OVERLAP_GLOBAL_PROMPT, {
    questions: JSON.stringify(globalPayload, null, 1),
    threshold,
  });
  emit(
    "Overlap self-check — cross-chunk",
    `- Stage: qOverlap global pass · model: ${overlapModel.modelName || overlapModel.modelId || "?"} · threshold: ${threshold}% · status: ${overlapEnabled && overlapGlobal ? "enabled (manual/optional)" : "disabled (default; run manually from the browse panel)"}\n- Payload is illustrative and includes source \`chunk\` fields; the manual audit uses the merged question batch.`,
    globalPrompt
  );

  return {
    markdown: lines.join("\n"),
    info: {
      flow: "knowledge-driven",
      flowSource: "knowledge pipeline v2",
      perspectives: PERSPECTIVES.map((p) => p.name),
      chunkCount: genChunks.length,
      lang: settings.language === "zh-CN" ? "zh-CN" : "en",
      overlap: {
        enabled: overlapEnabled,
        threshold,
        global: overlapGlobal,
        model: overlapModel.modelName || overlapModel.modelId || null,
      },
    },
    sections,
  };
}

module.exports = { buildPromptPreview, previewPath, INLINE_CAP, SAMPLE_OVERLAP_QUESTIONS };
