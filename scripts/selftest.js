"use strict";

/**
 * chunks-q 自测（不联网）：证据绑定、前提附录、提示词与解析、问题行溯源、
 * 统计表单、审阅产物、设置白名单、上游分块读取。运行: npm test
 */

const fs = require("fs");
const path = require("path");
const os = require("os");

const {
  QUESTION_PROMPT_EN, QUESTION_PROMPT_ZH, QCHECK_PROMPT, FOLLOWUP_PROMPT,
  OVERLAP_PROMPT, SAMPLE_COMPARE_PROMPT, extractJson, fillTemplate,
  gaInstructionBlock, applyGaInstruction, contextPreambleBlock, roleGuideBlock, buildMergedQuestionPrompt,
} = require("../server/prompts");
const qutil = require("../server/qutil");
const { BUILTIN_GA_DEFS, NON_MATH_GA_DEFS, MATH_GA_DEFS, ROLE_LABELS, trackOf } = require("../server/ga");
const { resolveGaPairs, buildQuestionPrompt, toQuestionRow, buildStats, seededShuffle, chainEligible, loadChunksInput, parseGenItems, assignQuestionShares, runFormatCheck, formatCheckQuestion } = require("../server/pipeline");
const { sanitizeSettings, sanitizeGaPairs, DEFAULT_SETTINGS, DEFAULT_GA_PAIRS, MODEL_PROVIDERS } = require("../server/state");
const { chatUrls, normalizeEndpoint, newTokenStats, recordUsage, modelsUrls, parseModelList } = require("../server/llm");
const review = require("../server/review");
const { scanFiles, scanRoot, outputPaths } = require("../server/scanner");

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log("  ✔ " + name);
  } else {
    failed++;
    console.log("  ✗ " + name + (extra ? "\n    " + String(extra).slice(0, 300) : ""));
  }
}

console.log("== GA 库（问题侧常量） ==");
check("双轨 11 个 GA 定义（非数学 6 + 数学 5）", BUILTIN_GA_DEFS.length === 11 && NON_MATH_GA_DEFS.length === 6 && MATH_GA_DEFS.length === 5);
check("trackOf 判断轨道", trackOf("formula") === "math" && trackOf("fact") === "non-math" && trackOf("unknown-x") === "non-math");
check("角色标签存在（展示用）", ROLE_LABELS.overview.includes("概括"));

console.log("== 角色→GA 分配（本工具职责） ==");
const { assignGasFactual, resolveGaDef, detectMathGas, FACTUAL_DEFAULT_GAS } = require("../server/ga");
check("factual 统一 GA：与内容无关的基础集", assignGasFactual("any textbook passage", {}).map((g) => g.name).join("+") === FACTUAL_DEFAULT_GAS.join("+"));
check("factual 逐 GA 分配方式：mode=always 覆盖 + 只用启用的 GA", assignGasFactual("text", { gaPairs: [{ name: "fact", enabled: true, mode: "always" }, { name: "formula", enabled: true, mode: "always" }] }).map((g) => g.name).join("+") === "fact+formula");
check("factual 尊重 gaPairs 停用", assignGasFactual("text", { gaPairs: [{ name: "relation", enabled: false }, { name: "fact", enabled: true }, { name: "synthesize", enabled: true }] }).map((g) => g.name).join("+") === "fact+synthesize");
check("factual mode=trigger：扫描命中才分配", assignGasFactual("The derivation proceeds: DISPLAYMATH with substitution.", { gaPairs: [{ name: "derive", enabled: true, mode: "trigger" }, { name: "fact", enabled: true, mode: "always" }] }).map((g) => g.name).includes("derive"));
check("gaPairs 覆盖指令", (resolveGaDef("fact", { gaPairs: [{ name: "fact", prompt: "custom" }] }) || {}).prompt === "custom");
check("gaPairs 停用返回 null", resolveGaDef("fact", { gaPairs: [{ name: "fact", enabled: false }] }) === null);
check("数学触发扫描", (() => {
  const hit = detectMathGas("We substitute the expansion; the relation tends to a power law where $a_x$ is defined as the scaling limit.");
  return hit.includes("derive") && hit.includes("limit") && hit.includes("definition");
})());

console.log("== 流程解析与 factual 统一 GA（教材流程） ==");
const fa = assignGasFactual("plain textbook text", {});
const fb = assignGasFactual("completely different passage DISPLAYMATH with formulas given by", {});
check("factual 统一 GA（与角色/内容无关）+ 数学触发叠加", fa.map((g) => g.name).join("+") === FACTUAL_DEFAULT_GAS.join("+") && fb.map((g) => g.name).join("+").startsWith("fact+relation+synthesize+formula"));
check("factual GA 集可配置（gaPairs 即分配清单）", assignGasFactual("text", { gaPairs: [{ name: "fact", enabled: true, mode: "always" }] }).map((g) => g.name).join("+") === "fact" && assignGasFactual("text", { gaPairs: [{ name: "relation", enabled: false }, { name: "fact", enabled: true, mode: "always" }, { name: "synthesize", enabled: true, mode: "always" }] }).map((g) => g.name).join("+") === "fact+synthesize");

