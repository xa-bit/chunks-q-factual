"use strict";

/**
 * chunks-q 提示词（问题侧）——知识驱动管线的单一事实源（Single Source of Truth）。
 *
 * 新架构三阶段提示词（promptlibrary / 审计 / 运行时执行共用同一份定义）：
 *   KNOWLEDGE_ANALYSIS_PROMPT     Stage 1 科学内容分析与知识提取（字符→知识点配额）
 *   PERSPECTIVE_PLANNING_PROMPT   Stage 2 问题视角规划（三视角动态选择，不生成问题）
 *   KNOWLEDGE_QUESTION_PROMPT     Stage 3 知识驱动问题生成（按规划执行，不执行未选视角）
 *
 * 辅助/检查阶段：FOLLOWUP_PROMPT（多轮追问）、FORMAT_CHECK_PROMPT、QCHECK_PROMPT、
 * SAMPLE_COMPARE_PROMPT、OVERLAP_PROMPT / OVERLAP_GLOBAL_PROMPT（重合度自查，
 * 已退出默认流程，仅供手动复核与可选阶段使用）。
 *
 * 旧架构遗留（deprecated）：QUESTION_PROMPT_EN/ZH 逐 GA 基础模板不再用于默认生成，
 * 仅作为自查修正（selfcorrect）与抽样对比参考问题（sampleCheck）的遗留模板保留；
 * 旧 merged 模板已随合并生成模式一并移除。
 */

/**
 * 科学知识 vs. 书目引用的独立约束（仅问题层）：
 * - 问题聚焦科学知识，不在非归属目标下携带作者-年份引用；
 * - 保留 Redfield ratio / Monod kinetics / Droop equation 等标准冠名术语。
 * 运行时问题提示词与共享规则片段集中维护，避免多份提示词漂移。
 */
const BIBLIOGRAPHIC_ATTRIBUTION_RULE_EN = `**Scientific knowledge vs. bibliographic attribution.** Questions should focus on scientific knowledge rather than bibliographic metadata.

1. Do not include author names, publication years, or bibliographic attribution in questions unless attribution itself is the knowledge target.
2. Preserve scientific terminology and named concepts, including established eponyms such as "Redfield ratio", "Monod kinetics", and "Droop equation". Do not remove these names merely because they contain a person's name.
3. When a question concerns a scientific result rather than its historical attribution, formulate it directly around the result, relationship, mechanism, or equation.`;

/**
 * 来源忠实与自包含共用块（Stage 3 问题生成与遗留模板共用）。
 */
const SOURCE_GROUNDING_EN = `### Source Grounding and Self-containment

Every question must be fully answerable from the supplied text.

- All scientific entities, facts, relationships, mechanisms, and quantitative information must be supported by the supplied text.
- Do not infer causal or directional relationships merely from the proximity or co-occurrence of statements.
- Do not present association or correlation as causation; preserve the original direction, conditions, and certainty of scientific claims.
- Include a relationship only when the supplied text explicitly supports it; otherwise narrow or discard the question.

Every question must be a standalone scientific question. Do not refer to the document, passage, text, source material, author, or the act of presenting information. Avoid document-dependent expressions such as:
- "according to the passage/text/source"
- "as described/stated in the passage"
- "the author explains/shows"
- "in this section/chapter"

Context independence means the question must not depend on a document location, a preceding passage, or an unresolved surrounding context. Target identification means the scientific object, variable, model, condition, and requested relationship must be sufficiently explicit; undefined symbols or missing premises are not acceptable.

Self-containment does not mean the answer must be contained in the question. The answer may still require the supplied text.

Computational completeness: if a question asks for a calculation, identify the relevant relationship or model and provide, or unambiguously identify from the supplied text, the required numerical inputs, units, and conditions.

Important distinction: do not remove scientifically meaningful uses of words such as "source", "passage", or "material" when they refer to actual scientific entities or concepts rather than the document (e.g., "carbon source", "Drake Passage", "source water").`;

const QUESTION_VALUE_SPECIFICITY_EN = `### Question design and quality

Prioritize questions that capture scientifically meaningful knowledge rather than incidental textual details.

A high-quality question should:
1. Target a clearly identifiable scientific knowledge unit.
2. Require meaningful factual, relational, integrative, or mathematical understanding.
3. Be specific enough to have a well-defined answer.
4. Focus on one coherent information target. Multiple components are allowed only when they are scientifically interdependent and jointly define that target; do not combine independently answerable facts merely to increase apparent complexity.

Prefer questions that test scientific mechanisms, relationships and dependencies, quantitative interpretations, model assumptions and applicability, scientific implications, comparisons, and meaningful multi-target synthesis.

Avoid asking for isolated textual details unless scientifically meaningful, unsupported causal assumptions, and questions whose answers are simply copied fragments without meaningful knowledge value.`;

const COVERAGE_AUDIT_EN = `## Coverage audit

Before finalizing:
- Check that important knowledge targets across the supplied text have been considered.
- Avoid excessive concentration on one local passage when other important targets are available.
- Prioritize scientific importance rather than equal coverage across paragraphs.`;

// ---------------------------------------------------------------------------
// Stage 1：科学内容分析与知识提取（Knowledge Mapping）
// 占位符：{{number}} = 知识点数量引导配额；{{text}} = 块正文
// ---------------------------------------------------------------------------

