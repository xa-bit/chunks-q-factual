"use strict";

/**
 * chunks-q Web 服务（零依赖，仅用 Node 内置模块），架构同 pdf-md / md-clean / md-chunks 家族。
 *
 * - 提供 web/ 交互页面
 * - 扫描文献库（期刊/卷/文献）找上游 md-chunks 产物 <stem>-chunks/<stem>-chunks.jsonl，
 *   或文件模式指定多个 -chunks.jsonl
 * - 逐篇执行知识驱动管线：Stage 1 知识提取（字符→知识点配额）→ Stage 2 视角规划
 *   （三视角动态选择）→ Stage 3 问题生成 → Stage 4 人工审阅（默认不自动跑重合度检查）
 *   → 落盘 <stem>-q/
 * - 设置持久化 server/state.json
 *
 * 启动: npm start，然后浏览器打开 http://localhost:3218
 */

const http = require("http");
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");

const { processDocument, loadQuestionRows } = require("./pipeline");
const { scanRoot, scanFiles, outputPaths } = require("./scanner");
const { loadChunksFile, groupQuestionsByChunk, loadPartsQuestions } = require("./review");
const { loadState, saveState, DEFAULT_PERSPECTIVES, MODEL_PROVIDERS, DEFAULT_SETTINGS } = require("./state");
const { testModel, listModels } = require("./llm");

const PORT = Number(process.env.PORT) || 3218;
const ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(ROOT, "web");

let state = loadState();
let current = null; // 当前处理任务 {stopped}
let busy = false;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 16 * 1024 * 1024) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("请求体不是合法的 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(file, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not Found");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(content);
  });
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/** 项目结构扫描：代码文件清单（排除 node_modules/.git/日志/密钥文件） */
function scanProjectFiles() {
  const out = [];
  const walk = (dir, rel) => {
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of names) {
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "state.json" || ent.name.endsWith(".log")) continue;
      const p = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name === "output" || ent.name.toLowerCase() === "mineru output") continue;
        walk(p, r);
      } else {
        try {
          const st = fs.statSync(p);
          out.push({ path: r, size: st.size, mtime: st.mtime.toISOString().slice(0, 16).replace("T", " ") });
        } catch {
          /* 忽略 */
        }
      }
    }
  };
  walk(ROOT, "");
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

/** 运行流程描述（按当前设置生成，反映十步架构、分支开关与参数） */
function flowDescription(settings) {
  const t = settings.taskConfig || {};
  const p = settings.pipeline || {};
  const rel = p.relationshipAnalysis || {};
  const gen = p.generation || {};
  const qo = p.qOverlap || {};
  const qc = p.questionCheck || {};
  const sc = p.sampleCheck || {};
  const fc = p.formatCheck || {};
  const d = t.derivationContext || {};
  const on = (b) => (b ? "开" : "关");
  const n = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const maxPairs = Math.max(1, Math.min(80, n(rel.maxPairCandidates, 80)));
  const pairBatch = Math.max(3, Math.min(8, n(rel.pairBatchSize, 8)));
  const multiBatch = Math.max(2, Math.min(4, n(rel.multiBatchSize, 4)));
  const maxNeighbors = Math.max(1, Math.min(20, n(rel.maxNeighborsPerTarget, 6)));
  const maxGroupSize = Math.max(3, Math.min(6, n(rel.maxGroupSize, 5)));
  const maxGroups = Math.max(1, Math.min(100, n(rel.maxMultiGroups, 20)));
  const concurrency = Math.max(1, n(gen.maxConcurrency, 1));
  const levels = [
    gen.individual !== false ? "L1 个体" : null,
    gen.pairwise !== false ? "L2 成对" : null,
    gen.multiKnowledge !== false ? "L3 多知识" : null,
  ].filter(Boolean).join(" / ") || "全部分支关闭";
  return [
    `① 输入：次级扫描文件夹中成对的 <stem>-chunks.md + <stem>-chunks.jsonl（本工具不切分）；产物默认落盘在 chunks 所在文件夹`,
    `② Step 1 知识提取：每 ${t.knowledgePointLength} 字符约 1 个知识点（只作引导配额，可少可多）；产出知识命题/类型/价值/定量地位/evidence/科学锚点 + 显式关系（类型/方向/证据）`,
    `③ Step 2 个体价值评估：逐知识点判断“能否独立成题”和关系角色（core / supporting_only / exclude）；个体资格与关系参与分开判断，不在此阶段生成问题`,
    `④ Step 3 配对候选（确定性代码）：节点数 ≤12 时穷举，否则按显式关系、共享实体/变量/过程、词法邻近与 top-${maxNeighbors} 邻居召回；按分数去重排序，最多 ${maxPairs} 对。只是候选，不代表关系成立`,
    `⑤ Step 4 成对关系验证（LLM）：每批 ${pairBatch} 对，判断关系是否存在、类型、方向、原文 evidence、graph_eligible 与 pairwise_question_worthy；单批失败不影响其他批；关系分析当前${rel.enabled !== false ? "开启" : "关闭"}`,
    `⑥ Step 5 多知识组发现（确定性图算法）：只从 Step 4 验证通过的关系边发现 3–${maxGroupSize} 节点连通路径/汇聚/发散组，最多 ${maxGroups} 组；不从孤立节点或未验证关系造组`,
    `⑦ Step 6 多知识整合验证（LLM）：每批 ${multiBatch} 组，判断整合必要性、目标必要性、结构、integrated_understanding、与 L1/L2 的区分；不足 3 个目标不降级为 L2`,
    `⑧ Step 7/8/9 三个独立生成分支：${levels}；每 plan 一题，只执行批准的 plan；分支独立失败/部分成功；本地默认并发 ${concurrency}，Level 1 优先启动；evidence 由代码按问题关键词自动回定位（匹配不到为 null，问题保留）`,
    `⑨ Step 10 问题格式检查：规则版（来源指向表述）${fc.enabled !== false ? " + LLM（判断能否脱离来源文本独立成立）" : " + LLM 轮已关"}；只接收问题文本，不改变科学含义`,
    `⑩ 人工审阅（Stage 4）：生成完成即暂停（awaiting_manual_review），在浏览区逐问接受/拒绝/编辑；重合度自查默认${qo.enabled ? "开启（非默认配置）" : "关闭"}，可随时手动运行（浏览区「只检查」）`,
    `⑪ 参考问题格式/Q 检查：Q 检查 ${on(qc.enabled)}（judge 阈值 ${qc.threshold}）；抽样对比 ${on(sc.enabled)}（judge 抽 ${sc.sampleChunks} 块生成参考问题对比，只记录不剔除）`,
    `⑫ 前提附录：appendToChunk ${d.appendToChunk !== false ? "开" : "关"}（前提包随 chunks.jsonl 到达，附加进 chunkContent 供 q-a 自含上下文）`,
    `⑬ 产物（-chunks.jsonl 旁的 <stem>-q/）：-q.jsonl（q-a 契约 + complexityLevel/planId/knowledgeTargets/relationIds）/ -q-all / -q-knowledge.jsonl（Step 1 知识清单）/ -q-plan.jsonl（Step 2–6 复杂度计划与候选/验证/组的决策）/ -q-stats（byComplexity + relationshipStatistics）/ -q-review.md / -q-audit.md（十步提示词 + 逐问判定链）/ -q-audit.json / -q-status.md / -q-pipeline-prompts.md（十步参考）/ -q-refs（转发）/ -q-meta（含 workflow 与分支状态）`,
  ];
}

