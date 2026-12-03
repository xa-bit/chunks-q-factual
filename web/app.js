"use strict";

/**
 * chunks-q 前端交互：任务（文件夹扫盘 / 文件模式，输入为 -chunks.jsonl）→ 串行处理 → 日志；设置自动保存。
 */

const $ = (id) => document.getElementById(id);

let entries = [];
let chunkSelection = { inputPath: "", chunks: [], indexes: new Set() };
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
// GA pair（提问角度）编辑：覆盖指令/停用参与本工具的块级 GA 分配
// ---------------------------------------------------------------------------

/** 问题视角（GA）只读展示：三视角由 Stage 2 对每个知识目标动态选择，无逐块分配方式。 */
function renderPerspectives(pairs) {
  const box = $("ga-box");
  box.innerHTML = "";
  const list = (pairs || []).filter(Boolean);
  if (!list.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "（视角定义加载中或为空；内置三视角见 server/ga.js）";
    box.appendChild(p);
    return;
  }
  for (const pair of list) {
    const div = document.createElement("div");
    div.className = "ga-row perspective-row";
    const enabled = pair.enabled !== false;
    div.innerHTML = `
      <label class="checkbox-field"><input type="checkbox" disabled ${enabled ? "checked" : ""} /> ${enabled ? "启用" : "停用"}</label>
      <label class="field"><span>视角名称（GA）</span><input type="text" value="${esc(pair.name || "")}" disabled style="width: 180px" /></label>
      <label class="field ga-prompt-field"><span>视角指令（Stage 2 规划 / Stage 3 生成共用；全文见「提示词库 → GA 视角库」）</span><textarea rows="3" disabled>${esc(pair.prompt || "")}</textarea></label>
    `;
    box.appendChild(div);
  }
}

function fileRows() {
  return [...document.querySelectorAll("#files-list .files-row input")]
    .map((i) => i.value.trim())
    .filter(Boolean);
}

function resetChunkSelection() {
  chunkSelection = { inputPath: "", chunks: [], indexes: new Set() };
  $("chunks-picker").classList.add("hidden");
  $("chunks-check-list").innerHTML = "";
  $("chunks-pick-summary").textContent = "默认全部处理；未勾选任何 chunk = 全部";
}

function syncChunkSelectionWithFiles() {
  const files = fileRows();
  if (!chunkSelection.inputPath || files.length !== 1 || !files.includes(chunkSelection.inputPath)) resetChunkSelection();
}

function updateChunkSelectionSummary() {
  const n = chunkSelection.chunks.length;
  const k = chunkSelection.indexes.size;
  if (!n) {
    $("chunks-pick-summary").textContent = "默认全部处理；未勾选任何 chunk = 全部";
    return;
  }
  $("chunks-pick-summary").textContent = k
    ? `已选 ${k}/${n} 个 chunk；只处理这些 chunks（其余不生成）`
    : `未勾选任何项 = 处理全部 ${n} 个 chunks`;
}

function renderChunkChoices(chunks) {
  const box = $("chunks-check-list");
  box.innerHTML = "";
  for (const c of chunks) {
    const label = document.createElement("label");
    label.className = "chunk-check-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = String(c.index);
    cb.checked = chunkSelection.indexes.has(Number(c.index));
    cb.disabled = !!c.skipGen;
    cb.addEventListener("change", () => {
      if (cb.checked) chunkSelection.indexes.add(Number(c.index));
      else chunkSelection.indexes.delete(Number(c.index));
      updateChunkSelectionSummary();
    });
    const title = document.createElement("span");
    title.className = "chunk-check-title";
    title.textContent = `Chunk ${c.index} · ${c.summary || ""}${c.skipGen ? "（跳过生成）" : ""}`;
    const meta = document.createElement("span");
    meta.className = "chunk-check-meta";
    meta.textContent = `${c.charLen} 字符${c.gas && c.gas.length ? " · " + c.gas.join("+") : ""}`;
    label.append(cb, title, meta);
    box.appendChild(label);
  }
  $("chunks-picker").classList.remove("hidden");
}

async function loadChunkChoices() {
  const files = fileRows();
  if (files.length !== 1) {
    return alert("当前 chunk 选择仅支持单个输入文件；请只保留一个 -chunks.jsonl 路径");
  }
  const inputPath = files[0];
  if (!inputPath) return alert("请先填写 -chunks.jsonl 路径");
  const btn = $("chunks-pick-btn");
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = "加载中…";
  try {
    const r = await api("/api/chunks", { inputPath });
    if (chunkSelection.inputPath !== inputPath) chunkSelection.indexes = new Set();
    chunkSelection.inputPath = inputPath;
    chunkSelection.chunks = r.chunks || [];
    renderChunkChoices(chunkSelection.chunks);
    updateChunkSelectionSummary();
  } catch (e) {
    alert("加载 chunk 结构失败: " + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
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
    syncChunkSelectionWithFiles();
    triggerFilesRescan();
  });
  const pickBtn = document.createElement("button");
  pickBtn.className = "secondary mini";
  pickBtn.type = "button";
  pickBtn.textContent = "选择…";
  pickBtn.title = "在服务端目录弹窗中选择该 -chunks.jsonl";
  pickBtn.addEventListener("click", () => openPicker({ mode: "file", input }));
  const btn = document.createElement("button");
  btn.className = "secondary mini";
  btn.type = "button";
  btn.textContent = "删除";
  btn.addEventListener("click", () => {
    row.remove();
    if (!document.querySelector("#files-list .files-row")) addFileRow();
    syncChunkSelectionWithFiles();
    scheduleSave();
  });
  row.append(input, pickBtn, btn);
  list.appendChild(row);
}

function renderFileRows(paths) {
  const list = $("files-list");
  list.innerHTML = "";
  for (const v of paths && paths.length ? paths : [""]) addFileRow(v);
  resetChunkSelection();
}

/** 文件模式：输入路径变更后防抖重扫任务清单（静默，不弹窗） */
let filesRescanTimer = null;
function triggerFilesRescan() {
  clearTimeout(filesRescanTimer);
  filesRescanTimer = setTimeout(() => {
    if (document.querySelector('input[name="mode"]:checked').value === "files") doScan(true).catch(() => {});
  }, 700);
}

