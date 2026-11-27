"use strict";

/**
 * chunks-q Web 服务（零依赖，仅用 Node 内置模块），架构同 pdf-md / md-clean / md-chunks 家族。
 *
 * - 提供 web/ 交互页面
 * - 扫描文献库（期刊/卷/文献）找上游 md-chunks 产物 <stem>-chunks/<stem>-chunks.jsonl，
 *   或文件模式指定多个 -chunks.jsonl
 * - 逐篇执行：GA 分配（角色 + 数学触发）→ 逐块 × GA 问题生成（LLM 直连）→ 重合度自查
 *   → Q 检查 → 抽样对比 → 落盘 <stem>-q/
 * - 设置持久化 server/state.json
 *
 * 启动: npm start，然后浏览器打开 http://localhost:3217
 */

const http = require("http");
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");

const { processDocument, loadQuestionRows } = require("./pipeline");
const { scanRoot, scanFiles, outputPaths } = require("./scanner");
const { buildAiVerifyPrompt } = require("./aiprompt");
const { loadChunksFile, groupQuestionsByChunk, loadPartsQuestions } = require("./review");
const { loadState, saveState, DEFAULT_GA_PAIRS, MODEL_PROVIDERS, DEFAULT_SETTINGS } = require("./state");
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

/** 运行流程描述（按当前设置生成，反映阶段开关与参数） */
function flowDescription(settings) {
  const t = settings.taskConfig || {};
  const on = (b) => (b ? "开" : "关");
  const d = t.derivationContext || {};
  const qo = settings.pipeline.qOverlap || {};
  const qc = settings.pipeline.questionCheck || {};
  const sc = settings.pipeline.sampleCheck || {};
  return [
    `① 输入：次级扫描文件夹中成对的 <stem>-chunks.md + <stem>-chunks.jsonl（本工具不切分）；产物默认落盘在 chunks 所在文件夹`,
    `② GA 分配：factual 教材流程——每块必生成 [${(settings.gaPairs || []).filter((g) => g.enabled !== false && (g.mode || "always") === "always").map((g) => g.name).join(", ")}] + 扫描命中才生成 [${(settings.gaPairs || []).filter((g) => g.enabled !== false && (g.mode || "trigger") === "trigger").map((g) => g.name).join(", ")}]（逐 GA 分配方式在设置页 GA 定义库）`,
    `③ 问题生成：逐块 × 该块 GA；每 ${t.questionGenerationLength} 字符 1 问各 GA 均分；每问绑定 evidence（验证→回定位→丢弃）；格式自查：规则（来源指向表述）${settings.pipeline.formatCheck?.enabled !== false ? "+ LLM（能否脱离来源文本独立成立）" : "（LLM 轮已关）"}`,
    `④ 前提附录：appendToChunk ${d.appendToChunk !== false ? "开" : "关"}（前提包随 chunks.jsonl 到达，附加进 chunkContent 供 q-a 自含上下文）`,
    `⑤ 重合度自查：${on(qo.enabled)}（阈值 ${qo.threshold}%；逐块 + 合并后跨块一轮${qo.global === false ? "（跨块轮已关）" : `，批 ${qo.globalBatchSize} 问/次`}；跨轨去重保数学轨）`,
    `⑥ Q 检查：${on(qc.enabled)}（judge 打分阈值 ${qc.threshold}，批 ${qc.batchSize}）`,
    `⑦ 抽样对比：${on(sc.enabled)}（judge 抽 ${sc.sampleChunks} 块生成参考问题对比，只记录不剔除）`,
    `⑧ 产物（与 -chunks.jsonl 同目录）：-q.jsonl（q-a 契约）/ -q-all / -q-stats / -q-review.md / -q-prompts-preview.md / -q-refs（转发）/ -q-meta`,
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
        questionGenerationLength: DEFAULT_SETTINGS.taskConfig.questionGenerationLength,
        promptEn: DEFAULT_SETTINGS.prompts.en,
        gaPairs: DEFAULT_GA_PAIRS,
      },
    });
  }

  if (pathname === "/api/about") {
    const { NON_MATH_GA_DEFS, MATH_GA_DEFS } = require("./ga");
    return sendJson(res, 200, {
      ok: true,
      name: "chunks-q-factual",
      port: PORT,
      files: scanProjectFiles(),
      flow: flowDescription(state.settings),
      ga: {
        nonMath: NON_MATH_GA_DEFS.map((g) => g.name),
        math: MATH_GA_DEFS.map((g) => g.name),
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
      // 输出目录可省：默认为各 -chunks.jsonl 所在文件夹（与 -chunks.md 成对的那一层）
      const absOut = path.isAbsolute(outputDir) ? outputDir : path.join(ROOT, outputDir);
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

  // 问题数量预览：直接扫描输入文件，按「每 N 字符 1 问」的当前设置给出每块将生成的问题数
  //（单角度口径：四舍五入、每块至少 1 问；skipGen 块跳过）
  if (pathname === "/api/quota-preview") {
    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath || !fs.existsSync(inputPath)) return sendJson(res, 400, { error: "分块文件不存在: " + inputPath });
    if (!/-chunks\.jsonl$/i.test(path.basename(inputPath))) return sendJson(res, 400, { error: "输入必须是 -chunks.jsonl" });
    const n = Math.max(200, Number(state.settings.taskConfig?.questionGenerationLength) || 2000);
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
      chunkCount: chunks.length,
      generatingChunks: gen.length,
      totalQuestions: gen.reduce((t, c) => t + c.quota, 0),
      chunks,
    });
  }

  if (pathname === "/api/process") {
    if (busy || current) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const chunksPath = String(body.inputPath || "").trim();
    const outDir = String(body.outDir || "").trim();
    const force = body.force === true || state.settings.force;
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
    busy = true;
    current = { stopped: false, abort: new AbortController() };
    const logs = [];
    const log = (line) => {
      logs.push(String(line).slice(0, 500));
      console.log("  [chunks-q-factual] " + line);
    };
    try {
      const result = await processDocument({
        chunksPath,
        outDir,
        settings: state.settings,
        stem,
        log,
        stop: current,
        force, // 覆盖模式：true 时忽略分块缓存（-q-parts/），全部块重新生成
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
    return sendJson(res, 200, { ok: true, busy, hasStop: !!current });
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

  // 目录浏览（浏览页"选择文件"用）：列出子目录与 -chunks.jsonl 文件（也列出 md 供参考）
  if (pathname === "/api/list-dir") {
    let dir = String(body.dir || "").trim();
    if (!dir || !path.isAbsolute(dir)) dir = path.parse(process.cwd()).root; // 从根开始
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return sendJson(res, 400, { ok: false, error: "目录不存在: " + dir });
    }
    const names = fs.readdirSync(dir, { withFileTypes: true });
    const dirs = [];
    const mdFiles = [];
    for (const ent of names) {
      if (ent.name.startsWith(".") || ent.name.toLowerCase() === "mineru output") continue;
      if (ent.isDirectory()) {
        if (/-q$/.test(ent.name)) continue; // 本项目产物目录，不作为输入来源
        dirs.push(ent.name);
      }
      else if (/chunks\.jsonl$/i.test(ent.name)) mdFiles.push(ent.name);
    }
    dirs.sort((a, b) => a.localeCompare(b));
    mdFiles.sort((a, b) => a.localeCompare(b));
    return sendJson(res, 200, {
      ok: true,
      dir,
      parent: path.dirname(dir) === dir ? null : path.dirname(dir),
      dirs,
      mdFiles,
    });
  }

  // AI 对比验证提示词：按当前设置生成可直接发给外部大模型的提示词（含全部 GA）
  if (pathname === "/api/aiprompt") {
    const inputPath = String(body.inputPath || "").trim();
    const outDir = String(body.outDir || "").trim();
    const prompt = buildAiVerifyPrompt(state.settings, { inputPath });
    let file = null;
    if (inputPath && fs.existsSync(inputPath)) {
      const { chunksStem } = require("./scanner");
      const stem = chunksStem(inputPath);
      const dir = outDir || path.join(path.dirname(inputPath), stem + "-q");
      fs.mkdirSync(dir, { recursive: true });
      file = path.join(dir, stem + "-q-aiprompt.md");
      fs.writeFileSync(file, prompt, "utf8");
    }
    return sendJson(res, 200, { ok: true, prompt, path: file, language: state.settings.language });
  }

  // 问题生成提示词预览（零 LLM 调用）：
  // - 传 inputPath：按当前设置/流程/GA 分配为该文献构建完整提示词，落盘 <stem>-q-prompts-preview.md；
  // - 不传 inputPath（设置页预览）：用内置或自定义示例片段按当前设置走同一构建路径实例化，
  //   不落盘，供调参后立即查看将原样发给 LLM 的提示词实际效果。
  // body.settings 可直传前端表单当前值（经 sanitizeSettings 收敛，不持久化），预览即时反映未保存的改动。
  if (pathname === "/api/prompt-preview") {
    const { sanitizeSettings } = require("./state");
    const settings = body.settings && typeof body.settings === "object" ? sanitizeSettings(body.settings) : state.settings;
    const { buildPromptPreview, buildSamplePromptPreview, previewPath, INLINE_CAP } = require("./promptpreview");
    const clipMd = (md, note) =>
      md.length > INLINE_CAP ? { md: md.slice(0, INLINE_CAP) + "\n\n… (truncated in UI; " + note + ")", truncated: true } : { md, truncated: false };

    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath) {
      try {
        const preview = buildSamplePromptPreview({ settings, sampleText: String(body.sampleText || "") });
        const { md, truncated } = clipMd(preview.markdown, "full text available via the document-mode preview");
        return sendJson(res, 200, {
          ok: true,
          sample: true,
          sampleSource: preview.sampleSource,
          stem: preview.stem,
          flow: preview.info.flow,
          flowSource: preview.info.flowSource,
          gaUsed: preview.info.gaUsed,
          chunkCount: preview.info.chunkCount,
          merged: preview.info.merged,
          mathOn: preview.info.mathOn,
          lang: preview.info.lang,
          sections: preview.sections,
          markdown: md,
          truncated,
          path: null,
        });
      } catch (e) {
        return sendJson(res, 502, { error: e.message });
      }
    }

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
      const { stem: fileStem, chunkRows, profile } = pipeline.loadChunksInput(inputPath, () => {});
      const previewStem = path.basename(outDir) === stem + "-q" ? stem : fileStem;
      const chunks = chunkRows;
      const flowInfo = pipeline.assignChunkGas(chunks, settings);
      const preview = buildPromptPreview({ stem: previewStem, chunks, settings, profile, flowInfo });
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
        gaUsed: preview.info.gaUsed,
        chunkCount: preview.info.chunkCount,
        merged: preview.info.merged,
        mathOn: preview.info.mathOn,
        lang: preview.info.lang,
        sections: preview.sections,
        path: file,
        markdown: clipped.md,
        truncated: clipped.truncated,
      });
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // 浏览一篇文献的分块与问题：读取上游 -chunks.jsonl（必需）+ 问题文件（可选）。
  // 无论是否有问题都落盘离线审阅文件。
  if (pathname === "/api/browse") {
    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath) return sendJson(res, 400, { error: "缺少 inputPath（-chunks.jsonl 路径）" });
    const { chunksStem } = require("./scanner");
    let outDir = String(body.outDir || "").trim();
    if (!outDir) {
      // 约定：产物在 -chunks.jsonl 同目录的 <stem>-q/ 子文件夹
      outDir = path.join(path.dirname(inputPath), chunksStem(inputPath) + "-q");
    }
    // 产物 stem 与 /api/process 一致：outDir 符合 <stem>-q/ 约定时取目录名
    const dirStem = /^([\w.-]+)-q$/.exec(path.basename(outDir));
    const stem = dirStem ? dirStem[1] : chunksStem(inputPath);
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
      question: r.question,
      gaPair: r.gaPair || "general",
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
      chunksFrom: "upstream",
      profile,
      logicTree: null, // 思路树来自上游 md-chunks 的 -chunks-meta.json（见 logicTreePath）
      reviewPath: fs.existsSync(paths.review) ? paths.review : null,
      totalQuestions: questions.length,
      keptQuestions: questions.filter((q) => !q.excluded).length,
      questionsFrom,
      tokens: tokenTotal, // 全文献 tokens 消耗（null=旧产物未记录）
      parts: { dir: partsDir, chunkCount: parts.chunkCount, rowCount: parts.rowCount },
      gaPairs,
      stats,
      chunks: chunks.map((c) => ({
        index: c.index,
        summary: c.summary || "",
        charLen: c.charLen ?? String(c.content || "").length,
        content: String(c.content || ""),
        role: c.role || "other",
        gas: (c.gas || []).map((g) => g.name),
        skipGen: !!c.skipGen,
        premise: c.premise || null,
        premiseRefs: c.premiseRefs || [],
        tokens: tokByChunk[c.index] || sumQuestionTokens([...(byChunk.get(c.index) || []), ...(partsByChunk.get(c.index) || [])]),
        questions: [
          ...(byChunk.get(c.index) || []),
          ...(partsByChunk.get(c.index) || []).map(toBrowseQuestion),
        ],
      })),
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
  console.log("  chunks-q —— 文本块 → 微调问题生成器（问题生成 + 三道检查，零依赖）");
  console.log("");
  console.log(`  ➜  本地访问:  ${url}`);
  console.log(`  ➜  问题模型:  ${state.settings.models.primary.endpoint} (${state.settings.models.primary.modelName})`);
  console.log("");
  console.log("  输入为上游 md-chunks 的 <stem>-chunks.jsonl（先运行 md-chunks，端口 3216）。");
  console.log("  本地模型请在外部自行启动 llama-server（如 llama-server -m <gguf> -c <ctx> --port 8080），");
  console.log("  接口地址在设置页配置；按 Ctrl+C 停止服务");
  console.log("");
});