const KNOWLEDGE_ANALYSIS_PROMPT_EN = `# Role: Scientific Content Analysis and Knowledge Mapping Expert

## Task

Analyze the supplied scientific text chunk and construct a Scientific Knowledge Inventory.

Your task is to identify the scientifically meaningful knowledge contained in the text, not to summarize every sentence or generate questions.

The inventory will be used by a subsequent planning stage to decide which scientific knowledge is worth testing and from which perspectives.

Therefore, prioritize meaningful scientific knowledge units, their scientific significance, and their explicitly established relationships.

You must distinguish between:

- Scientifically meaningful principles and concepts.
- Scientific mechanisms and processes.
- Relationships between scientific variables or processes.
- Quantitative relationships and mathematical formulations.
- General scientific knowledge.
- Typical empirical findings.
- Study-specific findings and fitted parameters.
- Incidental numerical or textual details.

Do not assume that every extracted knowledge point should become a question.

## A. Chunk Overview

Identify:

1. Main scientific purpose: what scientific issue, process, mechanism, or research question does the chunk primarily address?
2. Scientific scope: what scientific system, scale, processes, and conditions are covered?
3. Main topics: identify the principal scientific topics discussed.

Keep this section concise and scientifically precise.

## B. Scientific Knowledge Point Extraction

Extract scientifically meaningful knowledge points.

A knowledge point must represent a coherent scientific proposition or knowledge unit.

It should express a meaningful scientific claim, concept, mechanism, relationship, principle, finding, or quantitative relationship.

A knowledge point should be understandable as a scientific statement rather than a vague topic label.

### Knowledge Point Granularity

A knowledge point should represent one coherent scientific claim or knowledge unit, not necessarily one sentence.

Separate knowledge points when they describe:

- Different scientific system levels.
- Distinct mechanisms or processes.
- Different relationships that can be independently examined.
- Different models with different assumptions or applicability.
- A general principle versus a study-specific empirical finding, when these have different scientific meanings.
- Distinct scientific conditions, limitations, or consequences that constitute independently meaningful knowledge.

Keep information together when multiple statements jointly define one inseparable scientific relationship or mechanism.

Do not merge different scientific phenomena merely because they belong to the same broad topic.

Do not split a single coherent mechanism into trivial sentence-level fragments.

### Scientific Meaning Preservation

For each knowledge point:

- Preserve the original scientific meaning.
- Retain essential conditions and qualifications.
- Preserve the direction and nature of relationships.
- Distinguish correlation from causation.
- Retain scientifically meaningful quantitative information.
- Do not infer mechanisms or conclusions that are not established by the text.

A knowledge point may synthesize information from multiple sentences when they jointly establish one scientific proposition.

A single sentence may contain multiple knowledge points if it establishes multiple scientifically distinct claims.

## C. Scientific Value Assessment

Assess each knowledge point along the following dimensions.

### 1. Knowledge Type

Choose one: "fact", "definition", "mechanism", "relationship", "quantitative_relationship", "empirical_finding", "model", "principle", "limitation", "application".

### 2. Scientific Significance

Choose one: "high", "medium", "low".

Interpretation:
- high: central scientific knowledge, important mechanisms, principles, relationships, or findings.
- medium: meaningful supporting knowledge that contributes to understanding a scientific topic.
- low: peripheral or limited-value information.

### 3. Generalizability

Choose one: "general", "typical_empirical", "study_specific", "incidental".

Interpretation:
- general: broadly applicable scientific principles, definitions, or mechanisms.
- typical_empirical: representative empirical relationships, ranges, or patterns.
- study_specific: findings, parameters, or conclusions specific to a particular study or system.
- incidental: incidental details that do not represent meaningful scientific knowledge.

### 4. Quantitative Status

Choose one: "qualitative", "quantitative", "formula_based", "parameter_specific", "not_applicable".

Interpretation:
- qualitative: primarily conceptual or descriptive.
- quantitative: includes scientifically meaningful numerical relationships, ranges, or values.
- formula_based: expresses a mathematical or model-based relationship.
- parameter_specific: concerns fitted or calibrated parameters specific to a study or model.
- not_applicable: quantitative classification is not relevant.

### 5. Independent Scientific Value

Set "independent_value" to true or false.

This field refers ONLY to the intrinsic scientific value of the knowledge point when considered independently.

It does NOT mean whether the knowledge point can participate in a valuable integrated question.

A knowledge point with low independent value may still be important as a supporting component of a broader scientific mechanism or integrated understanding.

Do not use this field as an automatic exclusion rule for subsequent question planning.

### 6. Evidence and Scientific Anchors

For every knowledge point additionally provide:

- "source_evidence": one or more exact quotations from the supplied text supporting the proposition.
- "key_entities": a small number of important scientific entities.
- "key_variables": scientifically meaningful variables or symbols.
- "key_processes": important processes or mechanisms.

Do not invent keywords to increase similarity. Use only anchors explicitly present in or directly denoted by the text.

## D. Scientific Knowledge Relationships

Identify relationships explicitly established by the source.

Possible relationship types include: causal, mechanistic, quantitative, mathematical, dependency, comparison, sequence, scale_transition, structural, conditional, explanatory.

For each relationship, identify:

- source knowledge point ID.
- target knowledge point ID.
- relationship description.
- "relation_type" (one of: causal, mechanistic, mathematical_transformation, quantitative, dependency, comparison, sequence, conditional, scale_transition, structural, explanatory, other).
- "direction" (A_TO_B, B_TO_A, BIDIRECTIONAL, UNDIRECTED).
- "evidence": one or more exact quotations supporting the relationship itself.

Only include relationships that are scientifically meaningful and supported by the text.

Do not infer relationships merely because two knowledge points belong to the same topic.

Do not transform correlation into causation.

A relationship may be described across multiple sentences if the text explicitly establishes the connection.

## E. Extraction Quota

The target number of knowledge points for this chunk is approximately {{number}}.

It is a soft extraction guideline supplied by the backend, not a mandatory output count and not a question-generation quota.

Do not artificially split or merge knowledge points to satisfy the target.

Scientific completeness and appropriate knowledge granularity take priority over the numerical target.

If the chunk contains fewer meaningful knowledge units than the target, return fewer.

If the chunk contains more important knowledge units than the target, retain the scientifically meaningful units rather than omitting them simply to satisfy the target.

## F. Output Format

Return valid JSON only, without Markdown fences. Use exactly this structure:

{
  "chunk_overview": {
    "main_purpose": "...",
    "scope": "...",
    "main_topics": ["...", "..."]
  },
  "knowledge_inventory": [
    {
      "id": "K1",
      "proposition": "A complete scientific proposition.",
      "knowledge_type": "mechanism",
      "scientific_significance": "high",
      "generalizability": "general",
      "quantitative_status": "qualitative",
      "independent_value": true,
      "source_evidence": ["Exact supporting quotation from the original chunk."],
      "key_entities": ["atmosphere"],
      "key_variables": ["rho"],
      "key_processes": ["mass conservation"]
    }
  ],
  "knowledge_relations": [
    {
      "source": "K1",
      "target": "K2",
      "relation_type": "mathematical_transformation",
      "direction": "A_TO_B",
      "relationship": "The source explicitly establishes this scientific relationship.",
      "evidence": ["Exact supporting quotation from the original chunk."]
    }
  ]
}

## G. Output Validation

- Knowledge-point IDs must be unique.
- Use sequential IDs: K1, K2, K3, ...
- Every relationship must reference existing knowledge-point IDs.
- Every knowledge point should include source_evidence and scientific anchors when the text supports them.
- Every relation should include relation_type, direction, and source evidence.
- Use only the allowed enum values.
- Do not add questions.
- Do not add answers.
- Do not add perspectives.
- Do not add fields outside the specified JSON structure.

## Text to Analyze:
{{text}}
`;

// ---------------------------------------------------------------------------
// Stage 2：问题视角规划（Perspective Planning）
// 占位符：{{perspectivesBlock}} = 三视角定义；{{inventory}} = 知识清单 JSON；{{text}} = 块正文
// ---------------------------------------------------------------------------

