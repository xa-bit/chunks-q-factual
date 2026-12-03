"use strict";

/**
 * 知识驱动管线 CLI 运行器（单文件模式，仅 Stage 1→2→3 + 生成后规则式格式自查）：
 *   node scripts/run-knowledge.js <chunks.jsonl> <outDir> [--knowledge-point-length N] [--force]
 *
 * 可选阶段（Q 检查 / LLM 格式自查 / 重合度自查 / 抽样对比 / 多轮追问 / 自查修正）一律关闭；
 * 规则式格式自查（FORMAT_VIOLATION_PATTERNS，零 LLM、只读问题文本）在全部问题生成后统一执行。
 * 模型：DeepSeek（key 从兄弟项目 md-q 的 state.json 读取，或环境变量 DEEPSEEK_API_KEY）。
 */

const fs = require("fs");
const path = require("path");
const { processDocument } = require("../server/pipeline");
const { sanitizeSettings } = require("../server/state");
const { chunksStem } = require("../server/scanner");

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--knowledge-point-length") out.kpl = Number(argv[++i]);
    else if (a === "--force") out.force = true;
    else out._.push(a);
  }
  return out;
}

function resolveDeepSeekKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  // 兄弟项目（md-q / q-a-factual）的已存配置：运行时读取，key 不落入本项目
  const siblings = [
    path.join(__dirname, "..", "..", "md-q", "server", "state.json"),
    path.join(__dirname, "..", "..", "q-a-factual", "server", "state.json"),
  ];
  for (const f of siblings) {
    try {
      const st = JSON.parse(fs.readFileSync(f, "utf8"));
      const key = st?.settings?.models?.primary?.apiKey;
      if (key) return key;
    } catch {
      /* 下一个 */
    }
  }
  throw new Error("未找到 DeepSeek API Key（设置 DEEPSEEK_API_KEY 或在 md-q 项目中配置）");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [chunksPath, outDirArg] = args._;
  if (!chunksPath || !outDirArg) {
    console.log("用法: node scripts/run-knowledge.js <-chunks.jsonl> <输出目录> [--knowledge-point-length N] [--force]");
    process.exit(1);
  }
  if (!fs.existsSync(chunksPath)) throw new Error(`分块文件不存在: ${chunksPath}`);
  const outDir = path.resolve(outDirArg);
  fs.mkdirSync(outDir, { recursive: true }); // 创建输出目录

  const apiKey = resolveDeepSeekKey();
  const kpl = args.kpl || 1000;
  const settings = sanitizeSettings({
    taskConfig: { knowledgePointLength: kpl },
    models: {
      primary: {
        name: "DeepSeek Flash（知识驱动三阶段）",
        provider: "deepseek",
        endpoint: "https://api.deepseek.com/v1",
        apiKey,
        modelId: "deepseek-flash",
        modelName: "deepseek-flash",
        temperature: 0.7,
        maxTokens: 65536, // deepseek-flash 为推理模型：思考 token 计入输出预算；大块需要更大余量避免 JSON 截断
      },
      judge: {
        name: "DeepSeek Flash（judge，本次未启用）",
        provider: "deepseek",
        endpoint: "https://api.deepseek.com/v1",
        apiKey,
        modelId: "deepseek-flash",
        modelName: "deepseek-flash",
        temperature: 0.3,
        maxTokens: 4096,
      },
    },
    pipeline: {
      questionGen: { enabled: true, modelKey: "primary" }, // 仅知识驱动生成（Stage 1→2→3）
      questionCheck: { enabled: false }, // 可选：Q 检查关闭
      formatCheck: { enabled: false }, // 可选：LLM 格式自查关闭（规则式格式自查恒在，零 LLM，只读问题文本）
      qOverlap: { enabled: false }, // 可选：重合度自查关闭（Stage 4 人工审阅优先）
      sampleCheck: { enabled: false }, // 可选：抽样对比关闭
      multiTurn: { enabled: false }, // 可选：多轮追问关闭
      selfCorrect: { enabled: false }, // 可选：自动自查修正关闭
    },
  });

  const stem = chunksStem(chunksPath);
  const started = Date.now();
  console.log(`[run-knowledge] ${stem} → ${outDir}（每 ${kpl} 字符约 1 个知识点；仅 Stage 1→2→3；规则式格式自查生成后统一执行）`);
  const result = await processDocument({
    chunksPath,
    outDir,
    settings,
    stem,
    force: args.force === true,
    log: (l) => console.log(new Date().toISOString().slice(11, 19), l),
  });
  const min = Math.round((Date.now() - started) / 60000);
  console.log(`[run-knowledge] 完成：${result.stats.questions} 问（保留 ${result.stats.kept}）· ${result.knowledgePoints} 知识点 · ${result.planItems} 规划项 · 工作流 ${result.workflow.status} · 耗时 ${min} 分钟`);
  console.log(`[run-knowledge] 审阅文件（含逐块逐阶段判断）：${result.paths.review}`);
}

main().catch((e) => {
  console.error("[run-knowledge] 失败:", e.message);
  process.exit(1);
});
