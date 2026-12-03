"use strict";

/**
 * 最小 OpenAI 兼容聊天客户端（直连，不经过任何中间服务）。
 * 移植自 md-qa/server/llm.js（ESM → CommonJS）。
 */

const { requestJson, clip } = require("./util");

/**
 * 端点归一化：客户端侧 0.0.0.0 是"任意地址"绑定标记，不是可连接目标
 * （Linux 上常被解析到 localhost，Windows/WSL 跨机时常直接失败）——统一改写为 127.0.0.1。
 */
function normalizeEndpoint(endpoint) {
  return String(endpoint || "").replace(/:\/\/0\.0\.0\.0(:\d+)?/, "://127.0.0.1$1");
}

function chatUrls(endpoint) {
  const base = normalizeEndpoint(endpoint).replace(/\/+$/, "");
  const urls = [`${base}/chat/completions`];
  // 根路径写法（http://host:8080）自动尝试补 /v1
  if (!/\/v\d$/.test(base)) urls.push(`${base}/v1/chat/completions`);
  return urls;
}

function extractContent(json) {
  const msg = json && json.choices && json.choices[0] && json.choices[0].message;
  if (!msg) return "";
  // 只接受最终答案 content；reasoning_content 是思维链，不是结构化答案。
  // 若 max_tokens 被 reasoning 耗尽，content 为空，必须明确失败，不能把思维链当 JSON 解析。
  return String(msg.content || "").trim();
}

/**
 * 单轮对话补全。
 * @param {Object} cfg {endpoint, apiKey, modelId|modelName, temperature, maxTokens}
 * @param {string} prompt 用户提示词
 * @param {Function} [onUsage] (usage, finishReason)=>void 单次调用 usage 回调（按块/按问分摊用）
 */