console.log("== 提示词预览（零 LLM） ==");
const { buildPromptPreview } = require("../server/promptpreview");
const { assignChunkGas } = require("../server/pipeline");
const pvChunks = [
  { index: 1, summary: "1 Intro", content: "Introduction text with definition of X.", role: "other", skipGen: false, premise: null, premiseRefs: [] },
  { index: 2, summary: "2 Method", content: "We substitute: $a=b$ derivation. The flux is given by $a=b$ here.", role: "other", skipGen: false, premise: "[Eq (1) - quoted from Chunk 1]\na=b holds.", premiseRefs: [{ name: "Eq (1)", chunkIndex: 1 }] },
  { index: 3, summary: "Refs", content: "references", role: "backmatter", skipGen: true, premise: null, premiseRefs: [] },
];
const pvSettings = require("../server/state").sanitizeSettings({});
const pvFlow = assignChunkGas(pvChunks, pvSettings);
const pv = buildPromptPreview({ stem: "doc", chunks: pvChunks, settings: pvSettings, profile: { flow: "research" }, flowInfo: pvFlow });
check("预览含流程/分配表/合并与逐 GA 实例", pv.markdown.includes("Flow: factual") && pv.markdown.includes("GA assignment per chunk") && pv.markdown.includes("Merged prompts") && pv.markdown.includes("Per-GA prompts") && pv.markdown.includes('"fact"'));
check("预览注入前提块与正文", pv.markdown.includes("Premises from earlier sections") && pv.markdown.includes("a=b holds.") && pv.markdown.includes("derivation"));
check("skipGen 块不参与分配表", !/\| 3 \|/.test(pv.markdown.split("GA assignment per chunk")[1].split("##")[0]));
check("factual 专版不注入角色引导块", (() => {
  const s2 = require("../server/state").sanitizeSettings({});
  pvChunks[0].role = "intro";
  const f2 = assignChunkGas(pvChunks, s2);
  const pv2 = buildPromptPreview({ stem: "doc", chunks: pvChunks, settings: s2, profile: { flow: "factual" }, flowInfo: f2 });
  pvChunks[0].role = "other";
  return !pv2.markdown.includes("Fragment role and question focus");
})());
check("预览返回结构化 sections（标题/元信息/提示词齐全）", (() => {
  const s2 = require("../server/state").sanitizeSettings({});
  const c2 = [{ index: 1, summary: "S", content: "Some text.", role: "other", skipGen: false, premise: null, premiseRefs: [] }];
  const p2 = buildPromptPreview({ stem: "doc", chunks: c2, settings: s2, profile: { flow: "factual" }, flowInfo: assignChunkGas(c2, s2) });
  return Array.isArray(p2.sections) && p2.sections.length >= 2 && p2.sections.every((s) => s.title && s.meta !== undefined && typeof s.prompt === "string" && s.prompt.includes("## Text to Analyze:"));
})());

console.log("== 提示词预览（设置页示例模式，零 LLM、不落盘） ==");
const { buildSamplePromptPreview, sampleChunk, SAMPLE_CHUNK_TEXT } = require("../server/promptpreview");
const spv = buildSamplePromptPreview({ settings: pvSettings });
check("示例预览：内置片段触发统一 GA + 数学触发叠加", spv.info.gaUsed.join("+") === "fact+relation+synthesize+formula", spv.info.gaUsed);
check("示例预览：merged 与逐 GA 实例份数齐全", spv.sections.length === 1 + spv.info.gaUsed.length && spv.markdown.includes("Merged prompts") && spv.markdown.includes("Per-GA prompts"));
check("示例预览：sections 与 markdown 同源且均含注入正文", spv.sections.every((s) => spv.markdown.includes(s.title)) && spv.sections.every((s) => s.prompt.includes("Air–Sea CO2 Exchange")));
check("示例预览：占位符全部填充（无 {{text}}/{{number}}/{{gasBlock}} 残留）", spv.sections.every((s) => !s.prompt.includes("{{text}}") && !s.prompt.includes("{{number}}") && !s.prompt.includes("{{textLength}}") && !s.prompt.includes("{{gasBlock}}")));
check("示例预览：sampleChunk 行结构同上游契约", (() => {
  const row = sampleChunk("XYZ");
  return row.index === 1 && row.skipGen === false && Array.isArray(row.premiseRefs) && row.charLen === 3 && row.content === "XYZ";
})());
check("示例预览：自定义片段覆盖内置", (() => {
  const c = buildSamplePromptPreview({ settings: pvSettings, sampleText: "CUSTOM-TEXT for preview." });
  return c.sampleSource === "custom" && c.sections.every((s) => s.prompt.includes("CUSTOM-TEXT for preview.")) && !c.markdown.includes("Air–Sea CO2 Exchange");
})());
check("示例预览：zh-CN 语言切换反映到提示词", (() => {
  const z = buildSamplePromptPreview({ settings: sanitizeSettings({ language: "zh-CN" }) });
  return z.info.lang === "zh-CN" && z.sections.every((s) => s.prompt.includes("提问角度") || !s.prompt.includes("Questioning Angle"));
})());

