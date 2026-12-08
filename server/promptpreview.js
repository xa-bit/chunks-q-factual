"use strict";

/**
 * 提示词预览（零 LLM）：落盘 <run>-q-prompts-preview.md，
 * 内容为四类生成/评估提示词 + 检查类提示词的当前全文（与运行时同源：server/prompts.js）。
 */

const path = require("path");
const {
  INDIVIDUAL_ASSESSMENT_PROMPT_EN,
  INDIVIDUAL_GENERATION_PROMPT_EN,
  WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  FORMAT_CHECK_PROMPT,
  QCHECK_PROMPT,
  OVERLAP_PROMPT,
  OVERLAP_GLOBAL_PROMPT,
  FOLLOWUP_PROMPT,
} = require("./prompts");

const INLINE_CAP = 200000;

const SECTIONS = [
  ["Individual Questionability Assessment (fallback; upstream assessment is consumed when present)", INDIVIDUAL_ASSESSMENT_PROMPT_EN],
  ["Individual Question Generation (one plan, one question)", INDIVIDUAL_GENERATION_PROMPT_EN],
  ["Within-document Group Question Generation", WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN],
  ["Cross-document Group Question Generation", CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN],
  ["Question-only Format Check (rule-based check runs in code; this is the optional LLM round)", FORMAT_CHECK_PROMPT],
  ["Q Check", QCHECK_PROMPT],
  ["Overlap Self-check — within chunk (optional)", OVERLAP_PROMPT],
  ["Overlap Self-check — cross-chunk / cross-document (optional)", OVERLAP_GLOBAL_PROMPT],
  ["Multi-round Follow-up Questions", FOLLOWUP_PROMPT],
];

function previewPath(outDir, run) {
  return path.join(outDir, run + "-q-prompts-preview.md");
}

function buildPromptPreview({ run, settings }) {
  const lines = [];
  lines.push(`# chunks-q-factual Prompt Preview: ${run}`);
  lines.push("");
  lines.push(`- Pipeline: downstream question generation (consumes upstream chunks / knowledge points / knowledge groups)`);
  lines.push(`- Language option: ${settings?.language === "zh-CN" ? "zh-CN (prompts stay English; language injected as {{question_language}})" : "en"}`);
  lines.push("");
  lines.push("> 全部提示词与运行时同源（server/prompts.js）；本文件只读展示，不调用 LLM。");
  lines.push("");
  const sections = [];
  for (const [title, content] of SECTIONS) {
    sections.push({ title, prompt: content });
    lines.push(`## ${title}`);
    lines.push("");
    lines.push("```text");
    lines.push(content);
    lines.push("```");
    lines.push("");
  }
  return { markdown: lines.join("\n"), sections, info: { run, lang: settings?.language === "zh-CN" ? "zh-CN" : "en" } };
}

module.exports = { buildPromptPreview, previewPath, INLINE_CAP };
