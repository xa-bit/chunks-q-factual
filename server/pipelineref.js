"use strict";

/**
 * 十步→三plenary 架构参考文件已随下游重构改为「生成体系参考」：
 * 落盘 <run>-q-pipeline-prompts.md：模式、生成分支、Level 别名与当前提示词全集。
 */

const fs = require("fs");
const { buildPromptPreview } = require("./promptpreview");
const { GENERATION_TYPES, GENERATION_TYPE_ALIASES, LEGACY_GA_MAPPING, LEGACY_COMPLEXITY_MAPPING } = require("./ga");

function writePipelineReference(paths, { run, settings }) {
  const preview = buildPromptPreview({ run, settings });
  const lines = [];
  lines.push(`# chunks-q-factual Generation System Reference: ${run}`);
  lines.push("");
  lines.push(`## Modes`);
  lines.push("");
  lines.push(`- Mode A Single-document: chunks + knowledge + within-document groups → individual questions + within-document group questions`);
  lines.push(`- Mode B Cross-document: multiple documents' chunks + knowledge + cross-document groups → cross-document group questions (context organized per document)`);
  lines.push("");
  lines.push(`## Generation branches (generationType)`);
  lines.push("");
  lines.push(`| generationType | scope | Source | Questions per plan |`);
  lines.push(`|---|---|---|---|`);
  lines.push(`| individual | single_document | upstream knowledge point (disposition eligible/conditional; exclude skipped) | 1 |`);
  lines.push(`| within_document_group | within_document | upstream knowledge group (decision accepted, ≥2 members) | 1 |`);
  lines.push(`| cross_document_group | cross_document | upstream cross-document knowledge group | 1 |`);
  lines.push("");
  lines.push(`## Compatibility aliases (display only; not used in generation)`);
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify({ generationTypeAliases: GENERATION_TYPE_ALIASES, legacyComplexity: LEGACY_COMPLEXITY_MAPPING, legacyGa: LEGACY_GA_MAPPING, generationTypes: GENERATION_TYPES }, null, 2));
  lines.push("```");
  lines.push("");
  lines.push(preview.markdown.replace(`# chunks-q-factual Prompt Preview: ${run}`, `## Prompts (single source of truth: server/prompts.js)`));
  fs.writeFileSync(paths.pipelineRef || paths.review.replace(/-q-review\.md$/, "-q-pipeline-prompts.md"), lines.join("\n"), "utf8");
}

module.exports = { writePipelineReference };
