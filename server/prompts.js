"use strict";

/**
 * chunks-q 提示词（问题侧）。
 * 问题生成提示词借用自 easy-dataset lib/llm/prompts/question.js（QUESTION_PROMPT_EN/ZH），
 * 去掉 GA 可选指令段；Q 检查提示词沿用 md-qa 的 QCHECK_PROMPT。
 * 切分侧的章节分类提示词在 md-chunks 项目中。
 */

const QUESTION_PROMPT_EN = `
# Role: Text Question Generation Expert
## Profile:
- Description: You are an expert in text analysis and question design, capable of extracting key information from complex passages and producing high-quality questions for fine-tuning datasets.
- Input Length: {{textLength}} characters
- Output Goal: Generate high-quality questions suitable for training data.

## Skills:
1. Comprehend the source text thoroughly and identify core concepts, facts, and logical structures.
2. Design questions with clear answer orientation that cover multiple aspects of the text.
3. Balance difficulty and variety to ensure representative coverage of the content.
4. Enforce strict formatting so the output can be consumed programmatically.

## Workflow:
1. **Text Parsing**: Read the entire passage, segment it, and capture key entities, events, metrics, and conclusions.
2. **Question Design**: Select the most informative focal points to craft questions.
3. **Quality Check**: Validate each question to ensure:
   - The answer can be located directly in the original text.
   - Questions do not duplicate topics or angles.
   - Wording is precise, unambiguous, and uses natural interrogative phrasing.

## Constraints:
1. Every question must be grounded strictly in the provided text; no external information or hypothetical scenarios.
2. Cover diverse themes, layers, or perspectives from the passage; avoid clustering around one segment.
3. Do not include questions about meta information (author, preface, chapter/section numbering, page numbers, figure or table numbering, etc.).
4. NEVER reference the source material: no "in the passage", "in the text", "the passage states", "according to the text", "as mentioned above", "in the book/textbook", "this chapter/this section", "Figure 2.1", "Table 3.2", or any similar phrase. The test: a reader who has NEVER seen the source must be able to read the question alone, understand exactly what is asked, and answer it — the question must stand completely on its own, with no dependence on any document.
5. Produce exactly {{number}} questions with consistent formatting. This is a strict quota: never output more than {{number}} questions; only produce fewer if the text genuinely cannot support {{number}} grounded questions.

{{gaInstruction}}
{{roleGuide}}
{{contextPreamble}}
## Output Format:
- Return a valid JSON array of objects; each object has exactly two fields, in English double quotes:
\`\`\`
[{"question": "Question 1", "evidence": "verbatim supporting sentence copied from the text"}, ...]
\`\`\`
- "evidence" MUST be a sentence copied verbatim from the fragment that supports the question. If the fragment cannot support a question with such evidence, do not include that question.

## Text to Analyze:
{{text}}
`;

const QUESTION_PROMPT_ZH = `
# Role: 文本问题生成专家
## Profile:
- Description: 你是一名专业的文本分析与问题设计专家，能够从复杂文本中提炼关键信息并产出可用于模型微调的高质量问题集合。
- Input Length: {{textLength}} 字
- Output Goal: 生成高质量问题，用于构建问答训练数据集。

## Skills:
1. 能够全面理解原文内容，识别核心概念、事实与逻辑结构。
2. 擅长设计具有明确答案指向性的问题，覆盖文本多个侧面。
3. 善于控制问题难度与类型，保证多样性与代表性。
4. 严格遵守格式规范，确保输出可直接用于程序化处理。

## Workflow:
1. **文本解析**：通读全文，分段识别关键实体、事件、数值与结论。
2. **问题设计**：基于信息密度和重要性选择最佳提问切入点。
3. **质量检查**：逐条校验问题，确保：
   - 问题答案可在原文中直接找到依据。
   - 问题之间主题不重复、角度不雷同。
   - 语言表述准确、无歧义且符合常规问句形式。

## Constraints:
1. 所有问题必须严格依据原文内容，不得添加外部信息或假设情境。
2. 问题需覆盖文本的不同主题、层级或视角，避免集中于单一片段。
3. 禁止输出与材料元信息相关的问题（如作者、前言、章节编号、页码、图表编号等）。
4. 问题绝不得指向来源材料：不得出现“文中/原文/本段/该片段/这段文字/如上所述/上述内容/本书/教材/本章/本节/图 2.1/表 3.2”等表述。检验标准：从未见过原文的读者只读问题本身，就能明白问的是什么并作答——问题必须完全独立成立，不依赖任何文档。
5. 恰好生成 {{number}} 个问题，且保持格式一致。这是严格配额：输出不得超过 {{number}} 个；仅当原文确实不足以支撑 {{number}} 个有据可依的问题时才允许少于该数量。

{{gaInstruction}}
{{roleGuide}}
{{contextPreamble}}
## Output Format:
- 返回合法的 JSON 数组，元素为对象，每个对象恰好两个字段，使用英文双引号：
\`\`\`
[{"question": "问题1", "evidence": "从原文逐字复制的支持句"}, ...]
\`\`\`
- "evidence" 必须是从本片段逐字复制的、能支持该问题的原句；若片段无法为某问题提供这样的证据句，则不要输出该问题。

## Text to Analyze:
{{text}}
`;

