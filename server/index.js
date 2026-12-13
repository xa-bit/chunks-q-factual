"use strict";

/**
 * chunks-q-factual Web 服务（下游问题生成版，零依赖）。
 *
 * - Mode A 单教材：chunks + knowledge + within-groups → individual + within-group 问题
 * - Mode B 跨教材：≥2 教材 chunks+knowledge + cross-groups → cross-group 问题
 * - 处理为后台 job（/api/process 立即返回 jobId，/api/job-status 轮询日志）
 * - 设置持久化 server/state.json
 *
 * 启动: npm start → http://localhost:3218
 */

const http = require("http");
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");

const { processQuestions, loadQuestionRows } = require("./pipeline");
const { loadInputSet } = require("./input/input-adapter");
const { outputPaths } = require("./scanner");
const { loadState, saveState, MODEL_PROVIDERS, DEFAULT_SETTINGS } = require("./state");
const { loadKnowledgeIndex, pruneIndex } = require("./kp-index");
const { testModel, listModels } = require("./llm");

const PORT = Number(process.env.PORT) || 3218;
const ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(ROOT, "web");

let state = loadState();
let current = null; // 当前处理 job {stopped, jobId, logs, done, result, error}
let busy = false;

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

/** 项目结构扫描（关于面板） */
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
        } catch { /* 忽略 */ }
      }
    }
  };
  walk(ROOT, "");
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

function flowDescription(settings) {
  const g = settings.pipeline?.generation || {};
  const c = settings.taskConfig?.context || {};
  return [
    "① 输入选择：单教材模式选 chunks + knowledge +（可选）教材内知识群；跨教材模式为每本教材选 chunks + knowledge，另选跨教材知识群文件（文件名不写死）",
    "② 输入适配与校验（零 LLM）：别名解析上游字段 → document registry / chunk index / knowledge node index / group index；知识点必须能定位源 chunk，知识群引用必须能解析（否则该群 invalid 不生成）",
    `③ 生成计划：individual（上游评估 eligible/conditional 参与、exclude 跳过）${g.individual !== false ? "开" : "关"} · within_document_group（上游 decision=accepted，≥2 成员）${g.withinGroups !== false ? "开" : "关"} · cross_document_group${g.crossGroups !== false ? "开" : "关"}；每 plan 一题`,
    `④ 上下文构建：Group → Knowledge Nodes → Documents → Chunks；按教材分节组织；预算 perChunk ${c.perChunkMaxChars || 30000} 字 / 总 ${c.maxContextChars || 150000} 字（透明截断并记录；装不下 → context_overflow 不生成）`,
    "⑤ 问题生成（LLM，每 plan 失败只影响自身；计划缓存按输入/提示词/模型签名失效）",
    "⑥ 规则式格式自查（恒在，零 LLM，只读问题文本）→ 可选 LLM 格式自查 / Q 检查 / 重合度（默认关）",
    "⑦ 人工审阅：awaiting_manual_review → 浏览区逐问接受/拒绝/编辑 → 完成审阅（finalized）；重合度复核可手动运行",
    `⑧ 产物（<run>-q* 命名）：-q.jsonl（q-a 契约，含 sourceContexts 多来源）/ -q-all / -q-plan（生成计划+失败记录）/ -q-stats / -q-review.md / -q-browse.md（浏览导出：单 chunk 分组 + 跨 chunk 两视角，LaTeX 可渲染）/ -q-status.md / -q-audit.md / -q-audit.json / -q-meta.json`,
  ];
}

function normalizeDocumentsInput(rawDocuments) {
  const list = Array.isArray(rawDocuments) ? rawDocuments : [];
  return list
    .map((d) => ({
      documentId: String(d.documentId || "").trim(),
      documentTitle: String(d.documentTitle || "").trim(),
      chunksPath: String(d.chunksPath || "").trim(),
      knowledgePath: String(d.knowledgePath || "").trim(),
    }))
    .filter((d) => d.chunksPath || d.knowledgePath);
}

/**
 * 递归发现产物目录：从 root 向下扫描，收集「含 *-q-all.jsonl 的目录」。
 * - 命中即停（不再下钻该目录）；
 * - 跳过隐藏目录 / node_modules / vendor / MinerU output / images / *-q-parts（计划缓存）；
 * - 深度上限 6，避免在全盘根目录上慢扫。
 */