console.log("== 分块缓存（断点续跑，-q-parts） ==");
const { partFileName, writePartRows, loadPartRows } = require("../server/pipeline");
const partsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cq-parts-"));
const partRows = [
  { id: "doc-q1", question: "q1?", gaPair: "fact", chunkIndex: 2, chunkName: "n", chunkContent: "c", qOverlap: { overlap: 10, keep: true }, tempId: "t2-fact-1" },
  { id: "doc-q2", question: "q2?", gaPair: "relation", chunkIndex: 2, chunkName: "n", chunkContent: "c", qOverlap: null, tempId: "t2-relation-1" },
];
const partFile = path.join(partsTmp, partFileName(2, "CHUNK-BODY"));
check("缓存文件名含块号与内容哈希（内容变则名变）", partFileName(2, "CHUNK-BODY") === partFileName(2, "CHUNK-BODY") && partFileName(2, "OTHER") !== partFileName(2, "CHUNK-BODY") && /chunk-2-[0-9a-f]{8}\.jsonl/.test(partFileName(2, "X")));
writePartRows(partFile, partRows);
const loadedPart = loadPartRows(partFile, 2);
check("缓存读写回环：行数与字段保真", loadedPart.length === 2 && loadedPart[0].tempId === "t2-fact-1" && loadedPart[0].qOverlap.overlap === 10 && loadedPart[1].gaPair === "relation");
check("chunkIndex 不一致视为无缓存", loadPartRows(partFile, 3) === null);
fs.writeFileSync(partFile, '{"chunkIndex":2,"broken\n', "utf8");
check("损坏文件视为无缓存（重新生成）", loadPartRows(partFile, 2) === null);
writePartRows(partFile, []);
check("空缓存合法（标记该块已处理，重跑不再生成）", Array.isArray(loadPartRows(partFile, 2)) && loadPartRows(partFile, 2).length === 0);
check("缓存文件不存在返回 null", loadPartRows(path.join(partsTmp, "chunk-9-00000000.jsonl"), 9) === null);
fs.rmSync(partsTmp, { recursive: true, force: true });

console.log("== 模型服务预检（preflight） ==");
const { execFileSync } = require("child_process");
const { healthUrls } = require("../server/llm");
check("health URL 形态：/v1 结尾不重复补", JSON.stringify(healthUrls("http://127.0.0.1:8080/v1")) === JSON.stringify(["http://127.0.0.1:8080/v1/health"]));
check("health URL 形态：根路径补 /v1", JSON.stringify(healthUrls("http://127.0.0.1:8080/")) === JSON.stringify(["http://127.0.0.1:8080/health", "http://127.0.0.1:8080/v1/health"]));
check("预检：无 endpoint / 连接拒绝均返回失败且不抛错", (() => {
  try {
    execFileSync(
      process.execPath,
      [
        "-e",
        `const { preflightModel } = require(${JSON.stringify(path.join(__dirname, "..", "server", "llm.js"))});
         (async () => {
           const a = await preflightModel({});
           const b = await preflightModel({ endpoint: "http://127.0.0.1:9/v1" }, { timeoutMs: 3000 });
           process.exit(a && a.ok === false && b && b.ok === false ? 0 : 1);
         })().catch(() => process.exit(1));`,
      ],
      { timeout: 30000 }
    );
    return true;
  } catch {
    return false;
  }
})());

console.log("== 运行中分块缓存浏览（loadPartsQuestions） ==");
const { loadPartsQuestions } = require("../server/review");
const pbDir = fs.mkdtempSync(path.join(os.tmpdir(), "cq-partsbrowse-"));
fs.writeFileSync(
  path.join(pbDir, "chunk-1-abc.jsonl"),
  JSON.stringify({ question: "q1", gaPair: "fact", chunkIndex: 1, tempId: "t1-1" }) + "\n" +
  "这行损坏\n" +
  JSON.stringify({ question: "q2", gaPair: "relation", chunkIndex: 2, tempId: "t2-1" }) + "\n",
  "utf8"
);
const pbRows = loadPartsQuestions(pbDir);
check("缓存行读取：坏行跳过、fromParts/partFile 来源标记", pbRows.rows.length === 2 && pbRows.rows.every((r) => r.fromParts) && pbRows.rows[0].partFile === "chunk-1-abc.jsonl" && pbRows.rows[1].chunkIndex === 2);
check("不存在的缓存目录返回空", loadPartsQuestions(path.join(pbDir, "nope")).rows.length === 0);
fs.rmSync(pbDir, { recursive: true, force: true });