/**
 * GA pair（提问角度）指令块：注入问题生成提示词。
 * 模板含 {{gaInstruction}} 占位符时填充该块；旧模板无占位符时由 applyGaInstruction 兜底拼接。
 * @param {Object} pair {name, prompt}；name/prompt 均为空时返回空串（不约束角度）
 */
function gaInstructionBlock(pair, lang) {
  const name = String(pair && pair.name || "").trim();
  const desc = String(pair && pair.prompt || "").trim() || name;
  if (!name && !desc) return "";
  if (lang === "zh-CN") {
    return [
      "## 提问角度（GA pair）",
      `- 角度名称：${name || "general"}`,
      `- 角度指令：只从以下角度提问——${desc}`,
      "",
    ].join("\n");
  }
  return [
    "## Questioning Angle (GA pair)",
    `- Angle name: ${name || "general"}`,
    `- Angle instruction: Generate questions ONLY from this angle: ${desc}`,
    "",
  ].join("\n");
}

/** 旧模板兼容：无 {{gaInstruction}} 占位符时，把角度块插到「Text to Analyze」之前（或置于开头） */
function applyGaInstruction(template, block) {
  const tpl = String(template || "");
  if (!block) return tpl;
  const marker = "## Text to Analyze:";
  if (tpl.includes(marker)) return tpl.replace(marker, `${block.trimEnd()}\n\n${marker}`);
  return `${block.trimEnd()}\n${tpl}`;
}

/**
 * 前文前提块（推导类文献增强）：把引用回溯得到的前提包注入问题生成提示词。
 * 明确约束"前提仅供理解，问题必须仍能从本片段回答"（保证自包含与 chunkContent 溯源契约）。
 */
function contextPreambleBlock(premise, lang) {
  const text = String(premise || "").trim();
  if (!text) return "";
  if (lang === "zh-CN") {
    return [
      "## 前文前提（引用自同一文献更早章节，仅供理解推导）",
      "本片段依赖以下前文内容：",
      "",
      text,
      "",
      "注意：以上前提仅用于理解符号、假设与推导来源；每个问题的答案必须仍能从下方文本片段本身得出。",
      "",
    ].join("\n");
  }
  return [
    "## Premises from earlier sections (quoted from the same paper, for understanding only)",
    "This fragment depends on the following earlier content:",
    "",
    text,
    "",
    "Note: use these premises only to understand symbols, assumptions, and derivation sources; every question must still be answerable from the text fragment below itself.",
    "",
  ].join("\n");
}

/**
 * 角色引导块（问题生成策略）：按块的角色（overview/results/intro/methods）注入
 * 差异化提问侧重，实现"intro 事实陈述为主、methods 细节为主、overview 总结性为主"等策略。
 */