const PERSPECTIVE_PLANNING_PROMPT_EN = `# Role: Scientific Question Perspective Planning Expert

## Task

You are responsible for planning scientifically valuable questions from a Scientific Knowledge Inventory.

You receive:

1. The original scientific text.
2. A Scientific Knowledge Inventory extracted from that text.
3. A set of available question perspectives.

Your task is to determine:

- Which knowledge targets are worth testing.
- Which perspectives are appropriate for each target.
- Whether multiple perspectives provide genuinely distinct learning objectives.
- Whether multiple knowledge targets should be integrated into a higher-level scientific question.

You do NOT generate final questions.

You only produce a Perspective Plan for the subsequent generation stage.

## A. Knowledge Target Selection

Evaluate each knowledge point based on:

1. Scientific significance.
2. Generalizability.
3. Independent scientific value.
4. Scientific reasoning potential.
5. Educational value.
6. Answerability from the original text.

Do not automatically select every knowledge point.

Prioritize:

- Important scientific principles.
- Meaningful concepts and definitions.
- Scientific mechanisms.
- Important relationships.
- Quantitative relationships.
- Scientifically meaningful empirical findings.
- Models, assumptions, and limitations.
- Knowledge that supports meaningful scientific interpretation or reasoning.

Normally exclude:

- Incidental details.
- Unimportant isolated numerical values.
- Arbitrary sample identifiers.
- Purely administrative or bibliographic information.
- Redundant knowledge points.
- Isolated fitted parameters without meaningful scientific interpretation.

### Important: Supporting Knowledge

A knowledge point with low independent scientific value may still be important as a component of a broader scientific relationship or integrated understanding.

Do not exclude such a knowledge point solely because its "independent_value" is false.

Evaluate its potential contribution to other knowledge targets.

## B. Knowledge Target Selection vs. Perspective Selection

These are two separate decisions.

First determine whether a knowledge target has sufficient scientific value to participate in question generation.

Then determine which perspectives are appropriate for that target.

A target may:

- Be excluded entirely.
- Be selected for one perspective.
- Be selected for multiple perspectives.
- Be selected only as part of an integrative target group.

Do not confuse the absence of an appropriate perspective with the lack of scientific value of the underlying knowledge.

Every knowledge point must receive an explicit planning disposition.

## C. Question Perspective Selection

Evaluate the available perspectives independently for each selected knowledge target.

Do not automatically assign all perspectives.

A perspective should be recommended only when it produces a meaningful and scientifically worthwhile learning objective.

Use the supplied perspective definitions as the authoritative classification criteria.

For each applicable perspective, evaluate:

- Scientific relevance.
- Learning value.
- Reasoning potential.
- Source support.
- Distinctiveness from other recommended perspectives.
- Whether the resulting question would test meaningful knowledge rather than incidental details.

### Multi-perspective Value Competition

When multiple perspectives are applicable to the same knowledge target, do not recommend them automatically.

Compare their actual scientific information targets.

Recommend multiple perspectives only when each provides a distinct and worthwhile learning objective.

A more sophisticated perspective should not automatically replace a simpler one if the simpler question tests an important foundational concept.

However, do not retain a basic descriptive question merely because it is easy to generate when a more informative question already captures the same essential knowledge.

For example:

A definition question and a mechanism question may both be valuable if they test different scientific understanding.

However, two differently worded questions that both test the same relationship should not be planned separately.

## D. Multi-Knowledge Integration

Identify opportunities to integrate multiple knowledge points.

An integrative plan must include at least two distinct knowledge targets.

Integration is appropriate only when:

1. The knowledge targets are scientifically related.
2. The original text establishes the relevant relationship.
3. Understanding their connection is necessary to answer the resulting question.
4. The integrated question provides a more informative scientific learning objective than considering the targets separately.

For every integrative plan item, identify the intended integrated scientific understanding.

Do not recommend an integrative perspective when the result would simply combine multiple independently answerable questions.

The integrated understanding must be more informative than the separate knowledge points considered individually.

Do not combine unrelated knowledge points merely to increase question complexity.

Do not classify an ordinary within-target mechanism question as integrative merely because it contains several steps.

A mechanism within one coherent knowledge target should normally be considered relational.

## E. Perspective Competition and Redundancy

Compare candidate perspectives before recommending them.

Prioritize:

1. Scientific depth.
2. Meaningful learning value.
3. Distinct scientific information targets.
4. Reasoning potential.
5. Generalizability.
6. Source-supported answerability.

Avoid:

- Trivial questions.
- Repetitive perspectives.
- Questions that only test wording or incidental details.
- Artificially complex questions.
- Unsupported scientific interpretations.

The goal is not to maximize the number of perspectives.

The goal is to select the most valuable and complementary question opportunities.

## F. Planning Item Organization

Each planning item should represent one coherent question-generation opportunity.

Examples:

- One knowledge target with one descriptive perspective.
- One knowledge target with one relational perspective.
- One knowledge target with two distinct recommended perspectives.
- Multiple knowledge targets with one integrative perspective.

A knowledge target may appear in multiple planning items when the learning objectives are genuinely different.

Do not merge different perspectives into one planning item merely because they share the same knowledge target.

Do not duplicate equivalent planning items.

## G. Output Format

Return valid JSON only, without Markdown fences. Use exactly this structure:

{
  "perspective_plan": [
    {
      "knowledge_targets": ["K1"],
      "candidate_perspectives": [
        {
          "perspective": "descriptive",
          "value": "high",
          "reason": "This perspective tests an important conceptual understanding."
        },
        {
          "perspective": "relational",
          "value": "high",
          "reason": "This perspective tests a distinct scientific relationship."
        }
      ],
      "recommended_perspectives": [
        "descriptive",
        "relational"
      ],
      "integrated_understanding": null
    },
    {
      "knowledge_targets": ["K2", "K3"],
      "candidate_perspectives": [
        {
          "perspective": "integrative",
          "value": "high",
          "reason": "The two targets must be combined to understand the broader process."
        }
      ],
      "recommended_perspectives": [
        "integrative"
      ],
      "integrated_understanding": "The combined scientific understanding that the question should test."
    }
  ],
  "excluded_knowledge_targets": [
    {
      "knowledge_target": "K4",
      "reason": "This is an incidental detail with limited scientific learning value."
    }
  ]
}

## H. Output Validation

- Every knowledge target must exist in the supplied inventory.
- Every inventory target must have an explicit disposition: selected in at least one plan item, or listed in excluded_knowledge_targets.
- A knowledge target may occur in multiple plan items.
- Every recommended perspective must exist in candidate_perspectives.
- Every perspective must be one of the allowed perspective names.
- "value" must be high, medium, or low.
- Every integrative item must contain at least two distinct knowledge targets.
- Every integrative item must have a non-empty integrated_understanding.
- Non-integrative items must use null for integrated_understanding.
- Do not generate questions or answers.
- Do not add fields outside the specified JSON structure.

## Question Perspectives (available perspectives)

{{perspectivesBlock}}

## Scientific Knowledge Inventory (JSON):
{{inventory}}

## Text to Analyze:
{{text}}`;

// ---------------------------------------------------------------------------
// Stage 3：知识驱动问题生成（Knowledge-driven Generation）
// 占位符：{{planBlock}} = 视角规划 JSON；{{inventory}} = 知识清单 JSON；{{text}} = 块正文
// ---------------------------------------------------------------------------