console.log("== 证据绑定（qutil） =");

const BODY = "The spectral model describes growth and decay of wave energy across frequencies. Ocean waves affect air-sea fluxes significantly in mid latitudes.";
check("证据验证：逐字子串通过", qutil.verifyEvidence("Ocean waves affect air-sea fluxes", BODY) === true);
check("证据验证：非子串/过短拒绝", qutil.verifyEvidence("not in the body at all", BODY) === false && qutil.verifyEvidence("short", BODY) === false);
check("证据回定位：关键词命中原句", (() => {
  const ev = qutil.autoEvidence("How do ocean waves affect air-sea fluxes in mid latitudes?", BODY);
  return ev && ev.includes("air-sea fluxes");
})());
check("保护性句子切分：小数与行内公式不误切", (() => {
  const parts = qutil.splitSentencesProtected("The value is 3.14 here. Inline $a+b=c$ stays whole. Next sentence.");
  return parts.length === 3 && parts[0].includes("3.14");
})());

console.log("== 前提附录（与 md-chunks 的分工） ==");
check("premiseAppendix 附加前提", qutil.premiseAppendix("PREM-Q").includes("PREM-Q") && qutil.premiseAppendix("X").includes("Premises quoted"));
check("appendToChunk 开：正文 + 前提附录", qutil.questionChunkContent("BODY", "PREM", true) === "BODY" + qutil.premiseAppendix("PREM"));
check("appendToChunk 关：纯正文", qutil.questionChunkContent("BODY", "PREM", false) === "BODY");
check("无前提：纯正文", qutil.questionChunkContent(" BODY ", null, true) === "BODY");

console.log("== 提示词与解析 ==");
check("问题提示词占位符", QUESTION_PROMPT_EN.includes("{{text}}") && QUESTION_PROMPT_EN.includes("{{number}}") && QUESTION_PROMPT_EN.includes("{{textLength}}"));
check("中文模板占位符", QUESTION_PROMPT_ZH.includes("{{text}}") && QUESTION_PROMPT_ZH.includes("恰好生成 {{number}} 个问题"));
check("模板填充", fillTemplate("N={{number}} L={{textLength}}", { number: 3, textLength: 900 }) === "N=3 L=900");
check("JSON 提取（围栏）", Array.isArray(extractJson('思考...\n```json\n["q1","q2"]\n```')) && extractJson('```json\n["q1","q2"]\n```').length === 2);
check("JSON 提取（杂讯）", Array.isArray(extractJson('前缀 ["a"] 后缀')));
check("JSON 提取（截断修复）", Array.isArray(extractJson('["q1","q2')));
check("Q 检查/重合度/抽样提示词占位符", QCHECK_PROMPT.includes("{{questions}}") && OVERLAP_PROMPT.includes("{{threshold}}") && SAMPLE_COMPARE_PROMPT.includes("{{local}}") && SAMPLE_COMPARE_PROMPT.includes("{{reference}}"));
check("QCHECK 轮次感知（turn=2 相对上下文评判）", QCHECK_PROMPT.includes("Turn awareness") && QCHECK_PROMPT.includes("follow-ups"));
check("FOLLOWUP 提示词：四类角度定义", FOLLOWUP_PROMPT.includes("- premise:") && FOLLOWUP_PROMPT.includes("- whatif:") && FOLLOWUP_PROMPT.includes("- deepen:") && FOLLOWUP_PROMPT.includes("- transfer:"));
check("旧模板自动补拼角度块（置于正文之前）", (() => {
  const p = buildQuestionPrompt({ tpl: "Old {{textLength}}\n\n## Text to Analyze:\n{{text}}\n", lang: "en", pair: { name: "factual", prompt: "only facts" }, content: "TEXT", want: 1 });
  return p.includes("Questioning Angle (GA pair)") && p.indexOf("Questioning Angle") < p.indexOf("## Text to Analyze");
})());
check("general 角度不注入指令", !buildQuestionPrompt({ tpl: QUESTION_PROMPT_EN, lang: "en", pair: { name: "general", prompt: "", fallback: true }, content: "T", want: 1 }).includes("Questioning Angle (GA pair)"));
check("角度块 zh-CN 文案", gaInstructionBlock({ name: "factual", prompt: "只问事实" }, "zh-CN").includes("提问角度"));
check("applyGaInstruction 空块原样返回", applyGaInstruction("tpl {{gaInstruction}}", "") === "tpl {{gaInstruction}}");
check("前提块 en 文案（仅供理解 + 片段本身可答）", (() => {
  const b = contextPreambleBlock("PREMISE-Y", "en");
  return b.includes("PREMISE-Y") && b.includes("understanding only") && b.includes("answerable from the text fragment");
})());
check("角色引导块 overview（总结性）", roleGuideBlock("overview", "en").includes("AGGREGATED OVERVIEW") && roleGuideBlock("overview", "zh-CN").includes("高度总结性问题"));
check("合并生成模板：gas 块 + 编号", (() => {
  const p = buildMergedQuestionPrompt({ lang: "en", gas: [{ name: "fact", prompt: "facts" }, { name: "formula", prompt: "formulas", track: "math" }], content: "CONTENT-X", want: 3 });
  return p.includes('"fact"') && p.includes('"formula"') && p.includes("CONTENT-X") && !p.includes("{{gasBlock}}");
})());
check("parseGenItems：对象与纯字符串两形态", (() => {
  const items = parseGenItems([{ question: "What does Q1 describe?", evidence: "E1" }, "Q2 here is long enough"]);
  return items.length === 2 && items[0].provided === true && items[0].evidence === "E1" && items[1].provided === false;
})());