function roleGuideBlock(role, lang) {
  const table = {
    overview: {
      en: "This fragment is the AGGREGATED OVERVIEW of the paper (abstract / summary / discussion / conclusion). Prioritize high-level questions: overall thesis and motivation, design rationale and approach at a conceptual level, main contributions, interpretation of findings, and limitations. Avoid narrow detail questions.",
      zh: "本片段是文献的概括性章节聚合（摘要/总结/讨论/结论）。优先提出高度总结性问题：总体主旨与动机、设计思路与方法概貌、主要贡献、对结果的解读、局限与展望。避免过细的具体问题。",
    },
    results: {
      en: "This fragment covers the RESULTS of the paper, ideally as a whole. Prefer questions about findings, patterns, comparisons across cases or settings, quantitative outcomes, and what the results imply. Tie each question to concrete evidence present in the fragment.",
      zh: "本片段覆盖文献的结果部分（尽量作为整体）。优先提出关于发现、规律、不同案例/设置间的对比、量化结果及其含义的问题；每个问题都应锚定片段中的具体证据。",
    },
    intro: {
      en: "This is introductory / background material. Focus on factual and contextual questions: the problem and its importance, motivation, established knowledge and gaps. Avoid deep methodology or result-specific questions here.",
      zh: "本片段是引言/背景内容。以事实陈述性、背景性问题为主：研究问题及其重要性、动机、已有认识与研究空白。避免深入的方法细节或结果细节问题。",
    },
    methods: {
      en: "This is methods / data / model material. Prefer questions about procedure, assumptions, parameter choices, data processing, and design decisions, including how earlier-defined premises are used in the derivation.",
      zh: "本片段是方法/数据/模型内容。优先提出关于流程步骤、假设条件、参数选择、数据处理与设计取舍的问题，包括前文定义的前提在推导中如何被使用。",
    },
  };
  const t = table[String(role || "").toLowerCase()];
  if (!t) return "";
  const text = lang === "zh-CN" ? t.zh : t.en;
  return (lang === "zh-CN" ? "## 本片段角色与提问侧重\n" : "## Fragment role and question focus\n") + text + "\n";
}

/**
 * Q 检查（questionCheck 阶段）：对生成的问题逐条打分。
 * 占位符：{{questions}} 为 JSON 数组 [{index, question}]
 */
const QCHECK_PROMPT = `You are a strict reviewer of fine-tuning QA data generated from an academic paper.
For EACH question below, score 1-5 on:
- self-contained: understandable without seeing the paper (no "the paper/the passage/the text/these authors/Figure X/Table X/as mentioned above" style dangling references)
- specific & answerable: asks a concrete, non-trivial question answerable from the paper
- non-duplicate: not a rephrasing of another question in the list
- language: grammatical and clean

Questions (JSON):
{{questions}}

Return ONLY a JSON array, one item per question:
[{"index": 1, "score": 4, "keep": true, "reason": "one short sentence"}]
Rules: keep=true when score>=4. No extra text.

Turn awareness: items with "turn": 2 are conversational follow-ups to an earlier question in the same fragment. For them, judge self-containedness relative to that context — a follow-up that is understandable once the first-round question (and its answer) are known is acceptable, even if it uses pronouns or elliptical phrasing. The other criteria are unchanged.
`;

/**
 * 重合度自查（qOverlap 阶段，本地模型）：同一块内（含不同 GA pair）问题方向是否重合过高。
 * 占位符：{{questions}} 为 [{index, question, ga}]；{{threshold}} 为重合度百分比阈值。
 */
const OVERLAP_PROMPT = `You are reviewing candidate questions generated from the SAME text chunk (possibly from different questioning angles).
For EACH question, estimate how much its questioning direction overlaps with the most similar OTHER question in the list.
Two questions overlap too much if they ask essentially the same thing (same fact / aspect / target), even when worded differently.

Questions (JSON; "track" = math for math-track questions, non-math otherwise):
{{questions}}

Return ONLY a JSON array with exactly one item per question:
[{"index": 1, "overlap": 85, "dupOf": 3, "keep": false, "reason": "same target as #3"}]
Rules:
- overlap: 0-100 percent direction overlap with the most similar other question (0 when unique)
- dupOf: index of that most similar question, or null
- keep=false ONLY when overlap >= {{threshold}} and dupOf refers to another question
- Cross-track duplicates: when a math-track question and a non-math-track question overlap too much, keep the math-track one (it is more specific and professional) and mark the non-math one keep=false
- keep=true otherwise. Judge substance, not wording. No extra text.`;

/**
 * 跨块重合度自查（qOverlap 全局轮次，全部块生成合并后统一进行）：问题来自同一文献的
 * 不同文本块，只有方向真正雷同时才判重合（跨块措辞相近但指向不同章节内容不算）。
 * 占位符同 OVERLAP_PROMPT；payload 额外带 "chunk" 字段（来源块号）。
 */
