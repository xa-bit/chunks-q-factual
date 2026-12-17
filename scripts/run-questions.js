"use strict";

/**
 * CLI：下游问题生成（消费上游 chunks / knowledge / groups）。
 *
 * 单教材：
 *   node scripts/run-questions.js --mode single \
 *     --chunks "<stem>-processed-chunks.jsonl" --knowledge "<stem>-processed-knowledge.jsonl" \
 *     [--groups groups.jsonl] [--relations relations.jsonl] \
 *     --out <输出目录> [--run <run名>] [--only individual,within_document_group] [--force]
 *
 * 跨教材（本次未启用，代码就绪）：
 *   node scripts/run-questions.js --mode cross \
 *     --doc "<chunks>:<knowledge>" --doc "<chunks>:<knowledge>" \
 *     --groups cross-groups.jsonl --out <输出目录> --run <run名>
 *
 * 模型：DeepSeek（key 读取 DEEPSEEK_API_KEY 或兄弟项目 md-q 已存配置）。
 * 默认只执行生成 + 规则式格式自查；检查类阶段按 --enable-* 显式开启。
 */

const fs = require("fs");
const path = require("path");
const { processQuestions } = require("../server/pipeline");
const { sanitizeSettings } = require("../server/state");
const { defaultQOutDir, defaultCrossQOutDir } = require("../server/outdirs");

function parseArgs(argv) {
  const out = { docs: [], only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode") out.mode = argv[++i];
    else if (a === "--chunks") out.chunks = argv[++i];
    else if (a === "--knowledge") out.knowledge = argv[++i];
    else if (a === "--groups") out.groups = argv[++i];
    else if (a === "--relations") out.relations = argv[++i];
    else if (a === "--doc") out.docs.push(argv[++i]);
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--run") out.run = argv[++i];
    else if (a === "--only") out.only = argv[++i].split(",").map((x) => { x = x.trim(); return x === "basic" ? "individual_basic" : x; }).filter(Boolean);
    else if (a === "--only-chunks") out.onlyChunks = argv[++i].split(",").map((x) => parseInt(x.trim(), 10)).filter((n) => Number.isFinite(n));
    else if (a === "--per-chunk-max-chars") out.perChunkMaxChars = Number(argv[++i]);
    else if (a === "--max-context-chars") out.maxContextChars = Number(argv[++i]);
    else if (a === "--force") out.force = true;
  }
  return out;
}

function resolveDeepSeekKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  const siblings = [path.join(__dirname, "..", "..", "md-q", "server", "state.json"), path.join(__dirname, "..", "..", "q-a-factual", "server", "state.json")];
  for (const f of siblings) {
    try {
      const st = JSON.parse(fs.readFileSync(f, "utf8"));
      const key = st?.settings?.models?.primary?.apiKey;
      if (key) return key;
    } catch { /* 下一个 */ }
  }
  throw new Error("未找到 DeepSeek API Key（设置 DEEPSEEK_API_KEY 或在 md-q 项目中配置）");
}

function docIdFromKnowledge(knowledgePath) {
  try {
    const first = JSON.parse(fs.readFileSync(knowledgePath, "utf8").split("\n")[0]);
    return String(first.documentId || "").trim() || null;
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.mode === "cross" ? "cross" : "single";
  const documents = [];
  if (mode === "single") {
    if (!args.chunks || !args.knowledge) throw new Error("单教材模式需要 --chunks 与 --knowledge");
    documents.push({ documentId: docIdFromKnowledge(args.knowledge) || "", chunksPath: args.chunks, knowledgePath: args.knowledge });
  } else {
    if (!args.docs.length) throw new Error("跨教材模式需要至少两个 --doc <chunks>:<knowledge>");
    for (const pair of args.docs) {
      const [chunksPath, knowledgePath] = pair.split(":").map((s) => s.trim());
      if (!chunksPath || !knowledgePath) throw new Error(`--doc 格式应为 <chunks>:<knowledge>，收到: ${pair}`);
      documents.push({ documentId: docIdFromKnowledge(knowledgePath) || "", chunksPath, knowledgePath });
    }
  }
  if (mode === "single" && !args.groups) {
    // 单教材也可以只跑 individual（groups 可选）
  }
  const apiKey = resolveDeepSeekKey();
  // 统一目录约定：--out 缺省时推导——单教材 → <教材文件夹>/chunks-q-factual/；
  // 跨教材 → <公共父目录>/cross book/chunks-q-factual/<A__B>/（见 server/outdirs.js）
  const outDir = args.out
    ? path.resolve(args.out)
    : mode === "cross"
      ? defaultCrossQOutDir(documents.map((d) => d.chunksPath))
      : defaultQOutDir(args.chunks);
  const run = args.run || (mode === "single" ? path.basename(args.chunks).replace(/-chunks\.jsonl$/i, "").replace(/-processed$/i, "").replace(/\s+/g, "-") : "cross-run");
  const settings = sanitizeSettings({
    taskConfig: {
      context: {
        perChunkMaxChars: args.perChunkMaxChars || 30000,
        maxContextChars: args.maxContextChars || 150000,
      },
    },
    models: {
      primary: {
        name: "DeepSeek Flash（下游问题生成）",
        provider: "deepseek",
        endpoint: "https://api.deepseek.com/v1",
        apiKey,
        modelId: "deepseek-flash",
        modelName: "deepseek-flash",
        temperature: 0.7,
        maxTokens: 65536,
      },
      judge: {
        name: "DeepSeek Flash（judge，默认未启用）",
        provider: "deepseek",
        endpoint: "https://api.deepseek.com/v1",
        apiKey,
        modelId: "deepseek-flash",
        modelName: "deepseek-flash",
        temperature: 0.3,
        maxTokens: 8192,
      },
    },
    pipeline: {
      questionGen: { enabled: true, modelKey: "primary" },
      generation: { individual: true, withinGroups: true, crossGroups: true },
      questionCheck: { enabled: false },
      formatCheck: { enabled: false }, // LLM 轮关；规则式格式自查恒在
      qOverlap: { enabled: false },
      sampleCheck: { enabled: false },
      multiTurn: { enabled: false },
      selfCorrect: { enabled: false },
    },
  });
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`[run-questions] mode=${mode} run=${run} → ${outDir}`);
  const started = Date.now();
  const result = await processQuestions({
    mode,
    documents,
    groupsPath: args.groups || "",
    relationsPath: args.relations || "",
    outDir,
    run,
    settings,
    onlyTypes: args.only,
    onlyChunks: args.onlyChunks || null,
    force: args.force === true,
    log: (l) => console.log(new Date().toISOString().slice(11, 19), l),
    stop: { stopped: false },
  });
  const min = Math.round((Date.now() - started) / 60000);
  console.log(`[run-questions] 完成：${result.stats.generated} 问（保留 ${result.stats.kept}）· 计划 ${result.stats.plans.total} · 上下文失败 ${result.stats.context.failures} · 工作流 ${result.workflow.status} · 耗时 ${min} 分钟`);
  console.log(`[run-questions] 审阅文件：${result.paths.review}`);
}

main().catch((e) => {
  console.error("[run-questions] 失败:", e.message);
  process.exit(1);
});