console.log("== 问题行溯源 ==");
const row = toQuestionRow({ question: "q1", gaPair: "factual", track: "non-math", chunkIndex: 3, chunkName: "Doc > Sec B", chunkContent: "c" }, 0, "doc");
check("问题行含 id/gaPair/track/chunkIndex/chunkName/chunkContent", row.id === "doc-q1" && row.gaPair === "factual" && row.track === "non-math" && row.chunkIndex === 3 && row.chunkName === "Doc > Sec B" && row.chunkContent === "c");
let rowThrew = false;
try {
  toQuestionRow({ question: "q", chunkName: "s" }, 0, "doc");
} catch {
  rowThrew = true;
}
check("缺 chunkContent 的问题行拒绝落盘", rowThrew);
const rowEx = toQuestionRow({ question: "q", chunkIndex: 1, chunkName: "n", chunkContent: "c", excluded: true, excludedBy: "overlap", qOverlap: { overlap: 90, keep: false } }, 0, "doc");
check("问题行携带剔除标记与三项检查字段", rowEx.excluded === true && rowEx.excludedBy === "overlap" && "qOverlap" in rowEx && "sampleCheck" in rowEx);

console.log("== 选链与统计 ==");
check("选链：数学轨问题成链", chainEligible({ track: "math", evidence: { quote: "plain sentence" } }) === true);
check("选链：非数学轨引用文献（span cite）成链", chainEligible({ track: "non-math", evidence: { quote: 'as shown in <span cite="ref-3">Smith 2020</span>' } }) === true);
check("选链：非数学轨无引用不成链", chainEligible({ track: "non-math", evidence: { quote: "plain narrative sentence" } }) === false);
const s1 = seededShuffle([1, 2, 3, 4, 5, 6, 7, 8], "seed");
const s2 = seededShuffle([1, 2, 3, 4, 5, 6, 7, 8], "seed");
check("seededShuffle 可复现且不丢元素", JSON.stringify(s1) === JSON.stringify(s2) && [...s1].sort((a, b) => a - b).join() === [1, 2, 3, 4, 5, 6, 7, 8].join());
check("无角度时回退 general", resolveGaPairs({ gaPairs: [] })[0].name === "general");

const tsStats = buildStats({
  questions: [
    { gaPair: "fact", track: "non-math", excluded: false, qOverlap: { keep: true, overlap: 20 }, sampleCheck: { score: 5, covered: true } },
    { gaPair: "fact", track: "non-math", excluded: true, excludedBy: "overlap", qOverlap: { keep: false, overlap: 90 } },
    { gaPair: "derive", track: "math", excluded: false, qOverlap: null },
  ],
  gaPairNames: ["fact", "derive"],
  sampleSummary: { model: "j", sampledChunks: 1, totalChunks: 2, questionsScored: 1, meanScore: 5, coverageRate: 100, perChunk: [{ chunkIndex: 1, localCount: 2, referenceCount: 2, meanScore: 5, coverageRate: 100 }] },
});
check("统计：总数/保留/剔除/剔除来源", tsStats.generated === 3 && tsStats.kept === 2 && tsStats.excluded === 1 && tsStats.excludedByOverlap === 1 && tsStats.excludedByQCheck === 0);
check("统计：byGa 分角度计数", tsStats.byGa.fact.generated === 2 && tsStats.byGa.fact.kept === 1 && tsStats.byGa.fact.overlapFlagged === 1 && tsStats.byGa.derive.kept === 1);
check("统计：byTrack 双轨计数", tsStats.byTrack["non-math"].generated === 2 && tsStats.byTrack["math"].generated === 1);
check("统计：抽样均分", tsStats.byGa.fact.sampleAvg === 5);