async function chatCompletion(cfg, prompt, { timeoutMs = 600000, retries = 1, system, signal, tokens, stage, onUsage } = {}) {
  if (!cfg || !cfg.endpoint) throw new Error("模型未配置接口地址 (endpoint)");
  const urls = chatUrls(cfg.endpoint);
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    for (const url of urls) {
      try {
        const headers = { "content-type": "application/json" };
        if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
        const res = await requestJson(url, {
          method: "POST",
          headers,
          body: {
            model: cfg.modelId || cfg.modelName,
            messages: system
              ? [{ role: "system", content: system }, { role: "user", content: prompt }]
              : [{ role: "user", content: prompt }],
            temperature: cfg.temperature ?? 0.7,
            max_tokens: cfg.maxTokens ?? 2048,
            stream: false,
          },
          timeoutMs,
          signal,
        });
        if (res.status === 404 || res.status === 405) continue; // 换下一个 URL 形态
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${clip(res.text, 150)}`);
        const fr = res.json && res.json.choices && res.json.choices[0] && res.json.choices[0].finish_reason;
        if (fr === "length") {
          const u = res.json && res.json.usage || {};
          const reasoning = u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens;
          throw new Error(
            `模型输出 token 用尽（finish_reason=length）: max_tokens=${cfg.maxTokens ?? 2048}` +
            ` · completion_tokens=${u.completion_tokens ?? "?"}` +
            (reasoning != null ? ` · reasoning_tokens=${reasoning}` : "") +
            ` · 建议减小批次或增大 maxTokens: ${clip(res.text, 150)}`
          );
        }
        const content = extractContent(res.json);
        if (!content) throw new Error(`空响应: ${clip(res.text, 150)}`);
        if (tokens || onUsage) {
          if (tokens) recordUsage(tokens, stage || "未标注", res.json && res.json.usage, fr);
          if (onUsage) onUsage(res.json && res.json.usage, fr);
        }
        return content;
      } catch (e) {
        lastErr = e;
      }
    }
    if (attempt < retries && !(signal && signal.aborted)) await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
  }
  throw new Error(`LLM 调用失败 (${cfg.modelId || cfg.endpoint}): ${lastErr?.message || "unknown"}`);
}

/** 连通性测试：返回 {ok, detail} */
async function testModel(cfg) {
  try {
    const out = await chatCompletion({ ...cfg, maxTokens: 2048 }, "Reply with exactly: OK", { timeoutMs: 60000, retries: 0 });
    return { ok: /ok/i.test(out) || out.length > 0, detail: clip(out, 80) };
  } catch (e) {
    return { ok: false, detail: e.message };
  }
}

/** 健康检查 URL（llama-server 在根路径提供 /health；/v1 结尾的 endpoint 不重复补 /v1） */
function healthUrls(endpoint) {
  const base = normalizeEndpoint(endpoint).replace(/\/+$/, "");
  const urls = [`${base}/health`];
  if (!/\/v\d+$/.test(base)) urls.push(`${base}/v1/health`);
  return urls;
}

/**
 * 模型服务预检：先探 llama-server 的 /health（不消耗推理），非 llama 实现或无 /health 时
 * 降级为一次极小补全（max_tokens 8）。返回 {ok, detail}，不抛错。
 * 用途：跑队列前确认服务就绪——若服务已因显存被 ctx 池占满而濒死，预检会以明确报错拦住，
 * 而不是让正式请求成为压垮显存/驱动的那一根稻草。
 */
async function preflightModel(cfg, { timeoutMs = 30000, signal } = {}) {
  if (!cfg || !cfg.endpoint) return { ok: false, detail: "模型未配置接口地址 (endpoint)" };
  const headers = {};
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  let healthErr = null;
  for (const url of healthUrls(cfg.endpoint)) {
    try {
      const res = await requestJson(url, { method: "GET", headers, timeoutMs: Math.min(10000, timeoutMs), signal });
      if (res.ok && res.json && res.json.status === "ok") return { ok: true, detail: "health ok" };
      if (res.status === 503) return { ok: false, detail: "模型仍在加载（/health 返回 503），稍后重试" };
      /* 404/405：该实现无此路径，试下一形态后降级小补全 */
    } catch (e) {
      healthErr = e;
    }
  }
  try {
    const out = await chatCompletion({ ...cfg, maxTokens: 128 }, "Reply with exactly: OK", { timeoutMs, retries: 0, signal });
    return { ok: /ok/i.test(out) || out.length > 0, detail: `probe ok: ${clip(out, 40)}` };
  } catch (e) {
    return { ok: false, detail: `${e.message}${healthErr ? `（/health: ${healthErr.message}）` : ""}` };
  }
}

/** token 消耗统计器（每个文件一个，由 pipeline 创建并传入 chatCompletion） */
function newTokenStats() {
  return { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, missingUsage: 0, byStage: {} };
}

/** 累计一次调用的 usage（OpenAI 兼容 usage 字段；缺失时记 missingUsage；截断记 truncatedCalls） */
function recordUsage(stats, stage, usage, finishReason) {
  if (!stats) return;
  stats.calls++;
  const st = (stats.byStage[stage] = stats.byStage[stage] || { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, truncated: 0 });
  st.calls++;
  if (finishReason === "length") {
    stats.truncatedCalls = (stats.truncatedCalls || 0) + 1;
    st.truncated = (st.truncated || 0) + 1;
  }
  if (usage && Number.isFinite(usage.prompt_tokens)) {
    const p = Number(usage.prompt_tokens) || 0;
    const c = Number(usage.completion_tokens) || 0;
    const t = Number(usage.total_tokens) || p + c;
    stats.promptTokens += p;
    stats.completionTokens += c;
    stats.totalTokens += t;
    st.promptTokens += p;
    st.completionTokens += c;
    st.totalTokens += t;
  } else {
    stats.missingUsage++;
    st.missingUsage = (st.missingUsage || 0) + 1;
  }
}

/** 模型列表 URL 形态（与 chatUrls 同约定：endpoint 不以 /vN 结尾时补试 /v1；0.0.0.0 归一化） */
function modelsUrls(endpoint) {
  const base = normalizeEndpoint(endpoint).replace(/\/+$/, "");
  const urls = [`${base}/models`];
  if (!/\/v\d$/.test(base)) urls.push(`${base}/v1/models`);
  return urls;
}

/** 从各种响应形态（{data:[...]}/裸数组/{models:[...]}）提取去重后的模型 ID 列表；无法识别返回 null */
function parseModelList(payload) {
  const arr = Array.isArray(payload)
    ? payload
    : payload && Array.isArray(payload.data)
      ? payload.data
      : payload && Array.isArray(payload.models)
        ? payload.models
        : null;
  if (!arr) return null;
  const models = [];
  for (const m of arr) {
    const id = String(typeof m === "string" ? m : m && (m.id || m.model || m.name) || "").trim();
    if (id && !models.includes(id)) models.push(id);
  }
  return models;
}

/**
 * 扫描 endpoint 上的可用模型 ID（OpenAI 兼容 GET /models，本地 llama-server 亦支持）。
 * 返回 {ok, models:[id...], detail}；连接失败不抛错，ok=false 并给出原因。
 */
async function listModels(cfg) {
  const base = String((cfg && cfg.endpoint) || "").trim();
  if (!base) return { ok: false, models: [], detail: "未填写接口地址" };
  const headers = {};
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  let lastErr = null;
  for (const url of modelsUrls(base)) {
    try {
      const res = await requestJson(url, { method: "GET", headers, timeoutMs: 15000 });
      if (res.status === 404 || res.status === 405) {
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}: ${clip(res.text, 120)}`);
        continue;
      }
      const models = parseModelList(res.json);
      if (!models) {
        lastErr = new Error(`无法识别的响应: ${clip(res.text, 120)}`);
        continue;
      }
      return { ok: true, models, detail: models.length ? `扫描到 ${models.length} 个模型` : "列表为空" };
    } catch (e) {
      lastErr = e;
    }
  }
  return { ok: false, models: [], detail: `连接接口失败：${lastErr ? lastErr.message : "未知错误"}` };
}

module.exports = { chatCompletion, testModel, listModels, chatUrls, modelsUrls, parseModelList, normalizeEndpoint, newTokenStats, recordUsage, healthUrls, preflightModel };