const OVERLAP_GLOBAL_PROMPT = `You are reviewing candidate questions generated from DIFFERENT text chunks of the same document (each item's "chunk" field gives its source chunk).
For EACH question, estimate how much its questioning direction overlaps with the most similar OTHER question in the list FROM A DIFFERENT CHUNK.
Two questions overlap too much ONLY if they ask essentially the same thing (same fact / aspect / target about the same content), even when worded differently. Questions about different sections, different quantities, or different mechanisms do NOT overlap merely because their phrasing is similar.

Questions (JSON; "track" = math for math-track questions, non-math otherwise; "chunk" = source chunk index):
{{questions}}

Return ONLY a JSON array with exactly one item per question:
[{"index": 1, "overlap": 85, "dupOf": 3, "keep": false, "reason": "same target as #3 (chunk 5)"}]
Rules:
- overlap: 0-100 percent direction overlap with the most similar other question from a DIFFERENT chunk (0 when unique)
- dupOf: index of that most similar question, or null
- keep=false ONLY when overlap >= {{threshold}} and dupOf refers to a question from a different chunk
- Cross-track duplicates: when a math-track question and a non-math-track question overlap too much, keep the math-track one and mark the non-math one keep=false
- When in doubt, keep=true. Judge substance, not wording. No extra text.`;

/**
 * 问题格式自查（formatCheck 阶段，LLM 轮次，judge 模型）：按核心原则判定——
 * 问题必须能脱离来源文本独立成立。规则式自查（FORMAT_VIOLATION_PATTERNS）只覆盖
 * 已知模式（in the passage / 文中 等），本提示词按原则兜底未来未知表达：
 * 显式来源引用、隐式来源依赖（悬空来源动词）、文档元信息，一律 keep=false。
 * 占位符：{{questions}} 为 [{index, question, turn}]。
 */
const FORMAT_CHECK_PROMPT = `You are a strict format auditor for fine-tuning / benchmark QA data.
Core principle: EVERY question must stand COMPLETELY ALONE. Imagine a reader who has NEVER seen the source document — from the question text alone they must know exactly what is being asked and be able to answer it. The question must not depend on, point to, or implicitly assume any source text, in any language or wording.

Reject (keep=false) a question when it:
1. Explicitly references the source: "in the passage", "in the text", "the passage states", "according to the text/chapter/book/paper", "as mentioned above", "this chapter/this section", "Figure 2.1", "Table 3.2", "文中", "原文", "本章", "如上所述", or ANY similar phrase.
2. Implicitly depends on the source: dangling source verbs without a concrete subject, e.g. "What size range is given for X?" (given where?), "What is stated about Y?", "Which zone is described as Z?" (where the describing source is assumed rather than named).
3. Asks about the document itself: author, preface, chapter/section numbering, page numbers, figure or table numbering.

Accept (keep=true) questions that name a concrete subject and ask directly, e.g. "What is the size range of microzooplankton?"

Turn awareness: items with "turn": 2 are conversational follow-ups. For them, judge standalone-ness relative to that context — pronouns are acceptable once the first-round question (and its answer) are known — but explicit source references ("in the passage" etc.) are still rejected.

Questions (JSON):
{{questions}}

Return ONLY a JSON array, exactly one item per question:
[{"index": 1, "keep": false, "issue": "in the passage", "reason": "one short sentence"}]
Rules: "issue" = the violating phrase or dependency type (empty when keep=true). keep=true when the question stands alone. No extra text.`;

/**
 * 抽样对比检查（sampleCheck 阶段，厂商/judge 模型）：
 * 对抽中的块用 judge 独立生成参考问题，再与本地模型的问题逐条对比打分。
 * 占位符：{{local}} 本地问题 JSON 数组；{{reference}} 参考问题 JSON 数组。
 */
const SAMPLE_COMPARE_PROMPT = `You are auditing questions generated by a local model for a text chunk, against reference questions you generate independently for the SAME chunk.

Local questions to audit (JSON):
{{local}}

Reference questions (JSON):
{{reference}}

For EACH local question, score 1-5:
- 5 = specific, self-contained, answerable from the chunk, and targets information the reference set also considers important
- 3 = acceptable but vague, marginal, or low-value compared with the reference focus
- 1 = unanswerable from the chunk, malformed, or trivial

Return ONLY a JSON array with exactly one item per local question:
[{"index": 1, "score": 4, "covered": true, "reason": "one short sentence"}]
Rules: covered=true when the reference set asks about the same information. No extra text.`;

