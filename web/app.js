"use strict";

/**
 * chunks-q 前端交互：任务（文件夹扫盘 / 文件模式，输入为 -chunks.jsonl）→ 串行处理 → 日志；设置自动保存。
 */

const $ = (id) => document.getElementById(id);

let entries = [];
let running = false;
let stopRequested = false;
let defaults = {};

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

async function api(pathname, body, method) {
  const opt = { method: method || (body === undefined ? "GET" : "POST") };
  if (body !== undefined && opt.method === "POST") {
    opt.headers = { "Content-Type": "application/json" };
    opt.body = JSON.stringify(body);
  }
  const res = await fetch(pathname, opt);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function addLog(kind, title, detail) {
  const list = $("process-log");
  const li = document.createElement("li");
  const status = document.createElement("span");
  status.className = "status " + (kind || "");
  status.textContent = kind === "ok" ? "✔ 成功" : kind === "fail" ? "✗ 失败" : kind === "pending" ? "○ 处理中" : "·";
  const main = document.createElement("div");
  main.className = "dl-main";
  const t = document.createElement("div");
  t.className = "dl-title";
  t.textContent = title;
  main.appendChild(t);
  if (detail) {
    const d = document.createElement("div");
    d.className = "dl-detail";
    d.textContent = detail;
    main.appendChild(d);
  }
  li.appendChild(status);
  li.appendChild(main);
  list.appendChild(li);
  list.scrollTop = list.scrollHeight;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 设置读写
// ---------------------------------------------------------------------------

const MODEL_KEYS = ["primary", "judge"];
const MODEL_LABELS = { primary: "问题生成（primary）", judge: "Q 检查 / 抽样对比（judge）" };
let defaultGaPairs = [];
let providers = [];

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function renderModels(models) {
  const box = $("models-box");
  box.innerHTML = "";
  for (const key of MODEL_KEYS) {
    const m = models[key] || {};
    const providerOptions = providers
      .map((p) => `<option value="${esc(p.id)}" ${p.id === (m.provider || "custom") ? "selected" : ""}>${esc(p.label)}</option>`)
      .join("");
    const div = document.createElement("div");
    div.className = "model-block";
    div.innerHTML = `
      <div class="model-head">${MODEL_LABELS[key]}</div>
      <div class="settings-grid">
        <label class="field"><span>供应商（选择后自动填接口地址）</span>
          <select data-k="${key}" data-f="provider" class="browser-select model-provider">${providerOptions}</select>
        </label>
        <label class="field"><span>接口地址（改完自动扫描模型 ID）</span>
          <div class="field-row">
            <input type="text" data-k="${key}" data-f="endpoint" value="${esc(m.endpoint || "")}" style="width: 280px" />
            <button class="secondary mini" data-scan="${key}" type="button">重新扫描</button>
          </div>
        </label>
        <label class="field"><span>API Key（本地可空；填完自动重扫）</span><input type="text" data-k="${key}" data-f="apiKey" value="${esc(m.apiKey || "")}" style="width: 220px" /></label>
        <label class="field"><span>模型 ID（下拉选自扫描结果，或手填）</span>
          <select data-modelsel="${key}" class="model-select hidden" style="width: 340px"></select>
          <input type="text" data-k="${key}" data-f="modelId" value="${esc(m.modelId || "")}" style="width: 340px" />
        </label>
        <label class="field"><span>显示名</span><input type="text" data-k="${key}" data-f="modelName" value="${esc(m.modelName || "")}" style="width: 180px" /></label>
        <label class="field"><span>温度（生成 0.7 增多样性；检查 0.3 求稳定）</span><input type="text" data-k="${key}" data-f="temperature" value="${m.temperature ?? 0.7}" style="width: 70px" /></label>
        <label class="field"><span>max tokens</span><input type="text" data-k="${key}" data-f="maxTokens" value="${m.maxTokens ?? 2048}" style="width: 90px" /></label>
        <div class="field"><span>&nbsp;</span><button class="secondary" data-test="${key}">测试</button></div>
      </div>
      <div class="model-test-out summary" data-out="${key}"></div>
      <div class="model-scan-out summary" data-scanout="${key}"></div>
    `;
    box.appendChild(div);
  }
  box.querySelectorAll("[data-test]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const key = btn.dataset.test;
      const out = box.querySelector(`[data-out="${key}"]`);
      out.textContent = "测试中…";
      try {
        const r = await api("/api/test-model", { model: collectModels()[key] });
        out.textContent = (r.ok ? "✔ 可用: " : "✗ 失败: ") + r.detail;
      } catch (e) {
        out.textContent = "✗ " + e.message;
      }
    });
  });

  // 模型扫描：输入接口地址后 GET /models 列出模型 ID 供下拉选择（地址/供应商/API Key 变更自动扫 + 手动重扫）
  for (const key of MODEL_KEYS) {
    const block = box.querySelector(`[data-scan="${key}"]`).closest(".model-block");
    const providerEl = block.querySelector('[data-f="provider"]');
    const endpointEl = block.querySelector('[data-f="endpoint"]');
    const apiKeyEl = block.querySelector('[data-f="apiKey"]');
    const modelIdEl = block.querySelector('[data-f="modelId"]');
    const sel = block.querySelector(`[data-modelsel="${key}"]`);
    const scanOut = block.querySelector(`[data-scanout="${key}"]`);
    const scanBtn = block.querySelector(`[data-scan="${key}"]`);
    let scanTimer = null;

    const scanModels = async () => {
      const endpoint = endpointEl.value.trim();
      if (!endpoint) {
        scanOut.textContent = "✗ 请先填写接口地址";
        return;
      }
      scanBtn.disabled = true;
      scanOut.textContent = `扫描模型中… ${endpoint}`;
      try {
        const r = await api("/api/list-models", { model: { endpoint, apiKey: apiKeyEl.value.trim() } });
        if (r.ok && r.models.length) {
          sel.innerHTML = "";
          for (const id of r.models) {
            sel.appendChild(new Option(id.length > 90 ? id.slice(0, 87) + "…" : id, id));
          }
          const current = modelIdEl.value.trim();
          if (current && !r.models.includes(current)) sel.appendChild(new Option(current + "（自定义）", current));
          sel.classList.remove("hidden");
          sel.value = current || r.models[0];
          modelIdEl.value = sel.value;
          scanOut.textContent = `✔ ${r.detail}：在下拉选择，模型 ID 自动同步`;
          scheduleSave();
        } else {
          sel.classList.add("hidden");
          scanOut.textContent = `✗ ${r.ok ? r.detail : "扫描失败：" + r.detail}`;
        }
      } catch (e) {
        scanOut.textContent = "✗ 扫描失败：" + e.message;
      } finally {
        scanBtn.disabled = false;
      }
    };

    const scanDebounced = () => {
      clearTimeout(scanTimer);
      scanTimer = setTimeout(scanModels, 500);
    };

    scanBtn.addEventListener("click", () => scanModels());
    endpointEl.addEventListener("change", scanDebounced); // 输入接口地址后自动扫描
    apiKeyEl.addEventListener("change", scanDebounced); // 填完 key 自动重扫（供应商列表需要 key）
    providerEl.addEventListener("change", () => {
      const p = providers.find((x) => x.id === providerEl.value);
      if (p && p.endpoint && endpointEl.value.trim() !== p.endpoint) {
        endpointEl.value = p.endpoint; // 选中供应商自动填接口地址
        scanDebounced();
      }
      scheduleSave();
    });
    sel.addEventListener("change", () => {
      modelIdEl.value = sel.value;
      scheduleSave();
    });
    modelIdEl.addEventListener("change", () => {
      if (sel.classList.contains("hidden")) return;
      const v = modelIdEl.value.trim();
      if (![...sel.options].some((o) => o.value === v)) sel.appendChild(new Option(v + "（自定义）", v));
      sel.value = v;
    });
    block.querySelectorAll("[data-k]").forEach((el) => el.addEventListener("change", scheduleSave));
  }
}

