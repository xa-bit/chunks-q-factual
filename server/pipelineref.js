"use strict";

/**
 * 十步复杂度架构参考文件：只包含流程、当前 LLM 提示词与复杂度定义；
 * 不含知识清单、问题、检查结果或运行日志。
 */
const fs = require("fs");
const {
  KNOWLEDGE_ANALYSIS_PROMPT_EN,
  INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN,
  PAIRWISE_RELATION_VALIDATION_PROMPT_EN,
  MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN,
  INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN,
  PAIRWISE_QUESTION_GENERATION_PROMPT_EN,
  MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN,
} = require("./prompts");

function fenceFor(text) {
  const s = String(text || "");
  const longest = (s.match(/`+/g) || []).reduce((m, x) => Math.max(m, x.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

function promptSection(title, prompt, note = "") {
  const fence = fenceFor(prompt);
  return [`### ${title}`, "", note, "", fence + "text", String(prompt || "").trim(), fence, ""].join("\n");
}

function buildPipelineReference({ stem, inputPath, settings, createdAt = new Date().toISOString() }) {
  const rel = settings?.pipeline?.relationshipAnalysis || {};
  const gen = settings?.pipeline?.generation || {};
  const quota = Math.max(200, Number(settings?.taskConfig?.knowledgePointLength) || 2000);
  const lines = [];
  lines.push(`# chunks-q 十步复杂度问题生成流程 / Complexity-driven Pipeline: ${stem}`);
  lines.push("");
  lines.push(`- 生成时间 / created: ${createdAt}`);
  lines.push(`- 输入 / input: ${inputPath}`);
  lines.push(`- Pipeline: complexity-driven · Step 1 配额: 每 ${quota} 字符约 1 个知识点（引导值）`);
  lines.push(`- 关系分析: ${rel.enabled !== false ? "启用" : "停用"} · 候选上限 ${rel.maxPairCandidates ?? 100} · 每目标邻居 ${rel.maxNeighborsPerTarget ?? 6} · 多知识组上限 ${rel.maxMultiGroups ?? 20}`);
  lines.push(`- 生成分支: individual=${gen.individual !== false ? "on" : "off"} · pairwise=${gen.pairwise !== false ? "on" : "off"} · multi=${gen.multiKnowledge !== false ? "on" : "off"} · concurrency=${gen.maxConcurrency ?? 1}`);
  lines.push("");
  lines.push("> 本文件只包含流程、当前 LLM 提示词与复杂度定义；不含知识清单、问题、检查结果或运行日志。Step 3/5/10 为确定性代码，不对应 LLM 提示词。");
  lines.push("");

  lines.push("## 1. 十步流程与依赖");
  lines.push("");
  lines.push("```text");
  lines.push("Step 1 Knowledge Extraction");
  lines.push("  → Step 2 Individual Value Assessment");
  lines.push("      ├─→ Step 7 Individual Generation (starts immediately)");
  lines.push("      └─→ Step 3 Pairwise Candidate Screening");
  lines.push("             → Step 4 Pairwise Relationship Validation");
  lines.push("                 ├─→ Step 8 Pairwise Generation");
  lines.push("                 └─→ Step 5 Multi-knowledge Candidate Discovery");
  lines.push("                        → Step 6 Multi-knowledge Integration Validation");
  lines.push("                             → Step 9 Multi-knowledge Generation");
  lines.push("Step 7 + 8 + 9 → Step 10 Question-only Format Check → Manual Review");
  lines.push("```");
  lines.push("");
  lines.push("### LLM / deterministic steps");
  lines.push("");
  lines.push("| Step | Role | Execution |");
  lines.push("|---|---|---|");
  lines.push("| 1 | Scientific knowledge extraction | LLM |");
  lines.push("| 2 | Individual question value assessment | LLM |");
  lines.push("| 3 | Pairwise candidate screening | deterministic code |");
  lines.push("| 4 | Pairwise relationship validation | LLM, batched |");
  lines.push("| 5 | Multi-knowledge candidate discovery | deterministic graph code |");
  lines.push("| 6 | Multi-knowledge integration validation | LLM, batched |");
  lines.push("| 7 | Level 1 individual question generation | LLM branch |");
  lines.push("| 8 | Level 2 pairwise question generation | LLM branch |");
  lines.push("| 9 | Level 3 multi-knowledge question generation | LLM branch |");
  lines.push("| 10 | Question-only format check | deterministic, optional LLM |");
  lines.push("");

  lines.push("## 2. 复杂度层级");
  lines.push("");
  lines.push("- **Level 1 — Individual Knowledge**：exactly one knowledge target；测试单个科学命题是否可独立理解。");
  lines.push("- **Level 2 — Pairwise Relationship**：exactly two validated knowledge targets；测试二者之间明确的科学关系。");
  lines.push("- **Level 3 — Multi-knowledge Integration**：at least three connected targets；整合必须必要，不能只是罗列事实或拼接低阶问题。");
  lines.push("");

  lines.push("## 3. 当前 LLM 提示词");
  lines.push("");
  lines.push(promptSection("Step 1 — Scientific Knowledge Extraction", KNOWLEDGE_ANALYSIS_PROMPT_EN));
  lines.push(promptSection("Step 2 — Individual Question Value Assessment", INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN, "Step 3 由确定性代码生成候选对，不需要 LLM 提示词。"));
  lines.push(promptSection("Step 4 — Pairwise Relationship Validation", PAIRWISE_RELATION_VALIDATION_PROMPT_EN, "候选对由 Step 3 批处理；每批约 15–25 对。"));
  lines.push(promptSection("Step 6 — Multi-knowledge Integration Validation", MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN, "候选组由 Step 5 从验证关系图确定性发现；每批约 5–10 组。"));
  lines.push(promptSection("Step 7 — Individual Question Generation", INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN));
  lines.push(promptSection("Step 8 — Pairwise Question Generation", PAIRWISE_QUESTION_GENERATION_PROMPT_EN));
  lines.push(promptSection("Step 9 — Multi-knowledge Question Generation", MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN));
  lines.push("## 4. Step 10 — Question-only Format Check");
  lines.push("");
  lines.push("默认使用确定性中文/英文来源指向与文档导航规则；可选 `FORMAT_CHECK_PROMPT` 作为第二层 LLM 检查。检查只接收问题文本，不接收 chunk、知识清单或关系图。");
  lines.push("");
  return lines.join("\n");
}

function writePipelineReference(file, data) {
  fs.writeFileSync(file, buildPipelineReference(data), "utf8");
  return file;
}

module.exports = { buildPipelineReference, writePipelineReference };