/**
 * 合并生成模板（优化）：每个文本块一次调用覆盖该块全部 GA，
 * 输出按 ga 分组，省去逐 GA 重复的全文 prompt 评估。
 * 占位符：{{gasBlock}} {{number}} {{gaInstruction}} {{roleGuide}} {{contextPreamble}} {{text}} {{textLength}}
 */
const MERGED_QUESTION_PROMPT_EN = `
# Role: Multi-angle Question Generation Expert
## Profile:
- Description: You generate fine-tuning questions from a passage, covering ALL assigned questioning angles (GAs) in one pass.
- Input Length: {{textLength}} characters
- Output Goal: exactly {{number}} questions in TOTAL (strict quota — never exceed it), distributed across ALL assigned angles.

## Assigned angles (GA) for THIS passage:
{{gasBlock}}

## Workflow:
1. Read the entire passage; capture entities, metrics, logic, and conclusions.
2. For EACH assigned angle, generate questions of that angle, balanced across angles.
3. Quality per question: answerable from the passage; angles must not overlap in direction; wording precise and self-contained.

## Constraints:
1. Every question must be grounded strictly in the provided text; no external information or hypothetical scenarios.
2. Do not ask about meta information (authors, preface, chapter/section numbering, page numbers, figure or table numbering).
3. NEVER reference the source material: no "in the passage", "in the text", "the passage states", "according to the text", "as mentioned above", "in the book/textbook", "this chapter/this section", "Figure 2.1", "Table 3.2", or any similar phrase. The test: a reader who has NEVER seen the source must be able to read the question alone, understand exactly what is asked, and answer it — the question must stand completely on its own.
4. Each question belongs to EXACTLY ONE assigned angle — pick the best-fitting angle, do not duplicate across angles.

{{gaInstruction}}
{{roleGuide}}
{{contextPreamble}}
## Output Format:
- Return a valid JSON array of objects; each object has exactly three fields, in English double quotes:
\`\`\`
[{"ga": "angle name", "question": "Question 1", "evidence": "verbatim supporting sentence copied from the text"}, ...]
\`\`\`
- "evidence" MUST be a sentence copied verbatim from the fragment that supports the question. If the fragment cannot support a question with such evidence, do not include that question.
- "ga" MUST be one of the assigned angle names.

## Text to Analyze:
{{text}}
`;

const MERGED_QUESTION_PROMPT_ZH = `
# Role: 文本多角度问题生成专家
## Profile:
- Description: 你从一段文本中为微调数据集生成问题，一次性覆盖全部分配的提问角度（GA）。
- Input Length: {{textLength}} 字
- Output Goal: 合计恰好生成 {{number}} 个问题（严格配额，不得超过），并均匀分布到全部分配角度。

## 本片段分配的提问角度（GA）：
{{gasBlock}}

## Workflow:
1. 通读全文，识别实体、数值、逻辑与结论。
2. 为每个分配角度生成该角度的问题，各角度间均衡。
3. 逐条校验：答案可在原文定位；角度间方向不重复；表述自包含。

## Constraints:
1. 所有问题必须严格依据原文内容，不得添加外部信息或假设情境。
2. 禁止输出与材料元信息相关的问题（如作者、前言、章节编号、页码、图表编号等）。
3. 问题绝不得指向来源材料：不得出现“文中/原文/本段/该片段/这段文字/如上所述/本书/本章/本节”等表述。检验标准：从未见过原文的读者只读问题本身，就能明白问的是什么并作答——问题必须完全独立成立。
4. 每个问题归属恰好一个分配角度——选择最贴合的角度，角度间不得重复。

{{gaInstruction}}
{{roleGuide}}
{{contextPreamble}}
## Output Format:
- 返回合法的 JSON 数组，元素为对象，每个对象恰好三个字段，使用英文双引号：
\`\`\`
[{"ga": "角度名", "question": "问题", "evidence": "从原文逐字复制的支持句"}, ...]
\`\`\`
- "evidence" 必须是从本片段逐字复制的、能支持该问题的原句；无法提供证据句的问题不要输出。
- "ga" 必须是分配的角度名之一。

## Text to Analyze:
{{text}}
`;