function collectModels() {
  const models = {};
  document.querySelectorAll("#models-box [data-k]").forEach((el) => {
    const k = el.dataset.k;
    models[k] = models[k] || {};
    const f = el.dataset.f;
    let v = el.value;
    if (f === "temperature" || f === "maxTokens") v = Number(v) || 0;
    models[k][f] = v;
  });
  return models;
}

// ---------------------------------------------------------------------------
// GA pair（提问角度）编辑：覆盖指令/停用参与本工具的块级 GA 分配，也用于 AI 对比提示词
// ---------------------------------------------------------------------------

function renderGaPairs(pairs) {
  const box = $("ga-box");
  box.innerHTML = "";
  const list = (pairs || []).filter(Boolean);
  if (!list.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "尚未配置任何角度：AI 提示词将只列出内置 GA 定义。";
    box.appendChild(p);
    return;
  }
  list.forEach((pair, i) => {
    const MATH_GA = ["formula", "derive", "limit", "assumption", "definition"];
    const gaMode = pair.mode || (MATH_GA.includes(pair.name) ? "trigger" : "always");
    const div = document.createElement("div");
    div.className = "ga-row";
    div.innerHTML = `
      <label class="checkbox-field"><input type="checkbox" data-ga="enabled" ${pair.enabled !== false ? "checked" : ""} /> 启用</label>
      <label class="field"><span>角度名称（GA）</span><input type="text" data-ga="name" value="${pair.name || ""}" style="width: 180px" /></label>
      <label class="field"><span>分配方式</span>
        <select data-ga="mode" class="browser-select" style="width: 170px">
          <option value="always" ${gaMode === "always" ? "selected" : ""}>每块必生成</option>
          <option value="trigger" ${gaMode === "trigger" ? "selected" : ""}>扫描命中才生成</option>
        </select>
      </label>
      <label class="field ga-prompt-field"><span>角度指令（AI 提示词展示用）</span><textarea data-ga="prompt" rows="2">${pair.prompt || ""}</textarea></label>
      <button class="secondary" data-ga-del="${i}">删除</button>
    `;
    box.appendChild(div);
  });
  box.querySelectorAll("[data-ga-del]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const next = collectGaPairs();
      next.splice(Number(btn.dataset.gaDel), 1);
      renderGaPairs(next);
      scheduleSave();
    })
  );
  box.querySelectorAll("input, textarea").forEach((el) => el.addEventListener("change", scheduleSave));
}

function collectGaPairs() {
  return [...document.querySelectorAll("#ga-box .ga-row")].map((row) => ({
    name: row.querySelector('[data-ga="name"]').value.trim(),
    prompt: row.querySelector('[data-ga="prompt"]').value.trim(),
    enabled: row.querySelector('[data-ga="enabled"]').checked,
    mode: row.querySelector('[data-ga="mode"]').value,
  }));
}

function fileRows() {
  return [...document.querySelectorAll("#files-list .files-row input")]
    .map((i) => i.value.trim())
    .filter(Boolean);
}

function addFileRow(value = "") {
  const list = $("files-list");
  const row = document.createElement("div");
  row.className = "files-row";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "/mnt/d/try/xxx/xxx-chunks/xxx-chunks.jsonl";
  input.style.flex = "1";
  input.value = value;
  input.addEventListener("change", () => {
    scheduleSave();
    clearTimeout(filesRescanTimer);
    filesRescanTimer = setTimeout(() => {
      if (document.querySelector('input[name="mode"]:checked').value === "files") doScan(true).catch(() => {});
    }, 700);
  });
  const btn = document.createElement("button");
  btn.className = "secondary mini";
  btn.type = "button";
  btn.textContent = "删除";
  btn.addEventListener("click", () => {
    row.remove();
    if (!document.querySelector("#files-list .files-row")) addFileRow();
    scheduleSave();
  });
  row.append(input, btn);
  list.appendChild(row);
}

function renderFileRows(paths) {
  const list = $("files-list");
  list.innerHTML = "";
  for (const v of paths && paths.length ? paths : [""]) addFileRow(v);
}

function currentSettings() {
  return {
    language: $("set-language").value,
    root: $("scan-root").value.trim(),
    outputDir: $("output-dir").value.trim(),
    filesInput: fileRows().join("\n"),
    intervalSec: Number($("set-interval").value) || 0,
    force: $("force").checked,
    taskConfig: {
      questionGenerationLength: Number($("set-qgl").value) || 2000,
      derivationContext: {
        appendToChunk: $("set-deriv-append").checked,
      },
    },
    models: collectModels(),
    pipeline: {
      questionGen: { enabled: $("st-qgen").checked, modelKey: "primary", merged: $("st-mergedgen").checked },
      questionCheck: {
        enabled: $("st-qcheck").checked,
        modelKey: "judge",
        threshold: Number($("st-qcheck-th").value) || 4,
        batchSize: Number($("st-qcheck-bs").value) || 8,
      },
      formatCheck: {
        enabled: $("st-fmtllm").checked,
        modelKey: "judge",
        batchSize: Number($("st-fmtllm-bs").value) || 16,
      },
      qOverlap: {
        enabled: $("st-qoverlap").checked,
        modelKey: "primary",
        threshold: Number($("st-qoverlap-th").value) || 70,
        global: $("st-qoverlap-global").checked,
        globalBatchSize: Number($("st-qoverlap-gbs").value) || 30,
      },
      sampleCheck: {
        enabled: $("st-samplecheck").checked,
        modelKey: "judge",
        sampleChunks: Number($("st-samplecheck-n").value) || 5,
      },
      multiTurn: { enabled: $("st-multiturn").checked, nonMath: true, series: $("st-mt-series").checked, maxRounds: Number($("st-mt-rounds").value) || 1 },
    },
    gaPairs: collectGaPairs(),
    prompts: { en: $("prompt-en").value },
  };
}