/** 弹窗连续多选：追加一个文件行（去重；末行空着就填末行），并触发重扫 */
function appendFileRow(full) {
  if (fileRows().includes(full)) return false;
  const inputs = [...document.querySelectorAll("#files-list .files-row input")];
  const last = inputs[inputs.length - 1];
  if (last && !last.value.trim()) {
    last.value = full;
    last.dispatchEvent(new Event("change", { bubbles: true }));
  } else {
    addFileRow(full);
    scheduleSave();
    triggerFilesRescan();
  }
  return true;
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
      knowledgePointLength: Number($("set-qgl").value) || 2000,
      derivationContext: {
        appendToChunk: $("set-deriv-append").checked,
      },
    },
    models: collectModels(),
    pipeline: {
      architecture: "complexity",
      questionGen: { enabled: $("st-qgen").checked, modelKey: "primary" },
      relationshipAnalysis: {
        enabled: $("st-relanalysis").checked,
        modelKey: "primary",
        pairBatchSize: 8,
        multiBatchSize: 4,
        maxGroupSize: 5,
        },
      generation: {
        individual: $("st-gen-individual").checked,
        pairwise: $("st-gen-pairwise").checked,
        multiKnowledge: $("st-gen-multi").checked,
        maxConcurrency: 1,
      },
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
      selfCorrect: { enabled: $("st-selfcorrect").checked },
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
  $("set-qgl").value = s.taskConfig?.knowledgePointLength ?? 2000;
  $("set-deriv-append").checked = s.taskConfig?.derivationContext?.appendToChunk !== false;
  $("st-multiturn").checked = s.pipeline?.multiTurn?.enabled !== false;
  $("st-mt-series").checked = s.pipeline?.multiTurn?.series !== false;
  $("st-mt-rounds").value = s.pipeline?.multiTurn?.maxRounds ?? 1;
  $("st-qgen").checked = s.pipeline?.questionGen?.enabled !== false;
  $("st-relanalysis").checked = s.pipeline?.relationshipAnalysis?.enabled !== false;
  $("st-gen-individual").checked = s.pipeline?.generation?.individual !== false;
  $("st-gen-pairwise").checked = s.pipeline?.generation?.pairwise !== false;
  $("st-gen-multi").checked = s.pipeline?.generation?.multiKnowledge !== false;
  $("st-qcheck").checked = s.pipeline?.questionCheck?.enabled !== false;
  $("st-qcheck-th").value = s.pipeline?.questionCheck?.threshold ?? 4;
  $("st-qcheck-bs").value = s.pipeline?.questionCheck?.batchSize ?? 8;
  $("st-fmtllm").checked = s.pipeline?.formatCheck?.enabled !== false;
  $("st-fmtllm-bs").value = s.pipeline?.formatCheck?.batchSize ?? 16;
  $("st-selfcorrect").checked = s.pipeline?.selfCorrect?.enabled === true;
  $("st-qoverlap").checked = s.pipeline?.qOverlap?.enabled !== false;
  $("st-qoverlap-th").value = s.pipeline?.qOverlap?.threshold ?? 70;
  $("st-qoverlap-global").checked = s.pipeline?.qOverlap?.global !== false;
  $("st-qoverlap-gbs").value = s.pipeline?.qOverlap?.globalBatchSize ?? 30;
  $("st-samplecheck").checked = s.pipeline?.sampleCheck?.enabled !== false;
  $("st-samplecheck-n").value = s.pipeline?.sampleCheck?.sampleChunks ?? 5;
  renderModels(s.models || {});

}