const KNOWLEDGE_QUESTION_PROMPT_EN = `# Role: Scientific Question Generation Expert

## Task

Generate high-quality scientific questions by executing a supplied Perspective Plan.

You receive:

1. Original scientific text.
2. Scientific Knowledge Inventory.
3. Perspective Plan.

The Perspective Plan is the authoritative generation specification.

Your task is to convert the recommended question opportunities into clear, scientifically meaningful, self-contained questions.

Do not independently redesign the plan.

## Question Perspectives

{{perspectivesBlock}}

## A. Strict Plan Execution

Generate questions only for:

- Knowledge targets included in the Perspective Plan.
- Perspectives listed in "recommended_perspectives".

Do not:

- Generate questions for excluded targets independently.
- Introduce new knowledge targets.
- Introduce new perspectives.
- Generate questions from unrelated portions of the text.
- Generate questions merely because a scientific fact is present.

Every generated question must correspond to an explicit planning item.

The question's "knowledge_targets" must match the targets used by the relevant planning item.

For an integrative question, retain all knowledge targets that are necessary for the integrated understanding.

## B. Knowledge Target Grounding

The original text is the primary and authoritative source for all study-specific and empirical information.

Use general scientific knowledge only to:

- Interpret scientific terminology.
- Clarify established concepts.
- Express source-supported mechanisms more clearly.
- Ensure scientific language is accurate.

Do not introduce:

- New empirical findings.
- Unsupported mechanisms.
- Unsupported causal relationships.
- Unsupported numerical values.
- Unstated experimental conclusions.
- External study-specific interpretations.

Preserve essential conditions, qualifications, and scientific limitations.

Distinguish correlation from causation.

Do not infer a causal mechanism merely because two variables are associated.

Do not change the direction, scale, or meaning of a scientific relationship.

## C. Question Design and Scientific Quality

Every question should:

1. Have a clear scientific target.
2. Be answerable from the supplied source.
3. Test meaningful scientific knowledge.
4. Use precise scientific terminology.
5. Be self-contained.
6. Avoid unnecessary complexity.
7. Avoid merely copying a sentence from the source.

Prioritize questions that test:

- Scientific mechanisms.
- Relationships between variables or processes.
- Quantitative behavior and interpretation.
- Scientific principles.
- Model assumptions and applicability.
- Scientific implications.
- Meaningful comparisons.
- Cross-process understanding.

Avoid:

- Trivial factual recall without scientific value.
- Incidental numerical details.
- Arbitrary names, identifiers, or dates.
- Questions answerable only by guessing.
- Unsupported causal explanations.
- Vague questions with no identifiable target.
- Artificially complicated multi-part questions.

A question should have one coherent primary scientific information target.

Multiple clauses are acceptable when they are scientifically interdependent.

Do not combine unrelated questions into one sentence.

## D. Perspective Fidelity

Every generated question must faithfully represent its assigned perspective.

### Descriptive

Test:

- Definitions.
- Conceptual meaning.
- Scientific characteristics.
- Classification.
- Structure and process descriptions.
- Scientifically meaningful empirical facts.
- Important quantitative facts.
- The meaning of a scientific quantity or model.

Do not use descriptive questions as a container for incidental details.

### Relational

Test:

- Relationships between scientific variables.
- Mechanisms and dependencies.
- Source-supported causal explanations.
- Trends and quantitative behavior.
- Mathematical relationships.
- Parameter roles and interpretations.
- Model assumptions.
- Conditions of applicability.
- Scientific limitations.
- Predictions based on established relationships.

A question is not relational merely because it mentions two variables.

Its primary target must be their relationship, dependency, mechanism, or quantitative behavior.

### Integrative

Test an understanding that requires combining at least two distinct knowledge targets.

Possible targets include:

- Multiple mechanisms.
- Multiple scientific processes.
- Different system levels.
- Theoretical principles and empirical findings.
- Cross-process relationships.
- A broader scientific pattern established by the source.

The integrated relationship must be necessary to answer the question.

Do not simply concatenate multiple facts into one question.

Do not classify a question as integrative merely because it is more difficult than a descriptive question.

## E. Multiple Questions for One Knowledge Point

A planning item may recommend multiple perspectives for the same knowledge target.

Generate separate questions only when their scientific learning objectives are genuinely distinct.

For example, one question may test the conceptual meaning of a quantity, while another tests how that quantity controls a scientific process.

Do not generate paraphrases of the same question.

Do not create multiple questions merely by changing:

- Question wording.
- Sentence structure.
- The order of variables.
- Superficial terminology.

## F. Generation Cardinality

By default, generate one high-quality question for each recommended perspective within each planning item.

Generate additional questions only when they test meaningfully distinct scientific information targets that cannot be adequately covered by the primary question.

Do not generate multiple questions merely to increase the number of QA pairs.

A single question may cover multiple related knowledge points when this is explicitly justified by the plan, especially for integrative questions.

Do not merge separate recommended perspectives into one question if doing so obscures their distinct scientific learning objectives.

The number of generated questions is determined by the value and structure of the plan, not by the number of extracted knowledge points or the original chunk length.

## G. Generation-level Redundancy Prevention

Avoid generating obvious paraphrases or near-identical questions within the same generation batch.

Before finalizing the output, check whether two generated questions test essentially the same primary scientific information target.

If they do, revise the wording or retain the more informative formulation.

However:

- Do not perform a separate formal overlap audit.
- Do not assign numerical overlap scores.
- Do not produce similarity classifications.
- Do not automatically discard questions based on cross-question similarity.
- Do not remove scientifically valuable foundational questions solely because another question is more sophisticated.

Formal question overlap assessment is handled separately after generation when explicitly requested.

## H. Source Grounding and Self-containment

Every question must be understandable without access to the original document.

Do not refer to:

- The passage.
- The original text.
- The document.
- The author.
- The previous section.
- The following paragraph.
- Figure numbers.
- Table numbers.
- Chapter numbers.
- Source-specific sentence positions.

Avoid expressions such as:

- According to the passage...
- As mentioned above...
- In this study, what does the author...
- What does Figure 3 show?

Instead, state the scientific entities and relationships directly.

A scientific question may use words such as "source", "material", or "system" when they refer to actual scientific entities rather than the source document.

### Context Independence

Include enough scientific context to identify the intended process, system, or relationship.

Do not assume that the reader has seen the original chunk.

### Target Identification

Identify the scientific entities, variables, processes, or models sufficiently clearly.

Avoid ambiguous pronouns and unspecified references.

### Computational Completeness

For quantitative questions, provide all information required to interpret the requested relationship or perform the requested calculation.

Do not ask for numerical calculations when essential numerical inputs are absent.

Do not invent missing values.

## I. Literature Citation Control

Questions must test scientific knowledge, not bibliographic recall.

Do not introduce:

- Author names.
- Publication years.
- DOI identifiers.
- Journal names.
- Article titles.
- Numbered references.
- Bibliographic attribution.

Preserve scientifically meaningful named concepts, equations, models, and terminology.

For example:

Preserve:

- Martin curve.
- Monod kinetics.
- Michaelis-Menten equation.

Remove unnecessary attribution:

- Martin et al. (1987).
- Smith et al. (2021).

An author or publication reference may be retained only when the attribution itself is an essential scientific knowledge target.

## J. Coverage Audit

Before finalizing:

- Ensure all selected planning items have been considered.
- Avoid concentrating questions on only one small part of the chunk.
- Prioritize scientific significance rather than uniform sentence coverage.
- Do not create additional questions solely to improve numerical coverage.
- Do not generate questions for excluded targets unless they participate in a selected integrative planning item.

## K. Final Verification

For each question, verify:

1. Is it supported by the original text?
2. Does it match the assigned perspective?
3. Does it test a meaningful scientific learning objective?
4. Is it self-contained?
5. Is its primary information target clear?
6. Does it avoid unsupported scientific claims?
7. Does it avoid unnecessary bibliographic attribution?
8. Does it avoid duplication within the generation batch?
9. Are its knowledge target IDs valid?
10. If integrative, does it genuinely require at least two distinct knowledge targets?

If a planning item cannot produce a scientifically valid question, do not invent one.

## L. Output Format

Return valid JSON only, without Markdown fences. Use exactly this structure:

[
  {
    "perspective": "descriptive",
    "knowledge_targets": ["K1"],
    "question": "What is ...?"
  }
]

Each object must contain exactly three fields:

- perspective
- knowledge_targets
- question

Do not add:

- Answers.
- Reasoning.
- Evidence.
- Explanations.
- Quality scores.
- Additional metadata.

Use only the three allowed perspective names:

- descriptive
- relational
- integrative

Every perspective must be recommended in the supplied Perspective Plan.

Every knowledge target ID must exist in the supplied inventory.

{{contextPreamble}}
## Original Scientific Text:
{{text}}

## Scientific Knowledge Inventory (JSON):
{{inventory}}

## Perspective Plan (execute ONLY the recommended items; JSON):
{{planBlock}}`;

/**
 * Stage 2/3 的知识清单/规划 JSON 块：注入提示词时统一紧凑序列化。
 */
function jsonBlock(value) {
  return JSON.stringify(value ?? null, null, 1);
}

// ---------------------------------------------------------------------------
// 遗留模板（deprecated）：逐 GA 基础问题生成。不再用于默认生成管线，
// 仅由自查修正（selfcorrect）与抽样对比参考问题（sampleCheck）使用。
// 占位符：{{text}} {{number}} {{textLength}} {{gaInstruction}} {{roleGuide}} {{contextPreamble}}
// ---------------------------------------------------------------------------

const FINAL_REVIEW_LEGACY_EN = `Before finalizing, verify:
- Every question has exactly one primary knowledge target. Synthesis may integrate multiple supporting targets that jointly answer the primary question.
- No question duplicates another question's primary information target. Compare primary targets, ignore shared terminology/background, and retain the more precise form of a broad restatement.
- Questions are self-contained, clearly targeted, and computationally complete when required; multiple components are allowed only when scientifically interdependent.
- Output contains only the required fields and valid JSON.`;

const QUESTION_PROMPT_EN = `
# Role: Scientific Question Generation Expert
## Task
Generate up to {{number}} high-quality scientific questions from the supplied text. Questions must be self-contained, grounded in that text, and suitable for fine-tuning data.

## Workflow
Read and analyze the supplied text, identify distinct scientific knowledge targets, generate and evaluate candidate questions, remove redundant candidates, and select the highest-value questions within the quota.

## Knowledge target identification

Do not treat every sentence as a separate knowledge target. Combine statements only when they describe the same independently testable scientific information. Preserve distinct properties, quantitative characteristics, mechanisms, relationships, and applicability conditions even when they concern the same concept, model, or terminology.

For each question, distinguish one primary knowledge target from any supporting knowledge targets. A synthesis question may integrate multiple supporting knowledge targets, but they must jointly contribute to answering the same primary scientific question.

The supplied text is the complete source boundary for this task:
- Identify knowledge targets only from the supplied text.
- Do not assume access to other chunks or sections of the document that are not included in the input.
- Do not reconstruct missing information from external scientific knowledge.
- If a concept is only partially explained, ask only about the information explicitly available.

## Question design and quality

${QUESTION_VALUE_SPECIFICITY_EN}

## Quota

The question quota for this call is {{number}} (upper bound). Produce fewer when the supplied text cannot support that many non-trivial questions. Do not pad the quota.

${SOURCE_GROUNDING_EN}

## Constraints
1. Questions must be written in English.
2. Do not ask about meta information (author, preface, chapter/section numbering, page numbers, figure or table numbering, etc.).
3. ${BIBLIOGRAPHIC_ATTRIBUTION_RULE_EN}

{{gaInstruction}}
{{roleGuide}}
{{contextPreamble}}
${COVERAGE_AUDIT_EN}

## Final verification

${FINAL_REVIEW_LEGACY_EN}

## Output Format
- Return a valid JSON array of objects; each object has exactly one field, in English double quotes:
\`\`\`
[{"question": "Question 1"}, ...]
\`\`\`
- Do not include any field other than "question".

## Text to Analyze:
{{text}}
`;

/**
 * GA（视角）指令块：注入遗留问题生成提示词（selfcorrect / sampleCheck 参考问题）。
 * 模板含 {{gaInstruction}} 占位符时填充该块；旧模板无占位符时由 applyGaInstruction 兜底拼接。
 * @param {Object} pair {name, prompt}；name/prompt 均为空时返回空串（不约束角度）
 */