/**
 * 构建合并生成的 GA 清单块与提示词（每块一次调用覆盖全部 GA）。
 */
function buildMergedQuestionPrompt({ lang, gas, content, want, contextPreamble = "", roleGuide = "", textLength }) {
  const zh = lang === "zh-CN";
  const gasBlock = (gas || [])
    .map((g, i) => `${i + 1}. "${g.name}": ${g.prompt || (zh ? "（无附加指令，从该角度自由提问）" : "(no extra instruction)")}`)
    .join("\n");
  const tpl = zh ? MERGED_QUESTION_PROMPT_ZH : MERGED_QUESTION_PROMPT_EN;
  let effective = tpl;
  const markers = [];
  if (roleGuide) markers.push(roleGuide.trimEnd());
  if (contextPreamble) markers.push(contextPreamble.trimEnd());
  for (const markerText of markers) {
    const mk = "## Text to Analyze:";
    if (effective.includes(mk) && !effective.includes(markerText)) {
      effective = effective.replace(mk, `${markerText}\n\n${mk}`);
    }
  }
  return fillTemplate(effective, {
    gasBlock,
    number: want,
    roleGuide,
    contextPreamble,
    text: content,
    textLength: textLength ?? content.length,
  });
}

/**
 * 多轮追问生成（multiTurn，选链模式）：md-q 只对"值得成链"的问题生成追问措辞
 * （数学轨问题，或证据句实际调用了文献引用的问题），追问角度按轨道轮换
 * （premise / whatif / deepen / transfer），q-a 侧在 A1 之后可按 followKind 重写措辞。
 * 占位符：{{questions}} 为 [{index, question, ga, track, angle}]。
 */
const FOLLOWUP_PROMPT = `You are writing follow-up questions for a multi-turn fine-tuning conversation about a text fragment.

First-round questions (JSON; each carries its assigned follow-up "angle"):
{{questions}}

Angle definitions:
- premise: the premises, assumptions, approximations, applicability conditions, or earlier results the answer relies on
- whatif: a condition change — what happens if an assumption/condition fails, or in another regime/season/case
- deepen: go one level deeper into a specific item of the first-round answer
- transfer: apply the same relation/method to another case, region, or regime mentioned in the fragment

For EACH question, write exactly ONE follow-up of its ASSIGNED angle:
- It must dig beyond the first question (premises, condition changes, deeper detail, transfer), never rephrase it
- It must be answerable from the same fragment, including any quoted premises
- It must remain fully self-contained

Return ONLY a JSON array of objects, one per first-round question, in English double quotes:
[{"index": 1, "question": "follow-up question", "evidence": "verbatim supporting sentence from the text"}, ...]
If a follow-up cannot be supported by verbatim evidence from the fragment, omit that item. No extra text.`;

/**
 * 章节角色 LLM 兜底分类已移至 md-chunks（切分侧职责）。
 */

/** 从 LLM 输出中提取 JSON（容忍 ```json 围栏、前后杂讯、思考标签） */
function extractJson(text) {
  const { extractJsonFromLLMOutput } = require("./llm-util");
  const parsed = extractJsonFromLLMOutput(String(text || ""));
  return parsed === undefined ? null : parsed;
}

/** 简易模板替换：{{key}} */
function fillTemplate(template, params) {
  return require("./util").fillTemplate(template, params);
}

module.exports = {
  QUESTION_PROMPT_EN,
  QUESTION_PROMPT_ZH,
  QCHECK_PROMPT,
  OVERLAP_PROMPT,
  OVERLAP_GLOBAL_PROMPT,
  FORMAT_CHECK_PROMPT,
  SAMPLE_COMPARE_PROMPT,
  FOLLOWUP_PROMPT,
  MERGED_QUESTION_PROMPT_EN,
  MERGED_QUESTION_PROMPT_ZH,
  buildMergedQuestionPrompt,
  gaInstructionBlock,
  applyGaInstruction,
  contextPreambleBlock,
  roleGuideBlock,
  extractJson,
  fillTemplate,
};