let saveTimer = null;
function saveSettingsNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  return api("/api/settings", { settings: currentSettings() }).then(() => loadPromptLibrary());
}
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveSettingsNow().catch(() => {});
  }, 600);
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
    if (chunkSelection.inputPath === e.inputPath && chunkSelection.indexes.size) {
      d.textContent += `　仅选 ${chunkSelection.indexes.size}/${chunkSelection.chunks.length} chunks`;
    }
    main.appendChild(t);
    main.appendChild(d);
    const browseBtn = document.createElement("button");
    browseBtn.className = "secondary mini";
    browseBtn.textContent = "浏览";
    browseBtn.disabled = !e.inputPath;
    browseBtn.title = e.inputPath ? "浏览该文献的分块与问题" : "缺少分块文件路径，无法浏览";
    browseBtn.addEventListener("click", () =>
      openBrowse({ inputPath: e.inputPath, outDir: e.outDir, strictOutDir: false }).catch((err) => alert("浏览失败: " + err.message))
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
    if (!files.length) {
      if (!silent) return alert("请填写 -chunks.jsonl 路径（或点「选择 -chunks.jsonl 文件…」浏览选择）");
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

$("chunks-pick-btn").addEventListener("click", () => loadChunkChoices());
$("chunks-all-btn").addEventListener("click", () => {
  for (const c of chunkSelection.chunks) if (!c.skipGen) chunkSelection.indexes.add(Number(c.index));
  renderChunkChoices(chunkSelection.chunks);
  updateChunkSelectionSummary();
});
$("chunks-clear-btn").addEventListener("click", () => {
  chunkSelection.indexes.clear();
  renderChunkChoices(chunkSelection.chunks);
  updateChunkSelectionSummary();
});

$("scan-btn").addEventListener("click", () => doScan().catch((e) => alert("扫描失败: " + e.message)));
$("scan-files-btn").addEventListener("click", () => doScan().catch((e) => alert("失败: " + e.message)));
$("scan-root").addEventListener("keydown", (e) => e.key === "Enter" && doScan().catch(() => {}));
$("open-dir-btn").addEventListener("click", () => api("/api/open-dir", { dir: $("scan-root").value.trim() }).catch(() => {}));

// 文件模式：路径/输出目录变更后自动重新生成任务清单（静默），勾选"覆盖"后已处理条目也可点开始处理
for (const id of ["output-dir", "force"]) {
  $(id).addEventListener("change", () => {
    updateProcessBtn();
    if (id === "force") return;
    triggerFilesRescan();
  });
}
// 逐行路径输入：任一行变化也触发防抖重扫（在行创建时逐个绑定）
$("stop-btn").addEventListener("click", async () => {
  stopRequested = true;
  await api("/api/stop", {}).catch(() => {});
  $("process-summary").textContent = "正在立即停止（中断当前请求并清理未完成产物）…";
});

/** 异步任务：启动后返回 jobId，轮询状态；浏览器不再维持长 HTTP 请求。 */
async function runProcessAsync(payload, onLog = () => {}) {
  const start = await api("/api/process", { ...payload, async: true });
  if (start.skipped) return start;
  const jobId = start.jobId;
  let failures = 0;
  let printed = 0;
  for (;;) {
    let st = null;
    try {
      st = await api("/api/job-status", { jobId });
      failures = 0;
    } catch (e) {
      failures++;
      if (failures >= 8) throw new Error("任务状态连接中断（任务可能仍在后台；请刷新后查看结果）");
      await sleep(1500);
      continue;
    }
    if (st.lastLog) $("process-summary").textContent = `${st.elapsedSec ? `[${st.elapsedSec}s] ` : ""}${st.lastLog}`;
    for (const line of (st.logs || []).slice(printed)) {
      printed++;
      onLog(line);
    }
    if (st.done) {
      if (st.error) throw new Error(st.error);
      return st.result || { ok: true, logs: st.logs || [] };
    }
    await sleep(1000);
  }
}

$("process-btn").addEventListener("click", async () => {
  if (running) return;
  const items = entries.filter((e) => e.status !== "error" && (e.status === "ready" || $("force").checked));
  if (!items.length) return alert("没有待处理条目");
  running = true;
  stopRequested = false;
  $("process-btn").disabled = true;
  $("stop-btn").classList.remove("hidden");
  const settings = currentSettings();
  // 模型参数输入使用 change + 600ms 防抖；用户改完 maxTokens 立刻点开始时，
  // 必须先把设置同步到服务端，否则本次 /api/process 仍会使用内存里的旧 maxTokens。
  try {
    await saveSettingsNow();
  } catch (e) {
    running = false;
    updateProcessBtn();
    $("stop-btn").classList.add("hidden");
    return alert("保存模型设置失败，未启动任务：" + e.message);
  }
  const interval = Math.max(0, settings.intervalSec || 0);
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < items.length; i++) {
    if (stopRequested) break;
    const e = items[i];
    $("process-summary").textContent = `处理中 ${i + 1}/${items.length}：${e.stem}`;
    addLog("pending", `(${i + 1}/${items.length}) ${e.stem}`, "");
    try {
      const chunkIndexes = chunkSelection.inputPath === e.inputPath && chunkSelection.indexes.size
        ? [...chunkSelection.indexes]
        : null;
      const r = await runProcessAsync({
        inputPath: e.inputPath,
        outDir: e.outDir,
        force: settings.force,
        chunkIndexes,
      }, (line) => addLog("", line, ""));
      if (r.skipped) {
        addLog("", e.stem, r.reason);
      } else {
        ok++;
        addLog("ok", e.stem, "完成（详细日志见上方）");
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
  let totalFiles = 0, totalKp = 0, html = "";
  for (const e of targets) {
    try {
      const r = await api("/api/quota-preview", { inputPath: e.inputPath });
      totalFiles++;
      totalKp += r.totalKnowledgePoints ?? r.totalQuestions ?? 0;
      const rows = r.chunks
        .map((c) => `<tr><td>${c.index}</td><td>${c.summary}</td><td>${c.charLen}</td><td>${c.skipGen ? "跳过" : c.quota}</td></tr>`)
        .join("");
      html += `<div class="quota-file"><b>${r.stem}</b>：${r.chunkCount} 块（生成 ${r.generatingChunks} 块）→ 知识点引导配额合计 <b>${r.totalKnowledgePoints ?? r.totalQuestions}</b>（N=${r.n} 字符/知识点，四舍五入、每块至少 1 个；最终问题数由个体评估 + 关系图决定）`
        + `<details><summary>各块明细</summary><table class="stats-table"><thead><tr><th>块</th><th>章节</th><th>字符数</th><th>知识点配额</th></tr></thead><tbody>${rows}</tbody></table></details></div>`;
    } catch (err) {
      html += `<div class="quota-file"><b>${e.stem || "未命名"}</b>：✗ ${err.message}</div>`;
    }
  }
  box.innerHTML = `<p class="hint">共 ${totalFiles} 个文件，知识点引导配额合计 <b>${totalKp}</b>（引导值，非最终问题数）</p>` + html;
  btn.disabled = entries.length === 0;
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

/** 结果位置下拉：同一 -chunks.jsonl 可能在多个目录有产物（默认 <stem>-q/、直接输出到 chunks 目录、旧布局等）。 */
function renderBrowseResultLocations(data) {
  const sel = $("browse-result-select");
  sel.innerHTML = "";
  if (!Array.isArray(data.resultLocations)) {
    sel.innerHTML = '<option value="">（服务端为旧代码：请重启 npm start 后刷新）</option>';
    return;
  }
  const locs = data.resultLocations;
  if (!locs.length) {
    sel.innerHTML = '<option value="">（未找到结果位置）</option>';
    return;
  }
  for (const loc of locs) {
    const opt = document.createElement("option");
    opt.value = loc.outDir;
    const time = loc.createdAt ? new Date(loc.createdAt).toLocaleString("zh-CN", { hour12: false }) : "—";
    const q = loc.counts && Number.isFinite(loc.counts.questions) ? loc.counts.questions : "?";
    const tag = loc.isLatest ? "最新" : "旧结果";
    const shortPath = String(loc.outDir || "").replace(/\\/g, "/").split("/").filter(Boolean).slice(-2).join("/");
    opt.textContent = `${tag} · ${time} · ${q} 问 · ${shortPath}`;
    opt.title = loc.outDir;
    if (loc.selected || loc.outDir === data.outDir) opt.selected = true;
    sel.appendChild(opt);
  }
}

async function openBrowse({ inputPath, outDir, strictOutDir }) {
  if (!inputPath) throw new Error("缺少 -chunks.jsonl 路径");
  $("browse-md").value = inputPath;

  $("browse-summary").textContent = "加载中…";
  const data = await api("/api/browse", { inputPath, outDir, outDirStrict: strictOutDir === true });
  data._inputPath = inputPath;
  browseData = data;
  renderBrowseResultLocations(data);
  $("browse-layout").classList.remove("hidden");
  $("browse-open-btn").classList.remove("hidden");
  const kept = data.keptQuestions ?? data.totalQuestions;
  const profile = data.profile || {};
  const partsNote = data.parts && data.parts.rowCount ? ` · 运行中缓存 ${data.parts.chunkCount} 块/${data.parts.rowCount} 问` : "";
  const tokNote = data.tokens
    ? ` · tokens 共 ${fmtTok(data.tokens)}${data.tokens.missingUsage ? `（${data.tokens.missingUsage} 次调用未返回 usage 未计入）` : ""}`
    : "";
  const resultCount = Array.isArray(data.resultLocations) ? data.resultLocations.length : 0;
  const resultNote = !Array.isArray(data.resultLocations)
    ? " · 服务端为旧代码（结果位置下拉不可用，请重启 npm start 后刷新）"
    : resultCount > 1
      ? ` · 结果位置 ${resultCount} 个（当前：${data.outDir}）`
      : "";
  $("browse-summary").textContent = `${data.stem}：共 ${data.chunks.length} 块 · 保留 ${kept}/${data.totalQuestions} 问${tokNote}${
    data.stats && data.stats.byComplexity ? ` · L1/L2/L3: ${data.stats.byComplexity.level1_individual?.generated || 0}/${data.stats.byComplexity.level2_pairwise?.generated || 0}/${data.stats.byComplexity.level3_multi_knowledge?.generated || 0}` : ""
  }${resultNote}（问题来源：${data.questionsFrom === "all" ? "全部问题（含剔除）" : "仅保留问题"}）· 离线文件：${data.reviewPath}${data.auditPath ? ` · 审计报告：${data.auditPath}` : ""}${data.correctionPath ? ` · 自查修正报告：${data.correctionPath}` : ""}${data.statusPath ? ` · 精简状态：${data.statusPath}` : ""}${data.knowledgePath ? ` · 知识清单：${data.knowledgePath}` : ""}${data.planPath ? ` · 复杂度计划：${data.planPath}` : ""}${data.crossCheckPath ? ` · 跨块复核：${data.crossCheckPath}` : ""}${data.withinCheckPath ? ` · 块内复核：${data.withinCheckPath}` : ""}${data.pipelineRefPath ? ` · 十步参考：${data.pipelineRefPath}` : ""}${partsNote}`;
  renderWorkflowStatus(data.workflow);
  renderGaStats(data.stats);
  renderChunkList();
}

/** 工作流状态条（Stage 4 人工审阅是默认终点；重合度复核/完成审阅为可选推进） */
const WORKFLOW_LABELS = {
  awaiting_manual_review: "待人工审阅（awaiting_manual_review）——候选问题已生成，请在下方逐问接受/拒绝/编辑",
  overlap_audit_completed: "重合度复核已完成（overlap_audit_completed）——可继续人工审阅",
  finalized: "已定稿（finalized）——人工审阅完成",
};
function renderWorkflowStatus(wf) {
  const box = $("workflow-status");
  if (!wf || !wf.status) {
    box.textContent = "";
    return;
  }
  const mr = wf.stages && wf.stages.manual_review;
  const mrNote = mr ? ` · 审阅：接受 ${mr.accepted || 0} / 拒绝 ${mr.rejected || 0} / 编辑 ${mr.edited || 0} / 待审 ${mr.pending || 0}` : "";
  const ov = wf.overlapAudit ? ` · 重合度复核：${wf.overlapAudit.scope === "within" ? "块内" : "跨块"} 判重 ${wf.overlapAudit.flagged}/${wf.overlapAudit.checked}` : "";
  box.textContent = `工作流状态：${WORKFLOW_LABELS[wf.status] || wf.status}${mrNote}${ov} · 更新于 ${wf.updatedAt || "—"}`;
}

/** 单问人工审阅操作：accept / reject / edit（服务端落盘并重写统计与审阅文件） */
async function reviewQuestion(id, action, question) {
  const inputPath = $("browse-md").value.trim();
  const outDir = browseData && browseData.outDir;
  if (!inputPath || !outDir) throw new Error("缺少浏览上下文（inputPath/outDir）");
  const r = await api("/api/question-review", { inputPath, outDir, id, action, question });
  return r;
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

  const withinEx = stats.excludedByOverlap ?? 0;
  const globalEx = stats.excludedByOverlapGlobal ?? 0;
  const head = document.createElement("p");
  head.className = "hint";
  const mr = stats.manualReview;
  head.textContent = `生成 ${stats.generated} 问 → 保留 ${stats.kept}（剔除 ${stats.excluded ?? 0}${stats.excludedByFormat ? `：格式(规则) ${stats.excludedByFormat}` : ""}${stats.excludedByFormatLlm ? `，格式(LLM) ${stats.excludedByFormatLlm}` : ""}${stats.excludedByQCheck ? `，Q 检查 ${stats.excludedByQCheck}` : ""}${stats.excludedByOrphan ? `，孤儿追问 ${stats.excludedByOrphan}` : ""}${stats.excludedByManual ? `，人工拒绝 ${stats.excludedByManual}` : ""}）${mr ? ` · 人工审阅：接受 ${mr.accepted || 0} / 拒绝 ${mr.rejected || 0} / 编辑 ${mr.edited || 0} / 待审 ${mr.pending || 0}` : ""}`;
  box.appendChild(head);

  // 重合度两种检查直接并列展示：块内自查 / 跨块自查
  const ovTable = document.createElement("table");
  ovTable.className = "stats-table";
  ovTable.innerHTML = `
    <thead><tr><th>重合度检查</th><th>已检查</th><th>判重</th><th>剔除</th></tr></thead>
    <tbody>
      <tr><td>块内自查</td><td>${stats.overlapChecked ?? 0}</td><td>${stats.overlapFlagged ?? 0}</td><td>${withinEx}</td></tr>
      <tr><td>跨块自查</td><td>${stats.overlapGlobalChecked ?? 0}</td><td>${stats.overlapGlobalFlagged ?? 0}</td><td>${globalEx}</td></tr>
    </tbody>`;
  box.appendChild(ovTable);

  if (stats.byComplexity) {
    const cx = document.createElement("table");
    cx.className = "stats-table";
    cx.innerHTML = `<thead><tr><th>复杂度</th><th>生成</th><th>保留</th><th>剔除</th></tr></thead><tbody>${
      Object.entries(stats.byComplexity).map(([k, v]) => `<tr><td>${k}</td><td>${v.generated}</td><td>${v.kept}</td><td>${v.excluded}</td></tr>`).join("")
    }</tbody>`;
    box.appendChild(cx);
  }
  const gaNames = Object.keys(stats.byGa || {});
  if (gaNames.length) {
    const table = document.createElement("table");
    table.className = "stats-table";
    table.innerHTML = `
      <thead><tr><th>视角 (GA)</th><th>生成</th><th>保留</th><th>剔除</th><th>重合标记</th><th>抽样均分</th></tr></thead>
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
    if (c.knowledge && (c.knowledge.points || []).length) badges.push(`知识点 ${(c.knowledge.points || []).length}`);
    if ((c.plan || {}).planItems && c.plan.planItems.length) badges.push(`规划项 ${c.plan.planItems.length}`);
    if (Array.isArray(c.gas) && c.gas.length) badges.push("旧GA: " + c.gas.join("+"));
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

  // Step 1 知识清单 + Step 2–6 复杂度关系计划（折叠展示）
  if (c.knowledge && (c.knowledge.points || []).length) {
    const det = document.createElement("details");
    det.className = "premise-box";
    const sum = document.createElement("summary");
    sum.textContent = `Step 1 知识清单（${c.knowledge.points.length} 个知识点，配额 ${c.knowledge.quota ?? "—"} · 来自 -q-knowledge.jsonl）`;
    det.appendChild(sum);
    if (c.knowledge.overview && (c.knowledge.overview.mainPurpose || c.knowledge.overview.scope)) {
      const ov = document.createElement("p");
      ov.className = "hint";
      ov.textContent = `块概述：${c.knowledge.overview.mainPurpose || "—"}${c.knowledge.overview.scope ? ` · 范围：${c.knowledge.overview.scope}` : ""}${(c.knowledge.overview.mainTopics || []).length ? ` · 主题：${c.knowledge.overview.mainTopics.join("；")}` : ""}`;
      det.appendChild(ov);
    }
    const kpTable = document.createElement("table");
    kpTable.className = "stats-table";
    kpTable.innerHTML = `
      <thead><tr><th>ID</th><th>知识命题</th><th>类型</th><th>价值</th><th>普适性</th><th>定量地位</th></tr></thead>
      <tbody>
        ${(c.knowledge.points || [])
          .map(
            (kp) =>
              `<tr><td>${kp.id}</td><td>${esc(kp.proposition)}</td><td>${kp.knowledgeType}</td><td>${kp.scientificSignificance}</td><td>${kp.generalizability}</td><td>${kp.quantitativeStatus}</td></tr>`
          )
          .join("")}
      </tbody>`;
    det.appendChild(kpTable);
    if (c.plan && Array.isArray(c.plan.individualAssessments)) {
      const cs = c.plan.candidateStatistics || {};
      const planTitle = document.createElement("p");
      planTitle.className = "hint";
      planTitle.textContent = `复杂度关系规划：个体可问 ${cs.eligibleIndividualTargets ?? 0} · 候选对 ${cs.pairCandidates ?? 0}（4N 上限 ${cs.pairCandidateBudget ?? "—"}）· LLM 接受 ${cs.llmAcceptedPairs ?? 0} · 入图 ${cs.selectedPairs ?? 0}/${cs.selectedPairBudget ?? "—"} · 多知识组 ${cs.multiGroupCandidates ?? 0} · 批准组 ${cs.approvedGroups ?? 0}`;
      det.appendChild(planTitle);
      const aTable = document.createElement("table");
      aTable.className = "stats-table";
      aTable.innerHTML = `<thead><tr><th>知识目标</th><th>个体可问</th><th>价值</th><th>关系角色</th></tr></thead><tbody>${
        c.plan.individualAssessments.map((a) => `<tr><td>${a.targetId}</td><td>${a.individualQuestionEligible ? "是" : "否"}</td><td>${a.individualQuestionValue}</td><td>${a.relationshipRole}</td></tr>`).join("")
      }</tbody>`;
      det.appendChild(aTable);
      if ((c.plan.pairwiseRelations || []).length) {
        const pTable = document.createElement("table");
        pTable.className = "stats-table";
        pTable.innerHTML = `<thead><tr><th>候选对</th><th>关系存在</th><th>图边</th><th>成对问题</th><th>类型</th></tr></thead><tbody>${
          c.plan.pairwiseRelations.map((v) => `<tr><td>${v.candidateId}</td><td>${v.relationExists ? "是" : "否"}</td><td>${v.graphEligible ? "是" : "否"}</td><td>${v.pairwiseQuestionWorthy ? "是" : "否"}</td><td>${v.relationType || "—"}</td></tr>`).join("")
        }</tbody>`;
        det.appendChild(pTable);
      }
      if ((c.plan.integratedGroups || []).length) {
        const gTable = document.createElement("table");
        gTable.className = "stats-table";
        gTable.innerHTML = `<thead><tr><th>多知识组</th><th>批准</th><th>目标</th><th>结构</th></tr></thead><tbody>${
          c.plan.integratedGroups.map((g) => `<tr><td>${g.groupId}</td><td>${g.approved ? "是" : "否"}</td><td>${(g.approvedTargets || []).join(", ") || "—"}</td><td>${g.integrationStructure || "—"}</td></tr>`).join("")
        }</tbody>`;
        det.appendChild(gTable);
      }
    } else if ((c.plan || {}).planItems && c.plan.planItems.length) {
      const planTitle = document.createElement("p");
      planTitle.className = "hint";
      planTitle.textContent = `旧版 Stage 2 视角规划（${c.plan.planItems.length} 个规划项）：`;
      det.appendChild(planTitle);
    }
    detail.appendChild(det);
  }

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
    badge.textContent = q.complexityLevel ? `L${q.complexityLevel} ${q.complexityType || ""}` : q.perspective || q.gaPair || "general";
    badge.title = q.complexityLevel ? "复杂度层级（Level 1/2/3；perspective/gaPair 仅为兼容别名）" : "旧产物：视角别名";
    line.appendChild(badge);
    if (q.knowledgeTargets && q.knowledgeTargets.length) {
      const kt = document.createElement("span");
      kt.className = "kt-chip";
      kt.textContent = "目标: " + q.knowledgeTargets.join(", ");
      kt.title = "该问题测试的知识目标 ID（Step 1 清单 / 复杂度 plan）";
      line.appendChild(kt);
    }
    if (q.manualReview) {
      const mr = document.createElement("span");
      mr.className = "mr-badge mr-" + q.manualReview;
      mr.textContent = { accepted: "✅ 已接受", rejected: "🚫 已拒绝", edited: "✏️ 已编辑" }[q.manualReview] || q.manualReview;
      line.appendChild(mr);
    }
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
      const WHY = { format: "格式（规则）", formatLlm: "格式（LLM）", overlap: "重合度", overlapGlobal: "跨块重合度", orphan: "孤儿追问", manual: "人工拒绝" };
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
    // Stage 4 人工审阅按钮（生成完成后逐问接受/拒绝/编辑；服务端落盘并刷新统计）
    if (q.id) {
      const actions = document.createElement("div");
      actions.className = "review-actions";
      const mkBtn = (label, cls, fn) => {
        const b = document.createElement("button");
        b.className = "secondary mini " + cls;
        b.type = "button";
        b.textContent = label;
        b.addEventListener("click", fn);
        return b;
      };
      const rerender = async (msg) => {
        const idx = currentChunkIdx;
        try {
          await openBrowse({ inputPath: $("browse-md").value.trim(), outDir });
          $("browse-summary").textContent = msg;
          if (idx !== null && idx !== undefined) showChunk(idx);
        } catch (e) {
          alert("刷新浏览失败: " + e.message);
        }
      };
      actions.appendChild(
        mkBtn("✓ 接受", "review-accept", async () => {
          try {
            const r = await reviewQuestion(q.id, "accept");
            rerender(`${r.id} 已接受（保留 ${r.counts.kept}/${r.counts.total}）`);
          } catch (e) {
            alert("接受失败: " + e.message);
          }
        })
      );
      actions.appendChild(
        mkBtn("✗ 拒绝", "review-reject", async () => {
          try {
            const r = await reviewQuestion(q.id, "reject");
            rerender(`${r.id} 已拒绝（保留 ${r.counts.kept}/${r.counts.total}）`);
          } catch (e) {
            alert("拒绝失败: " + e.message);
          }
        })
      );
      actions.appendChild(
        mkBtn("✏ 编辑", "review-edit", async () => {
          const next = prompt("编辑问题文本（保持自包含、不引用来源文档）：", q.question);
          if (next === null) return;
          if (!next.trim()) return alert("问题文本不能为空");
          try {
            const r = await reviewQuestion(q.id, "edit", next.trim());
            rerender(`${r.id} 已编辑并接受（保留 ${r.counts.kept}/${r.counts.total}）`);
          } catch (e) {
            alert("编辑失败: " + e.message);
          }
        })
      );
      li.appendChild(actions);
    }
    if (q.evidence && q.evidence.quote) {
      const ev = document.createElement("div");
      ev.className = "evidence-quote";
      ev.appendChild(document.createTextNode(`证据 ${q.evidence.id}${q.evidence.auto ? "（自动定位）" : "（历史模型引用）"}：`));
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

// 结果位置下拉：选中旧/新结果后按该 outDir 重新浏览；刷新按最新结果重新发现。
$("browse-result-select").addEventListener("change", () => {
  const outDir = $("browse-result-select").value;
  const inputPath = $("browse-md").value.trim();
  if (!outDir || !inputPath) return;
  openBrowse({ inputPath, outDir, strictOutDir: true }).catch((e) => alert("浏览失败: " + e.message));
});
$("browse-result-refresh-btn").addEventListener("click", () => {
  const inputPath = $("browse-md").value.trim();
  if (!inputPath) return alert("请先填写 -chunks.jsonl 路径");
  openBrowse({ inputPath }).catch((e) => alert("浏览失败: " + e.message));
});

// 独立自查纠错：对当前浏览结果（或最新结果）执行一次格式拒绝 → chunk+GA 整块重跑 → 再自查。
$("selfcorrect-run-btn").addEventListener("click", async () => {
  const browsePath = $("browse-md").value.trim();
  const firstFile = typeof fileRows === "function" ? (fileRows()[0] || "") : "";
  const firstEntry = Array.isArray(entries) && entries[0] ? entries[0].inputPath : "";
  const inputPath = browsePath || firstFile || firstEntry;
  if (!inputPath) return alert("请先在任务区配置文件路径，或在浏览区选择 -chunks.jsonl");
  const btn = $("selfcorrect-run-btn");
  const useCurrent = !!(browseData && browseData._inputPath === inputPath);
  const configuredOut = $("output-dir").value.trim();
  const outDir = useCurrent ? browseData.outDir : configuredOut || $("browse-result-select").value || "";
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = "自查纠错运行中…";
  $("browse-summary").textContent = "自查纠错运行中…（完成后自动刷新）";
  try {
    const r = await api("/api/self-correct", {
      inputPath,
      outDir,
      outDirStrict: !!outDir,
      settings: currentSettings(),
    });
    await openBrowse({ inputPath, outDir: r.outDir, strictOutDir: true });
    $("browse-summary").textContent += ` · 自查纠错报告：${r.correctionPath}（修正前 ${r.before.generated} 问 / 保留 ${r.before.kept} → 修正后 ${r.after.generated} 问 / 保留 ${r.after.kept}）`;
  } catch (e) {
    alert("自查纠错失败: " + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
});

// 该文献重合度自查预览：只生成块内 + 跨块重合度自查提示词（零 LLM 调用）
// 独立重合度复核：块内 / 跨块，只重查并更新剔除标记，不重跑问题生成。
$("overlapcheck-run-btn").addEventListener("click", async () => {
  const browsePath = $("browse-md").value.trim();
  const firstFile = typeof fileRows === "function" ? (fileRows()[0] || "") : "";
  const firstEntry = Array.isArray(entries) && entries[0] ? entries[0].inputPath : "";
  const inputPath = browsePath || firstFile || firstEntry;
  if (!inputPath) return alert("请先在任务区配置文件路径，或在浏览区选择 -chunks.jsonl");
  const scope = $("overlapcheck-scope").value === "within" ? "within" : "global";
  const scopeLabel = scope === "within" ? "块内" : "跨块";
  const onlyFlagged = $("overlapcheck-only-flagged").checked;
  const btn = $("overlapcheck-run-btn");
  const oldText = btn.textContent;
  const outDir = browseData && browseData._inputPath === inputPath
    ? browseData.outDir
    : $("output-dir").value.trim() || $("browse-result-select").value || "";
  btn.disabled = true;
  btn.textContent = `${scopeLabel}复核运行中…${scope === "within" && onlyFlagged ? "（仅已判重 chunk）" : ""}`;
  $("browse-summary").textContent = `${scopeLabel}重合度复核运行中…（只检查，不重跑问题${scope === "within" && onlyFlagged ? "；仅复查已有重合 chunk" : ""}）`;
  try {
    const r = await api("/api/overlap-check", {
      inputPath,
      outDir,
      outDirStrict: !!outDir,
      scope,
      onlyFlagged,
      settings: currentSettings(),
    });
    await openBrowse({ inputPath, outDir: r.outDir, strictOutDir: true });
    const report = r.withinCheckPath || r.crossCheckPath;
    const range = r.onlyFlagged && r.totalChunks ? `，仅复查 ${r.checkedChunks}/${r.totalChunks} chunk` : "";
    $("browse-summary").textContent += ` · ${scopeLabel}重合度复核报告：${report}（检查 ${r.checked}，判重 ${r.flagged}，保留 ${r.kept}，批次失败 ${r.errors}${range}）`;
  } catch (e) {
    alert(`${scopeLabel}重合度自查失败: ` + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
});

$('pprev-btn').addEventListener('click', async () => {
  const pathOut = $('pprev-path');
  const box = $('pprev-box');
  const text = $('pprev-text');
  const inputPath = $('browse-md').value.trim();
  if (!inputPath) return alert('请先在“浏览”区填写 -chunks.jsonl（或 md）路径');
  // 立即展开预览框（大文献构建需要时间，避免看起来“点击没反应”）
  box.classList.remove('hidden');
  text.value = '生成中…';
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  pathOut.textContent = '生成中…';
  try {
    // 与当前浏览选中的结果目录一致；未浏览时由服务端按默认/最新规则处理
    const outDir = browseData && browseData._inputPath === inputPath ? browseData.outDir : '';
    const r = await api('/api/prompt-preview', {
      inputPath,
      outDir,
      settings: currentSettings(), // 直传表单当前值：预览即时反映尚未自动保存的改动
    });
    text.value = r.markdown;
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const ov = r.overlap ? ` · 重合度自查 ${r.overlap.enabled ? `开（阈值 ${r.overlap.threshold}%）` : "关"}` : "";
    pathOut.textContent = `流程 ${r.flow}（${r.flowSource}）· ${r.chunkCount} 块 · ${(r.sections || []).length} 份提示词（块内 + 跨块）${ov} · 已写出：${r.path}`;
  } catch (e) {
    text.value = '提示词预览失败：' + e.message;
    pathOut.textContent = '✗ ' + e.message;
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
});

// ---------------------------------------------------------------------------
// 设置页提示词库：集中下拉预览全部运行时提示词（只读，零 LLM 调用）
// ---------------------------------------------------------------------------

let promptLibrary = [];

function renderPromptLibraryEntry(key) {
  const item = promptLibrary.find((p) => p.key === key) || promptLibrary[0];
  if (!item) {
    $("prompt-lib-desc").textContent = "（提示词库为空）";
    $("prompt-lib-text").value = "";
    return;
  }
  $("prompt-lib-desc").textContent =
    `${item.description}${item.stage ? ` 阶段：${item.stage}。` : ""}` +
    `${item.status ? ` 状态：${item.status}。` : ""}` +
    `${item.placeholders && item.placeholders.length ? ` 占位符：${item.placeholders.map((x) => `{{${x}}}`).join(" ")}。` : " 无运行时占位符。"}` +
    `${item.editable ? " 该项可在上方编辑。" : " 该项为内置模板。"}`;
  $("prompt-lib-text").value = item.content || "";
  $("prompt-lib-summary").textContent = `${item.chars} 字符${item.editable ? " · 可编辑" : " · 内置"}`;
}

async function loadPromptLibrary() {
  try {
    const r = await api("/api/prompts", {});
    promptLibrary = r.prompts || [];
    const sel = $("prompt-lib-select");
    const prev = sel.value;
    sel.innerHTML = "";
    for (const p of promptLibrary) {
      const opt = document.createElement("option");
      opt.value = p.key;
      opt.textContent = p.title;
      sel.appendChild(opt);
    }
    if (prev && promptLibrary.some((p) => p.key === prev)) sel.value = prev;
    renderPromptLibraryEntry(sel.value);
  } catch (e) {
    $("prompt-lib-desc").textContent = "提示词库加载失败：" + e.message;
    $("prompt-lib-text").value = "";
  }
}

$("prompt-lib-select").addEventListener("change", () => {
  renderPromptLibraryEntry($("prompt-lib-select").value);
});

// ---------------------------------------------------------------------------
// 目录/文件选择弹窗（服务端目录浏览；与 qa-r / q-a-factual 同款交互）
// 目标：{ mode: "dir"|"file", input?, multi?, onChoose? }
// ---------------------------------------------------------------------------

let pickTarget = null;
let pickCurrentDir = "";

function joinDirPath(dir, name) {
  return dir + (dir.endsWith("/") || dir.endsWith("\\") ? "" : "/") + name;
}

/** 路径写入输入框：同步设置 + 触发既有 change 监听（输出目录会因此自动重扫） */
function setPickedPath(el, value) {
  if (!el) return;
  el.value = value;
  scheduleSave();
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** 弹窗起始目录：优先沿用输入框中的路径（服务端会把文件路径归一为其所在目录） */
function pickerStartDir(target) {
  if (target.multi) {
    const paths = fileRows();
    if (paths.length) return paths[paths.length - 1]; // 连续多选通常从上一文件所在目录继续
  }
  const typed = target.input ? target.input.value.trim() : "";
  if (typed) return typed;
  return $("scan-root").value.trim() || $("output-dir").value.trim() || $("browse-md").value.trim() || "/";
}

async function loadPickDir(dir) {
  const mode = pickTarget && pickTarget.mode === "dir" ? "dir" : "file";
  try {
    const r = await api("/api/list-dir", { dir, mode });
    pickCurrentDir = r.dir;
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
      li.addEventListener("click", () => loadPickDir(joinDirPath(r.dir, d)).catch(() => {}));
      list.appendChild(li);
    }
    const files = r.chunksFiles || r.mdFiles || [];
    for (const f of files) {
      const li = document.createElement("li");
      li.className = "pick-item file";
      li.textContent = "📄 " + f;
      li.addEventListener("click", () => onPickFile(r.dir, f));
      list.appendChild(li);
    }
    if (!r.dirs.length && !files.length) {
      const empty = document.createElement("li");
      empty.className = "pick-item";
      empty.textContent = mode === "dir" ? "（此目录没有子目录）" : "（此目录没有子目录或 -chunks.jsonl 文件）";
      list.appendChild(empty);
    }
    if (r.fallback) {
      $("pick-hint").textContent = `原路径不存在，已定位到最近的上级目录：${r.dir}`;
    } else if (mode === "dir") {
      $("pick-hint").textContent = `当前目录：${r.dir}（进入目标目录后点「选择当前目录」；隐藏目录与 "MinerU output" 已过滤）`;
    } else {
      $("pick-hint").textContent = `当前目录：${r.dir}（点 📁 进入子目录，点 📄 选择 -chunks.jsonl；隐藏目录与 "MinerU output" 已过滤）`;
    }
    return true;
  } catch (e) {
    $("pick-hint").textContent = "✗ 读取目录失败：" + e.message;
    return false;
  }
}

/** 弹窗内点击某个 -chunks.jsonl */
function onPickFile(baseDir, name) {
  const full = joinDirPath(baseDir, name);
  const target = pickTarget;
  if (!target) return;
  if (target.multi) {
    // 连续多选：逐行追加，弹窗保持打开（与 qa-r 的 -qa.jsonl 多选一致）
    const added = appendFileRow(full);
    $("pick-hint").textContent = added
      ? `✔ 已追加第 ${fileRows().length} 行：${name}（可继续选择，或点「关闭」）`
      : `已在列表中（未重复添加）：${name}`;
    return;
  }
  if (target.mode === "file" && target.input) {
    setPickedPath(target.input, full);
    const cb = target.onChoose;
    closePicker();
    if (typeof cb === "function") cb(full);
    return;
  }
  $("pick-hint").textContent = `已选文件：${name}（目录选择模式下请点 📁 进入目标目录后按「选择当前目录」）`;
}

function openPicker(target) {
  pickTarget = target;
  const isDir = target.mode === "dir";
  $("pick-choose-btn").classList.toggle("hidden", !isDir);
  $("pick-hint").textContent = isDir
    ? "点击 📁 进入子目录，进入目标目录后点「选择当前目录」。隐藏目录与 \"MinerU output\" 已过滤。"
    : target.multi
      ? "点击 📄 逐个追加 -chunks.jsonl（路径逐行追加，可连续多选）；点 📁 进入子目录。"
      : "点击 📁 进入子目录，点击 📄 选择该 -chunks.jsonl 文件。隐藏目录与 \"MinerU output\" 已过滤。";
  $("pick-modal").classList.remove("hidden");
  loadPickDir(pickerStartDir(target)).catch(() => {});
}

function closePicker() {
  $("pick-modal").classList.add("hidden");
}

$("pick-choose-btn").addEventListener("click", async () => {
  if (!pickTarget || pickTarget.mode !== "dir" || !pickTarget.input) return;
  const typed = $("pick-path").value.trim();
  if (typed && typed !== pickCurrentDir) {
    const ok = await loadPickDir(typed);
    if (!ok) return; // 路径无效：保留弹窗，让用户修正
  }
  const chosen = pickCurrentDir;
  if (!chosen) return;
  setPickedPath(pickTarget.input, chosen);
  const cb = pickTarget.onChoose;
  closePicker();
  if (typeof cb === "function") cb(chosen);
});

$("pick-root-btn").addEventListener("click", () => openPicker({ mode: "dir", input: $("scan-root") }));
$("pick-outdir-btn").addEventListener("click", () => openPicker({ mode: "dir", input: $("output-dir") }));
$("browse-pick-btn").addEventListener("click", () => openPicker({ mode: "file", input: $("browse-md") }));
$("pick-files-btn").addEventListener("click", () => openPicker({ mode: "file", multi: true }));
$("pick-close-btn").addEventListener("click", closePicker);
$("pick-top-btn").addEventListener("click", () => loadPickDir("/").catch(() => {}));
$("pick-go-btn").addEventListener("click", () => loadPickDir($("pick-path").value.trim()).catch(() => {}));
$("pick-path").addEventListener("keydown", (e) => e.key === "Enter" && loadPickDir($("pick-path").value.trim()).catch(() => {}));
$("pick-modal").addEventListener("click", (e) => {
  if (e.target === $("pick-modal")) closePicker();
});

// ---------------------------------------------------------------------------
// Stage 4 人工审阅：完成审阅（工作流 → finalized）
// ---------------------------------------------------------------------------

$("workflow-finalize-btn").addEventListener("click", async () => {
  const inputPath = $("browse-md").value.trim();
  const outDir = browseData && browseData.outDir;
  if (!inputPath || !outDir) return alert("请先浏览一个结果目录");
  try {
    const r = await api("/api/workflow-finalize", { inputPath, outDir });
    $("workflow-status").textContent = `工作流状态：finalized（审阅完成 ${r.counts.reviewed}/${r.counts.total} 问；保留 ${r.counts.kept}）· ${outDir}`;
    alert(`审阅完成：已标记 ${r.counts.reviewed}/${r.counts.total} 问审阅过，工作流状态 → finalized`);
  } catch (e) {
    alert("完成审阅失败: " + e.message);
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

    const cx = document.createElement("div");
    cx.className = "about-block";
    const levels = (a.complexity && a.complexity.levels) || [];
    cx.innerHTML =
      `<b>复杂度层级</b>：[${levels.join(" / ")}] —— 三个独立生成分支；perspective/gaPair 仅为下游兼容别名。` +
      ((a.complexity && a.complexity.note) ? `<br>${a.complexity.note}` : "");
    body.appendChild(cx);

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
    defaultGaPairs = defaults.perspectives || [];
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
  loadPromptLibrary();
  loadAbout();
}

init();