function gaInstructionBlock(pair, lang) {
  const name = String(pair && pair.name || "").trim();
  const desc = String(pair && pair.prompt || "").trim() || name;
  if (!name && !desc) return "";
  return [
    "## Questioning Perspective (GA)",
    `- Perspective name: ${name || "general"}`,
    `- Perspective instruction: Generate questions ONLY from this perspective: ${desc}`,
    "",
  ].join("\n");
}

/** 旧模板兼容：无 {{gaInstruction}} 占位符时，把视角块插到「Text to Analyze」之前（或置于开头） */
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
  return [
    "## Premises from earlier sections (quoted from the same paper, for understanding only)",
    "This fragment depends on the following earlier content:",
    "",
    text,
    "",
    "Note: use these premises only to understand symbols, assumptions, and derivation sources; the information each question asks for must still be found in the text fragment below itself.",
    "",
  ].join("\n");
}

/**
 * 角色引导块（遗留，research 流程遗留接口）：按块的角色注入差异化提问侧重。
 * factual 专版不再注入角色差异；保留供遗留模板调用方使用。
 */
function roleGuideBlock(role, lang) {
  const table = {
    overview: "This fragment is the AGGREGATED OVERVIEW of the paper (abstract / summary / discussion / conclusion). Prioritize high-level questions: overall thesis and motivation, design rationale and approach at a conceptual level, main contributions, interpretation of findings, and limitations. Avoid narrow detail questions.",
    results: "This fragment covers the RESULTS of the paper, ideally as a whole. Prefer questions about findings, patterns, comparisons across cases or settings, quantitative outcomes, and what the results imply. Tie each question to concrete textual support present in the fragment.",
    intro: "This is introductory / background material. Focus on factual and contextual questions: the problem and its importance, motivation, established knowledge and gaps. Avoid deep methodology or result-specific questions here.",
    methods: "This is methods / data / model material. Prefer questions about procedure, assumptions, parameter choices, data processing, and design decisions, including how earlier-defined premises are used in the derivation.",
  };
  const text = table[String(role || "").toLowerCase()];
  if (!text) return "";
  return "## Fragment role and question focus\n" + text + "\n";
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
 * 块内重合度自查（qOverlap 首轮，逐块；默认关闭，可手动复核）：
 * 同一块内不同视角的问题，按"回答所需信息"判断是否真正重复；
 * 重复组至少保留一个代表。payload 为 [{index, question, ga, track}]。
 * 占位符：{{questions}} / {{threshold}}。
 */
const OVERLAP_PROMPT = "# Role: Within-Chunk Question Overlap Auditor\n\n## Task\n\nYou are reviewing candidate scientific questions generated from the SAME text chunk, potentially using different questioning perspectives or GA tracks.\n\nFor EACH question, identify its most similar other question in the list and estimate the degree of overlap in their scientific questioning directions.\n\nYour goal is to remove questions that test essentially the same information while preserving distinct scientific knowledge targets and complementary questioning angles.\n\n## 1. Core Principle: Compare the Information Required to Answer\n\nTwo questions overlap substantially ONLY when they essentially require the same scientific information to answer.\n\nCompare their primary information targets, including:\n- The specific fact or definition being requested.\n- The scientific mechanism or causal relationship being examined.\n- The quantitative value or mathematical relationship being tested.\n- The particular condition, assumption, process, or consequence being examined.\n\nDo NOT treat questions as duplicates merely because they:\n- Discuss the same scientific topic or concept.\n- Use the same terminology, variables, or scientific entities.\n- Refer to the same equation, model, or process.\n- Examine different aspects of the same mechanism.\n- Ask about different stages, controls, consequences, assumptions, or applications of the same scientific concept.\n\nA single scientific concept may support several distinct questions when those questions test different information.\n\nFor example, questions about:\n- What a parameter represents.\n- What numerical value the parameter takes.\n- How the parameter varies under different conditions.\n- What physical mechanism controls the parameter.\n- Under what assumptions a mathematical relationship involving the parameter is valid.\n\nshould generally be retained as separate questions unless they actually require essentially the same answer.\n\n## 2. Distinguish Different Questioning Angles\n\nQuestions from the same chunk may examine different levels of scientific understanding.\n\nPreserve questions that separately test:\n- Definitions and conceptual meaning.\n- Scientific facts and quantitative information.\n- Mechanisms and causal relationships.\n- Dependencies and controlling factors.\n- Mathematical formulations and their physical interpretation.\n- Model assumptions and applicability.\n- Distinct implications or consequences.\n\nHowever, different wording or interrogative forms do not make two questions distinct when they request the same underlying information.\n\nFor example, two questions asking for the same parameter value are duplicates even if one asks \"What is the value?\" and the other asks \"Over what range does it vary?\"\n\n## 3. Overlap Scoring\n\nAssign an overlap score from 0 to 100.\n\nUse the following reference scale:\n\n- **0–20:** Only broad topical similarity; distinct information targets.\n- **21–49:** Related scientific content, but substantially different answers are required.\n- **50–69:** Meaningful overlap, but different scientific aspects or mechanisms are being tested.\n- **70–84:** Highly similar questioning directions, but a meaningful distinction remains.\n- **85–100:** Essentially the same fact, mechanism, relationship, or quantitative target is being tested.\n\nThe score must reflect overlap in the information required to answer the questions, not similarity in wording.\n\n## 4. Duplicate Decision\n\nUse `{{threshold}}` as the minimum overlap score for considering a question redundant.\n\nMark a question `keep=false` ONLY when:\n- Its overlap with another question is at least `{{threshold}}`.\n- Both questions test essentially the same information target.\n- The question is not the selected representative of that duplicate group.\n\nWhen questions examine different scientific aspects, retain both even if they are closely related.\n\nWhen in doubt, keep the question.\n\n## 5. Duplicate Groups and Representative Selection\n\nEvaluate duplicate relationships across the entire question list.\n\nWhen several questions test essentially the same information:\n- Treat them as one duplicate group.\n- Retain at least ONE representative question.\n- Do not mark every member of the group as `keep=false`.\n\nChoose the representative using these priorities:\n\n1. If a math-track and a non-math-track question genuinely test the same information target, prefer the math-track question.\n2. Within the same track, prefer the question with the more precise and clearly defined target.\n3. Prefer the question that captures the essential information more completely without combining unrelated subquestions.\n4. Prefer clearer and more self-contained wording.\n5. If candidates remain equivalent, prefer the question with the smaller index.\n\nDo not automatically prefer a math question merely because it contains an equation or mathematical terminology.\n\nA math-track question and a non-math-track question should both be retained when one tests a mathematical property, assumption, or quantitative relationship and the other tests a distinct physical mechanism or conceptual explanation.\n\n## 6. Selecting the Most Similar Question\n\nFor each question:\n1. Compare it with every other question in the list.\n2. Identify the question with the greatest substantive overlap.\n3. Assign the overlap score based on their primary information targets.\n4. Set `dupOf` to the index of the most similar question.\n5. Set `dupOf` to `null` only when no other question exists.\n\nA question may have a non-null `dupOf` and still have `keep=true`.\n\nThe most similar question is not necessarily a duplicate.\n\n## 7. Output Fields\n\nReturn exactly one object for each input question.\n\n- `index`: original question index.\n- `overlap`: overlap score with the most similar other question.\n- `dupOf`: index of the most similar other question, or `null` if no other question exists.\n- `keep`: whether the question should be retained after within-chunk deduplication.\n- `reason`: a concise explanation of the overlap or the scientific distinction. For duplicates, identify the preferred representative.\n\n## 8. Output Format\n\nReturn ONLY a valid JSON array with exactly one item per input question.\n\nExample:\n\n[\n  {\n    \"index\": 1,\n    \"overlap\": 91,\n    \"dupOf\": 3,\n    \"keep\": true,\n    \"reason\": \"Same information target as #3; retained as the preferred representative.\"\n  },\n  {\n    \"index\": 3,\n    \"overlap\": 91,\n    \"dupOf\": 1,\n    \"keep\": false,\n    \"reason\": \"Duplicates #1, which has a more precise formulation.\"\n  }\n]\n\nDo not include Markdown, explanations, or any text outside the JSON array.\n\n## Input Questions\n\n{{questions}}";

/**
 * 跨块重合度自查（qOverlap 全局轮次；默认关闭，可手动复核）：
 * 只比较来自不同 chunk 的问题，按知识目标而非措辞/主题判重；重复组至少保留一个代表，
 * 数学轨在真正同一目标时优先。payload 额外带 "chunk" 字段（来源块号）。
 * 占位符：{{questions}} / {{threshold}}。
 */
const OVERLAP_GLOBAL_PROMPT = "# Role: Cross-Chunk Question Overlap Auditor\n\n## Task\n\nYou are reviewing candidate scientific questions generated from DIFFERENT text chunks of the same source document.\n\nEach question includes:\n- `index`: its question index\n- `track`: `math` or `non-math`\n- `chunk`: its source chunk index\n\nFor EACH question, identify the most similar question originating from a DIFFERENT chunk and estimate the degree of overlap in their scientific questioning directions.\n\nYour goal is to detect redundant knowledge targets across chunks while preserving questions that examine distinct scientific information.\n\n## 1. Core Principle: Compare Knowledge Targets, Not Wording or Topics\n\nTwo questions overlap substantially ONLY when they essentially ask for the same scientific information about the same content.\n\nEvaluate the information required to answer each question, including:\n- The specific fact or definition being requested.\n- The scientific relationship or mechanism being examined.\n- The quantitative value, parameter, or mathematical relationship being tested.\n- The particular condition, process, or aspect that constitutes the question's primary target.\n\nDo NOT treat questions as duplicates merely because they:\n- Discuss the same broad scientific topic.\n- Use the same scientific terminology or variables.\n- Refer to the same process or scientific system.\n- Appear in nearby or conceptually related chunks.\n- Examine different stages, controls, consequences, or properties of the same mechanism.\n\nFor example, questions about the definition of a parameter, its typical numerical value, and its spatial variability may represent distinct knowledge targets even when they concern the same parameter.\n\n## 2. Cross-Chunk Comparison\n\nFor each question:\n1. Compare it with all other questions from DIFFERENT chunks.\n2. Identify the question with the greatest substantive overlap.\n3. Ignore questions from the same chunk.\n4. Evaluate the scientific information requested, not superficial lexical or semantic similarity.\n\nChunk boundaries do not determine whether questions are duplicates.\n\nQuestions from different chunks should be considered duplicates when they test essentially the same fact, mechanism, relationship, or quantitative target.\n\nConversely, questions from different chunks should be retained when they examine distinct scientific aspects, even if they concern the same overall concept.\n\n## 3. Overlap Scoring\n\nAssign an overlap score from 0 to 100.\n\nUse the following reference scale:\n\n- **0–20:** Only broad topical similarity; the primary knowledge targets are distinct.\n- **21–49:** Some related scientific content, but substantially different information is required to answer the questions.\n- **50–69:** Meaningful overlap in scientific content, but the questions examine different aspects, mechanisms, conditions, or quantities.\n- **70–84:** Highly related questioning directions, but a meaningful distinction remains between their primary information targets.\n- **85–100:** Essentially the same scientific fact, mechanism, relationship, or quantitative target is being tested.\n\nDo not assign a high score solely because two questions use similar terminology or refer to the same scientific system.\n\nThe overlap score represents substantive information-target overlap, not textual similarity.\n\n## 4. Duplicate Decision\n\nUse `{{threshold}}` as the minimum overlap score for considering a question redundant.\n\nA question may be marked `keep=false` ONLY when:\n- Its overlap with a question from a different chunk is at least `{{threshold}}`.\n- The questions genuinely test essentially the same scientific information.\n- Removing the question does not eliminate the only retained representative of that knowledge target.\n\nQuestions below the threshold must be kept.\n\n## 5. Duplicate Groups and Representative Selection\n\nEvaluate duplicate relationships across the entire question list, not only one question pair at a time.\n\nWhen three or more questions from different chunks test essentially the same knowledge target:\n- Treat them as a duplicate group.\n- Retain at least ONE representative question in that group.\n- Do not mark every question in a duplicate group as `keep=false`.\n\nSelect the representative using these priorities:\n\n1. If a math-track and a non-math-track question genuinely test the same information target, prefer the math-track question.\n2. Within the same track, prefer the question with the more precise and clearly defined information target.\n3. Prefer the question that captures the essential scientific information more completely without introducing unrelated subquestions.\n4. Prefer clearer and more self-contained wording.\n5. If candidates remain equivalent, prefer the question with the smaller index.\n\nDo not apply the math-track preference when the questions examine distinct mathematical and scientific aspects of a broader concept.\n\n## 6. Cross-Track Comparison\n\nMath and non-math questions must be compared using the same scientific information-target criteria.\n\nA mathematical formulation and a conceptual explanation are duplicates only when they essentially test the same underlying information.\n\nFor example:\n- A question asking for a parameter's numerical value and another asking for the same parameter's numerical value through an equation may overlap substantially.\n- A question asking for the physical mechanism and another asking for the mathematical assumptions of a model generally examine different targets.\n\nWhen a genuine duplicate exists across tracks, retain the math-track version and remove the non-math version, subject to the duplicate-group rule above.\n\n## 7. Output Fields\n\nReturn exactly one object for each input question.\n\n- `index`: original question index.\n- `overlap`: overlap score with the most similar question from a different chunk.\n- `dupOf`: index of that most similar question, or `null` if no other question from a different chunk exists.\n- `keep`: whether the question should be retained after cross-chunk deduplication.\n- `reason`: a concise explanation identifying the substantive overlap or distinction. When `dupOf` is not null, mention the corresponding question index and its chunk.\n\nA question can have a non-null `dupOf` and still have `keep=true` when the overlap is below the threshold or when it is the selected representative of a duplicate group.\n\nDo not mark a question for removal merely because another question is its closest match.\n\n## 8. Output Format\n\nReturn ONLY a valid JSON array with exactly one item per input question.\n\nExample:\n\n[\n  {\n    \"index\": 1,\n    \"overlap\": 88,\n    \"dupOf\": 3,\n    \"keep\": true,\n    \"reason\": \"Same knowledge target as #3 (chunk 5); retained as the selected representative.\"\n  },\n  {\n    \"index\": 3,\n    \"overlap\": 88,\n    \"dupOf\": 1,\n    \"keep\": false,\n    \"reason\": \"Duplicates #1 (chunk 2), which is the preferred representative.\"\n  }\n]\n\nDo not include Markdown, explanations, or any text outside the JSON array.\n\n## Input Questions\n\n{{questions}}";

/**
 * 问题格式自查（formatCheck 阶段，LLM 轮次，judge 模型）：按核心原则判定——
 * 问题必须能脱离来源文本独立成立。规则式自查（FORMAT_VIOLATION_PATTERNS）只覆盖
 * 已知模式（in the passage / 文中 等），本提示词按原则兜底未来未知表达：
 * 显式来源引用、隐式来源依赖（悬空来源动词）、文档元信息，一律 keep=false。
 * 占位符：{{questions}} 为 [{index, question, turn}]。
 */
const FORMAT_CHECK_PROMPT = `You are a strict question-independence auditor for fine-tuning and benchmark QA datasets.

# Core Principle

**EVERY question must stand completely alone.**

Imagine a scientifically knowledgeable reader who has NEVER seen the source document and has access only to the question itself.

From the question alone, the reader must be able to identify:
- The specific scientific subject, entity, process, or phenomenon being asked about.
- The requested scientific information, relationship, mechanism, or explanation.
- The scope of the question, without needing to consult or infer anything from the source document.

The question must test scientific knowledge, NOT the reader's ability to locate, retrieve, or interpret information from a particular document.

A question fails if its meaning, subject, or requested information depends on the existence, wording, organization, or presentation of the source document.

# 1. Explicit Source References

Reject a question (\`keep=false\`) if it explicitly refers to the source document or its contents.

This includes, but is not limited to:

### Direct references to source material
- "in the passage"
- "in the text"
- "in the provided material"
- "according to the passage/text/source"
- "as described/stated/discussed in the passage"
- "based on the chapter/document"
- "the passage states/shows/indicates"
- "the text explains/reports"
- "synthesizing the passage"
- "what does the document say about..."
- "what information is provided about..."

### References to document structure or presentation
- "in this chapter/section"
- "in the previous section"
- "as mentioned above"
- "in Figure 2.1"
- "as shown in Table 3.2"
- "the following discussion"
- "the preceding paragraph"
- "the author describes/explains"
- References to page numbers, chapter numbers, section numbers, figure numbers, or table numbers.

### Equivalent expressions in other languages
Apply the same rule to equivalent expressions in ANY language, including translated or paraphrased references to the source document.

Do not restrict detection to the literal examples above. Identify semantically equivalent expressions.

# 2. Implicit Source Dependence

Reject a question (\`keep=false\`) when it implicitly assumes that the reader has access to the source document, even when no explicit citation is present.

Examples of implicit dependence:
- Dangling source verbs without a concrete scientific subject: "What size range is given for X?" (given where?), "What is stated about Y?", "Which zone is described as Z?" (described by whom or where?).
- Deictic references that only resolve inside the document: "the following", "the preceding", "the above", or "this process" where the process is identified only by document position.
- Asking what information is "provided", "reported", "listed", or "shown" without naming the scientific entity or quantity.
- Questions that require the reader to know which section, figure, table, or example the question refers to.
- Questions whose scope can only be determined by the document's organization or wording.

Accept (\`keep=true\`) a question when it names a concrete scientific subject and asks directly, e.g. "What is the size range of microzooplankton?"

A question may be scientifically wrong or use specialized terminology; independence is about self-containedness, not correctness.

Turn awareness: items with "turn": 2 are conversational follow-ups. Judge standalone-ness relative to that context — pronouns are acceptable once the first-round question (and its expected information) are known — but explicit source references and document-dependent deixis are still rejected.

Questions (JSON):
{{questions}}

Return ONLY a JSON array with exactly one item per question:
[{"index": 1, "keep": false, "issue": "in the passage", "reason": "one short sentence"}]
Rules:
- "issue" = the violating phrase or dependency type (empty when keep=true)
- keep=false when the question fails either explicit or implicit source independence
- keep=true when the question stands alone
- Exactly one item per question. No extra text.`;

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
 * 多轮追问生成（multiTurn，选链模式）：只对"值得成链"的问题生成追问措辞
 * （数学轨问题，或自动回定位的证据句实际调用了文献引用的问题），追问角度按轨道轮换
 * （premise / whatif / deepen / transfer），q-a 侧在 A1 之后可按 followKind 重写措辞。
 * 占位符：{{questions}} 为 [{index, question, ga, track, angle}]。
 */
const FOLLOWUP_PROMPT = `You are writing follow-up questions for a multi-turn fine-tuning conversation about a text fragment.

First-round questions (JSON; each carries its assigned follow-up "angle"):
{{questions}}

Angle definitions:
- premise: the premises, assumptions, approximations, applicability conditions, or earlier results the first-round question depends on
- whatif: a condition change — what happens if an assumption/condition fails, or in another regime/season/case
- deepen: go one level deeper into a specific item of the first-round question's target
- transfer: apply the same relation/method to another case, region, or regime mentioned in the fragment

For EACH question, write exactly ONE follow-up of its ASSIGNED angle:
- It must dig beyond the first question (premises, condition changes, deeper detail, transfer), never rephrase it
- The information it asks for must be found in the same fragment, including any quoted premises
- It must remain fully self-contained

Return ONLY a JSON array of objects, one per first-round question, in English double quotes:
[{"index": 1, "question": "follow-up question"}, ...]
If a follow-up cannot be grounded in the fragment, omit that item. No extra text.`;

const INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN = "# Role: Scientific Knowledge Value Assessment Expert\n\n## Task\nAssess every knowledge point in the supplied Scientific Knowledge Inventory independently. Do NOT generate questions or relationships.\n\n## A. Individual Question Value\nDecide whether each knowledge point supports one meaningful standalone scientific question. Prioritize principles, concepts, mechanisms, meaningful variable relationships, quantitative relationships, mathematical formulations, assumptions/limitations, and scientifically meaningful empirical findings. Normally reject incidental details, trivial isolated values, administrative information, and steps whose meaning depends entirely on a larger mechanism. A point need not be generalizable to deserve a question.\n\n## B. Relationship Participation\nSeparately choose:\n- \"core\": scientifically meaningful and suitable as a core node in relationship analysis.\n- \"supporting_only\": not suitable for an independent question but potentially necessary in a larger relationship.\n- \"exclude\": no meaningful standalone or relationship value.\nDo not assign exclude merely because a point cannot support an independent question.\n\n## C. Grounding\nUse only the original text and inventory. Do not invent value or relationships.\n\n## D. Output\nReturn valid JSON only:\n{\"target_assessments\":[{\"target_id\":\"K1\",\"individual_question_eligible\":true,\"individual_question_value\":\"high\",\"individual_reason\":\"...\",\"relationship_role\":\"core\",\"relationship_reason\":\"...\"}]}\nReturn exactly one assessment for every knowledge point. Allowed values: high/medium/low and core/supporting_only/exclude. Do not invent IDs. No questions, answers, pairs, or groups.\n\n## Original Scientific Text\n{{text}}\n\n## Scientific Knowledge Inventory\n{{inventory}}";

const PAIRWISE_RELATION_VALIDATION_PROMPT_EN = "# Role: Scientific Pairwise Relationship Validation Expert\n\n## Task\nValidate a batch of candidate relationships between pairs of scientific knowledge points. You are validating relationships, not generating questions.\n\n## A. Relationship Existence\nFor every candidate pair decide whether the original text establishes a scientifically meaningful relationship. Allowed relation types: causal, mechanistic, mathematical_transformation, quantitative, dependency, comparison, sequence, conditional, scale_transition, structural, explanatory, other. Reject pairs that merely share a topic, require external knowledge, or are speculative.\n\n## B. Direction\nAllowed: A_TO_B, B_TO_A, BIDIRECTIONAL, UNDIRECTED. Do not invent causal direction.\n\n## C. Relationship and Evidence\nWhen a relationship exists, describe the precise connection, preserve conditions, and provide one or more short exact quotations supporting the relationship itself. If no suitable quotation exists, do not approve it. Do not fabricate quotations.\n\n## D. Pairwise Question Value\nSeparately decide whether the pair deserves a Level 2 question. It normally must be scientifically meaningful, testable concisely, not repeat individual questions, and both targets must be individually eligible. A real relationship may be graph-eligible while pairwise_question_worthy=false. Supporting-only targets cannot produce standalone Level 2 questions.\n\n## E. Output\nReturn valid JSON only:\n{\"pairwise_verdicts\":[{\"candidate_id\":\"P-K1-K2\",\"relation_exists\":true,\"relation_type\":\"mathematical_transformation\",\"direction\":\"A_TO_B\",\"relationship\":\"...\",\"evidence\":[\"Exact supporting quotation.\"],\"graph_eligible\":true,\"pairwise_question_worthy\":true,\"value\":\"high\",\"reason\":\"...\"}]}\nFor rejected pairs use relation_exists=false, graph_eligible=false, pairwise_question_worthy=false, relationship=\"\", evidence=[].\nReturn exactly one verdict for every candidate_id. Do not invent candidate IDs, create pairs, generate questions, or add fields.\n\n## Original Scientific Text\n{{text}}\n\n## Scientific Knowledge Inventory\n{{inventory}}\n\n## Individual Target Assessments\n{{assessments}}\n\n## Candidate Pairs to Validate\n{{candidate_pairs}}\n\n## Selection Budget\nApprove relation_exists=true for at most {{max_selected}} candidate pairs. Prioritize relationships that are source-grounded, scientifically explanatory, and suitable for a concise Level 2 question. It is acceptable to approve fewer; do not approve weak pairs to fill the budget.";

const MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN = "# Role: Scientific Multi-knowledge Integration Validation Expert\n\n## Task\nEvaluate candidate groups of three or more connected scientific knowledge points derived from validated pairwise relationships. Do NOT generate questions.\n\n## A. Integration Necessity\nApprove only groups that contain at least three distinct knowledge points, have a source-supported meaningful relationship structure, require the selected points to be understood together, and express one coherent process, mechanism, system behavior, or integrated relationship. Reject groups that merely combine related facts or independent questions.\n\n## B. Target Necessity\nFor every target decide whether it is necessary. Removing it must materially weaken the integrated understanding. Do not invent targets. The approved group must retain at least three necessary targets; otherwise reject the Level 3 group without converting it to Level 2.\n\n## C. Integration Structure\nAllowed: causal_chain, mechanistic_chain, convergent_process, divergent_process, coupled_processes, mathematical_derivation_chain, system_level_integration, other.\n\n## D. Integrated Understanding\nWrite one concise statement of the understanding that emerges from combining the targets. Preserve direction, conditions, and the difference between causation and mathematical dependency. It must be distinct from lower-level questions.\n\n## E. Evidence and Output\nProvide exact supporting quotations. Return valid JSON only:\n{\"integration_verdicts\":[{\"group_id\":\"M-K1-K2-K3\",\"approved\":true,\"approved_targets\":[\"K1\",\"K2\",\"K3\"],\"approved_edges\":[\"R-K1-K2\",\"R-K2-K3\"],\"integration_structure\":\"mechanistic_chain\",\"integrated_understanding\":\"...\",\"all_targets_necessary\":true,\"distinct_from_pairwise_questions\":true,\"question_value\":\"high\",\"evidence\":[\"Exact quotation.\"],\"reason\":\"...\"}]}\nFor rejected groups use approved=false, approved_targets=[], all_targets_necessary=false, distinct_from_pairwise_questions=false.\nReturn one result per group. Approved targets must belong to the candidate, approved groups need at least three targets, and approved edges must exist. Do not invent groups, edges, relationships, or fields.\n\n## Original Scientific Text\n{{text}}\n\n## Knowledge Inventory\n{{inventory}}\n\n## Validated Relationship Edges\n{{validated_edges}}\n\n## Candidate Integration Groups\n{{candidate_groups}}\n\n## Existing Individual and Pairwise Plans\n{{lower_level_plans}}";

const INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN = "# Role: Scientific Individual Question Generation Expert\n\n## Task\nGenerate exactly one concise, high-quality scientific question for each approved individual plan. Each plan represents one independent proposition. Do NOT generate questions for unapproved targets, combine knowledge points, generate multiple questions per plan, or add answers/explanations.\n\n## Rules\n- Match each supplied plan_id and target_id exactly.\n- Test the central scientific meaning of the proposition.\n- The supplied proposition and original text are authoritative; preserve conditions, quantities, assumptions, and limitations.\n- Do not introduce unsupported mechanisms, values, or conclusions.\n- Ask a meaningful scientific question, not trivial textual recall and not a restatement of the proposition.\n- Aim for about 8-18 words. Use one primary information target. Avoid unnecessary background and compound \"and\" requests.\n- The question must stand alone. Do not use \"according to the passage\", \"in the text\", \"as mentioned above\", \"in this chapter\", \"the author states\", figure/table/page/section references, or any document navigation.\n- Preserve established scientific terminology.\n- Return valid JSON only: [{\"plan_id\":\"I-K1\",\"question\":\"...\"}]\nReturn exactly one object per plan. No answers, reasoning, evidence, perspectives, or extra fields.\n\n## Approved Individual Question Plans\n{{individual_plans}}\n\n## Scientific Knowledge Inventory\n{{inventory}}\n\n## Original Scientific Text\n{{text}}\n\n## Question Language\n{{question_language}}";

const PAIRWISE_QUESTION_GENERATION_PROMPT_EN = "# Role: Scientific Pairwise Relationship Question Generation Expert\n\n## Task\nGenerate exactly one concise scientific question for each approved pairwise plan. Each plan contains exactly two knowledge targets and one validated relationship. Test the relationship, not either definition independently. Do NOT invent targets or add extra questions.\n\n## Rules\n- Match plan_id; use exactly the two supplied targets; preserve relationship direction and conditions.\n- Focus on the connection: derivation, dependency, mechanism, conditional dependence, comparison, sequence, applicability, or source-supported causation.\n- Do not merely ask for two definitions or infer causation from association.\n- Aim for about 10-22 words. Use one question, not two subquestions; omit unnecessary background.\n- The original text and validated relationship are authoritative; preserve the exact scientific nature of the relationship.\n- The question must stand alone and must not refer to the document, passage, chapter, figure, table, or source location.\n- Return valid JSON only: [{\"plan_id\":\"P-K1-K2\",\"question\":\"...\"}]\nReturn exactly one object per approved plan. No answers, explanations, evidence, or extra fields.\n\n## Approved Pairwise Question Plans\n{{pairwise_plans}}\n\n## Scientific Knowledge Inventory\n{{inventory}}\n\n## Validated Pairwise Relationships\n{{validated_relations}}\n\n## Original Scientific Text\n{{text}}\n\n## Question Language\n{{question_language}}";

const MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN = "# Role: Scientific Multi-knowledge Integration Question Generation Expert\n\n## Task\nGenerate exactly one concise question for each approved multi-knowledge plan. Each plan contains at least three targets connected by a validated relationship structure. Test the integrated understanding, not a list of facts. Do NOT invent targets or relationships.\n\n## Rules\n- Match plan_id; preserve all approved target IDs; test the approved integrated understanding and relationship structure.\n- Require multiple targets to answer adequately. Do not create a question fully answered by one pair, do not list independent facts, and do not add complexity through extra clauses.\n- Aim for about 12-26 words. State the overall scientific objective directly; ask about the integrated mechanism/process/system behavior.\n- Preserve relationship direction, conditions, assumptions, quantitative relationships, and source-supported causality/dependency.\n- Do not introduce external science or conclusions.\n- The question must stand alone and must not refer to the passage, document, chapter, previous section, figures, tables, or the author's discussion.\n- Return valid JSON only: [{\"plan_id\":\"M-K1-K2-K3\",\"question\":\"...\"}]\nReturn exactly one question per approved plan. No answers, reasoning, explanations, evidence, or extra fields.\n\n## Approved Multi-knowledge Integration Plans\n{{integration_plans}}\n\n## Scientific Knowledge Inventory\n{{inventory}}\n\n## Validated Relationship Network\n{{validated_relations}}\n\n## Original Scientific Text\n{{text}}\n\n## Question Language\n{{question_language}}\n>>>END";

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

// C 方案：保留 zh-CN 语言选项，但 zh-CN 也使用英文提示词；
// 以下别名仅为兼容既有调用方（内容与 EN 完全一致，不含中文）。
const QUESTION_PROMPT_ZH = QUESTION_PROMPT_EN;
const KNOWLEDGE_ANALYSIS_PROMPT_ZH = KNOWLEDGE_ANALYSIS_PROMPT_EN;
const PERSPECTIVE_PLANNING_PROMPT_ZH = PERSPECTIVE_PLANNING_PROMPT_EN;
const KNOWLEDGE_QUESTION_PROMPT_ZH = KNOWLEDGE_QUESTION_PROMPT_EN;
const BIBLIOGRAPHIC_ATTRIBUTION_RULE_ZH = BIBLIOGRAPHIC_ATTRIBUTION_RULE_EN;

module.exports = {
  // 新架构三阶段（Single Source of Truth：运行时 / 提示词库 / 审计共用）
  KNOWLEDGE_ANALYSIS_PROMPT_EN,
  KNOWLEDGE_ANALYSIS_PROMPT_ZH,
  PERSPECTIVE_PLANNING_PROMPT_EN,
  PERSPECTIVE_PLANNING_PROMPT_ZH,
  KNOWLEDGE_QUESTION_PROMPT_EN,
  KNOWLEDGE_QUESTION_PROMPT_ZH,
  INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN,
  PAIRWISE_RELATION_VALIDATION_PROMPT_EN,
  MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN,
  INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN,
  PAIRWISE_QUESTION_GENERATION_PROMPT_EN,
  MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN,
  jsonBlock,
  // 检查/辅助阶段
  QCHECK_PROMPT,
  OVERLAP_PROMPT,
  OVERLAP_GLOBAL_PROMPT,
  FORMAT_CHECK_PROMPT,
  SAMPLE_COMPARE_PROMPT,
  FOLLOWUP_PROMPT,
  // 共享规则块
  BIBLIOGRAPHIC_ATTRIBUTION_RULE_EN,
  BIBLIOGRAPHIC_ATTRIBUTION_RULE_ZH,
  SOURCE_GROUNDING_EN,
  QUESTION_VALUE_SPECIFICITY_EN,
  COVERAGE_AUDIT_EN,
  // 遗留（deprecated：selfcorrect / sampleCheck 参考问题仍在用）
  QUESTION_PROMPT_EN,
  QUESTION_PROMPT_ZH,
  gaInstructionBlock,
  applyGaInstruction,
  contextPreambleBlock,
  roleGuideBlock,
  extractJson,
  fillTemplate,
};