function applySettings(s) {
  if (!s) return;
  $("set-language").value = s.language || "en";
  $("scan-root").value = s.root || "";
  $("output-dir").value = s.outputDir || "";
  renderFileRows((s.filesInput || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean));
  $("set-interval").value = s.intervalSec ?? 3;
  $("force").checked = !!s.force;
  $("set-qgl").value = s.taskConfig?.questionGenerationLength ?? 2000;
  $("set-deriv-append").checked = s.taskConfig?.derivationContext?.appendToChunk !== false;
  $("st-multiturn").checked = s.pipeline?.multiTurn?.enabled !== false;
  $("st-mt-series").checked = s.pipeline?.multiTurn?.series !== false;
  $("st-mt-rounds").value = s.pipeline?.multiTurn?.maxRounds ?? 1;
  $("st-qgen").checked = s.pipeline?.questionGen?.enabled !== false;
  $("st-mergedgen").checked = s.pipeline?.questionGen?.merged !== false;
  $("st-qcheck").checked = s.pipeline?.questionCheck?.enabled !== false;
  $("st-qcheck-th").value = s.pipeline?.questionCheck?.threshold ?? 4;
  $("st-qcheck-bs").value = s.pipeline?.questionCheck?.batchSize ?? 8;
  $("st-fmtllm").checked = s.pipeline?.formatCheck?.enabled !== false;
  $("st-fmtllm-bs").value = s.pipeline?.formatCheck?.batchSize ?? 16;
  $("st-qoverlap").checked = s.pipeline?.qOverlap?.enabled !== false;
  $("st-qoverlap-th").value = s.pipeline?.qOverlap?.threshold ?? 70;
  $("st-qoverlap-global").checked = s.pipeline?.qOverlap?.global !== false;
  $("st-qoverlap-gbs").value = s.pipeline?.qOverlap?.globalBatchSize ?? 30;
  $("st-samplecheck").checked = s.pipeline?.sampleCheck?.enabled !== false;
  $("st-samplecheck-n").value = s.pipeline?.sampleCheck?.sampleChunks ?? 5;
  renderModels(s.models || {});
  renderGaPairs(s.gaPairs || []);
  if (s.prompts?.en) $("prompt-en").value = s.prompts.en;
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => api("/api/settings", { settings: currentSettings() }).catch(() => {}), 600);
}

// ---------------------------------------------------------------------------
// 任务
// ---------------------------------------------------------------------------

document.querySelectorAll('input[name="mode"]').forEach((el) =>
  el.addEventListener("change", () => {
    $("folder-box").classList.toggle("hidden", el.value !== "folder" || !el.checked);
    $("files-box").classList.toggle("hidden", el.value !== "files" || !el.checked);
  })
);

const STATUS_TEXT = { done: ["✔ 已生成", "ok"], ready: ["○ 待处理", "pending"], missing: ["✗ 缺 md-chunks 分块", "fail"], error: ["✗ 不能作为输入", "fail"] };

function renderList() {
  const list = $("task-list");
  list.innerHTML = "";
  for (const e of entries) {
    const [text, cls] = STATUS_TEXT[e.status] || ["·", ""];
    const li = document.createElement("li");
    const st = document.createElement("span");
    st.className = "status " + cls;
    st.textContent = text;
    const main = document.createElement("div");
    main.className = "dl-main";
    const t = document.createElement("div");
    t.className = "dl-title";
    t.textContent = e.stem;
    const d = document.createElement("div");
    d.className = "dl-detail";
    d.textContent = e.relDir + (e.status === "ready" && e.inputPath ? "　" + e.inputPath : "") + (e.skipReason ? "　" + e.skipReason : "");
    main.appendChild(t);
    main.appendChild(d);
    const browseBtn = document.createElement("button");
    browseBtn.className = "secondary mini";
    browseBtn.textContent = "浏览";
    browseBtn.disabled = !e.inputPath;
    browseBtn.title = e.inputPath ? "浏览该文献的分块与问题" : "缺少分块文件路径，无法浏览";
    browseBtn.addEventListener("click", () =>
      openBrowse({ inputPath: e.inputPath, outDir: e.outDir }).catch((err) => alert("浏览失败: " + err.message))
    );
    li.appendChild(st);
    li.appendChild(main);
    li.appendChild(browseBtn);
    list.appendChild(li);
  }
}

/** 开始处理按钮可用条件：有待处理条目，或（勾选覆盖且有已处理条目） */
function updateProcessBtn() {
  const hasReady = entries.some((e) => e.status === "ready");
  const canForce = $("force").checked && entries.length > 0;
  $("process-btn").disabled = !(hasReady || canForce);
  $("quota-preview-btn").disabled = entries.length === 0;
}

async function doScan(silent) {
  const mode = document.querySelector('input[name="mode"]:checked').value;
  if (mode === "files") {
    const files = fileRows();
    const out = $("output-dir").value.trim();
    if (!files.length || !out) {
      if (!silent) return alert("请填写 -chunks.jsonl 路径与输出目录");
      return;
    }
    const r = await api("/api/scan", { mode: "files", files, outputDir: out });
    entries = r.entries;
    $("files-summary").textContent = `共 ${r.total}：待处理 ${r.ready}，已生成 ${r.done}，缺失 ${r.missing}${r.error ? `，无效输入 ${r.error}` : ""}`;
  } else {
    const root = $("scan-root").value.trim();
    if (!root) {
      if (!silent) return alert("请填写文献库根目录");
      return;
    }
    const r = await api("/api/scan", { mode: "folder", root });
    entries = r.entries;
    $("scan-summary").textContent = `共 ${r.total}：待处理 ${r.ready}，已生成 ${r.done}，缺失（缺 md-chunks 分块）${r.missing}${r.error ? `，无效输入 ${r.error}` : ""}`;
    $("open-dir-btn").disabled = false;
  }
  updateProcessBtn();
  renderList();
}

$("files-add-btn").addEventListener("click", () => addFileRow());

