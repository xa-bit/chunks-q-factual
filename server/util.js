"use strict";

// 通用工具：无依赖 HTTP 请求、sleep、hash、截断等（沿用 md-clean / md-qa 约定）

/** 并行处理数组的辅助函数，限制并发数。借用自 easy-dataset lib/util/async.js（processInParallel）。 */
const processInParallel = async (items, processFunction, concurrencyLimit, onProgress) => {
  const results = [];
  const inProgress = new Set();
  const queue = [...items];
  let completedCount = 0;

  while (queue.length > 0 || inProgress.size > 0) {
    while (inProgress.size < concurrencyLimit && queue.length > 0) {
      const item = queue.shift();
      const promise = processFunction(item).then((result) => {
        inProgress.delete(promise);
        onProgress && onProgress(++completedCount, items.length);
        return result;
      });
      inProgress.add(promise);
      results.push(promise);
    }
    if (inProgress.size > 0) {
      await Promise.race(inProgress);
    }
  }
  return Promise.all(results);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const nowIso = () => new Date().toISOString();

const clip = (s, n = 200) => {
  const str = String(s ?? "");
  return str.length > n ? str.slice(0, n) + `…(${str.length} chars)` : str;
};

/** 带超时的原始 HTTP 请求（基于全局 fetch，Node >= 18；支持外部 signal 立即中止） */
async function fetchRaw(url, { method = "GET", headers = {}, body, timeoutMs = 120000, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort);
  }
  try {
    const res = await fetch(url, { method, headers, body, signal: controller.signal });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/** JSON 请求便捷封装。body 为对象时自动序列化。 */
async function requestJson(url, { method = "GET", headers = {}, body, timeoutMs = 120000, signal } = {}) {
  const finalHeaders = { ...headers };
  let payload = body;
  if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof Buffer) && !(body instanceof Uint8Array)) {
    payload = JSON.stringify(body);
    finalHeaders["content-type"] = "application/json";
  }
  const res = await fetchRaw(url, { method, headers: finalHeaders, body: payload, timeoutMs, signal });
  let json = null;
  try {
    json = JSON.parse(res.text);
  } catch {
    /* 非 JSON 响应，保持 null */
  }
  return { status: res.status, ok: res.ok, json, text: res.text };
}

/** 简易模板替换：{{key}} */
function fillTemplate(template, params) {
  let out = String(template || "");
  for (const [k, v] of Object.entries(params || {})) {
    out = out.split("{{" + k + "}}").join(String(v ?? ""));
  }
  return out;
}

// ---------------------------------------------------------------------------
// 紧凑块标题（浏览页 / -chunks.md / 思路树共用；web/app.js 有同规则的内联副本）
// ---------------------------------------------------------------------------

/** 标题里的行内公式降噪："$\mathbf { C O _ { 2 } }$ System" → "CO2 System" */
function tidyHeading(t) {
  return String(t || "")
    .replace(/\$([^$]*)\$/g, (_, m) =>
      m
        .replace(/\\(?:mathrm|mathbf|text|mathit|mathcal|bm|operatorname)\b\s*/g, "")
        .replace(/[{}^_]/g, "")
        .replace(/\\/g, "")
        .replace(/\s+/g, "")
    )
    .replace(/\s+/g, " ")
    .trim();
}

/** 块内容中的标题行（跳过代码围栏；上限 cap 个） */
function contentHeadings(content, cap = 12) {
  const heads = [];
  let fence = null;
  for (const line of String(content || "").split("\n")) {
    const t = line.trim();
    if (fence) {
      if (t.startsWith(fence)) fence = null;
      continue;
    }
    const fm = /^(```+|~~~+)/.exec(t);
    if (fm) {
      fence = fm[1].slice(0, 3);
      continue;
    }
    const m = /^#{1,6}\s+(.+)$/.exec(t);
    if (m && heads.length < cap) heads.push(m[1].trim().replace(/\s+/g, " "));
  }
  return heads;
}

/**
 * 紧凑章节列表：块内标题行 "6.1 Redfield Organic Matter、6.2 …"；
 * 无标题的续块回退 summary 最后一段叶子；无内容返回 "(untitled)"。
 */
function compactSections(c, { maxItems = 6, maxText = 60 } = {}) {
  const heads = contentHeadings(c && c.content).map(tidyHeading).map((h) => (h.length > maxText ? h.slice(0, maxText - 1) + "…" : h));
  if (!heads.length) {
    const leaf = String((c && c.summary) || "").split(", ").pop().split(" > ").pop().trim();
    if (leaf) heads.push(leaf);
  }
  if (!heads.length) return "(untitled)";
  const shown = heads.slice(0, maxItems).join(", ");
  return heads.length > maxItems ? `${shown} +${heads.length - maxItems} more headings` : shown;
}

/** 块标题行（紧凑）：Chunk N - sections - premises: ...（产物统一纯英文） */
function chunkHeadingLine(c) {
  const premisePart = ((c && c.premiseRefs) || []).length ? ` - premises: ${c.premiseRefs.map((r) => r.name).join(", ")}` : "";
  const skipMark = c && c.skipGen ? " · ⏭ skip question generation" : "";
  return `Chunk ${c.index} - ${compactSections(c)}${premisePart}${skipMark}`;
}

module.exports = { processInParallel, sleep, nowIso, clip, fetchRaw, requestJson, fillTemplate, tidyHeading, contentHeadings, compactSections, chunkHeadingLine };