function discoverProductDirs(root, depth = 6, out = []) {
  const SKIP = new Set(["node_modules", "vendor", "images", "MinerU output", "mineru output"]);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  const qAllFiles = entries.filter((e) => e.isFile() && /-q-all\.jsonl$/i.test(e.name));
  if (qAllFiles.length) {
    out.push(root);
    return out; // 命中产物目录：不再下钻
  }
  if (depth <= 0) return out;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith(".") || SKIP.has(ent.name) || SKIP.has(ent.name.toLowerCase()) || /-q-parts$/i.test(ent.name)) continue;
    discoverProductDirs(path.join(root, ent.name), depth - 1, out);
  }
  return out;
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
        context: DEFAULT_SETTINGS.taskConfig.context,
        generation: DEFAULT_SETTINGS.pipeline.generation,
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
      ga: {
        generationTypes: ["individual", "within_document_group", "cross_document_group"],
        note: "下游问题生成：知识点/知识群由上游提供；perspective/gaPair 仅作兼容别名",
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

  // 输入预览（零 LLM）：适配 + 校验 + 计划/上下文统计
  if (pathname === "/api/input-preview") {
    const mode = body.mode === "cross" ? "cross" : "single";
    const documents = normalizeDocumentsInput(body.documents);
    const groupsPath = String(body.groupsPath || "").trim();
    const relationsPath = String(body.relationsPath || "").trim();
    try {
      const inputSet = loadInputSet({ mode, documents, groupsPath, relationsPath, settings: state.settings });
      const { buildGenerationPlans } = require("./pipeline");
      const { plans, packets } = buildGenerationPlans(inputSet, state.settings);
      const statuses = {};
      for (const [, p] of packets) statuses[p.status] = (statuses[p.status] || 0) + 1;
      const dispositionCounts = {};
      for (const [, n] of inputSet.nodes) {
        const d = (n.individualAssessment && n.individualAssessment.disposition) || "missing";
        dispositionCounts[d] = (dispositionCounts[d] || 0) + 1;
      }
      const byType = {};
      for (const p of plans) {
        byType[p.generationType] = byType[p.generationType] || { plans: 0, ready: 0 };
        byType[p.generationType].plans++;
        if ((packets.get(p.planId) || {}).status === "ready") byType[p.generationType].ready++;
      }
      return sendJson(res, 200, {
        ok: true,
        mode,
        validation: { counts: inputSet.validation.counts, documents: inputSet.validation.documents },
        invalidGroups: inputSet.validation.invalidGroups.slice(0, 10),
        knowledgeDispositions: dispositionCounts,
        plans: { total: plans.length, byType, contextStatuses: statuses },
        estimatedCalls: plans.filter((p) => (packets.get(p.planId) || {}).status === "ready").length,
      });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 处理任务（后台 job）
  if (pathname === "/api/process") {
    if (busy || (current && !current.done)) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const mode = body.mode === "cross" ? "cross" : "single";
    const documents = normalizeDocumentsInput(body.documents);
    const groupsPath = String(body.groupsPath || "").trim();
    const relationsPath = String(body.relationsPath || "").trim();
    const outDir = String(body.outDir || "").trim();
    const run = String(body.run || "").trim();
    const onlyTypes = Array.isArray(body.onlyTypes) ? body.onlyTypes.filter((t) => ["individual", "within_document_group", "cross_document_group"].includes(t)) : null;
    if (!documents.length) return sendJson(res, 400, { error: "缺少教材输入（chunks + knowledge）" });
    if (!outDir) return sendJson(res, 400, { error: "缺少 outDir" });
    if (!run) return sendJson(res, 400, { error: "缺少 run 名称" });
    for (const d of documents) {
      if (!d.chunksPath || !fs.existsSync(d.chunksPath)) return sendJson(res, 400, { error: `chunks 文件不存在: ${d.chunksPath || "(空)"}` });
      if (!d.knowledgePath || !fs.existsSync(d.knowledgePath)) return sendJson(res, 400, { error: `knowledge 文件不存在: ${d.knowledgePath || "(空)"}` });
    }
    if (groupsPath && !fs.existsSync(groupsPath)) return sendJson(res, 400, { error: `知识群文件不存在: ${groupsPath}` });
    const qFile = path.join(outDir, run + "-q.jsonl");
    if (!state.settings.force && fs.existsSync(qFile)) {
      return sendJson(res, 200, { ok: true, skipped: true, reason: "已存在 " + qFile });
    }
    busy = true;
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    current = { stopped: false, abort: new AbortController(), jobId, logs: [], done: false, result: null, error: null, startedAt: Date.now(), lastLog: "" };
    const logs = current.logs;
    const log = (line) => {
      logs.push(String(line).slice(0, 500));
      current.lastLog = String(line).slice(0, 200);
      console.log("  [chunks-q-factual] " + line);
    };
    const { sanitizeSettings } = require("./state");
    const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
    log(`job ${jobId} 启动：mode=${mode} · ${documents.length} 本教材 · run=${run} · 分支=${(onlyTypes || ["individual", "within_document_group", "cross_document_group"]).join("+")}`);
    const runner = processQuestions({
      mode,
      documents,
      groupsPath,
      relationsPath,
      outDir,
      run,
      settings,
      onlyTypes,
      log,
      stop: current,
      force: body.force === true || state.settings.force,
    });
    if (body.async === false) {
      try {
        const result = await runner;
        result.logs = logs;
        return sendJson(res, 200, result);
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: e.message, logs });
      } finally {
        busy = false;
        current = null;
      }
    }
    // 后台执行
    runner
      .then((result) => {
        current.done = true;
        current.result = { ...result, logs };
      })
      .catch((e) => {
        current.done = true;
        current.error = e.message;
        current.logs.push("✗ " + e.message);
      })
      .finally(() => {
        busy = false;
      });
    return sendJson(res, 200, { ok: true, async: true, jobId });
  }

  if (pathname === "/api/job-status") {
    if (!current) return sendJson(res, 200, { ok: true, running: false });
    return sendJson(res, 200, {
      ok: true,
      running: !current.done,
      jobId: current.jobId,
      done: current.done,
      error: current.error,
      result: current.done && !current.error ? { run: current.result.run, outDir: current.result.outDir, stats: current.result.stats } : null,
      logs: current.logs.slice(-400),
      lastLog: current.lastLog,
      elapsedSec: Math.round((Date.now() - current.startedAt) / 1000),
    });
  }

  if (pathname === "/api/stop") {
    if (current) {
      current.stopped = true;
      try {
        current.abort.abort();
      } catch { /* 忽略 */ }
    }
    return sendJson(res, 200, { ok: true, stopping: !!current });
  }

  if (pathname === "/api/status") {
    return sendJson(res, 200, { ok: true, busy, hasStop: !!current && !current.done });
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

  if (pathname === "/api/list-dir") {
    const mode = body.mode === "dir" ? "dir" : "file";
    const requested = String(body.dir || "").trim();
    let dir = requested;
    if (!dir || !path.isAbsolute(dir)) dir = path.parse(process.cwd()).root;
    let stat = null;
    try {
      stat = fs.statSync(dir);
    } catch {
      stat = null;
    }
    if (stat && stat.isFile()) {
      dir = path.dirname(dir);
      stat = fs.statSync(dir);
    }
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
    const files = [];
    for (const ent of names) {
      if (ent.name.startsWith(".") || ent.name.toLowerCase() === "mineru output") continue;
      if (ent.isDirectory()) dirs.push(ent.name);
      else if (/\.jsonl$/i.test(ent.name)) files.push(ent.name);
    }
    dirs.sort((a, b) => a.localeCompare(b));
    files.sort((a, b) => a.localeCompare(b));
    return sendJson(res, 200, { ok: true, mode, dir, requested, fallback, parent: path.dirname(dir) === dir ? null : path.dirname(dir), dirs, files: mode === "file" ? files : [], chunksFiles: files, mdFiles: files });
  }

  if (pathname === "/api/prompts") {
    try {
      const { listPromptLibrary } = require("./promptlibrary");
      return sendJson(res, 200, listPromptLibrary(state.settings));
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  if (pathname === "/api/prompt-preview") {
    try {
      const { sanitizeSettings } = require("./state");
      const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
      const run = String(body.run || "preview").trim() || "preview";
      const outDir = String(body.outDir || "").trim();
      if (!outDir) return sendJson(res, 400, { error: "缺少 outDir" });
      fs.mkdirSync(outDir, { recursive: true });
      const { buildPromptPreview, previewPath } = require("./promptpreview");
      const preview = buildPromptPreview({ run, settings });
      const file = previewPath(outDir, run);
      fs.writeFileSync(file, preview.markdown, "utf8");
      return sendJson(res, 200, { ok: true, run, sections: preview.sections, path: file, markdown: preview.markdown.slice(0, 100000), truncated: preview.markdown.length > 100000 });
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // Stage 4 人工审阅：单问接受/拒绝/编辑
  if (pathname === "/api/question-review") {
    const outDir = String(body.outDir || "").trim();
    const run = String(body.run || "").trim();
    if (!outDir || !run) return sendJson(res, 400, { error: "缺少 outDir / run" });
    if (!["accept", "reject", "edit"].includes(body.action)) return sendJson(res, 400, { error: "action 必须是 accept / reject / edit" });
    if (!String(body.id || "").trim()) return sendJson(res, 400, { error: "缺少问题 id" });
    try {
      const { applyManualReview } = require("./reviewops");
      return sendJson(res, 200, applyManualReview({ outDir, run, id: String(body.id).trim(), action: body.action, question: body.question }));
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // 完成审阅
  if (pathname === "/api/workflow-finalize") {
    const outDir = String(body.outDir || "").trim();
    const run = String(body.run || "").trim();
    if (!outDir || !run) return sendJson(res, 400, { error: "缺少 outDir / run" });
    try {
      const { finalizeWorkflow } = require("./reviewops");
      return sendJson(res, 200, finalizeWorkflow({ outDir, run }));
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // 自查纠错（独立运行）
  if (pathname === "/api/self-correct") {
    if (busy || (current && !current.done)) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const outDir = String(body.outDir || "").trim();
    const run = String(body.run || "").trim();
    if (!outDir || !run) return sendJson(res, 400, { error: "缺少 outDir / run" });
    busy = true;
    const logs = [];
    const log = (line) => {
      logs.push(String(line).slice(0, 500));
      console.log("  [chunks-q-factual] " + line);
    };
    try {
      const { sanitizeSettings } = require("./state");
      const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
      const { runStandaloneCorrection } = require("./selfcorrect");
      const result = await runStandaloneCorrection({ outDir, run, settings, log, stop: { stopped: false }, signal: undefined });
      result.logs = logs;
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message, logs });
    } finally {
      busy = false;
    }
  }

  // 手动重合度复核（可选）
  if (pathname === "/api/overlap-check" || pathname === "/api/cross-check") {
    if (busy || (current && !current.done)) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const outDir = String(body.outDir || "").trim();
    const run = String(body.run || "").trim();
    if (!outDir || !run) return sendJson(res, 400, { error: "缺少 outDir / run" });
    busy = true;
    const logs = [];
    const log = (line) => {
      logs.push(String(line).slice(0, 500));
      console.log("  [chunks-q-factual] " + line);
    };
    try {
      const { sanitizeSettings } = require("./state");
      const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
      const { runOverlapCheck } = require("./overlapcheck");
      const scope = body.scope === "within" ? "within" : "global";
      const result = await runOverlapCheck({ scope, onlyFlagged: body.onlyFlagged !== false, inputPath: "", outDir, run, settings, log, stop: { stopped: false }, signal: undefined });
      result.logs = logs;
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message, logs });
    } finally {
      busy = false;
    }
  }

  // 扫描目录：识别（含递归）下方全部含问题产物的目录（零 LLM、不加载问题内容）
  if (pathname === "/api/scan-q-dirs") {
    const dir = String(body.dir || "").trim();
    if (!dir || !fs.existsSync(dir)) return sendJson(res, 400, { error: `目录不存在: ${dir}` });
    const dirs = discoverProductDirs(dir);
    return sendJson(res, 200, { ok: true, dir, dirs, count: dirs.length });
  }

  // 浏览：支持多目录（多教材）合并；输入目录可以是产物目录本身，也可以是其父目录——
  // 自动递归识别下方全部含产物的目录（如选 /data/try 即识别四本教材的 q/individual 等）。
  if (pathname === "/api/browse") {
    const inputDirs = (Array.isArray(body.outDirs) && body.outDirs.length ? body.outDirs : [body.outDir])
      .map((d) => String(d || "").trim())
      .filter(Boolean);
    if (!inputDirs.length) return sendJson(res, 400, { error: "缺少输出目录" });
    // 展开为产物目录（去重；输入目录本身含产物则直接入选）
    const outDirs = [];
    const seenDirs = new Set();
    for (const dir of inputDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const found of discoverProductDirs(dir)) {
        const key = path.resolve(found);
        if (!seenDirs.has(key)) {
          seenDirs.add(key);
          outDirs.push(found);
        }
      }
    }
    if (!outDirs.length) {
      const missing = inputDirs.filter((d) => !fs.existsSync(d));
      return sendJson(res, 400, {
        error: `在 ${inputDirs.join(", ")} ${missing.length ? `（不存在: ${missing.join(", ")}）` : ""} 下未发现任何问题产物（*-q-all.jsonl）`,
      });
    }
    const runFilter = String(body.run || "").trim();
    const questions = [];
    const origins = [];
    let totalKept = 0;
    for (const dir of outDirs) {
      let runs = [];
      try {
        runs = fs
          .readdirSync(dir)
          .filter((f) => /-q-all\.jsonl$/i.test(f))
          .map((f) => f.replace(/-q-all\.jsonl$/i, ""))
          .sort();
      } catch {
        runs = [];
      }
      const runList = runFilter ? runs.filter((r) => r === runFilter) : runs;
      for (const run of runList) {
        const paths = outputPaths(dir, run);
        const { questions: rows } = loadQuestionRows(paths);
        if (!rows.length) continue;
        let workflow = null;
        let stats = null;
        try { workflow = JSON.parse(fs.readFileSync(paths.meta, "utf8")).workflow || null; } catch { /* 忽略 */ }
        try { stats = JSON.parse(fs.readFileSync(paths.stats, "utf8")).stats || null; } catch { /* 忽略 */ }
        const kept = rows.filter((q) => !q.excluded).length;
        origins.push({ outDir: dir, run, total: rows.length, kept, workflow });
        totalKept += kept;
        for (const q of rows) questions.push({ ...q, _origin: { outDir: dir, run } });
      }
    }
    const generationTypes = [...new Set(questions.map((q) => q.generationType).filter(Boolean))];
    const byGenerationType = {};
    for (const t of generationTypes) {
      const list = questions.filter((q) => q.generationType === t);
      byGenerationType[t] = { total: list.length, kept: list.filter((q) => !q.excluded).length };
    }
    const qcSummary = {
      formatFailed: questions.filter((q) => q.excludedBy === "format").length,
      formatLlmFailed: questions.filter((q) => q.excludedBy === "formatLlm").length,
      qCheckFailed: questions.filter((q) => q.excludedBy === "qCheck").length,
      overlapFailed: questions.filter((q) => q.excludedBy === "overlapGlobal" || q.excludedBy === "overlap").length,
      manualRejected: questions.filter((q) => q.excludedBy === "manual").length,
      qChecked: questions.filter((q) => q.qCheck).length,
    };
    // 知识点索引：自动发现产物目录附近的上游 knowledge jsonl，仅返回本批引用的 nodeId
    const ki = loadKnowledgeIndex(outDirs);
    const knowledgeMap = pruneIndex(ki.index, questions);
    return sendJson(res, 200, {
      ok: true,
      outDirs,
      run: runFilter,
      origins,
      pipeline: "downstream-qgen",
      totalQuestions: questions.length,
      keptQuestions: totalKept,
      generationTypes,
      byGenerationType,
      qcSummary,
      questions,
      knowledgeMap,
      knowledgeFiles: ki.files,
      knowledgeErrors: ki.parseErrors,
    });
  }

  // 质量控制重跑：format（规则式，即时）/ qcheck（judge LLM 打分）；未通过 + 原因随行落盘
  if (pathname === "/api/qc-run") {
    if (busy || (current && !current.done)) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const outDir = String(body.outDir || "").trim();
    const run = String(body.run || "").trim();
    const kind = body.kind === "qcheck" ? "qcheck" : body.kind === "format" ? "format" : null;
    if (!outDir || !run) return sendJson(res, 400, { error: "缺少 outDir / run" });
    if (!kind) return sendJson(res, 400, { error: "kind 必须是 format / qcheck" });
    busy = true;
    const logs = [];
    const log = (line) => {
      logs.push(String(line).slice(0, 500));
      console.log("  [chunks-q-factual] " + line);
    };
    try {
      const { sanitizeSettings } = require("./state");
      const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
      const { runQcCheck } = require("./qcrun");
      const result = await runQcCheck({ outDir, run, kind, settings, log, stop: { stopped: false }, signal: undefined });
      result.logs = logs;
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message, logs });
    } finally {
      busy = false;
    }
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
    } catch { /* 打不开就只返回路径 */ }
    return sendJson(res, 200, { ok: true, path: dir });
  }

  return sendJson(res, 404, { error: "接口不存在" });
}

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
  console.log("  chunks-q-factual —— 下游问题生成器（消费上游知识点/知识群 → individual / within / cross 问题，零依赖）");
  console.log("");
  console.log(`  ➜  本地访问:  ${url}`);
  console.log(`  ➜  生成模型:  ${state.settings.models.primary.endpoint} (${state.settings.models.primary.modelName})`);
  console.log("");
  console.log("  输入为上游 md-chunks-factual 与 chunks-knowledge 产物；按 Ctrl+C 停止服务");
  console.log("");
});