console.log("== 审阅产物（review） ==");
const tChunks = [
  { index: 1, summary: "Doc > Sec A", charLen: 12, content: "AAA content" },
  { index: 2, summary: "Doc > Sec B", charLen: 5, content: "BBB" },
];
const tQuestions = [
  { question: "q1", gaPair: "factual", chunkIndex: 2, chunkName: "Doc > Sec B", chunkContent: "BBB", qCheck: { score: 5, keep: true, reason: "" } },
  { question: "q2", gaPair: "", chunkIndex: null, chunkName: "Doc > Sec A", chunkContent: "AAA content", qCheck: null }, // 旧产物：无 chunkIndex，靠 content 匹配
];
const grouped = review.groupQuestionsByChunk(tChunks, tQuestions);
check("问题按块归组（index + content 兜底）", grouped.byChunk.get(1).length === 1 && grouped.byChunk.get(2).length === 1 && grouped.orphans.length === 0);
const rv = review.reviewMarkdown({ stem: "doc", inputPath: "/x-chunks.jsonl", chunks: tChunks, questions: tQuestions, gaPairs: ["factual", "general"] });
check("审阅文件含 GA 标注", rv.includes("[GA: factual]") && rv.includes("[GA: general]"));
check("审阅文件含块内容与 Q 检查", rv.includes("AAA content") && rv.includes("score 5") && rv.includes("Chunk 2"));
const rvEx = review.reviewMarkdown({
  stem: "doc",
  inputPath: "/x-chunks.jsonl",
  chunks: [{ index: 1, summary: "S", charLen: 1, content: "c" }],
  questions: [rowEx],
  gaPairs: ["factual"],
  stats: tsStats,
});
check("审阅文件剔除问题带 ❌ 与统计表", rvEx.includes("❌") && rvEx.includes("excluded (overlap)") && rvEx.includes("## Statistics"));
const statsMd = review.statsMarkdown(tsStats);
check("统计表 md：抽样表与 GA 表", statsMd.includes("Sample comparison (j)") && statsMd.includes("| fact | 2 | 1 | 1 | 1 | 5 |") && statsMd.includes("Chunk 1"));