$("scan-btn").addEventListener("click", () => doScan().catch((e) => alert("扫描失败: " + e.message)));
$("scan-files-btn").addEventListener("click", () => doScan().catch((e) => alert("失败: " + e.message)));
$("scan-root").addEventListener("keydown", (e) => e.key === "Enter" && doScan().catch(() => {}));
$("open-dir-btn").addEventListener("click", () => api("/api/open-dir", { dir: $("scan-root").value.trim() }).catch(() => {}));

// 文件模式：路径/输出目录变更后自动重新生成任务清单（静默），勾选"覆盖"后已处理条目也可点开始处理
let filesRescanTimer = null;
for (const id of ["output-dir", "force"]) {
  $(id).addEventListener("change", () => {
    updateProcessBtn();
    if (id === "force") return;
    clearTimeout(filesRescanTimer);
    filesRescanTimer = setTimeout(() => {
      if (document.querySelector('input[name="mode"]:checked').value === "files") doScan(true).catch(() => {});
    }, 700);
  });
}
// 逐行路径输入：任一行变化也触发防抖重扫（在行创建时逐个绑定）
$("stop-btn").addEventListener("click", async () => {
  stopRequested = true;
  await api("/api/stop", {}).catch(() => {});
  $("process-summary").textContent = "正在立即停止（中断当前请求并清理未完成产物）…";
});

$("process-btn").addEventListener("click", async () => {
  if (running) return;
  const items = entries.filter((e) => e.status !== "error" && (e.status === "ready" || $("force").checked));
  if (!items.length) return alert("没有待处理条目");
  running = true;
  stopRequested = false;
  $("process-btn").disabled = true;
  $("stop-btn").classList.remove("hidden");
  const settings = currentSettings();
  const interval = Math.max(0, settings.intervalSec || 0);
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < items.length; i++) {
    if (stopRequested) break;
    const e = items[i];
    $("process-summary").textContent = `处理中 ${i + 1}/${items.length}：${e.stem}`;
    addLog("pending", `(${i + 1}/${items.length}) ${e.stem}`, "");
    try {
      const r = await api("/api/process", {
        inputPath: e.inputPath,
        outDir: e.outDir,
        force: settings.force,
      });
      if (r.skipped) {
        addLog("", e.stem, r.reason);
      } else {
        ok++;
        addLog("ok", e.stem, (r.logs || []).join(" | "));
      }
    } catch (err) {
      fail++;
      addLog("fail", e.stem, err.message);
    }
    if (interval && i < items.length - 1 && !stopRequested) await sleep(interval * 1000);
  }
  $("process-summary").textContent = `完成：成功 ${ok}，失败 ${fail}${stopRequested ? "（已停止）" : ""}`;
  addLog("", "队列结束", `成功 ${ok}，失败 ${fail}`);
  running = false;
  updateProcessBtn();
  $("stop-btn").classList.add("hidden");
  doScan(true).catch(() => {});
});

$("clear-log-btn").addEventListener("click", () => ($("process-log").innerHTML = ""));

// 问题数量预览：按当前「每 N 字符 1 问」设置，直接扫描各任务的输入文件，预览每块将生成的问题数
$("quota-preview-btn").addEventListener("click", async () => {
  const targets = entries.filter((e) => e.inputPath);
  if (!targets.length) return alert("请先扫描文献库/生成任务清单");
  const btn = $("quota-preview-btn");
  btn.disabled = true;
  const box = $("quota-preview");
  box.classList.remove("hidden");
  box.innerHTML = "<p class=\"hint\">扫描中…</p>";
  let totalFiles = 0, totalQ = 0, html = "";
  for (const e of targets) {
    try {
      const r = await api("/api/quota-preview", { inputPath: e.inputPath });
      totalFiles++;
      totalQ += r.totalQuestions;
      const rows = r.chunks
        .map((c) => `<tr><td>${c.index}</td><td>${c.summary}</td><td>${c.charLen}</td><td>${c.skipGen ? "跳过" : c.quota}</td></tr>`)
        .join("");
      html += `<div class="quota-file"><b>${r.stem}</b>：${r.chunkCount} 块（生成 ${r.generatingChunks} 块）→ 共 <b>${r.totalQuestions}</b> 问（N=${r.n}，四舍五入、每块至少 1 问）`
        + `<details><summary>各块明细</summary><table class="stats-table"><thead><tr><th>块</th><th>章节</th><th>字符数</th><th>问题数</th></tr></thead><tbody>${rows}</tbody></table></details></div>`;
    } catch (err) {
      html += `<div class="quota-file"><b>${e.stem || "未命名"}</b>：✗ ${err.message}</div>`;
    }
  }
  box.innerHTML = `<p class="hint">共 ${totalFiles} 个文件，单角度口径预计生成 <b>${totalQ}</b> 问</p>` + html;
  btn.disabled = entries.length === 0;
});
$("prompt-reset-btn").addEventListener("click", () => {
  if (defaults.promptEn) {
    $("prompt-en").value = defaults.promptEn;
    scheduleSave();
  }
});

// ---------------------------------------------------------------------------
// 浏览（分块 + 问题 + 检查结果统计）
// ---------------------------------------------------------------------------

// LaTeX 公式渲染（KaTeX 本地内置）：把 $$..$$ / \[..\] / $..$ / \(..\) 数学分段
// 交给 KaTeX，其余保持原文文本节点；行内 $..$ 需含公式特征符（\ ^ _ { } =）才视为数学，
// 避免把正文里的美元金额等误当公式。未加载 KaTeX 或开关关闭时回退原文。
const MATH_SEG_RE = /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\$[^$\n]+?\$|\\\([^)\n]*\\\))/g;

function mathRenderOn() {
  return typeof window.katex !== "undefined" && $("browse-render-math") && $("browse-render-math").checked;
}

function looksLikeInlineMath(inner) {
  return /[\\^_{}=]/.test(inner);
}

