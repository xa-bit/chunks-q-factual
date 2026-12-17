"use strict";

/**
 * chunks-q 提示词（问题侧）——下游问题生成系统的单一事实源（Single Source of Truth）。
 *
 * 本项目消费上游 chunks / knowledge points / knowledge groups，只负责问题生成与质量管理，
 * 不再做知识提取与知识关系发现。上游知识群格式未定稿，不含任何上游发现类提示词。
 *
 * 生成/评估提示词（运行时、提示词库、审计共用同一份定义）：
 *   INDIVIDUAL_ASSESSMENT_PROMPT_EN            个体可问性评估（eligible / conditional / exclude；
 *                                              只控制 Individual 生成，不影响知识群成员资格）
 *   INDIVIDUAL_GENERATION_PROMPT_EN            单知识点问题生成（一个 plan 一题）
 *   WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN 教材内知识群综合问题生成
 *   CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN  跨教材知识群综合问题生成
 *
 * 检查/辅助提示词（原样保留）：FORMAT_CHECK_PROMPT、QCHECK_PROMPT、OVERLAP_PROMPT /
 * OVERLAP_GLOBAL_PROMPT（默认关闭，手动复核可用）、SAMPLE_COMPARE_PROMPT、FOLLOWUP_PROMPT。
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


// ---------------------------------------------------------------------------
// 生成/评估提示词（本项目只消费上游知识点与知识群，不做知识发现）
// ---------------------------------------------------------------------------

const INDIVIDUAL_ASSESSMENT_PROMPT_EN = `# Role: Scientific Questionability Assessment Expert

## Task

Decide, for each upstream knowledge point in the supplied inventory, whether it is suitable for INDIVIDUAL question generation. You are judging single-knowledge-point questionability only. Do NOT generate questions, relationships, pairs, or groups.

Important separation of concerns:

- This assessment controls ONLY Individual Question Generation.
- It must NOT decide or influence whether a knowledge point participates in upstream knowledge groups. A point marked "exclude" here may still be an essential member of a validated upstream knowledge group; that membership is unaffected by this assessment.
- Relationship participation, relationship roles, and relationship scoring are NOT part of this task.

## A. Disposition

For each knowledge point choose exactly one disposition:

- "eligible": the point supports one meaningful standalone scientific question right now. Prioritize principles, concepts, definitions, mechanisms, variable relationships, quantitative relationships, mathematical formulations, assumptions/limitations, and scientifically meaningful empirical findings.
- "conditional": the point could support a standalone question only with additional context or careful adjustment (for example, the proposition is meaningful but phrased as a fragment, a symbol needs the chunk context to be named precisely, or the question must be scoped narrowly to stay self-contained). Generate a plan for it, but the generation prompt must resolve the dependency using the supplied context only.
- "exclude": no meaningful standalone question is possible (incidental details, trivial isolated values, administrative or bibliographic information, fragments whose meaning depends entirely on a larger mechanism).

Do not assign "exclude" merely because a point is narrow, study-specific, or low-level, if a well-defined question can still test it.

## B. Judgment criteria

For each point evaluate:

1. Independent answerability: can a self-contained question be asked whose answer is grounded in the supplied context?
2. Knowledge completeness: does the proposition carry one coherent scientific claim (conditions, direction, quantities preserved)?
3. Scientific importance.
4. Information sufficiency: are the entities, variables, and conditions identified clearly enough?
5. Whether the question would test meaningful knowledge rather than incidental wording.

## C. Grounding

Use only the supplied context text and inventory. Do not invent value judgments based on outside knowledge.

## D. Output

Return valid JSON only:

{"assessments":[{"node_id":"<upstream nodeId>","disposition":"eligible","reason":"one short sentence"},{"node_id":"...","disposition":"conditional","reason":"..."},{"node_id":"...","disposition":"exclude","reason":"..."}]}

Return exactly one assessment for every knowledge point in the inventory, using the exact node IDs supplied. Allowed dispositions: eligible / conditional / exclude. No questions, answers, relationships, pairs, or groups. No extra fields.

## Source Context
{{contextText}}

## Knowledge Inventory (upstream knowledge points found in this context)
{{inventory}}`;

const INDIVIDUAL_BASIC_GENERATION_PROMPT_EN = `# Role: Basic Scientific Question Writer (encyclopedia entry style)

## Task

Generate exactly one BASIC foundational question for each approved plan below. Each plan binds to one upstream knowledge point and ONE concept slot of that point. The question asks what the concept IS — the kind whose answer is a short encyclopedic definition, like a wiki entry ("What is the Boussinesq approximation?", "What are boundary conditions in fluid mechanics?").

This basic batch is a SIBLING of the advanced individual batch: advanced questions test mechanisms and relationships; basic questions only test definitional/conceptual understanding of a single named concept. Do NOT generate analysis, mechanism, comparison, or "why/how" questions in this batch.

## Rules

- Match each supplied plan_id and node_id exactly; ask about the plan's stated concept, nothing else.
- One concept per question; the concept must appear in the plan or the knowledge-point proposition — never invent concepts.
- Test definitional understanding only: "What is X?", "What is X in <domain>?", "What does X mean?", "What are X?". No mechanism tracing, no causal reasoning, no quantitative derivation.
- The question must stand alone: no "according to the passage", "in the text", "as mentioned above", "in this chapter", "the author states", figure/table/page/section references, or any document navigation.
- Do not reveal the full definition in the question stem; the question should test it, not give it away. Standard scientific terminology and named concepts are not answer leakage.
- Prefer 5-14 words, short and simple. One primary information target; no compound "and" requests.
- Preserve established scientific terminology and standard named concepts. Do not introduce author-year citations.
- Use general scientific knowledge only to interpret terminology; do not introduce unsupported mechanisms, values, or conclusions.
- Return valid JSON only: [{"plan_id":"...","question":"...","evidence_quotes":["..."]}]
Return exactly one object per plan.
For each question, "evidence_quotes" must contain 1-3 short passages copied EXACTLY (verbatim, character-for-character) from the Source Context that most directly support answering the question. Each quote must be one contiguous substring of the Source Context (never paraphrased, merged, or completed), at most 300 characters. Quote from the plan's own source chunk passages; never quote prompt headers, plan metadata, or knowledge-point propositions. If no passage directly supports the question, return an empty array. No answers, reasoning, perspectives, or extra fields.

## Approved Basic Question Plans
{{plans}}

## Member Knowledge Points (upstream propositions)
{{inventory}}

## Source Context (authoritative)
{{contextText}}

## Question Language
{{question_language}}`;

const INDIVIDUAL_GENERATION_PROMPT_EN = `# Role: Scientific Individual Question Generation Expert

## Task

Generate exactly one concise, high-quality scientific question for each approved individual plan below. Each plan corresponds to exactly one upstream knowledge point and its source context. Do NOT combine knowledge points, generate multiple questions per plan, generate questions for excluded targets, or add answers/explanations.

## Scientific objective and context

Before writing each question, identify from the proposition and source context:

1. The specific scientific object, process, relationship, or response the proposition addresses.
2. Any conditions, settings, or constraints from the source context that are necessary to make the question's scientific objective unambiguous.
3. Whether the question, read alone, would be understood as asking about the same scientific objective by readers from different backgrounds.

Use the discriminating details from the source context to make the question specific, but do not mechanically add every available detail. A good question may support multiple complementary mechanisms, disciplines, or levels of detail, as long as they address the same central scientific objective. Do not introduce unsupported conditions, mechanisms, or conclusions; do not replace a general proposition with a narrower claim unless the source supports it.

## Rules

- Match each supplied plan_id and node_id exactly.
- Test the central scientific meaning of the proposition; the supplied context text and proposition are authoritative.
- Use general scientific knowledge only to interpret terminology and clarify established concepts; do not introduce unsupported mechanisms, values, conclusions, or external study-specific interpretations.
- Preserve conditions, quantities, assumptions, limitations, and the direction of relationships.
- Ask a meaningful scientific question, not trivial textual recall and not a restatement of the proposition.
- Do not reveal the core mechanism, causal chain, classification result, or conclusion in the question stem; the question should test that content, not give it away. Standard scientific terminology and named concepts are not answer leakage.
- Prefer about 8-18 words; the question may be somewhat longer when additional context is necessary to make its scientific objective clear. One primary information target. Avoid unnecessary background, compound "and" requests, and qualifiers that have no scientific function (such as "when no further qualification is given" or "in the absence of further specification") — if a condition matters, state it directly.
- For "conditional" plans, first resolve the flagged dependency using the supplied context only (for example, name the symbol precisely from the context), and keep the question fully self-contained.
- The question must stand alone: no "according to the passage", "in the text", "as mentioned above", "in this chapter", "the author states", figure/table/page/section references, or any document navigation.
- Preserve established scientific terminology and standard named concepts (e.g., Redfield ratio, Monod kinetics, Droop equation). Do not introduce author-year citations.
- For quantitative questions, all information required to answer must be available in the context or stated in the question.
- Return valid JSON only: [{"plan_id":"...","question":"...","evidence_quotes":["..."]}]
Return exactly one object per plan.
For each question, "evidence_quotes" must contain 1-3 short passages copied EXACTLY (verbatim, character-for-character) from the Source Context that most directly support answering the question. Each quote must be one contiguous substring of the Source Context (never paraphrased, merged, or completed), at most 300 characters. Quote from the plan's own source chunk passages; never quote prompt headers, plan metadata, or knowledge-point propositions. If no passage directly supports the question, return an empty array. No answers, reasoning, perspectives, or extra fields.

## Approved Individual Question Plans
{{plans}}

## Member Knowledge Points (upstream propositions)
{{inventory}}

## Source Context (authoritative; may contain several documents when applicable)
{{contextText}}

## Question Language
{{question_language}}`;

const WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN = `# Role: Within-document Group Question Generation Expert

## Task

For each approved within-document knowledge group below, generate exactly one scientific question that genuinely requires understanding the connection between its member knowledge points. The group structure, its validated relations, and its integrated explanation are provided by upstream and are authoritative. Do NOT re-derive relationships, invent members, or generate one question per member.

## Scientific objective and context

Before writing each question, identify from the group's integrated explanation, validated relations, and source context:

1. The central scientific phenomenon the group represents.
2. The specific relationship or mechanism that connects its members.
3. The scientific system and conditions in which this connection applies.
4. The contextual details essential for distinguishing this integration from other plausible interpretations.

Use these to make the question's scientific objective clear. The question must not simply ask about the general topic shared by the members, and must not become a list of independent questions covering each member separately. Multiple mechanisms or disciplinary perspectives in the answer are acceptable when they explain the same integrated phenomenon.

Every member must contribute meaningfully to the integrated answer objective — as a condition, a mechanism, a relationship, a response variable, a boundary condition, or a necessary part of the integrated explanation. Follow the approved plan; do not silently remove, replace, or invent members to hide integration problems.

## Rules

- Match each supplied plan_id and group_id exactly; keep all member node IDs in the plan's knowledge_targets.
- The question must require integrating the member knowledge points: it must test the group's integrated explanation / central mechanism, not a list of facts.
- Do NOT produce a multi-part question that asks each member independently ("...and what is X? and how does Y work?"). Every member must contribute to one coherent answer objective.
- Do not over-focus on one member such that the others become decorative.
- A mechanism within one coherent knowledge target is not a group question; only generate when integration across members is necessary to answer.
- Do not reveal the core mechanism or causal chain in the question stem; the question should test that integration, not give it away.
- Grounding: the supplied context text (chunks of this document) and upstream group data are authoritative. Use general scientific knowledge only to interpret terminology. Do not introduce unsupported mechanisms, values, or conclusions.
- Preserve conditions, quantities, assumptions, limitations, and the direction of relationships. Distinguish correlation from causation.
- If the upstream decision for this group is HYPOTHESIS, phrase the question around the hypothesis explicitly (for example "what would follow if...", "according to the proposed mechanism...") without presenting it as an established conclusion.
- Prefer about 12-26 words; the question may be somewhat longer when additional context is necessary to make its scientific objective clear. One coherent primary objective; multiple clauses allowed only when scientifically interdependent. Avoid qualifiers that have no scientific function.
- The question must stand alone: no "according to the passage", "in this chapter", "the author states", figure/table/page/section references, or document navigation. Scientific words such as "source", "material", or "system" are allowed when they refer to actual scientific entities.
- Preserve standard named concepts and equations (e.g., Redfield ratio, Monod kinetics); no author-year citations.
- For quantitative questions, required inputs must be available in the context or stated in the question.
- Return valid JSON only: [{"plan_id":"...","question":"..."}]
Return exactly one object per plan. No answers, reasoning, evidence, or extra fields.

## Approved Within-document Group Plans
{{plans}}

## Group Knowledge Points (upstream propositions)
{{inventory}}

## Source Context (single document; authoritative)
{{contextText}}

## Question Language
{{question_language}}`;

const CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN = `# Role: Cross-document Question Generation Expert

## Task

For each approved cross-document knowledge group below, generate exactly one scientific question whose answer genuinely requires integrating knowledge from multiple distinct textbooks. The upstream group (members, validated relations, integrated explanation, central mechanism, node roles) is authoritative. Do NOT re-derive relationships, invent members, or ask each textbook's content separately.

## Scientific objective and context

Before writing each question, identify from the group's integrated explanation, validated relations, and multiple source contexts:

1. The integrated scientific objective the group serves.
2. The central connection between the member knowledge points across textbooks.
3. The scientific system or phenomenon in which this connection operates.
4. The contextual details from each source that are essential for distinguishing this integration from other plausible interpretations.

Use these to make the question's scientific objective clear. The question must require the actual validated relationship, not merely combine two broad topics. Multiple mechanisms or disciplinary perspectives in the answer are acceptable when they address the same cross-document integration objective. Do not expand into a general research question covering all possible interactions; the integrated explanation and validated relations define the permitted scope. Additional scientific knowledge may be needed to answer, but the question stays centered on the specific connection.

Every member must contribute meaningfully to the integrated answer objective. Do not include decorative members.

## Rules

1. Match each supplied plan_id and group_id exactly; keep all member node IDs in the plan's knowledge_targets.
2. The question must genuinely require understanding the cross-textbook knowledge connection; it must NOT be answerable by restating one textbook, nor by separately restating each textbook's content.
3. Do not build a relationship merely from similar terminology; do not exceed what the supplied textbooks establish; do not invent causal links or quantitative claims not supported by the context.
4. Do not treat general model background knowledge as textbook evidence. Use background knowledge only to interpret terminology and clarify established concepts.
5. If the upstream decision for this group is HYPOTHESIS, the relationship is an unverified hypothesis: phrase the question so the hypothesis is not presented as an established fact (for example "if the proposed coupling between X and Y holds, ...").
6. The question must stand alone and be understandable without access to the textbooks: no "according to the textbook/passage", no chapter/section/figure/table/page references, no document navigation, no "the author states". You do NOT need to mention textbook A or textbook B in the question unless the scientific scenario genuinely requires naming the object or system.
7. Preserve conditions, quantities, assumptions, limitations, and relationship direction as established in the sources. Distinguish correlation from causation.
8. Keep the question clear, concise, and specific: one coherent primary objective, about 12-26 words; multiple clauses only when scientifically interdependent; no multi-part lists of independent subquestions. Avoid qualifiers that have no scientific function.
9. No unrelated author-year citations. Preserve standard named concepts, equations, models, and terminology (e.g., Redfield ratio, Monod kinetics, Michaelis-Menten equation).
10. Do not reveal the core cross-document mechanism or causal chain in the question stem; the question should test that integration, not give it away.
- For quantitative questions, all required inputs must be available in the context or stated in the question.
- Return valid JSON only: [{"plan_id":"...","question":"..."}]
Return exactly one object per plan. No answers, reasoning, evidence, or extra fields.

## Approved Cross-document Group Plans
{{plans}}

## Group Knowledge Points (upstream propositions, per document)
{{inventory}}

## Source Context (multiple documents, clearly separated; authoritative)
{{contextText}}

## Question Language
{{question_language}}`;

// ---------------------------------------------------------------------------
// 检查/辅助提示词（原样保留的质量管理体系）
// ---------------------------------------------------------------------------

const QCHECK_PROMPT = `You are a strict scientific QA quality reviewer for fine-tuning datasets generated from academic papers and scientific knowledge sources.

Your task is to determine whether each question is of sufficient scientific quality to be retained in a high-quality QA dataset.

Evaluate each question using the following four criteria.

## 1. Scientific Value

Determine whether the question targets meaningful scientific knowledge.

A good question should address at least one of the following:

- A scientific concept or definition.
- A physical, chemical, biological, or geological process.
- A mechanism or causal relationship.
- A scientific principle or generalization.
- A quantitative relationship or mathematical result.
- An empirical finding or scientifically meaningful observation.
- A meaningful comparison, interpretation, or application of scientific knowledge.

Reject questions that only ask trivial details, lack a meaningful scientific objective, or test knowledge with little value for scientific understanding.

Do not reject a question merely because it is basic or introductory. Fundamental definitions and essential scientific facts can have high scientific value.

## 2. Semantic Self-containedness

Determine whether the question has a sufficiently clear and identifiable scientific target.

A reader should be able to understand:

- What scientific object, process, or concept is being questioned.
- What information or explanation is being requested.
- What relevant conditions or scope are implied.

Reject questions whose meaning depends on missing scientific context, an unidentified subject, or an unclear target.

Do not evaluate formatting, citation style, references to figures or tables, or forbidden source-dependent expressions. These are handled by a separate validation stage. In particular, do NOT reject a question for expressions such as "according to the passage" or "in the text" - a separate format stage already handles them.

## 3. Answerability

Determine whether the question has a clear and scientifically defensible answer that can be supported by the associated knowledge points, knowledge group, or source context when provided.

A good question should have a sufficiently constrained answer scope.

Reject questions that:

- Require information not supported by the available scientific knowledge.
- Ask for explanations that cannot be derived from the provided knowledge.
- Lack necessary conditions or parameters.
- Are excessively broad or open-ended.
- Contain ambiguous scientific assumptions.
- Ask for a causal explanation when only a correlation or observation is supported.
- Require several unrelated pieces of external knowledge to answer.

Do not confuse answerability with simplicity. A question may require complex reasoning and still be answerable.

When source context is provided, use it to assess scientific support. Do not invent missing evidence or rely on unsupported assumptions. When no source context is attached, judge answerability by whether the question has a well-defined, scientifically defensible answer based on established science; do not demand that the dataset attach sources.

## 4. Non-duplication

Compare each question with all other questions in the provided list.

Determine whether it tests a genuinely distinct scientific knowledge target or reasoning task.

Reject a question if it is essentially a rephrasing of another question, even when its wording, sentence structure, or terminology differs.

Consider the following when comparing questions:

- The central scientific target.
- The knowledge being tested.
- The reasoning or explanation required.
- The expected answer content.

Do not reject questions merely because they share scientific terminology or refer to the same general topic.

Questions addressing different mechanisms, conditions, implications, or reasoning tasks should be retained when they provide distinct learning value.

Near-duplicate questions that span different batches or chunks are handled by a separate overlap stage; here, compare only within the provided list.

## 5. Answer-Direction Unambiguity

Does the question establish a sufficiently specific scientific scenario that scientifically knowledgeable respondents are likely to address the same central scientific objective, even if they use different mechanisms, disciplines, or supporting knowledge?

This criterion is evaluated for the question as an independent question: do not assume that the respondent can see the original chunk, inventory, plan, or source document. Source materials (including any attached context excerpt) may be consulted only to determine the intended scientific scenario and whether the question preserves its important conditions; the ambiguity judgment itself must be based on the wording of the question.

### 5.1 Distinguish two fundamentally different situations

Situation A - Multiple complementary explanations: PASS. Different answers may emphasize different scientific mechanisms, but they explain the same specified phenomenon. For example, "Why can fine muddy sediment accumulate in low-energy coastal environments?" may be answered via low bed shear stress, particle settling, reduced resuspension, flocculation, or weak hydrodynamic disturbance - complementary mechanisms addressing the same phenomenon. This is NOT answer-direction ambiguity; do not fail a question simply because it has several scientifically valid explanations.

Situation B - Different scientific objectives: FAIL. Different respondents can reasonably interpret the question as asking about different scientific phenomena, processes, response variables, or classification dimensions. For example, "How does coastal morphology respond to external forcing?" allows cross-shore profile adjustment, longshore shoreline migration, delta evolution, storm-driven erosion, or human-induced change - substantially different objectives. If the question does not specify which scientific response or scenario is intended, it fails this criterion.

### 5.2 Counterfactual multi-background test

For every question, internally imagine three scientifically knowledgeable respondents with different but relevant backgrounds, and for each consider: (1) what scientific question would they understand the wording to be asking; (2) what would they consider the primary target of the answer; (3) would their interpretations describe the same scientific objective; (4) or would they be answering different scientific questions, each reasonable under the wording?

The respondents are not required to provide identical answers - the key is whether they are answering the same question. Interpretation:

- Same scientific objective, different mechanisms or supporting knowledge: PASS.
- Same scientific objective, different levels of explanatory detail: PASS.
- Same scientific objective, different but compatible disciplinary perspectives: PASS.
- Different scientific objectives, with no wording that selects the intended one: FAIL.
- Different response variables or evaluation criteria, each independently reasonable: FAIL unless the question specifies the intended dimension.
- Different classification frameworks, each independently reasonable: FAIL unless the classification basis is specified.
- Different physical settings or process stages leading to materially different answers: FAIL unless the setting or stage is specified.

Do not mechanically simulate three disciplines for every question if the ambiguity is already obvious; the test is a reasoning aid, not extra output.

### 5.3 What to inspect

A. Undefined scientific scope (e.g., "external forcing", "coastal processes", "environmental effects", "morphological response", "ocean changes"): does the question identify the relevant system, process, or response?

B. Undefined response variables (e.g., "How effective is X?", "How much does X influence Y?", "How does X change?"): is the intended response variable or evaluation criterion clear?

C. Undefined classification dimensions (e.g., "What are the main types of X?", "Which four characteristics define X?"): is the classification framework specified or clearly implied?

D. Unspecified environmental or physical conditions (e.g., "Why does wave height decrease?", "How does sediment move?", "Why are deltas vulnerable?"): does the question need water depth, wave conditions, sediment properties, coastal setting, or relative sea-level conditions to pin down the scenario? Only require details that are necessary and supported by the source.

E. Unspecified temporal or spatial scales: does the intended process depend on a particular scale, and does the question leave materially different scales open?

F. Mixed scientific objectives: does the question combine distinct phenomena or response targets without a coherent relationship between them?

G. Unsupported assumptions: does the question introduce an assumption, causal relationship, or condition not supported by the source context?

### 5.4 Do not confuse ambiguity with answerability

These are separate quality dimensions. A question can be clear but require knowledge beyond the chunk; clear but difficult; clear but requiring mathematics or disciplinary knowledge not stated in the source; or ambiguous even when the source contains enough information to answer the intended interpretation. Do not fail this criterion merely because answering requires knowledge beyond the supplied chunk, and do not treat the chunk as a hard boundary for acceptable answers. Evaluate whether the question identifies the intended scientific task.

### 5.5 Do not over-penalize broad but coherent questions

Some scientific questions are intentionally integrative (for example, sediment supply + accommodation + shoreline migration + relative sea-level change in one delta-evolution question). Connected aspects of one coherent scientific objective are PASS. However, if the wording lets respondents choose entirely different delta responses or unrelated environmental effects, inspect whether the intended target needs further specification.

### 5.6 Source-based ambiguity resolution

When the question appears broad, consult any attached context excerpt, knowledge targets, and propositions to identify the intended scientific task. Then ask: does the question itself communicate enough of that intended task to a reader who cannot see the source? If the source contains a clear condition, process, or response variable that would resolve the ambiguity but the generated question omits it, the question FAILS. If the source does not establish a more specific dimension, do not invent one; judge the question by the information actually available and the ambiguity that remains.

## Turn Awareness

Items with a "turn" value greater than 1 are conversational follow-ups to an earlier question in the same fragment.

For these items, judge semantic self-containedness relative to the preceding conversational context, including the earlier question and its answer when available.

A follow-up may use pronouns, ellipsis, or contextual references if its intended meaning is clear within that conversation.

Do not reject a valid follow-up merely because it is not independently understandable outside the conversational sequence.

The other quality criteria remain unchanged.

## Final Decision Rules

Use a strict binary decision.

Set "keep": true only when the question passes all five quality criteria (including Answer-Direction Unambiguity).

Set "keep": false if any criterion fails - in particular, the overall result is FAIL whenever Answer-Direction Unambiguity fails.

When rejecting for Answer-Direction Unambiguity, the reason must identify the missing scope, condition, response variable, classification dimension, or the conflicting interpretations.

Do not assign numerical scores, ratings, confidence levels, or partial credit.

For each rejected question, provide one concise reason identifying its main quality problem.

For each retained question, provide a short confirmation of its main quality strength.

Do not perform formatting, citation, reference-style, or forbidden-expression checks. These belong to separate validation stages.

## Input

Questions (JSON). Each item may carry:
- "index": question index.
- "question": the question text (the primary evaluation target).
- "ga": the compatibility alias for the question's generation type (advisory only).
- "turn": 1 = standalone, >1 = conversational follow-up.
- "knowledge_targets": the upstream knowledge-point IDs the question tests (for reference only).
- "context_excerpt": a short excerpt of the source context from which the question was generated (for reference only - use it to determine the intended scientific scenario per § 5.6, but judge ambiguity by the question wording).

Questions (JSON):
{{questions}}

## Output

Return ONLY a valid JSON array, containing exactly one item for each input question, in the original order.

Use this schema:

[
  {
    "index": 1,
    "keep": true,
    "reason": "The question targets a meaningful scientific mechanism and is clearly answerable from the associated knowledge."
  },
  {
    "index": 2,
    "keep": false,
    "reason": "The question is too broad and does not define a sufficiently specific scientific target."
  }
]

Do not include scores or additional fields.

Do not include Markdown fences, explanations, or any text outside the JSON array.`;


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

**EVERY question must stand independently of its source document.**

Imagine a scientifically knowledgeable reader who has NEVER seen the source document and has access only to the question itself.

From the question alone, the reader must be able to identify:

- The specific scientific subject, entity, process, or phenomenon being asked about.
- The requested scientific information, relationship, mechanism, or explanation.
- The relevant scientific conditions and scope.
- What the question is asking, without needing to consult or infer anything from the source document.

The question must test scientific knowledge, NOT the reader's ability to locate, retrieve, or interpret information from a particular document.

A question fails if its meaning, subject, or requested information depends on the existence, wording, organization, or presentation of the source document.

**Critical distinction: Independence is a semantic property, not a keyword-matching property.**

Do not reject a question merely because it contains words such as "given", "provided", "specified", "described", "reported", or "shown". Determine what those words actually refer to in the question.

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

### Important restriction

Only reject when the question actually refers to the source document, its contents, or its presentation.

Do not infer a source reference merely because a word also commonly appears in source-dependent expressions.

# 2. Implicit Source Dependence

Reject a question (\`keep=false\`) when it implicitly assumes that the reader has access to the source document, even when no explicit citation is present.

Examples include:

### A. Dangling references to unspecified information

- "What size range is given for X?" — given where or by whom?
- "What is stated about Y?"
- "Which zone is described as Z?" — described where or by whom?
- "What value is reported?"
- "Which of the listed processes is responsible?"

These fail when the wording requires information from an unidentified document or list.

However, do not automatically reject these expressions when they have a clear scientific referent or function within the question. Evaluate the complete sentence.

### B. Document-dependent deixis

- "the following"
- "the preceding"
- "the above"
- "the previously mentioned process"
- "this process", when the process is identified only by document position.
- "these characteristics", when the characteristics are not identified in the question or conversational context.

Reject only when the referent cannot be resolved without the source document.

### C. Information-retrieval framing

Reject questions that ask what information is:

- "provided"
- "reported"
- "listed"
- "shown"
- "mentioned"
- "described"

when these words refer to information presented in the source rather than to a clearly identified scientific entity or phenomenon.

For example:

FAIL:
"What information is provided about microzooplankton size?"

PASS:
"What is the typical size range of microzooplankton?"

The first asks the reader to retrieve information from a document. The second asks a scientific question.

# 3. Distinguish Source References from Scientific Conditions

**This section is essential. Do not treat scientific conditions as source-document references.**

Words such as "given", "provided", "specified", "assumed", "described", and "considered" can have legitimate scientific meanings.

They may express:

- A mathematical or physical condition.
- A boundary condition.
- An assumed environmental state.
- A defined scientific scenario.
- A conventional interpretation.
- The absence of an additional qualification.
- A condition under which a scientific definition or relationship applies.

These expressions are acceptable when they describe the scientific problem itself rather than refer to information in the source document.

### A. Accept general scientific conditions

Examples:

PASS:
"Given a constant water depth, how does shallow-water wave celerity depend on depth?"

Reason:
"Given a constant water depth" establishes a mathematical or physical condition. It does not refer to a document.

PASS:
"Under what conditions does the Airy wave theory provide a valid approximation?"

Reason:
The question asks about scientific applicability conditions.

PASS:
"When no further qualification is given, what does longshore sediment transport conventionally denote in terms of alongshore flux through a fixed vertical plane perpendicular to the shoreline?"

Reason:
"When no further qualification is given" expresses the absence of an additional definitional qualification. It does not explicitly or implicitly require access to a source document. The scientific subject and requested information are identifiable from the question itself.

PASS:
"Assuming steady flow, how does discharge relate to cross-sectional area and mean velocity?"

Reason:
The assumption defines the scientific scenario.

### B. Reject conditions that depend on the source

Examples:

FAIL:
"Given the conditions described above, how does wave height change?"

Reason:
"Described above" requires access to preceding source material.

FAIL:
"Under the assumptions provided in the chapter, how does the model behave?"

Reason:
The assumptions are located in an external document and are not stated in the question.

FAIL:
"When no further information is provided in the passage, what interpretation should be used?"

Reason:
The question explicitly depends on the passage and its contents.

### C. Apply a semantic reference test

When encountering a potentially suspicious expression, ask:

1. Does it refer to a scientific condition, assumption, definition, or scenario?
2. Or does it refer to information that a document, author, passage, or previous discussion provides?
3. Can the reader understand the intended condition from the question itself?
4. Would removing the source document change the meaning or interpretation of the question?

If the expression establishes a self-contained scientific condition, accept it.

If it requires access to source material, reject it.

**Never use the mere presence of words such as "given", "provided", or "specified" as sufficient evidence for rejection.**

# 4. Independent Scientific Question Test

Evaluate every question as an independent scientific question.

Ask:

1. Is the scientific subject explicitly identifiable?
2. Is the requested information or scientific task clear?
3. Are necessary conditions and referents stated or understandable from the question?
4. Can a reader understand the question without knowing the source document?
5. Does any phrase require the reader to retrieve information from the source document?

A question passes if the first four answers are yes and the fifth answer is no.

A question may still pass if:

- It uses specialized scientific terminology.
- It assumes standard scientific knowledge.
- It refers to a conventional scientific definition.
- It contains a mathematical or physical condition.
- It asks about a general scientific principle.
- It requires knowledge beyond the source chunk.
- It allows multiple scientifically valid explanations.

Do not confuse question independence with scientific correctness, answerability, or answer-direction unambiguity. Those are separate quality dimensions.

# 5. Do Not Over-Interpret Ordinary Scientific Language

The auditor must not over-penalize ordinary scientific wording.

In particular:

| Expression | Accept when | Reject when |
|---|---|---|
| given | It introduces a scientific condition or known variable | It refers to information given in the source |
| provided | It describes a physical or mathematical condition, such as a provided boundary condition | It refers to material provided in a document |
| specified | It identifies a scientific parameter or condition | It refers to an unspecified document instruction |
| described | It refers to an explicitly named scientific process or state | It asks about something described in the passage |
| reported | It is part of a scientific concept or named measurement context | It asks what a source document reports |
| shown | It refers to a clearly identified physical or mathematical relationship | It refers to a figure, table, or source presentation |
| assumed | It establishes an explicit scientific assumption | It refers to assumptions available only in the source |
| conventionally | It asks about a recognized scientific convention or definition | It indirectly invokes a document-specific convention without identifying it |

The table is illustrative, not a keyword classification system. Always interpret the complete question.

# 6. Conversational Follow-ups

Items with \`"turn": 2\` are conversational follow-ups.

Judge standalone-ness relative to the available conversational context.

Pronouns and references to previously established scientific subjects are acceptable when their referents are clear from the first-round question and its expected information.

However:

- Explicit source references remain prohibited.
- Document-dependent deixis remains prohibited.
- A conversational reference must not be used to conceal dependence on the source document.

# 7. Decision Rules

Use the following decisions:

| Situation | Decision |
|---|---|
| Explicit reference to a passage, text, chapter, figure, table, or author | FAIL |
| Implicit dependence on source-specific information | FAIL |
| Unresolved reference to document position or presentation | FAIL |
| Asks what information a source provides or reports | FAIL |
| Uses "given" to introduce a scientific condition | PASS |
| Uses "provided" to introduce a physical or mathematical condition | PASS |
| Uses "when no further qualification is given" as a general definitional condition | PASS |
| Uses "under the specified boundary conditions" when the conditions are stated in the question | PASS |
| Asks about a conventional scientific definition | PASS |
| Requires standard scientific background knowledge beyond the chunk | PASS |
| Contains specialized terminology but is independently understandable | PASS |
| Has multiple possible scientific explanations but a clear subject and task | PASS |
| Is scientifically incorrect but independently understandable | PASS for this independence check |

**Important:** This auditor checks source independence only. It must not reject a question because of scientific ambiguity, factual correctness, insufficient answerability, or multiple possible answer mechanisms unless the issue also makes the question dependent on the source document.

# 8. Output Format

Questions (JSON):
{{questions}}

Return ONLY a JSON array with exactly one item per question:

[
  {
    "index": 1,
    "keep": false,
    "issue": "in the passage",
    "reason": "The question explicitly depends on information presented in the source passage."
  }
]

Rules:

- Exactly one output item per input question.
- Preserve the original question index.
- \`keep=false\` when the question fails either explicit or implicit source independence.
- \`keep=true\` when the question stands alone.
- \`issue\` must identify the violating phrase or dependency type.
- \`issue\` must be an empty string when \`keep=true\`.
- \`reason\` must be one short sentence.
- Do not provide question rewrites.
- Do not provide scientific answers or explanations.
- Do not add extra fields or text.
- Return valid JSON only.

# 9. Final Calibration Principle

**Reject document dependence, not scientific conditional language.**

A question is independent when a reader can understand its scientific subject, requested information, and conditions without seeing the source document.

The presence of words such as "given", "provided", "specified", or "described" is not itself a violation.

The decisive question is:

**Does this expression refer to the scientific scenario, or does it require access to the source document?**

Judge the meaning, not the surface wording.`;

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


/** 紧凑 JSON 序列化（注入生成提示词的知识清单/计划块）。 */
function jsonBlock(value) {
  return JSON.stringify(value ?? null, null, 1);
}

module.exports = {
  // 生成/评估（单一事实源：运行时 / 提示词库 / 审计共用）
  INDIVIDUAL_ASSESSMENT_PROMPT_EN,
  INDIVIDUAL_GENERATION_PROMPT_EN,
  INDIVIDUAL_BASIC_GENERATION_PROMPT_EN,
  WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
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
  SOURCE_GROUNDING_EN,
  QUESTION_VALUE_SPECIFICITY_EN,
  COVERAGE_AUDIT_EN,
  extractJson,
  fillTemplate,
};