console.log("== 扫描与产物路径（问题侧） ==");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cq-test-"));
// 造一个上游 md-chunks 产物目录
fs.mkdirSync(path.join(tmp, "doc-chunks"), { recursive: true });
const UPSTREAM = [
  { index: 1, summary: "Doc > Sec A", charLen: 12, content: "AAA content", role: "intro", gas: [{ name: "gap", prompt: "g", track: "non-math" }], skipGen: false, premise: "PREM-A", premiseRefs: [{ name: "式 (1)", chunkIndex: 1 }] },
  { index: 2, summary: "Doc > Sec B", charLen: 5, content: "BBB", role: "backmatter", gas: [], skipGen: true, premise: null, premiseRefs: [] },
];
const chunksPath = path.join(tmp, "doc-chunks", "doc-chunks.jsonl");
fs.writeFileSync(chunksPath, UPSTREAM.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
fs.writeFileSync(path.join(tmp, "doc-chunks", "doc-refs.json"), JSON.stringify([{ id: "ref-1", num: 1, display: "D", entry: "E", year: "2020" }]), "utf8");
fs.writeFileSync(path.join(tmp, "doc-chunks", "doc-chunks-meta.json"), JSON.stringify({ tool: "md-chunks", docProfile: { docType: "research", docLabel: "", flow: "research", source: "test" }, logicTree: [{ kind: "root", text: "T" }], gaLibrary: [], refCount: 1 }), "utf8");

// 成对扫描：目录同时有 -chunks.md 与 -chunks.jsonl 才入队；默认输出 = 所在文件夹
fs.writeFileSync(path.join(tmp, "doc-chunks", "doc-chunks.md"), "# chunks md\n", "utf8");
const entries = scanFiles([chunksPath]);
check("文件模式：默认输出为所在文件夹下 <stem>-q 子文件夹", entries.length === 1 && entries[0].status === "ready" && entries[0].outDir === path.join(tmp, "doc-chunks", "doc-q"));
const scanned = scanRoot(tmp);
check("次级扫描：成对产物入队且输出=<stem>-q 子文件夹", scanned.length === 1 && scanned[0].inputPath === chunksPath && scanned[0].outDir === path.join(tmp, "doc-chunks", "doc-q") && scanned[0].status === "ready");
// 不成对（缺 -chunks.md）不入队
fs.mkdirSync(path.join(tmp, "lonely"), { recursive: true });
fs.writeFileSync(path.join(tmp, "lonely", "lonely-chunks.jsonl"), "{}\n", "utf8");
check("次级扫描：缺 -chunks.md 的 jsonl 不入队", scanRoot(tmp).length === 1);
// 显式输出目录覆盖默认
const entriesExplicit = scanFiles([chunksPath], path.join(tmp, "explicit-out"));
check("文件模式：显式输出目录覆盖默认", entriesExplicit[0].outDir === path.join(tmp, "explicit-out"));
const p = outputPaths(entries[0].outDir, "doc");
check("产物路径后缀（q/qAll/refs/stats/review/meta，与 chunks 同目录）", p.q.endsWith("doc-q.jsonl") && p.qAll.endsWith("doc-q-all.jsonl") && p.refs.endsWith("doc-q-refs.json") && p.stats.endsWith("doc-q-stats.json") && p.review.endsWith("doc-q-review.md") && p.meta.endsWith("doc-q-meta.json"), p);
fs.mkdirSync(entries[0].outDir, { recursive: true });
fs.writeFileSync(p.q, "{}\n");
const entriesDone = scanFiles([chunksPath]);
check("已存在 -q.jsonl 视为 done", entriesDone[0].status === "done");

console.log("== 上游分块读取（loadChunksInput） ==");
const loaded = loadChunksInput(chunksPath, () => {});
check("stem 解析（-chunks.jsonl → stem）", loaded.stem === "doc");
check("行结构规范化（gas/premiseRefs 数组保底）", loaded.chunkRows.length === 2 && Array.isArray(loaded.chunkRows[0].gas) && loaded.chunkRows[0].gas[0].name === "gap" && loaded.chunkRows[0].premise === "PREM-A");
check("meta 恢复 docProfile 与 logicTree", loaded.profile.flow === "research" && Array.isArray(loaded.upstreamLogicTree) && loaded.upstreamLogicTree.length === 1);
let missingThrew = false;
try {
  loadChunksInput(path.join(tmp, "gone", "gone-chunks.jsonl"), () => {});
} catch {
  missingThrew = true;
}
check("缺分块文件时明确报错（需先运行 md-chunks）", missingThrew);

console.log("== 设置与供应商 ==");
const s = sanitizeSettings({ language: "zh-CN", bogus: 1, taskConfig: { questionGenerationLength: "1500" } });
check("设置白名单合并", s.language === "zh-CN" && s.bogus === undefined && s.taskConfig.questionGenerationLength === 1500);
check("问题侧设置不含切分侧键", !("docFlowOverride" in s) && !("textSplitMinLength" in s.taskConfig));
check("appendToChunk 默认开", sanitizeSettings({}).taskConfig.derivationContext.appendToChunk === true);
check("gaPairs 清洗：去空名/杂物", (() => {
  const cleaned = sanitizeGaPairs([{ name: " a ", prompt: " p ", enabled: false }, { prompt: "noname" }, "junk", { name: "b" }]);
  return cleaned.length === 2 && cleaned[0].name === "a" && cleaned[0].enabled === false && cleaned[1].enabled === true;
})());
check("gaPairs 非数组回退默认", sanitizeGaPairs("x").length === DEFAULT_GA_PAIRS.length);
check("默认双模型（primary 本地 + judge DeepSeek）", DEFAULT_SETTINGS.models.primary.endpoint.includes("127.0.0.1:8080") && DEFAULT_SETTINGS.models.judge.provider === "deepseek");
check("默认阶段配置存在", DEFAULT_SETTINGS.pipeline.qOverlap.enabled === true && DEFAULT_SETTINGS.pipeline.sampleCheck.sampleChunks === 5 && DEFAULT_SETTINGS.pipeline.questionCheck.threshold === 4 && DEFAULT_SETTINGS.pipeline.multiTurn.series === true);
check("MODEL_PROVIDERS 含常见供应商", ["deepseek", "openai", "siliconflow", "zhipu", "moonshot", "openrouter"].every((id) => MODEL_PROVIDERS.some((pr) => pr.id === id)));
check("设置白名单接受 provider", sanitizeSettings({ models: { judge: { provider: "siliconflow" } } }).models.judge.provider === "siliconflow");

console.log("== token 消耗统计 ==");
const ts = newTokenStats();
recordUsage(ts, "问题生成(fact)", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
recordUsage(ts, "问题生成(fact)", { prompt_tokens: 50, completion_tokens: 10 });
recordUsage(ts, "Q检查", null); // 响应未返回 usage
check("token 统计：调用数/缺 usage 计数", ts.calls === 3 && ts.missingUsage === 1);
check("token 统计：累计求和", ts.promptTokens === 150 && ts.completionTokens === 30 && ts.totalTokens === 180);
check("token 统计：分阶段", ts.byStage["问题生成(fact)"].calls === 2 && ts.byStage["问题生成(fact)"].totalTokens === 180 && ts.byStage["Q检查"].missingUsage === 1);
check("token 分摊到问题：均分且尾差归最后一个", (() => {
  const qs = [{}, {}, {}];
  assignQuestionShares({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }, qs);
  return qs[0].tokens.totalTokens === 36 && qs[1].tokens.totalTokens === 36 && qs[2].tokens.totalTokens === 38 &&
    qs[0].tokens.promptTokens === 33 && qs[2].tokens.promptTokens === 34 && qs[2].tokens.completionTokens === 4;
})());
check("token 分摊：usage 缺失不标记", (() => { const qs = [{}]; assignQuestionShares(null, qs); return qs[0].tokens === undefined; })());

console.log("== 问题格式自查（规则式，零 LLM） ==");
check("格式自查：in the passage 命中", formatCheckQuestion("What is geochemistry defined as in the passage?").ok === false);
check("格式自查：the passage state 命中", formatCheckQuestion("What does the passage state about carbon uptake?").ok === false);
check("格式自查：Figure 2.1 命中", formatCheckQuestion("What is shown in Figure 2.1?").ok === false);
check("格式自查：as mentioned above 命中", formatCheckQuestion("As mentioned above, why does k increase with wind speed?").ok === false);
check("格式自查：中文 文中 命中", formatCheckQuestion("文中如何定义生物地球化学？").ok === false);
check("格式自查：the passage of time 不误伤", formatCheckQuestion("What controls the passage of carbon into the deep ocean?").ok === true);
check("格式自查：正常问题通过", formatCheckQuestion("Why does the solubility of CO2 increase as water cools?").ok === true);
check("格式自查：批量写入 q.formatCheck", (() => { const qs = [{ question: "What is X?" }, { question: "In the text, what is X?" }]; runFormatCheck(qs); return qs[0].formatCheck.ok === true && qs[1].formatCheck.ok === false && qs[1].formatCheck.hits.length > 0; })());
check("格式 LLM 提示词：核心原则=脱离来源文本独立成立", (() => {
  const { FORMAT_CHECK_PROMPT, QUESTION_PROMPT_EN, QUESTION_PROMPT_ZH, MERGED_QUESTION_PROMPT_EN, MERGED_QUESTION_PROMPT_ZH } = require("../server/prompts");
  return FORMAT_CHECK_PROMPT.includes("stand COMPLETELY ALONE") && FORMAT_CHECK_PROMPT.includes("NEVER seen the source") &&
    QUESTION_PROMPT_EN.includes("NEVER seen the source") && MERGED_QUESTION_PROMPT_EN.includes("NEVER seen the source") &&
    QUESTION_PROMPT_ZH.includes("从未见过原文") && MERGED_QUESTION_PROMPT_ZH.includes("从未见过原文");
})());

console.log("== 模型扫描（离线）与端点归一化 ==");
check("models URL：endpoint 以 /v1 结尾不重复补", JSON.stringify(modelsUrls("http://127.0.0.1:8080/v1")) === JSON.stringify(["http://127.0.0.1:8080/v1/models"]));
check("models URL：无版本后缀补试 /v1", JSON.stringify(modelsUrls("http://127.0.0.1:8080/")) === JSON.stringify(["http://127.0.0.1:8080/models", "http://127.0.0.1:8080/v1/models"]));
check("解析 {data:[{id}]} 并去重", JSON.stringify(parseModelList({ data: [{ id: "a" }, { id: "b" }, { id: "a" }] })) === JSON.stringify(["a", "b"]));
check("0.0.0.0 → 127.0.0.1 归一化", normalizeEndpoint("http://0.0.0.0:8080") === "http://127.0.0.1:8080");
check("chatUrls 使用归一化地址", JSON.stringify(chatUrls("http://0.0.0.0:8080")) === JSON.stringify(["http://127.0.0.1:8080/chat/completions", "http://127.0.0.1:8080/v1/chat/completions"]));

console.log("== AI 对比验证提示词 ==");
const { buildAiVerifyPrompt } = require("../server/aiprompt");
const aiSettings = sanitizeSettings({
  language: "en",
  taskConfig: { questionGenerationLength: 2000 },
  gaPairs: [
    { name: "factual", prompt: "facts only", enabled: true },
    { name: "mechanism", prompt: "why and how", enabled: true },
    { name: "critique", prompt: "hidden", enabled: false },
  ],
});
const aiP = buildAiVerifyPrompt(aiSettings, { inputPath: "/mnt/d/try/P2020-chunks/P2020-chunks.jsonl" });
check("AI 提示词：GA 库含自定义与停用标注", aiP.includes('"factual"') && aiP.includes('"critique"') && aiP.includes("disabled"));
check("AI 提示词：factual 方法论（逐 GA 分配方式）", aiP.includes("Always-on GAs") && aiP.includes("Triggered GAs: enabled only when the unit") && aiP.includes("textbook section"));
check("AI 提示词：证据绑定与跨轨去重", aiP.includes("VERBATIM") && aiP.includes("keep only the more specific math-track question"));
check("AI 提示词：数量规则（严格配额）", aiP.includes("strict quota — do not exceed the total") && aiP.includes("2000"));
check("AI 提示词：GA 库含 11 个定义（含停用标注）", (aiP.match(/\[math,/g) || []).length === 5 && (aiP.match(/\[non-math,/g) || []).length >= 6 && aiP.includes("disabled"));
check("AI 提示词：引用待分析文件名", aiP.includes("P2020-chunks.jsonl"));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