function appendRenderedText(parent, text) {
  if (!text) return;
  text = String(text).replace(/<\/?span\b[^>]*>/g, ""); // 剥离 md-clean 的引用 span 标记，保留内容
  if (!mathRenderOn()) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  let last = 0;
  let m;
  MATH_SEG_RE.lastIndex = 0;
  while ((m = MATH_SEG_RE.exec(text)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const seg = m[0];
    let tex = seg;
    let display = false;
    if (seg.startsWith("$$")) { tex = seg.slice(2, -2); display = true; }
    else if (seg.startsWith("\\[")) { tex = seg.slice(2, -2); display = true; }
    else if (seg.startsWith("\\(")) { tex = seg.slice(2, -2); }
    else {
      tex = seg.slice(1, -1);
      if (!looksLikeInlineMath(tex)) {
        parent.appendChild(document.createTextNode(seg));
        last = m.index + seg.length;
        continue;
      }
    }
    const span = document.createElement(display ? "div" : "span");
    span.className = display ? "math-block" : "math-inline";
    try {
      window.katex.render(tex.trim(), span, { throwOnError: true, displayMode: display, strict: false });
    } catch (e) {
      span.textContent = seg; // 渲染失败回退原文
    }
    parent.appendChild(span);
    last = m.index + seg.length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function mathPre(className, text) {
  const el = document.createElement("pre");
  el.className = className;
  appendRenderedText(el, text);
  return el;
}

let browseData = null;

const fmtNum = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US"));
/** tokens 展示：总量 + prompt/completion 拆分（缺 usage 的旧产物显示 —） */
const fmtTok = (t) => (t && Number.isFinite(t.totalTokens) ? `${fmtNum(t.totalTokens)} tok（p ${fmtNum(t.promptTokens)} + c ${fmtNum(t.completionTokens)}${t.calls ? `，${t.calls} 次调用` : ""}）` : null);

async function openBrowse({ inputPath, outDir }) {
  if (!inputPath) throw new Error("缺少 -chunks.jsonl 路径");
  $("browse-md").value = inputPath;

  $("browse-summary").textContent = "加载中…";
  const data = await api("/api/browse", { inputPath, outDir });
  browseData = data;
  $("browse-layout").classList.remove("hidden");
  $("browse-open-btn").classList.remove("hidden");
  const kept = data.keptQuestions ?? data.totalQuestions;
  const profile = data.profile || {};
  const partsNote = data.parts && data.parts.rowCount ? ` · 运行中缓存 ${data.parts.chunkCount} 块/${data.parts.rowCount} 问` : "";
  const tokNote = data.tokens
    ? ` · tokens 共 ${fmtTok(data.tokens)}${data.tokens.missingUsage ? `（${data.tokens.missingUsage} 次调用未返回 usage 未计入）` : ""}`
    : "";
  $("browse-summary").textContent = `${data.stem}：共 ${data.chunks.length} 块 · 保留 ${kept}/${data.totalQuestions} 问${tokNote}${
    data.gaPairs.length ? " · GA: " + data.gaPairs.join(", ") : ""
  }${profile.docType ? ` · 类型 ${profile.docType}（${profile.flow === "factual" ? "陈述性流程" : "科研流程"}）` : ""}（问题来源：${data.questionsFrom === "all" ? "全部问题（含剔除）" : "仅保留问题"}）· 离线文件：${data.reviewPath}${partsNote}`;
  renderGaStats(data.stats);
  renderChunkList();
}

/** GA pair 检查结果面板：各角度生成/保留/剔除/重合/抽样均分 + 抽样明细 */
function renderGaStats(stats) {
  const box = $("ga-stats");
  box.innerHTML = "";
  box.classList.toggle("hidden", !stats);
  if (!stats) return;
  const title = document.createElement("h4");
  title.className = "ga-stats-title";
  title.textContent = "检查统计";
  box.appendChild(title);

  const head = document.createElement("p");
  head.className = "hint";
  head.textContent = `生成 ${stats.generated} 问 → 保留 ${stats.kept}（剔除 ${stats.excluded ?? 0}${stats.excludedByFormat ? `：格式(规则) ${stats.excludedByFormat}` : ""}${stats.excludedByFormatLlm ? `，格式(LLM) ${stats.excludedByFormatLlm}` : ""}${stats.excludedByOverlap ? `，重合度 ${stats.excludedByOverlap}` : ""}${stats.excludedByOverlapGlobal ? `，跨块重合 ${stats.excludedByOverlapGlobal}` : ""}${stats.excludedByQCheck ? `，Q 检查 ${stats.excludedByQCheck}` : ""}${stats.excludedByOrphan ? `，孤儿追问 ${stats.excludedByOrphan}` : ""}）`;
  box.appendChild(head);

  const gaNames = Object.keys(stats.byGa || {});
  if (gaNames.length) {
    const table = document.createElement("table");
    table.className = "stats-table";
    table.innerHTML = `
      <thead><tr><th>GA pair</th><th>生成</th><th>保留</th><th>剔除</th><th>重合标记</th><th>抽样均分</th></tr></thead>
      <tbody>
        ${gaNames
          .map(
            (n) =>
              `<tr><td>${esc(n)}</td><td>${stats.byGa[n].generated}</td><td>${stats.byGa[n].kept}</td><td>${stats.byGa[n].excluded}</td><td>${stats.byGa[n].overlapFlagged}</td><td>${stats.byGa[n].sampleAvg ?? "-"}</td></tr>`
          )
          .join("")}
      </tbody>`;
    box.appendChild(table);
  }

  const sc = stats.sampleCheck;
  if (sc && sc.perChunk && sc.perChunk.length) {
    const scHead = document.createElement("p");
    scHead.className = "hint";
    scHead.textContent = `抽样对比（${sc.model}）：抽 ${sc.sampledChunks}/${sc.totalChunks} 块，${sc.questionsScored} 问已评分，均分 ${sc.meanScore}/5，参考覆盖率 ${sc.coverageRate}%`;
    box.appendChild(scHead);
    const t = document.createElement("table");
    t.className = "stats-table";
    t.innerHTML = `
      <thead><tr><th>块</th><th>本地问数</th><th>参考问数</th><th>均分</th><th>覆盖率</th></tr></thead>
      <tbody>
        ${sc.perChunk
          .map(
            (c) =>
              `<tr><td>Chunk ${c.chunkIndex}</td><td>${c.localCount}</td><td>${c.referenceCount ?? "-"}</td><td>${c.error ? "✗ " + esc(c.error) : (c.meanScore ?? "-")}</td><td>${c.coverageRate === null || c.coverageRate === undefined ? "-" : c.coverageRate + "%"}</td></tr>`
          )
          .join("")}
      </tbody>`;
    box.appendChild(t);
  } else {
    const none = document.createElement("p");
    none.className = "hint";
    none.textContent = "尚无抽样对比结果（未启用 sampleCheck，或尚未跑处理流水线）。";
    box.appendChild(none);
  }
}

/** 紧凑标题：Chunk N - sections · GA: … - premises: …（与 server/util.js chunkHeadingLine 同规则） */
function chunkTitle(c) {
  const heads = [];
  let fence = null;
  for (const line of String(c.content || "").split("\n")) {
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
    if (m && heads.length < 12) {
      // 标题里的行内公式降噪（与 server/util.js tidyHeading 同规则）：$\mathbf { C O _ { 2 } }$ → CO2
      const h = m[1]
        .trim()
        .replace(/\$([^$]*)\$/g, (_, x) =>
          x.replace(/\\(?:mathrm|mathbf|text|mathit|mathcal|bm|operatorname)\b\s*/g, "").replace(/[{}^_]/g, "").replace(/\\/g, "").replace(/\s+/g, "")
        )
        .replace(/\s+/g, " ")
        .trim();
      heads.push(h.length > 60 ? h.slice(0, 59) + "…" : h);
    }
  }
  let sections;
  if (heads.length) {
    sections = heads.slice(0, 6).join(", ") + (heads.length > 6 ? " +" + (heads.length - 6) + " more headings" : "");
  } else {
    sections = String(c.summary || "").split(", ").pop().split(" > ").pop().trim() || "(untitled)";
  }
  const gas = Array.isArray(c.gas) && c.gas.length ? " · GA: " + c.gas.join("+") : "";
  const premisePart = (c.premiseRefs || []).length ? " - premises: " + c.premiseRefs.map((r) => r.name).join(", ") : "";
  return "Chunk " + c.index + " - " + sections + gas + premisePart + (c.skipGen ? " · ⏭ skip question generation" : "");
}

function renderChunkList() {
  const list = $("chunk-list");
  list.innerHTML = "";
  const ROLE_BADGE = { overview: "聚合概览", results: "结果整体", intro: "引言", methods: "方法", backmatter: "附属·不生成", captions: "题注·不生成" };
  for (const c of browseData.chunks) {
    const kept = c.questions.filter((q) => !q.excluded).length;
    const li = document.createElement("li");
    li.dataset.index = c.index;
    const head = document.createElement("div");
    head.className = "chunk-item-title";
    head.textContent = chunkTitle(c);
    const meta = document.createElement("div");
    meta.className = "chunk-item-meta";
    const badges = [];
    if (c.role && c.role !== "other" && ROLE_BADGE[c.role]) badges.push(ROLE_BADGE[c.role]);
    if (Array.isArray(c.gas) && c.gas.length) badges.push("GA: " + c.gas.join("+"));
    if (c.premise) badges.push(`前提 ${(c.premiseRefs || []).length} 条`);
    const partN = c.questions.filter((q) => q.fromParts).length;
    const tokStr = fmtTok(c.tokens);
    meta.textContent = `${c.charLen} 字符 · 保留 ${kept}/${c.questions.length} 问${partN ? `（含运行中 ${partN}）` : ""}${tokStr ? ` · ${tokStr}` : ""}${badges.length ? " · " + badges.join(" · ") : ""}`;
    li.appendChild(head);
    li.appendChild(meta);
    if (c.skipGen) li.classList.add("skip-gen");
    li.addEventListener("click", () => showChunk(c.index));
    list.appendChild(li);
  }
  if (browseData.chunks.length) showChunk(browseData.chunks[0].index);
}

function showChunk(index) {
  const c = browseData.chunks.find((x) => x.index === index);
  if (!c) return;
  currentChunkIdx = index;
  document.querySelectorAll("#chunk-list li").forEach((el) => el.classList.toggle("active", Number(el.dataset.index) === index));
  const detail = $("chunk-detail");
  detail.innerHTML = "";
  const h = document.createElement("h3");
  h.className = "chunk-detail-title";
  h.textContent = chunkTitle(c);
  const kept = c.questions.filter((q) => !q.excluded).length;
  const meta = document.createElement("p");
  meta.className = "hint";
  const chunkTok = fmtTok(c.tokens);
  meta.textContent = `${c.charLen} 字符 · 保留 ${kept}/${c.questions.length} 个问题（红色为未通过检查、已剔除）${chunkTok ? ` · 本块 tokens ${chunkTok}` : ""}`;
  if (chunkTok && c.tokens && c.tokens.fromQuestions) meta.title = "由该块各问题分摊值合计（仅生成调用；本块的重合度/抽样调用见 -q-stats.json）";
  else if (chunkTok) meta.title = "该块生成/追问/重合度/抽样调用的合计（含未分摊到问题上的部分）";
  detail.appendChild(h);
  detail.appendChild(meta);

  // 前文前提包（引用回溯，来自上游 md-chunks）：折叠显示
  if (c.premise) {
    const det = document.createElement("details");
    det.className = "premise-box";
    const sum = document.createElement("summary");
    sum.textContent = `前文前提引用（${(c.premiseRefs || []).length} 条 · 引用回溯自更早块，生成问题时已注入）`;
    det.appendChild(sum);
    det.appendChild(mathPre("chunk-content", c.premise));
    detail.appendChild(det);
  }

  detail.appendChild(mathPre("chunk-content", c.content));

  const qh = document.createElement("h4");
  qh.className = "chunk-q-title";
  qh.textContent = `问题（保留 ${kept} / 总 ${c.questions.length}）`;
  detail.appendChild(qh);
  if (!c.questions.length) {
    const none = document.createElement("p");
    none.className = "hint";
    none.textContent = "本块没有生成任何问题。";
    detail.appendChild(none);
  }
  const ol = document.createElement("ol");
  ol.className = "q-list";
  // 成链判定：按 followTo 统计每个问题的追问轮数
  const roundsOf = {};
  for (const q of c.questions) {
    if (q.followTo && roundsOf[q.followTo] !== undefined) roundsOf[q.id] = (roundsOf[q.followTo] || 0) + 1;
  }
  for (const q of c.questions) {
    const li = document.createElement("li");
    li.className = "q-item" + (q.excluded ? " excluded" : "");
    const line = document.createElement("div");
    if (q.fromParts) {
      const partsBadge = document.createElement("span");
      partsBadge.className = "from-parts-badge";
      partsBadge.title = "来自运行中的分块缓存（尚未合并进最终产物）";
      partsBadge.textContent = "运行中";
      line.appendChild(partsBadge);
    }
    const badge = document.createElement("span");
    badge.className = "ga-badge";
    badge.textContent = q.gaPair || "general";
    line.appendChild(badge);
    if (q.turn === 2) {
      const badge = document.createElement("span");
      badge.className = "turn-badge";
      badge.textContent = "追问" + (q.followKind && q.followKind !== "series" ? "·" + q.followKind : "");
      line.appendChild(badge);
    } else if (roundsOf[q.id]) {
      const chip = document.createElement("span");
      chip.className = "chain-chip";
      chip.textContent = `成链 · 追问 ${roundsOf[q.id]} 轮`;
      line.appendChild(chip);
    }
    const span = document.createElement("span");
    appendRenderedText(span, q.question);
    line.appendChild(span);
    if (q.excluded) {
      const mark = document.createElement("span");
      mark.className = "excluded-mark";
      const WHY = { format: "格式（规则）", formatLlm: "格式（LLM）", overlap: "重合度", overlapGlobal: "跨块重合度", orphan: "孤儿追问" };
      mark.textContent = ` ✗ 已剔除（${WHY[q.excludedBy] || "Q 检查"}）`;
      line.appendChild(mark);
    }
    li.appendChild(line);
    const chip = document.createElement("div");
    chip.className = "qcheck-chip";
    const parts = [];
    const qc = q.qCheck;
    parts.push(`Q 检查：${qc && qc.score ? `score ${qc.score}${qc.keep === false ? " ✗" : " ✓"}` : "未检查"}${qc && qc.reason ? " · " + qc.reason : ""}`);
    if (q.qOverlap) {
      const o = q.qOverlap;
      parts.push(`重合度：${o.overlap}%${o.keep === false ? " ✗" : ""}${o.reason ? " · " + o.reason : ""}`);
    }
    if (q.qOverlapGlobal) {
      const o = q.qOverlapGlobal;
      parts.push(`跨块重合：${o.overlap}%${o.keep === false ? " ✗" : ""}${o.dupOfChunk != null ? `（雷同来自块 ${o.dupOfChunk}）` : ""}${o.reason ? " · " + o.reason : ""}`);
    }
    if (q.formatCheck && q.formatCheck.ok === false) {
      parts.push(`格式：✗ ${(q.formatCheck.hits || []).join("；")}`);
    }
    if (q.formatLlm && q.formatLlm.keep === false) {
      parts.push(`格式（LLM）：✗ ${q.formatLlm.issue ? q.formatLlm.issue + " · " : ""}${q.formatLlm.reason || ""}`);
    }
    if (q.sampleCheck) {
      const s = q.sampleCheck;
      parts.push(`抽样：${s.score}/5${s.covered === true ? " · 已覆盖" : s.covered === false ? " · 未覆盖" : ""}${s.reason ? " · " + s.reason : ""}`);
    }
    if (q.tokens && Number.isFinite(q.tokens.totalTokens)) {
      parts.push(`tokens：${fmtNum(q.tokens.totalTokens)}（p ${fmtNum(q.tokens.promptTokens)} + c ${fmtNum(q.tokens.completionTokens)}）`);
    }
    chip.textContent = parts.join("　");
    const tokPart = q.tokens && Number.isFinite(q.tokens.totalTokens);
    if (tokPart) chip.title = "生成该问的调用 usage 均摊（该次调用 prompt+completion ÷ 产出问题数）";
    li.appendChild(chip);
    if (q.evidence && q.evidence.quote) {
      const ev = document.createElement("div");
      ev.className = "evidence-quote";
      ev.appendChild(document.createTextNode(`证据 ${q.evidence.id}${q.evidence.auto ? "（自动定位）" : "（模型引用）"}：`));
      appendRenderedText(ev, q.evidence.quote.slice(0, 160) + (q.evidence.quote.length > 160 ? "…" : ""));
      li.appendChild(ev);
    }
    ol.appendChild(li);
  }
  detail.appendChild(ol);
}

$("browse-btn").addEventListener("click", () =>
  openBrowse({ inputPath: $("browse-md").value.trim() }).catch((e) =>
    alert("浏览失败: " + e.message)
  )
);
let currentChunkIdx = null;
$("browse-render-math").addEventListener("change", () => {
  if (browseData && currentChunkIdx !== null) showChunk(currentChunkIdx);
});

$("browse-open-btn").addEventListener("click", () => {
  if (browseData) api("/api/open-dir", { dir: browseData.outDir }).catch(() => {});
});

// 问题生成提示词预览：按当前文献与流程/GA 分配生成将原样发给 LLM 的完整提示词（零 LLM 调用）
$('pprev-btn').addEventListener('click', async () => {
  const pathOut = $('pprev-path');
  const inputPath = $('browse-md').value.trim();
  if (!inputPath) return alert('请先在“浏览”区填写 -chunks.jsonl（或 md）路径');
  pathOut.textContent = '生成中…';
  try {
    const r = await api('/api/prompt-preview', {
      inputPath,
      settings: currentSettings(), // 直传表单当前值：预览即时反映尚未自动保存的改动
    });
    $('pprev-box').classList.remove('hidden');
    $('pprev-text').value = r.markdown;
    pathOut.textContent = `流程 ${r.flow}（${r.flowSource}）· GA: ${r.gaUsed.join(', ') || '—'} · ${r.chunkCount} 块 · 已写出：${r.path}`;
  } catch (e) {
    pathOut.textContent = '';
    alert('提示词预览失败: ' + e.message);
  }
});

// ---------------------------------------------------------------------------
// 设置页提示词预览：按当前表单设置 + 示例片段构建将原样发给 LLM 的完整提示词
// （零 LLM 调用、不落盘；与流水线同参：同模板/同 GA 分配/同数量目标）
// ---------------------------------------------------------------------------

let spvMarkdown = "";

function renderSpvSections(sections) {
  const out = $("spv-out");
  out.innerHTML = "";
  for (const sec of sections || []) {
    const box = document.createElement("div");
    box.className = "spv-section";
    const title = document.createElement("div");
    title.className = "spv-title";
    title.textContent = sec.title;
    const meta = document.createElement("div");
    meta.className = "spv-meta";
    meta.textContent = sec.meta;
    const ta = document.createElement("textarea");
    ta.readOnly = true;
    ta.spellcheck = false;
    ta.value = sec.prompt;
    ta.rows = Math.min(24, Math.max(8, Math.round(String(sec.prompt).length / 110) + 2));
    box.append(title, meta, ta);
    out.appendChild(box);
  }
}

$("spv-btn").addEventListener("click", async () => {
  const pathOut = $("spv-summary");
  pathOut.textContent = "构建中…";
  try {
    const r = await api("/api/prompt-preview", {
      settings: currentSettings(), // 预览用表单当前值，而不是服务器上次保存的设置
      sampleText: $("spv-sample-text").value,
    });
    spvMarkdown = r.markdown || "";
    renderSpvSections(r.sections);
    $("spv-copy-btn").classList.remove("hidden");
    pathOut.textContent =
      `✔ ${r.sampleSource === "custom" ? "自定义示例片段" : "内置示例片段"} · 流程 ${r.flow} · 语言 ${r.lang} · merged ${r.merged ? "开" : "关"} · ` +
      `GA: ${(r.gaUsed || []).join("+") || "—"} · 共 ${(r.sections || []).length} 份提示词`;
  } catch (e) {
    pathOut.textContent = "✗ 预览失败：" + e.message;
  }
});

$("spv-copy-btn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(spvMarkdown);
    $("spv-summary").textContent = "✔ 预览全文（Markdown）已复制到剪贴板";
  } catch {
    $("spv-summary").textContent = "复制失败（浏览器限制，可手动复制各提示词框内容）";
  }
});

// AI 对比验证提示词：按当前设置生成，可复制后连同分块文件发给任意大模型
$("aiprompt-btn").addEventListener("click", async () => {
  const pathOut = $("aiprompt-path");
  pathOut.textContent = "生成中…";
  try {
    const r = await api("/api/aiprompt", {
      inputPath: $("browse-md").value.trim(),
    });
    $("aiprompt-box").classList.remove("hidden");
    $("aiprompt-copy-btn").classList.remove("hidden");
    $("aiprompt-text").value = r.prompt;
    pathOut.textContent = r.path ? `已写出：${r.path}（${r.language}）` : `未指定分块文件，仅按设置生成（${r.language}）`;
  } catch (e) {
    pathOut.textContent = "✗ 生成失败：" + e.message;
  }
});
$("aiprompt-copy-btn").addEventListener("click", async () => {
  const t = $("aiprompt-text");
  try {
    await navigator.clipboard.writeText(t.value);
    $("aiprompt-path").textContent = "✔ 已复制到剪贴板";
  } catch {
    t.select();
    document.execCommand("copy");
    $("aiprompt-path").textContent = "已尝试复制（也可手动全选复制）";
  }
});

// ---------------------------------------------------------------------------
// 文件选择弹窗（服务端目录浏览；浏览页"选择文件…"）
// ---------------------------------------------------------------------------

async function loadPickDir(dir) {
  try {
    const r = await api("/api/list-dir", { dir });
    $("pick-path").value = r.dir;
    const list = $("pick-list");
    list.innerHTML = "";
    if (r.parent !== null && r.parent !== undefined) {
      const up = document.createElement("li");
      up.className = "pick-item dir";
      up.textContent = "📁 ..（上一级）";
      up.addEventListener("click", () => loadPickDir(r.parent).catch(() => {}));
      list.appendChild(up);
    }
    for (const d of r.dirs) {
      const li = document.createElement("li");
      li.className = "pick-item dir";
      li.textContent = "📁 " + d;
      li.addEventListener("click", () => loadPickDir(r.dir + (r.dir.endsWith("/") ? "" : "/") + d).catch(() => {}));
      list.appendChild(li);
    }
    for (const f of r.mdFiles) {
      const li = document.createElement("li");
      li.className = "pick-item file";
      li.textContent = "📄 " + f;
      li.addEventListener("click", () => {
        $("browse-md").value = r.dir + (r.dir.endsWith("/") ? "" : "/") + f;
        closePicker();
      });
      list.appendChild(li);
    }
    if (!r.dirs.length && !r.mdFiles.length) {
      const empty = document.createElement("li");
      empty.className = "pick-item";
      empty.textContent = "（此目录没有子目录或 -chunks.jsonl 文件）";
      list.appendChild(empty);
    }
  } catch (e) {
    alert("读取目录失败: " + e.message);
  }
}

function openPicker() {
  $("pick-modal").classList.remove("hidden");
  const cur = $("browse-md").value.trim();
  const start = cur || $("output-dir").value.trim() || $("scan-root").value.trim() || "/";
  loadPickDir(start).catch(() => {});
}
function closePicker() {
  $("pick-modal").classList.add("hidden");
}

$("browse-pick-btn").addEventListener("click", openPicker);
$("pick-close-btn").addEventListener("click", closePicker);
$("pick-root-btn").addEventListener("click", () => loadPickDir("/").catch(() => {}));
$("pick-go-btn").addEventListener("click", () => loadPickDir($("pick-path").value.trim()).catch(() => {}));
$("pick-path").addEventListener("keydown", (e) => e.key === "Enter" && loadPickDir($("pick-path").value.trim()).catch(() => {}));
$("pick-modal").addEventListener("click", (e) => {
  if (e.target === $("pick-modal")) closePicker();
});

// ---------------------------------------------------------------------------
// GA pair 按钮
// ---------------------------------------------------------------------------

$("ga-add-btn").addEventListener("click", () => {
  const next = collectGaPairs();
  next.push({ name: "angle-" + (next.length + 1), prompt: "", enabled: true });
  renderGaPairs(next);
  scheduleSave();
});
$("ga-reset-btn").addEventListener("click", () => {
  if (defaultGaPairs.length) {
    renderGaPairs(defaultGaPairs);
    scheduleSave();
  }
});

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

async function loadAbout() {
  try {
    const a = await api("/api/about");
    const body = $("about-body");
    body.innerHTML = "";
    const flow = document.createElement("div");
    flow.className = "about-block";
    const ft = document.createElement("b");
    ft.textContent = "运行流程（按当前设置）";
    flow.appendChild(ft);
    const ol = document.createElement("ol");
    ol.className = "about-flow";
    for (const line of a.flow) {
      const li = document.createElement("li");
      li.textContent = line;
      ol.appendChild(li);
    }
    flow.appendChild(ol);
    body.appendChild(flow);

    const ga = document.createElement("div");
    ga.className = "about-block";
    ga.innerHTML =
      `<b>GA 库</b>：非数学 [${a.ga.nonMath.join(", ")}] ＋ 数学 [${a.ga.math.join(", ")}]（按触发启用，分配在本工具完成）` +
      (a.roleMap
        ? `<br><b>角色→GA</b>：` +
          Object.entries(a.roleMap)
            .map(([r, g]) => `${r} → ${g.join(" + ")}`)
            .join(" ｜ ")
        : "（factual 专版：所有块统一 GA 集，无角色差异化）");
    body.appendChild(ga);

    const files = document.createElement("details");
    files.className = "about-files";
    files.innerHTML = `<summary>项目文件（${a.files.length} 个，含大小与更新时间）</summary>`;
    const ul = document.createElement("ul");
    ul.className = "about-file-list";
    for (const f of a.files) {
      const li = document.createElement("li");
      li.textContent = `${f.path}  （${f.size} B · ${f.mtime}）`;
      ul.appendChild(li);
    }
    files.appendChild(ul);
    body.appendChild(files);
  } catch {
    $("about-body").textContent = "（加载失败）";
  }
}

async function init() {
  document.querySelectorAll("input, textarea, select").forEach((el) => {
    el.addEventListener("change", scheduleSave);
  });
  try {
    const r = await api("/api/info");
    defaults = r.defaults || {};
    defaultGaPairs = defaults.gaPairs || [];
    providers = r.providers || [];
  } catch {
    /* 忽略 */
  }
  try {
    const r = await api("/api/settings");
    applySettings(r.settings);
  } catch {
    /* 忽略 */
  }
  $("browse-render-math").checked = true; // 每次加载默认开启公式渲染（避免浏览器 reload 恢复旧状态）
  loadAbout();
}

init();
