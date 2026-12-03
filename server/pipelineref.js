"use strict";

/**
 * 三阶段流程参考文件：只包含
 *   1. Stage 1/2/3 的流程介绍
 *   2. 每阶段当前实际使用的提示词
 *   3. 三个问题视角（descriptive / relational / integrative）的定义与启用状态
 *
 * 不包含知识清单、问题、检查结果或运行日志；供人工快速理解当前版本的生成机制。
 */
const fs = require("fs");
const { KNOWLEDGE_ANALYSIS_PROMPT_EN, PERSPECTIVE_PLANNING_PROMPT_EN, KNOWLEDGE_QUESTION_PROMPT_EN } = require("./prompts");
const { PERSPECTIVES, enabledPerspectives, perspectivesBlock } = require("./ga");

function fenceFor(text) {
  const s = String(text || "");
  const longest = (s.match(/`+/g) || []).reduce((m, x) => Math.max(m, x.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

function promptSection(title, prompt, note = "") {
  const fence = fenceFor(prompt);
  return [
    `### ${title}`,
    "",
    note,
    "",
    fence + "text",
    String(prompt || "").trim(),
    fence,
    "",
  ].join("\n");
}

/**
 * @param {Object} p
 * @param {string} p.stem
 * @param {string} p.inputPath
 * @param {Object} p.settings
 * @param {string} [p.createdAt]
 * @returns {string} Markdown
 */
function buildPipelineReference({ stem, inputPath, settings, createdAt = new Date().toISOString() }) {
  const enabledNames = new Set(enabledPerspectives(settings).map((p) => p.name));
  const quota = Math.max(200, Number(settings?.taskConfig?.knowledgePointLength) || 2000);
  const lines = [];
  lines.push(`# chunks-q 三阶段流程与提示词 / Pipeline, Prompts and Perspectives: ${stem}`);
  lines.push("");
  lines.push(`- 生成时间 / created: ${createdAt}`);
  lines.push(`- 输入 / input: ${inputPath}`);
  lines.push(`- 语言 / language: English prompts`);
  lines.push(`- Stage 1 配额口径: 每 ${quota} 字符约 1 个知识点（引导值，不是硬性配额）`);
  lines.push(`- 视角启用 / perspectives enabled: ${enabledNames.size}/${PERSPECTIVES.length}（${[...enabledNames].join(", ") || "none"}）`);
  lines.push("");
  lines.push("> 本文件只包含三阶段流程、当前提示词与三视角定义；不含知识清单、问题、检查结果或运行日志。Stage 4 为人工审阅，没有 LLM 提示词，因此不展开。");
  lines.push("");

  lines.push("## 1. 三阶段流程");
  lines.push("");
  lines.push("### Stage 1 — 科学内容分析与知识提取");
  lines.push("");
  lines.push("输入：单个 chunk 正文。输出：结构化知识清单（`chunk_overview`、`knowledge_inventory`、`knowledge_relations`）。按字符数给出知识点提取的引导配额；只提取原文支持的科学知识，不做问题生成。");
  lines.push("");
  lines.push("### Stage 2 — 问题视角规划");
  lines.push("");
  lines.push("输入：chunk 正文 + Stage 1 知识清单 + 三个视角定义。输出：每个知识目标推荐哪些视角（可为 0 个、1 个或多个），以及被排除的低价值目标。本阶段不生成问题。");
  lines.push("");
  lines.push("### Stage 3 — 知识驱动问题生成");
  lines.push("");
  lines.push("输入：chunk 正文 + Stage 1 知识清单 + Stage 2 视角规划。只执行被推荐的规划项，输出 `{perspective, knowledge_targets, question}`；不执行未推荐的视角。");
  lines.push("");
  lines.push("### Stage 4 — 人工审阅（无提示词）");
  lines.push("");
  lines.push("生成完成后进入 `awaiting_manual_review`；人工接受/拒绝/编辑，之后可选手动重合度复核并完成审阅。本阶段不调用 LLM 提示词，因此不包含提示词正文。");
  lines.push("");

  lines.push("## 2. 每阶段提示词（当前版本）");
  lines.push("");
  lines.push(promptSection("Stage 1 prompt — Scientific Content Analysis and Knowledge Mapping", KNOWLEDGE_ANALYSIS_PROMPT_EN));
  lines.push(promptSection("Stage 2 prompt — Scientific Question Perspective Planning", PERSPECTIVE_PLANNING_PROMPT_EN, "说明：运行时 `{{perspectivesBlock}}` 会注入下方第 3 节的三视角定义；`{{inventory}}` 注入 Stage 1 知识清单，`{{text}}` 注入 chunk 正文。"));
  lines.push(promptSection("Stage 3 prompt — Knowledge-driven Question Generation", KNOWLEDGE_QUESTION_PROMPT_EN, "说明：运行时 `{{inventory}}`/`{{plan}}`/`{{text}}` 分别注入知识清单、视角规划与 chunk 正文。"));

  lines.push("## 3. 三个问题视角");
  lines.push("");
  lines.push("| 视角 | 名称 | 当前状态 |");
  lines.push("|---|---|---|");
  for (const p of PERSPECTIVES) {
    const custom = (settings?.perspectives || []).find((x) => x && x.name === p.name);
    const enabled = enabledNames.has(p.name);
    lines.push(`| ${p.name} | ${p.label} | ${enabled ? "启用" : "停用"} |`);
  }
  lines.push("");
  for (const p of PERSPECTIVES) {
    const custom = (settings?.perspectives || []).find((x) => x && x.name === p.name);
    const prompt = (custom && custom.prompt) || p.prompt;
    const enabled = enabledNames.has(p.name);
    lines.push(`### ${p.name} — ${p.label}`);
    lines.push("");
    lines.push(`- 状态: ${enabled ? "启用" : "停用"}`);
    lines.push(`- 定义: ${(p.prompt || "").split("\n")[0] || ""}`);
    lines.push("");
    lines.push(promptSection(`Perspective prompt: ${p.name}`, prompt));
  }

  lines.push("## 4. 三视角注入块（Stage 2 运行时实际内容）");
  lines.push("");
  const block = perspectivesBlock(settings);
  const fence = fenceFor(block);
  lines.push(fence + "text");
  lines.push(block || "(no enabled perspectives)");
  lines.push(fence);
  lines.push("");
  return lines.join("\n");
}

function writePipelineReference(file, data) {
  fs.writeFileSync(file, buildPipelineReference(data), "utf8");
  return file;
}

module.exports = { buildPipelineReference, writePipelineReference };