async function handleApi(req, res, pathname, body) {
  if (pathname === "/api/info") {
    return sendJson(res, 200, {
      ok: true,
      name: "chunks-q-factual",
      port: PORT,
      language: state.settings.language,
      providers: MODEL_PROVIDERS,
      defaults: {
        knowledgePointLength: DEFAULT_SETTINGS.taskConfig.knowledgePointLength,
        perspectives: DEFAULT_PERSPECTIVES,
      },
    });
  }

  if (pathname === "/api/about") {
    return sendJson(res, 200, {
      ok: true,
      name: "chunks-q-factual",
      port: PORT,
      files: scanProjectFiles(),
      flow: flowDescription(state.settings),
      complexity: {
        levels: ["Level 1 — Individual", "Level 2 — Pairwise", "Level 3 — Multi-knowledge"],
        note: "perspective/gaPair 仅为下游兼容别名；新生成逻辑使用 complexityLevel/complexityType/planId/knowledgeTargets。",
      },
    });
  }

  if (pathname === "/api/settings") {
    if (req.method === "GET") return sendJson(res, 200, { ok: true, settings: state.settings });
    const s = body.settings && typeof body.settings === "object" ? body.settings : null;
    if (!s) return sendJson(res, 400, { error: "缺少设置内容" });
    const { sanitizeSettings } = require("./state");
    state.settings = sanitizeSettings(s);
    saveState(state);
    return sendJson(res, 200, { ok: true, settings: state.settings });
  }

  if (pathname === "/api/scan") {
    const mode = body.mode === "files" ? "files" : "folder";
    let entries;
    if (mode === "files") {
      const files = String(body.files || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const outputDir = String(body.outputDir || "").trim();
      if (!files.length) return sendJson(res, 400, { error: "请提供至少一个 -chunks.jsonl 路径" });
      // 输出目录可省：默认为各 -chunks.jsonl 所在文件夹下的 <stem>-q/ 子文件夹（不能把空串拼成项目根目录）
      const absOut = outputDir ? (path.isAbsolute(outputDir) ? outputDir : path.join(ROOT, outputDir)) : "";
      entries = scanFiles(files.map((f) => (path.isAbsolute(f) ? f : path.join(ROOT, f))), absOut);
    } else {
      const root = String(body.root || "").trim();
      if (!root) return sendJson(res, 400, { error: "目标文件夹不能为空" });
      const abs = path.isAbsolute(root) ? root : path.join(ROOT, root);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return sendJson(res, 400, { error: "文件夹不存在: " + abs });
      }
      entries = scanRoot(abs);
    }
    const summary = {
      ok: true,
      mode,
      total: entries.length,
      ready: entries.filter((e) => e.status === "ready").length,
      done: entries.filter((e) => e.status === "done").length,
      missing: entries.filter((e) => e.status === "missing").length,
      error: entries.filter((e) => e.status === "error").length,
      entries,
    };
    return sendJson(res, 200, summary);
  }

  // 列出 -chunks.jsonl 的块结构（供前端勾选只处理部分 chunks；默认全不勾选 = 全部）
  if (pathname === "/api/chunks") {
    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath || !fs.existsSync(inputPath)) return sendJson(res, 400, { error: "分块文件不存在: " + inputPath });
    if (!/-chunks\.jsonl$/i.test(path.basename(inputPath))) return sendJson(res, 400, { error: "输入必须是 -chunks.jsonl" });
    const { chunksStem } = require("./scanner");
    const rows = loadChunksFile(inputPath);
    if (!rows || !rows.length) return sendJson(res, 400, { error: "无法读取分块文件（需先运行 md-chunks）" });
    return sendJson(res, 200, {
      ok: true,
      stem: chunksStem(inputPath),
      total: rows.length,
      chunks: rows.map((c) => ({
        index: c.index,
        summary: String(c.summary || `块${c.index}`),
        charLen: String(c.content || "").trim().length,
        role: c.role || "other",
        skipGen: !!c.skipGen,
        gas: Array.isArray(c.gas) ? c.gas.map((g) => g.name) : [],
      })),
    });
  }

  // 知识点数量预览：直接扫描输入文件，按「每 N 字符约 1 个知识点」的当前设置给出每块的
  // Stage 1 提取配额（引导值；最终问题数由 Stage 2 视角规划决定；skipGen 块跳过）
  if (pathname === "/api/quota-preview") {
    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath || !fs.existsSync(inputPath)) return sendJson(res, 400, { error: "分块文件不存在: " + inputPath });
    if (!/-chunks\.jsonl$/i.test(path.basename(inputPath))) return sendJson(res, 400, { error: "输入必须是 -chunks.jsonl" });
    const n = Math.max(200, Number(state.settings.taskConfig?.knowledgePointLength) || 2000);
    const rows = loadChunksFile(inputPath);
    if (!rows) return sendJson(res, 400, { error: "无法读取分块文件（需先运行 md-chunks）" });
    const chunks = rows.map((c) => {
      const len = String(c.content || "").trim().length;
      const skipGen = !!c.skipGen;
      return {
        index: c.index,
        summary: String(c.summary || `块${c.index}`).slice(0, 40),
        charLen: len,
        skipGen,
        quota: skipGen ? 0 : Math.max(1, Math.round(len / n)),
      };
    });
    const gen = chunks.filter((c) => !c.skipGen);
    const { chunksStem } = require("./scanner");
    return sendJson(res, 200, {
      ok: true,
      stem: chunksStem(inputPath),
      n,
      quotaMode: "character-to-knowledge-point",
      chunkCount: chunks.length,
      generatingChunks: gen.length,
      totalKnowledgePoints: gen.reduce((t, c) => t + c.quota, 0),
      totalQuestions: gen.reduce((t, c) => t + c.quota, 0), // 兼容旧字段名（语义=知识点引导配额合计）
      chunks,
    });
  }

  if (pathname === "/api/process") {
    if (busy || (current && !current.done)) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const asyncMode = body.async === true;
    const chunksPath = String(body.inputPath || "").trim();
    const outDir = String(body.outDir || "").trim();
    const force = body.force === true || state.settings.force;
    const chunkIndexes = Array.isArray(body.chunkIndexes)
      ? [...new Set(body.chunkIndexes.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
      : null;
    if (!chunksPath || !outDir) return sendJson(res, 400, { error: "缺少 inputPath（-chunks.jsonl）/ outDir" });
    if (!/-chunks\.jsonl$/i.test(path.basename(chunksPath)))
      return sendJson(res, 400, { error: "输入必须是 md-chunks 的 -chunks.jsonl；本项目产物（-q.jsonl / -q-all.jsonl）不能作为输入" });
    if (!fs.existsSync(chunksPath)) return sendJson(res, 400, { error: "分块文件不存在: " + chunksPath + "（需先运行 md-chunks）" });
    const { chunksStem } = require("./scanner");
    // 产物 stem：outDir 符合 <stem>-q/ 约定时取目录名（与扫盘的 done 判定一致）
    const dirStem = /^([\w.-]+)-q$/.exec(path.basename(outDir));
    const stem = dirStem ? dirStem[1] : chunksStem(chunksPath);
    const qPath = path.join(outDir, stem + "-q.jsonl");
    if (!force && fs.existsSync(qPath)) {
      return sendJson(res, 200, { ok: true, skipped: true, reason: "已存在 " + qPath, qPath });
    }
    const logs = [];
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const log = (line) => {
      const text = String(line).slice(0, 500);
      logs.push(text);
      if (current) current.lastLog = text;
      console.log("  [chunks-q-factual] " + text);
    };
    const run = () => processDocument({
      chunksPath,
      outDir,
      settings: state.settings,
      stem,
      log,
      stop: current,
      force, // 覆盖模式：true 时忽略分块缓存（-q-parts/），全部块重新生成
      chunkIndexes: chunkIndexes && chunkIndexes.length ? chunkIndexes : null,
    });

    if (asyncMode) {
      current = { stopped: false, abort: new AbortController(), jobId, logs, done: false, result: null, error: null, startedAt: Date.now(), lastLog: "" };
      busy = true;
      // 后台执行，立即返回 jobId；浏览器不再维持长 HTTP 请求。
      (async () => {
        try {
          const result = await run();
          result.logs = logs;
          if (current) current.result = result;
        } catch (e) {
          if (current) current.error = e.message || String(e);
        } finally {
          if (current) current.done = true;
          busy = false;
        }
      })();
      return sendJson(res, 200, { ok: true, async: true, jobId });
    }

    busy = true;
    current = { stopped: false, abort: new AbortController(), jobId, logs, done: false, lastLog: "" };
    try {
      const result = await run();
      result.logs = logs;
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message, logs });
    } finally {
      busy = false;
      current = null;
    }
  }

  // 异步任务状态：浏览器轮询此接口，避免长 /api/process 请求被网络中断后误报 Failed to fetch。
  if (pathname === "/api/job-status") {
    const jobId = String(body.jobId || "").trim();
    if (!current || !current.jobId || current.jobId !== jobId) {
      return sendJson(res, 404, { error: "任务不存在或已被新的任务替换" });
    }
    return sendJson(res, 200, {
      ok: true,
      jobId,
      done: current.done === true,
      stopped: current.stopped === true,
      logs: current.logs || [],
      lastLog: current.lastLog || "",
      result: current.done ? current.result : null,
      error: current.done ? current.error || null : null,
      elapsedSec: Math.round((Date.now() - (current.startedAt || Date.now())) / 1000),
    });
  }

  // 独立自查纠错：对已有问题生成记录执行一次格式拒绝 → chunk+GA 整块重跑 → 再自查。
  if (pathname === "/api/self-correct") {
    if (busy || (current && !current.done)) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath) return sendJson(res, 400, { error: "缺少 inputPath（-chunks.jsonl 路径）" });
    if (!/-chunks\.jsonl$/i.test(path.basename(inputPath)))
      return sendJson(res, 400, { error: "输入必须是 md-chunks 的 -chunks.jsonl" });
    if (!fs.existsSync(inputPath)) return sendJson(res, 400, { error: "分块文件不存在: " + inputPath });
    const { chunksStem, discoverResultLocations } = require("./scanner");
    const explicitRaw = String(body.outDir || "").trim();
    const explicitOutDir = explicitRaw ? (path.isAbsolute(explicitRaw) ? explicitRaw : path.join(ROOT, explicitRaw)) : "";
    const locations = discoverResultLocations(inputPath, explicitOutDir);
    const strictOutDir = body.outDirStrict === true;
    let outDir = strictOutDir && explicitOutDir
      ? explicitOutDir
      : (locations[0] && locations[0].outDir) || explicitOutDir || path.join(path.dirname(inputPath), chunksStem(inputPath) + "-q");
    outDir = path.resolve(outDir);
    busy = true;
    current = { stopped: false, abort: new AbortController() };
    const logs = [];
    const log = (line) => {
      logs.push(String(line).slice(0, 500));
      console.log("  [chunks-q-fact] " + line);
    };
    try {
      const { sanitizeSettings } = require("./state");
      const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
      const { runStandaloneCorrection } = require("./selfcorrect");
      const result = await runStandaloneCorrection({
        inputPath,
        outDir,
        settings,
        log,
        stop: current,
        signal: current.abort.signal,
      });
      result.logs = logs;
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message, logs });
    } finally {
      busy = false;
      current = null;
    }
  }

  // 独立重合度复核（块内 / 跨块，只检查、不重跑问题生成）。
  if (pathname === "/api/overlap-check" || pathname === "/api/cross-check") {
    if (busy || (current && !current.done)) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath) return sendJson(res, 400, { error: "缺少 inputPath（-chunks.jsonl 路径）" });
    if (!/-chunks\.jsonl$/i.test(path.basename(inputPath)))
      return sendJson(res, 400, { error: "输入必须是 md-chunks 的 -chunks.jsonl" });
    if (!fs.existsSync(inputPath)) return sendJson(res, 400, { error: "分块文件不存在: " + inputPath });
    const { chunksStem, discoverResultLocations } = require("./scanner");
    const explicitRaw = String(body.outDir || "").trim();
    const explicitOutDir = explicitRaw ? (path.isAbsolute(explicitRaw) ? explicitRaw : path.join(ROOT, explicitRaw)) : "";
    const locations = discoverResultLocations(inputPath, explicitOutDir);
    let outDir = body.outDirStrict === true && explicitOutDir
      ? explicitOutDir
      : (locations[0] && locations[0].outDir) || explicitOutDir || path.join(path.dirname(inputPath), chunksStem(inputPath) + "-q");
    outDir = path.resolve(outDir);
    busy = true;
    current = { stopped: false, abort: new AbortController() };
    const logs = [];
    const log = (line) => {
      logs.push(String(line).slice(0, 500));
      console.log("  [chunks-q-fact] " + line);
    };
    try {
      const { sanitizeSettings } = require("./state");
      const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
      const { runOverlapCheck } = require("./overlapcheck");
      const scope = body.scope === "within" ? "within" : "global";
      const onlyFlagged = body.onlyFlagged !== false;
      const result = await runOverlapCheck({ scope, onlyFlagged, inputPath, outDir, settings, log, stop: current, signal: current.abort.signal });
      result.logs = logs;
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message, logs });
    } finally {
      busy = false;
      current = null;
    }
  }

  if (pathname === "/api/stop") {
    if (current) {
      current.stopped = true;
      try {
        current.abort.abort(); // 立即中止进行中的 LLM 请求
      } catch {
        /* 忽略 */
      }
    }
    return sendJson(res, 200, { ok: true, stopping: !!current });
  }

  if (pathname === "/api/status") {
    return sendJson(res, 200, {
      ok: true, busy, hasStop: !!(current && !current.done),
      jobId: current && current.jobId || null,
      done: current ? current.done === true : true,
      lastLog: current && current.lastLog || "",
      elapsedSec: current && current.startedAt ? Math.round((Date.now() - current.startedAt) / 1000) : 0,
    });
  }

  if (pathname === "/api/test-model") {
    const cfg = body.model;
    if (!cfg || !cfg.endpoint) return sendJson(res, 400, { error: "缺少模型配置" });
    const r = await testModel(cfg);
    return sendJson(res, 200, r);
  }

  if (pathname === "/api/list-models") {
    const cfg = body.model;
    if (!cfg || !cfg.endpoint) return sendJson(res, 400, { error: "缺少接口地址" });
    const r = await listModels(cfg);
    return sendJson(res, 200, r);
  }

  // 目录浏览（任务区/浏览页"选择…"弹窗用）：列出子目录与 -chunks.jsonl 文件。
  // mode=file（默认）：只列可作为输入的 -chunks.jsonl，并跳过本项目产物目录 *-q；
  // mode=dir：输出目录选择用，仍显示 *-q（允许选中已有产物目录），文件仅作提示。
  if (pathname === "/api/list-dir") {
    const mode = body.mode === "dir" ? "dir" : "file";
    const requested = String(body.dir || "").trim();
    let dir = requested;
    if (!dir || !path.isAbsolute(dir)) dir = path.parse(process.cwd()).root; // 从根开始
    let stat = null;
    try {
      stat = fs.statSync(dir);
    } catch {
      stat = null;
    }
    if (stat && stat.isFile()) {
      dir = path.dirname(dir); // 允许直接传入文件路径（取所在目录）
      stat = fs.statSync(dir);
    }
    // 设置里保存的路径可能来自另一台机器或已被移动：向上回退到最近存在的目录，避免弹窗直接报错。
    let fallback = false;
    while (!stat || !stat.isDirectory()) {
      const parent = path.dirname(dir);
      if (parent === dir) {
        dir = path.parse(process.cwd()).root;
        break;
      }
      dir = parent;
      fallback = true;
      try {
        stat = fs.statSync(dir);
      } catch {
        stat = null;
      }
    }
    const names = fs.readdirSync(dir, { withFileTypes: true });
    const dirs = [];
    const chunksFiles = [];
    for (const ent of names) {
      if (ent.name.startsWith(".") || ent.name.toLowerCase() === "mineru output") continue;
      if (ent.isDirectory()) {
        if (mode === "file" && /-q$/.test(ent.name)) continue; // 输入模式不展示本项目产物目录
        dirs.push(ent.name);
      } else if (/-chunks\.jsonl$/i.test(ent.name)) chunksFiles.push(ent.name);
    }
    dirs.sort((a, b) => a.localeCompare(b));
    chunksFiles.sort((a, b) => a.localeCompare(b));
    return sendJson(res, 200, {
      ok: true,
      mode,
      dir,
      requested,
      fallback,
      parent: path.dirname(dir) === dir ? null : path.dirname(dir),
      dirs,
      chunksFiles,
      mdFiles: chunksFiles, // 兼容旧字段名（浏览页沿用）
    });
  }

  // 统一提示词库：列出当前设置下全部运行时提示词（只读，零 LLM 调用）。
  if (pathname === "/api/prompts") {
    try {
      const { listPromptLibrary } = require("./promptlibrary");
      return sendJson(res, 200, listPromptLibrary(state.settings));
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // 文献级重合度自查预览（零 LLM 调用）：
  // 只构建块内 + 跨块重合度自查提示词，落盘 <stem>-q-prompts-preview.md。
  // 其余全部运行时提示词集中在 /api/prompts 的「提示词库」中。
  if (pathname === "/api/prompt-preview") {
    const { sanitizeSettings } = require("./state");
    const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
    const { buildPromptPreview, previewPath, INLINE_CAP } = require("./promptpreview");
    const clipMd = (md, note) =>
      md.length > INLINE_CAP ? { md: md.slice(0, INLINE_CAP) + "\n\n… (truncated in UI; " + note + ")", truncated: true } : { md, truncated: false };

    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath) return sendJson(res, 400, { error: "缺少 inputPath（-chunks.jsonl 路径）" });

    if (!/-chunks\.jsonl$/i.test(path.basename(inputPath)))
      return sendJson(res, 400, { error: "输入必须是 md-chunks 的 -chunks.jsonl" });
    const { chunksStem } = require("./scanner");
    let outDir = String(body.outDir || "").trim();
    const stem = chunksStem(inputPath);
    if (!outDir) {
      outDir = path.join(path.dirname(inputPath), stem + "-q");
    }
    try {
      const pipeline = require("./pipeline");
      const { stem: fileStem, chunkRows } = pipeline.loadChunksInput(inputPath, () => {});
      const previewStem = path.basename(outDir) === stem + "-q" ? stem : fileStem;
      const preview = buildPromptPreview({ stem: previewStem, chunks: chunkRows, settings, profile: { flow: "research" } });
      fs.mkdirSync(outDir, { recursive: true });
      const file = previewPath(outDir, previewStem);
      fs.writeFileSync(file, preview.markdown, "utf8");
      const md = preview.markdown;
      const clipped = clipMd(md, "full text written to the file above");
      return sendJson(res, 200, {
        ok: true,
        sample: false,
        stem: previewStem,
        flow: preview.info.flow,
        flowSource: preview.info.flowSource,
        perspectives: preview.info.perspectives,
        gaUsed: preview.info.perspectives, // 兼容旧字段名
        chunkCount: preview.info.chunkCount,
        lang: preview.info.lang,
        overlap: preview.info.overlap,
        sections: preview.sections,
        path: file,
        markdown: clipped.md,
        truncated: clipped.truncated,
      });
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // Stage 4 人工审阅：对单个问题落盘接受/拒绝/编辑结论（重写 q/q-all/stats/review/status/meta）。
  if (pathname === "/api/question-review") {
    const inputPath = String(body.inputPath || "").trim();
    const outDir = String(body.outDir || "").trim();
    if (!inputPath || !outDir) return sendJson(res, 400, { error: "缺少 inputPath（-chunks.jsonl）/ outDir" });
    if (!["accept", "reject", "edit"].includes(body.action)) return sendJson(res, 400, { error: "action 必须是 accept / reject / edit" });
    if (!String(body.id || "").trim()) return sendJson(res, 400, { error: "缺少问题 id" });
    try {
      const { applyManualReview } = require("./reviewops");
      return sendJson(res, 200, applyManualReview({ inputPath, outDir, id: String(body.id).trim(), action: body.action, question: body.question }));
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // Stage 4 人工审阅完成：工作流状态 → finalized（手动审阅是合法终点，重合度复核为可选步骤）。
  if (pathname === "/api/workflow-finalize") {
    const inputPath = String(body.inputPath || "").trim();
    const outDir = String(body.outDir || "").trim();
    if (!inputPath || !outDir) return sendJson(res, 400, { error: "缺少 inputPath（-chunks.jsonl）/ outDir" });
    try {
      const { finalizeWorkflow } = require("./reviewops");
      return sendJson(res, 200, finalizeWorkflow({ inputPath, outDir }));
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // 浏览一篇文献的分块与问题：读取上游 -chunks.jsonl（必需）+ 问题文件（可选）。
  // 无论是否有问题都落盘离线审阅文件。
  if (pathname === "/api/browse") {
    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath) return sendJson(res, 400, { error: "缺少 inputPath（-chunks.jsonl 路径）" });
    const { chunksStem, discoverResultLocations } = require("./scanner");
    const explicitRaw = String(body.outDir || "").trim();
    const explicitOutDir = explicitRaw ? (path.isAbsolute(explicitRaw) ? explicitRaw : path.join(ROOT, explicitRaw)) : "";
    // 同一 -chunks.jsonl 可能有多处产物（默认 <stem>-q/、直接输出到 chunks 目录、旧布局等）。
    // 未显式指定 outDir 时优先取 createdAt/mtime 最新的位置；显式指定则尊重用户选择。
    const resultLocations = discoverResultLocations(inputPath, explicitOutDir);
    const strictOutDir = body.outDirStrict === true;
    // 任务清单传入的 outDir 只作为候选（可能是旧默认目录），默认仍取最新；
    // 结果位置下拉显式切换时 strictOutDir=true，严格按选中目录加载。
    let outDir = strictOutDir && explicitOutDir
      ? explicitOutDir
      : (resultLocations[0] && resultLocations[0].outDir) || explicitOutDir || path.join(path.dirname(inputPath), chunksStem(inputPath) + "-q");
    outDir = path.resolve(outDir);
    const selectedLocation = resultLocations.find((l) => path.resolve(l.outDir) === outDir) || null;
    // 产物 stem 与 /api/process 一致：outDir 符合 <stem>-q/ 约定时取目录名；直接输出目录则用源 stem
    const dirStem = /^([\w.-]+)-q$/.exec(path.basename(outDir));
    const stem = (selectedLocation && selectedLocation.stem) || (dirStem ? dirStem[1] : chunksStem(inputPath));
    const paths = outputPaths(outDir, stem);

    const chunks = loadChunksFile(inputPath);
    if (!chunks) {
      return sendJson(res, 400, { error: `无法读取分块文件：${inputPath}（需先运行 md-chunks 生成 <stem>-chunks.jsonl）` });
    }
    let profile = null;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(inputPath), stem + "-chunks-meta.json"), "utf8"));
      profile = meta.docProfile || { docType: "research", docLabel: "", flow: "research", source: "meta.json" };
    } catch {
      profile = { docType: "research", docLabel: "", flow: "research", source: "default" };
    }

    fs.mkdirSync(outDir, { recursive: true });
    const { questions, questionsFrom } = loadQuestionRows(paths);
    const { byChunk, orphans } = groupQuestionsByChunk(chunks, questions);

    // 运行中分块缓存（断点续跑产物）：并入浏览（fromParts 标记），供中途暂停/运行中检查
    const partsDir = path.join(outDir, stem + "-q-parts");
    const parts = loadPartsQuestions(partsDir);
    const partsByChunk = new Map();
    for (const r of parts.rows) {
      if (!Number.isInteger(r.chunkIndex)) continue;
      if (!partsByChunk.has(r.chunkIndex)) partsByChunk.set(r.chunkIndex, []);
      partsByChunk.get(r.chunkIndex).push(r);
    }
    parts.chunkCount = partsByChunk.size;
    parts.rowCount = parts.rows.length;
    const toBrowseQuestion = (r) => ({
      id: r.id || null,
      question: r.question,
      gaPair: r.gaPair || "general",
      perspective: r.perspective || r.gaPair || "general",
      complexityLevel: Number.isInteger(r.complexityLevel) ? r.complexityLevel : null,
      complexityType: r.complexityType || null,
      planId: r.planId || null,
      relationIds: Array.isArray(r.relationIds) ? r.relationIds : [],
      groupId: r.groupId || null,
      knowledgeTargets: Array.isArray(r.knowledgeTargets) ? r.knowledgeTargets : [],
      manualReview: r.manualReview || null,
      track: r.track === "math" ? "math" : "non-math",
      turn: r.turn === 2 ? 2 : r.turn || 1,
      excluded: !!r.excluded,
      excludedBy: r.excludedBy || null,
      qCheck: r.qCheck || null,
      qOverlap: r.qOverlap || null,
      qOverlapGlobal: r.qOverlapGlobal || null,
      formatCheck: r.formatCheck || null,
      formatLlm: r.formatLlm || null,
      sampleCheck: r.sampleCheck || null,
      tokens: r.tokens || null, // 生成该问的调用 usage 分摊（旧产物无此字段为 null）
      evidence: r.evidence || null,
      fromParts: true,
    });
    const gaPairs = [...new Set([...questions, ...parts.rows].map((q) => q.gaPair).filter(Boolean))];
    // Stage 1/2 中间产物（知识清单 / 视角规划，逐块）：浏览页分块详情折叠展示
    const loadJsonl = (file) => {
      try {
        return fs
          .readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    };
    const knowledgeRows = loadJsonl(paths.knowledge);
    const planRows = loadJsonl(paths.plan);
    const knowledgeByChunk = new Map(knowledgeRows.map((k) => [k.chunkIndex, k]));
    const planByChunk = new Map(planRows.map((k) => [k.chunkIndex, k]));
    const { workflowStatus } = require("./reviewops");
    const workflow = workflowStatus(paths);
    let stats = null;
    try {
      stats = JSON.parse(fs.readFileSync(paths.stats, "utf8")).stats || null;
    } catch {
      /* 无统计文件（未跑过检查） */
    }
    if (!stats) {
      // 未跑流水线时从行内标记即时聚合各 GA pair 概况
      const byGa = {};
      for (const q of questions) {
        const g = (byGa[q.gaPair || "general"] = byGa[q.gaPair || "general"] || { generated: 0, kept: 0, excluded: 0, overlapFlagged: 0, sampled: 0, sampleScoreSum: 0 });
        g.generated++;
        if (q.excluded) g.excluded++;
        else g.kept++;
        if (q.qOverlap && q.qOverlap.keep === false) g.overlapFlagged++;
        if (q.sampleCheck && Number(q.sampleCheck.score) > 0) { g.sampled++; g.sampleScoreSum += Number(q.sampleCheck.score); }
      }
      for (const g of Object.values(byGa)) g.sampleAvg = g.sampled ? Math.round((g.sampleScoreSum / g.sampled) * 10) / 10 : null;
      stats = {
        generated: questions.length,
        kept: questions.filter((q) => !q.excluded).length,
        excluded: questions.filter((q) => !q.excluded).length,
        byGa,
        byComplexity: {
          level1_individual: { generated: questions.filter((q) => (q.complexityLevel || 1) === 1).length, kept: 0, excluded: 0 },
          level2_pairwise: { generated: questions.filter((q) => q.complexityLevel === 2).length, kept: 0, excluded: 0 },
          level3_multi_knowledge: { generated: questions.filter((q) => q.complexityLevel === 3).length, kept: 0, excluded: 0 },
        },
        sampleCheck: null,
      };
      stats.excluded = questions.filter((q) => q.excluded).length;
    }
    // tokens 汇总：总量取 -q-stats.json（含 byChunk 按块归属）；无统计文件时按问分摊值回退推算
    const tokenTotal =
      stats && stats.tokens
        ? {
            calls: stats.tokens.calls,
            promptTokens: stats.tokens.promptTokens,
            completionTokens: stats.tokens.completionTokens,
            totalTokens: stats.tokens.totalTokens,
            missingUsage: stats.tokens.missingUsage || 0,
          }
        : null;
    const tokByChunk = (stats && stats.tokens && stats.tokens.byChunk) || {};
    const sumQuestionTokens = (rows) => {
      let p = 0, c = 0, t = 0, n = 0;
      for (const r of rows || []) {
        if (!r.tokens) continue;
        p += r.tokens.promptTokens || 0;
        c += r.tokens.completionTokens || 0;
        t += r.tokens.totalTokens || 0;
        n++;
      }
      return n ? { calls: null, promptTokens: p, completionTokens: c, totalTokens: t, fromQuestions: true } : null;
    };
    return sendJson(res, 200, {
      ok: true,
      stem,
      outDir,
      resultLocations: resultLocations.map((l) => ({
        outDir: l.outDir,
        stem: l.stem,
        createdAt: l.createdAt,
        mtimeMs: l.mtimeMs,
        counts: l.counts,
        files: l.files,
        present: l.present,
        isDefault: l.isDefault,
        isLatest: l.isLatest,
        selected: path.resolve(l.outDir) === outDir,
      })),
      chunksFrom: "upstream",
      profile,
      pipeline: "knowledge-driven",
      workflow, // 工作流状态（awaiting_manual_review / overlap_audit_completed / finalized）
      knowledgePath: fs.existsSync(paths.knowledge) ? paths.knowledge : null,
      planPath: fs.existsSync(paths.plan) ? paths.plan : null,
      logicTree: null, // 思路树来自上游 md-chunks 的 -chunks-meta.json（见 logicTreePath）
      reviewPath: fs.existsSync(paths.review) ? paths.review : null,
      auditPath: fs.existsSync(paths.audit) ? paths.audit : null,
      auditJsonPath: fs.existsSync(paths.auditJson) ? paths.auditJson : null,
      correctionPath: fs.existsSync(paths.correction) ? paths.correction : null,
      statusPath: fs.existsSync(paths.status) ? paths.status : null,
      crossCheckPath: fs.existsSync(paths.crossCheck) ? paths.crossCheck : null,
      withinCheckPath: fs.existsSync(paths.withinCheck) ? paths.withinCheck : null,
      pipelineRefPath: fs.existsSync(paths.pipelineRef) ? paths.pipelineRef : null,
      totalQuestions: questions.length,
      keptQuestions: questions.filter((q) => !q.excluded).length,
      questionsFrom,
      tokens: tokenTotal, // 全文献 tokens 消耗（null=旧产物未记录）
      parts: { dir: partsDir, chunkCount: parts.chunkCount, rowCount: parts.rowCount },
      gaPairs,
      stats,
      chunks: chunks.map((c) => {
        const kRow = knowledgeByChunk.get(c.index) || null;
        const pRow = planByChunk.get(c.index) || null;
        return {
          index: c.index,
          summary: c.summary || "",
          charLen: c.charLen ?? String(c.content || "").length,
          content: String(c.content || ""),
          role: c.role || "other",
          gas: (c.gas || []).map((g) => g.name), // 旧上游字段：仅透传展示
          knowledge: kRow
            ? {
                quota: kRow.quota ?? null,
                overview: kRow.overview || null,
                points: Array.isArray(kRow.points) ? kRow.points : [],
                relations: Array.isArray(kRow.relations) ? kRow.relations : [],
              }
            : null,
          plan: pRow
            ? {
                planItems: Array.isArray(pRow.planItems) ? pRow.planItems : [],
                excludedTargets: Array.isArray(pRow.excludedTargets) ? pRow.excludedTargets : [],
              }
            : null,
          skipGen: !!c.skipGen,
          premise: c.premise || null,
          premiseRefs: c.premiseRefs || [],
          tokens: tokByChunk[c.index] || sumQuestionTokens([...(byChunk.get(c.index) || []), ...(partsByChunk.get(c.index) || [])]),
          questions: [
            ...(byChunk.get(c.index) || []),
            ...(partsByChunk.get(c.index) || []).map(toBrowseQuestion),
          ],
        };
      }),
      orphans,
    });
  }

  if (pathname === "/api/open-dir") {
    const dir = String(body.dir || "").trim();
    if (!dir) return sendJson(res, 400, { error: "目录不能为空" });
    const opener =
      process.platform === "win32"
        ? { cmd: "cmd", args: ["/c", "start", "", dir] }
        : process.platform === "darwin"
          ? { cmd: "open", args: [dir] }
          : { cmd: "xdg-open", args: [dir] };
    try {
      execFile(opener.cmd, opener.args, { cwd: ROOT }, () => {});
    } catch {
      /* 打不开就只返回路径 */
    }
    return sendJson(res, 200, { ok: true, path: dir });
  }

  return sendJson(res, 404, { error: "接口不存在" });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (req.method === "GET" && ["/api/info", "/api/settings", "/api/status", "/api/about"].includes(url.pathname)) {
      return await handleApi(req, res, url.pathname, {});
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      const body = await readBody(req);
      return await handleApi(req, res, url.pathname, body);
    }
    if (req.method === "GET") return serveStatic(req, res, url.pathname);
    sendJson(res, 405, { error: "Method Not Allowed" });
  } catch (e) {
    sendJson(res, 500, { error: e.message || "服务器内部错误" });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`✗ 端口 ${PORT} 已被占用，可通过 PORT=xxxx npm start 更换端口。`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log("");
  console.log("  chunks-q —— 知识驱动问题生成器（知识提取 → 视角规划 → 问题生成 → 人工审阅，零依赖）");
  console.log("");
  console.log(`  ➜  本地访问:  ${url}`);
  console.log(`  ➜  生成模型:  ${state.settings.models.primary.endpoint} (${state.settings.models.primary.modelName})`);
  console.log("");
  console.log("  输入为上游 md-chunks 的 <stem>-chunks.jsonl（先运行 md-chunks，端口 3216）。");
  console.log("  本地模型请在外部自行启动 llama-server（如 llama-server -m <gguf> -c <ctx> --port 8080），");
  console.log("  接口地址在设置页配置；按 Ctrl+C 停止服务");
  console.log("");
});
