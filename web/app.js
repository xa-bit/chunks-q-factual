"use strict";

/** chunks-q-factual 前端（下游问题生成版）：模式选择 → 输入预览 → 后台 job → 多教材合并预览 + 质量控制 + 人工审阅。 */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

let defaults = {};
let providers = [];
let browseData = null;
let jobPolling = null;
let pickTarget = null;
let pickCurrentDir = "/";
let selectedQId = null;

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

function addLog(line) {
  const list = $("job-log");
  if (!list) return;
  const li = document.createElement("li");
  li.textContent = line;
  list.appendChild(li);
  list.scrollTop = list.scrollHeight;
}

// ---------------------------------------------------------------------------
// 文件/目录选择弹窗
// ---------------------------------------------------------------------------
function openPicker(target) {
  pickTarget = target;
  $("pick-modal").classList.remove("hidden");
  // 目录选择模式：显示「选择当前目录」按钮（进入目录后点击确认）
  $("pick-choose-btn").classList.toggle("hidden", target.mode !== "dir");
  const v = target.input ? target.input.value.trim() : "";
  const i = Math.max(v.lastIndexOf("/"), v.lastIndexOf("\\"));
  loadPickDir(i > 0 ? v.slice(0, i) : "/");
}
async function loadPickDir(dir) {
  try {
    const r = await api("/api/list-dir", { dir, mode: pickTarget && pickTarget.mode === "dir" ? "dir" : "file" });
    pickCurrentDir = r.dir;
    $("pick-path").value = r.dir;
    const list = $("pick-list");
    list.innerHTML = "";
    if (r.parent) {
      const up = document.createElement("li");
      up.className = "pick-item dir";
      up.textContent = "📁 ..（上一级）";
      up.addEventListener("click", () => loadPickDir(r.parent));
      list.appendChild(up);
    }
    for (const d of r.dirs) {
      const li = document.createElement("li");
      li.className = "pick-item dir";
      li.textContent = "📁 " + d;
      li.addEventListener("click", () => loadPickDir(r.dir.replace(/\/$/, "") + "/" + d));
      list.appendChild(li);
    }
    for (const f of r.files || []) {
      const li = document.createElement("li");
      li.className = "pick-item file";
      li.textContent = "📄 " + f;
      li.addEventListener("click", () => {
        if (pickTarget) {
          if (pickTarget.input) {
            pickTarget.input.value = r.dir.replace(/\/$/, "") + "/" + f;
            pickTarget.input.dispatchEvent(new Event("change", { bubbles: true }));
          }
          if (pickTarget.onPick) pickTarget.onPick(r.dir.replace(/\/$/, "") + "/" + f);
        }
        $("pick-modal").classList.add("hidden");
      });
      list.appendChild(li);
    }
    // 目录选择模式：在文件列表后追加「选择当前目录」入口，双击进入后点按钮确认
    if (pickTarget && pickTarget.mode === "dir") {
      const li = document.createElement("li");
      li.className = "pick-item dir";
      li.style.fontWeight = "600";
      li.textContent = "✅ 选择当前目录（" + r.dir + "）";
      li.addEventListener("click", () => chooseCurrentDir());
      list.appendChild(li);
    }
  } catch (e) {
    $("pick-list").innerHTML = `<li class="pick-item">加载失败：${esc(e.message)}</li>`;
  }
}
$("pick-close-btn").addEventListener("click", () => $("pick-modal").classList.add("hidden"));
$("pick-go-btn").addEventListener("click", () => loadPickDir($("pick-path").value.trim()));
$("pick-top-btn").addEventListener("click", () => loadPickDir("/"));

function bindPick(btnId, inputId, mode) {
  $(btnId).addEventListener("click", () => openPicker({ input: $(inputId), mode }));
}

/** 确认选择当前浏览的目录（dir 模式）：写入输入框或回调 onPick。 */
function chooseCurrentDir() {
  const dir = pickCurrentDir;
  if (!dir) return;
  if (pickTarget) {
    if (pickTarget.input) {
      pickTarget.input.value = dir;
      pickTarget.input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (pickTarget.onPick) pickTarget.onPick(dir);
  }
  $("pick-modal").classList.add("hidden");
}
$("pick-choose-btn").addEventListener("click", () => chooseCurrentDir());

// 浏览区「选择…」：选定目录后直接加入合并预览列表并浏览
$("browse-dir-pick").addEventListener("click", async () =>
  openPicker({
    mode: "dir",
    onPick: async (p) => {
      await addBrowseDir(p);
      doBrowse();
    },
  })
);
bindPick("pick-single-chunks", "single-chunks");
bindPick("pick-single-knowledge", "single-knowledge");
bindPick("pick-single-groups", "single-groups");
bindPick("pick-single-relations", "single-relations");
bindPick("pick-cross-groups", "cross-groups");
bindPick("pick-cross-relations", "cross-relations");
bindPick("pick-outdir", "out-dir", "dir");

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------
const MODEL_KEYS = ["primary", "judge"];
const MODEL_LABELS = { primary: "问题生成（primary）", judge: "检查（judge）" };

function renderModels(models) {
  const box = $("models-box");
  box.innerHTML = "";
  for (const key of MODEL_KEYS) {
    const m = models[key] || {};
    const providerOptions = providers.map((p) => `<option value="${esc(p.id)}" ${p.id === (m.provider || "custom") ? "selected" : ""}>${esc(p.label)}</option>`).join("");
    const div = document.createElement("div");
    div.className = "model-block";
    div.innerHTML = `
      <div class="model-head">${MODEL_LABELS[key]}</div>
      <div class="settings-grid">
        <label class="field"><span>供应商</span><select data-k="${key}" data-f="provider" class="browser-select model-provider">${providerOptions}</select></label>
        <label class="field"><span>接口地址</span><input type="text" data-k="${key}" data-f="endpoint" value="${esc(m.endpoint || "")}" style="width: 260px" /></label>
        <label class="field"><span>API Key</span><input type="text" data-k="${key}" data-f="apiKey" value="${esc(m.apiKey || "")}" style="width: 180px" /></label>
        <label class="field"><span>模型 ID</span><input type="text" data-k="${key}" data-f="modelId" value="${esc(m.modelId || "")}" style="width: 240px" /></label>
        <label class="field"><span>显示名</span><input type="text" data-k="${key}" data-f="modelName" value="${esc(m.modelName || "")}" style="width: 160px" /></label>
        <label class="field"><span>温度</span><input type="text" data-k="${key}" data-f="temperature" value="${m.temperature ?? 0.7}" style="width: 70px" /></label>
        <label class="field"><span>max tokens</span><input type="text" data-k="${key}" data-f="maxTokens" value="${m.maxTokens ?? 8192}" style="width: 90px" /></label>
        <div class="field"><span>&nbsp;</span><button class="secondary" data-test="${key}">测试</button></div>
      </div>
      <div class="model-test-out summary" data-out="${key}"></div>`;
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
  box.querySelectorAll("input, select").forEach((el) => el.addEventListener("change", scheduleSave));
}

function collectModels() {
  const out = {};
  document.querySelectorAll("#models-box [data-k]").forEach((el) => {
    const k = el.dataset.k, f = el.dataset.f;
    out[k] = out[k] || {};
    out[k][f] = f === "temperature" || f === "maxTokens" ? Number(el.value) || undefined : el.value;
  });
  return out;
}

function currentSettings() {
  return {
    language: "en",
    outputDir: $("out-dir").value.trim(),
    force: $("force").checked,
    taskConfig: {
      runName: $("run-name").value.trim(),
      context: {
        perChunkMaxChars: Number($("ctx-per-chunk").value) || 30000,
        maxContextChars: Number($("ctx-max").value) || 150000,
        maxChunksPerGroup: Number($("ctx-max-chunks").value) || 12,
        includePremise: $("ctx-premise").checked,
        includeFullEvidence: $("ctx-evidence").checked,
      },
    },
    models: collectModels(),
    pipeline: {
      questionGen: { enabled: true, modelKey: "primary" },
      generation: { individual: $("gen-individual").checked, withinGroups: $("gen-within").checked, crossGroups: true },
      questionCheck: { enabled: $("st-qcheck").checked, modelKey: "judge", batchSize: Number($("st-qcheck-bs").value) || 8 },
      formatCheck: { enabled: $("st-fmtllm").checked, modelKey: "judge", batchSize: 16 },
      qOverlap: { enabled: $("st-qoverlap").checked, modelKey: "primary", threshold: Number($("st-qoverlap-th").value) || 70, global: true, globalBatchSize: 30 },
      multiTurn: { enabled: $("st-multiturn").checked },
      selfCorrect: { enabled: false },
    },
  };
}

function applySettings(s) {
  if (!s) return;
  const c = s.taskConfig?.context || {};
  $("ctx-per-chunk").value = c.perChunkMaxChars ?? 30000;
  $("ctx-max").value = c.maxContextChars ?? 150000;
  $("ctx-max-chunks").value = c.maxChunksPerGroup ?? 12;
  $("ctx-premise").checked = c.includePremise !== false;
  $("ctx-evidence").checked = c.includeFullEvidence !== false;
  $("out-dir").value = s.outputDir || "";
  $("st-qcheck").checked = s.pipeline?.questionCheck?.enabled === true;
  $("st-fmtllm").checked = s.pipeline?.formatCheck?.enabled === true;
  $("st-qoverlap").checked = s.pipeline?.qOverlap?.enabled === true;
  $("st-multiturn").checked = s.pipeline?.multiTurn?.enabled === true;
  renderModels(s.models || {});
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    api("/api/settings", { settings: currentSettings() }).catch(() => {});
  }, 600);
}

// ---------------------------------------------------------------------------
// 模式与输入
// ---------------------------------------------------------------------------
function currentMode() {
  return document.querySelector('input[name="mode"]:checked').value;
}
document.querySelectorAll('input[name="mode"]').forEach((el) =>
  el.addEventListener("change", () => {
    $("single-box").classList.toggle("hidden", currentMode() !== "single");
    $("cross-box").classList.toggle("hidden", currentMode() !== "cross");
  })
);

function addCrossDocRow(d = {}) {
  const row = document.createElement("div");
  row.className = "files-row";
  row.innerHTML = `
    <input type="text" data-f="chunksPath" placeholder="chunks jsonl 路径" value="${esc(d.chunksPath || "")}" style="flex: 2" />
    <input type="text" data-f="knowledgePath" placeholder="knowledge jsonl 路径" value="${esc(d.knowledgePath || "")}" style="flex: 2" />
    <button class="secondary mini" data-del type="button">删除</button>`;
  row.querySelector("[data-del]").addEventListener("click", () => row.remove());
  $("cross-docs").appendChild(row);
}
$("cross-add-btn").addEventListener("click", () => addCrossDocRow());

function collectDocuments() {
  if (currentMode() === "single") {
    return [{ chunksPath: $("single-chunks").value.trim(), knowledgePath: $("single-knowledge").value.trim() }];
  }
  return [...document.querySelectorAll("#cross-docs .files-row")]
    .map((row) => ({
      chunksPath: row.querySelector('[data-f="chunksPath"]').value.trim(),
      knowledgePath: row.querySelector('[data-f="knowledgePath"]').value.trim(),
    }))
    .filter((d) => d.chunksPath || d.knowledgePath);
}

function groupsPathFor(mode) {
  return mode === "cross" ? $("cross-groups").value.trim() : $("single-groups").value.trim();
}
function relationsPathFor(mode) {
  return mode === "cross" ? $("cross-relations").value.trim() : $("single-relations").value.trim();
}
function onlyTypesFor(mode) {
  if (mode === "cross") return ["cross_document_group"];
  const t = [];
  if ($("gen-individual").checked) t.push("individual");
  if ($("gen-within").checked) t.push("within_document_group");
  return t.length ? t : null;
}

$("preview-btn").addEventListener("click", async () => {
  const mode = currentMode();
  const documents = collectDocuments();
  if (!documents.length) return alert("请先填写输入文件");
  $("preview-box").classList.remove("hidden");
  $("preview-box").innerHTML = '<p class="hint">预览中…（零 LLM）</p>';
  try {
    const r = await api("/api/input-preview", { mode, documents, groupsPath: groupsPathFor(mode), relationsPath: relationsPathFor(mode) });
    const c = r.validation.counts;
    const rows = [];
    for (const [type, info] of Object.entries(r.plans.byType || {})) {
      rows.push(`<tr><td>${type}</td><td>${info.plans}</td><td>${info.ready}</td></tr>`);
    }
    const kd = Object.entries(r.knowledgeDispositions || {}).map(([k, v]) => `${k}: ${v}`).join(" · ");
    $("preview-box").innerHTML = `
      <p class="hint">✓ 校验通过（${c.documents} 教材 · ${c.chunks} chunks · ${c.knowledgePoints} 知识点 · 群 ${c.groupsInput}，accepted ${c.groupsAccepted} / rejected ${c.groupsRejected} · 无源 chunk 知识点 ${c.nodesWithoutChunk}）</p>
      <p class="hint">上游评估分布：${kd || "（无）"} · 预计模型调用：约 ${r.estimatedCalls} 次</p>
      <table class="stats-table"><thead><tr><th>生成类型</th><th>计划</th><th>上下文就绪</th></tr></thead><tbody>${rows.join("")}</tbody></table>
      ${r.invalidGroups.length ? `<p class="hint">⚠ 无效群 ${r.invalidGroups.length} 个（不生成）：${r.invalidGroups.map((g) => `${g.groupId}（${g.problems.map((p) => p.detail).join("; ")}）`).join("；")}</p>` : ""}`;
  } catch (e) {
    $("preview-box").innerHTML = `<p class="hint">✗ ${esc(e.message)}</p>`;
  }
});

// ---------------------------------------------------------------------------
// 处理（后台 job）
// ---------------------------------------------------------------------------
$("process-btn").addEventListener("click", async () => {
  const mode = currentMode();
  const documents = collectDocuments();
  const settings = currentSettings();
  const outDir = $("out-dir").value.trim();
  const runName = $("run-name").value.trim();
  if (!documents.length) return alert("请先填写输入文件");
  if (!outDir) return alert("请填写输出目录");
  $("process-btn").disabled = true;
  $("stop-btn").classList.remove("hidden");
  $("job-log").innerHTML = "";
  try {
    const r = await api("/api/process", {
      mode, documents, groupsPath: groupsPathFor(mode), relationsPath: relationsPathFor(mode),
      outDir, run: runName, onlyTypes: onlyTypesFor(mode), settings, force: $("force").checked, async: true,
    });
    if (r.skipped) {
      addLog("已跳过：" + r.reason);
      $("process-btn").disabled = false;
      $("stop-btn").classList.add("hidden");
      return;
    }
    addLog(`job ${r.jobId} 已启动`);
    $("process-log").innerHTML = "";
    startPolling(outDir);
  } catch (e) {
    addLog("✗ 启动失败: " + e.message);
    $("process-btn").disabled = false;
    $("stop-btn").classList.add("hidden");
  }
});

$("stop-btn").addEventListener("click", async () => {
  try { await api("/api/stop", {}); addLog("已请求停止…"); } catch (e) { addLog("停止失败: " + e.message); }
});

let jobOutDir = "";
function startPolling(outDir) {
  if (outDir) jobOutDir = outDir;
  clearInterval(jobPolling);
  jobPolling = setInterval(async () => {
    try {
      const r = await api("/api/job-status", {});
      const logList = $("job-log");
      if (r.logs) {
        const existing = logList.childElementCount;
        r.logs.slice(existing).forEach((l) => addLog(l));
      }
      if (!r.running) {
        clearInterval(jobPolling);
        jobPolling = null;
        $("process-btn").disabled = false;
        $("stop-btn").classList.add("hidden");
        if (r.error) {
          addLog("✗ 任务失败: " + r.error);
        } else if (r.result) {
          const st = r.result.stats || {};
          addLog(`✔ 完成：${st.generated || 0} 问（保留 ${st.kept || 0}）· run=${r.result.run} → ${r.result.outDir}`);
          addBrowseDir(jobOutDir);
          $("browse-outdir").value = jobOutDir;
          doBrowse();
        }
      }
    } catch { /* 忽略轮询错误 */ }
  }, 2000);
}

// ---------------------------------------------------------------------------
// 浏览：多目录合并 + 质量控制筛选 + 单问详情 + 人工审阅
// ---------------------------------------------------------------------------
const BROWSE_DIRS_KEY = "cqf-browse-dirs";

/** 清单条目：{dir, enabled}。兼容旧版字符串数组存储（迁移为 enabled:true）。 */
function browseDirs() {
  try {
    const raw = JSON.parse(localStorage.getItem(BROWSE_DIRS_KEY) || "[]");
    return raw.map((x) => (typeof x === "string" ? { dir: x, enabled: true } : { dir: x.dir, enabled: x.enabled !== false }));
  } catch { return []; }
}
function saveBrowseDirs(entries) {
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    if (!e.dir || seen.has(e.dir)) continue;
    seen.add(e.dir);
    out.push({ dir: e.dir, enabled: e.enabled !== false });
  }
  localStorage.setItem(BROWSE_DIRS_KEY, JSON.stringify(out));
}

/** 添加目录：自动识别（含递归）下方全部产物目录，展开为具体目录清单（替代父目录本身）。 */
async function addBrowseDir(root) {
  const d = String(root || "").trim();
  if (!d) return;
  let detected = null;
  try {
    const r = await api("/api/scan-q-dirs", { dir: d });
    detected = r.dirs || [];
  } catch (e) {
    alert("扫描失败: " + e.message);
    return;
  }
  const entries = browseDirs();
  if (!detected.length) {
    // 未识别到产物子目录：把输入目录本身作为条目（按原行为）
    if (!entries.some((e) => e.dir === d)) entries.push({ dir: d, enabled: true });
    saveBrowseDirs(entries);
    renderBrowseDirs();
    alert(`在 ${d} 下未识别到问题产物目录——已按原目录添加（浏览时若无产物会提示）。`);
    return;
  }
  // 用识别到的具体目录替换清单中被其覆盖的条目（父目录本身 + 已是其子目录的旧条目）
  const rootKey = d.replace(/\/$/, "");
  const kept = entries.filter((e) => !e.dir.startsWith(rootKey) && !detected.some((dd) => e.dir === dd));
  for (const dd of detected) kept.push({ dir: dd, enabled: true });
  saveBrowseDirs(kept);
  renderBrowseDirs();
}

function renderBrowseDirs() {
  const box = $("browse-dirs");
  const entries = browseDirs();
  if (!entries.length) {
    box.innerHTML = '<p class="hint">尚未添加输出目录——点「选择…」后确认目录（自动识别下方全部产物目录），或粘贴路径点「添加目录」。</p>';
    return;
  }
  box.innerHTML = `<p class="hint">产物目录清单（${entries.filter((e) => e.enabled).length}/${entries.length} 参与合并预览；勾选控制是否纳入，✗ 移除）：</p>`;
  entries.forEach((e) => {
    const li = document.createElement("div");
    li.className = "files-row";
    li.innerHTML = `<label class="checkbox-field" style="flex:1"><input type="checkbox" data-dir="${esc(e.dir)}" ${e.enabled ? "checked" : ""} /> 📁 ${esc(e.dir)}</label>`;
    li.querySelector("input").addEventListener("change", (ev) => {
      const ent = browseDirs().find((x) => x.dir === e.dir);
      if (ent) {
        ent.enabled = ev.target.checked;
        saveBrowseDirs(browseDirs().map((x) => (x.dir === e.dir ? { ...x, enabled: ev.target.checked } : x)));
      }
    });
    const btn = document.createElement("button");
    btn.className = "secondary mini";
    btn.type = "button";
    btn.textContent = "✗";
    btn.addEventListener("click", () => {
      saveBrowseDirs(browseDirs().filter((x) => x.dir !== e.dir));
      renderBrowseDirs();
    });
    li.appendChild(btn);
    box.appendChild(li);
  });
}

$("browse-dir-add").addEventListener("click", async () => {
  const v = $("browse-dir-input").value.trim();
  if (!v) return alert("请填写目录路径");
  $("browse-dir-add").disabled = true;
  try {
    await addBrowseDir(v);
    $("browse-dir-input").value = "";
    doBrowse();
  } finally {
    $("browse-dir-add").disabled = false;
  }
});
$("browse-dir-clear").addEventListener("click", () => {
  saveBrowseDirs([]);
  renderBrowseDirs();
});

$("browse-btn").addEventListener("click", () => doBrowse());
$("browse-type").addEventListener("change", () => renderBrowse());
$("browse-status").addEventListener("change", () => renderBrowse());
$("browse-qc").addEventListener("change", () => renderBrowse());
$("browse-run").addEventListener("change", () => renderBrowse());
if ($("browse-view")) $("browse-view").addEventListener("change", () => renderBrowse());

async function doBrowse() {
  const enabled = browseDirs().filter((e) => e.enabled).map((e) => e.dir);
  const single = $("browse-outdir") && $("browse-outdir").value.trim();
  const outDirs = enabled.length ? enabled : single ? [single] : [];
  if (!outDirs.length) return alert("清单中没有勾选任何产物目录——请勾选或重新添加");
  try {
    browseData = await api("/api/browse", { outDirs });
    const sel = $("browse-run");
    const prev = sel.value;
    sel.innerHTML = '<option value="">全部 run</option>';
    for (const o of browseData.origins || []) {
      const opt = document.createElement("option");
      opt.value = o.run;
      opt.textContent = `${o.run}（${o.kept}/${o.total}）`;
      sel.appendChild(opt);
    }
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    renderBrowse();
  } catch (e) {
    alert("浏览失败: " + e.message);
  }
}

const TYPE_LABEL = { individual: "Individual", within_document_group: "教材内群", cross_document_group: "跨教材群" };
/** KaTeX 就地编译（$...$、$$...$$、\(...\)）；无公式或库缺失时保持原文。 */
function typesetMath(el) {
  if (!el || !window.renderMathInElement) return;
  const t = el.textContent || "";
  if (!t.includes("$") && !t.includes("\\(")) return;
  try {
    renderMathInElement(el, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false },
        { left: "\\(", right: "\\)", display: false },
      ],
      // chunk 原文在 <pre> 里——不能忽略 pre，否则公式不渲染
      ignoredTags: ["script", "noscript", "style", "textarea", "code", "option"],
      throwOnError: false,
    });
  } catch { /* 渲染失败保留原文 */ }
}
/** 折叠内容懒渲染：首次展开（如 chunk 原文）时才编译公式，避免整页上千公式 upfront 渲染。 */
function lazyMath(detailsEl) {
  if (!detailsEl || detailsEl.dataset.mathLazy) return;
  detailsEl.dataset.mathLazy = "1";
  detailsEl.addEventListener("toggle", () => {
    if (detailsEl.open && !detailsEl.dataset.mathDone) {
      detailsEl.dataset.mathDone = "1";
      typesetMath(detailsEl);
    }
  });
}
const MR_LABEL = { accepted: "✅ 已接受", rejected: "🚫 已拒绝", edited: "✏️ 已编辑" };

function qcFailReason(q) {
  if (q.excludedBy === "format" || (q.formatCheck && q.formatCheck.ok === false)) {
    return `格式自查：${q.exclusionReason || (q.formatCheck.hits || []).join("；")}`;
  }
  if (q.excludedBy === "formatLlm" || (q.formatLlm && q.formatLlm.keep === false)) {
    return `格式自查（LLM）：${q.exclusionReason || q.formatLlm.issue || q.formatLlm.reason || ""}`;
  }
  if (q.excludedBy === "qCheck" || (q.qCheck && q.qCheck.keep === false)) {
    const scorePart = q.qCheck && q.qCheck.score != null ? `score ${q.qCheck.score}/5 · ` : "";
    return `Q 检查（质量分析）：${scorePart}${q.exclusionReason || (q.qCheck && q.qCheck.reason) || ""}`;
  }
  if (q.excludedBy === "overlapGlobal" || q.excludedBy === "overlap" || (q.qOverlapGlobal && q.qOverlapGlobal.keep === false)) {
    const o = q.qOverlapGlobal || q.qOverlap || {};
    return `重合度：${o.overlap != null ? o.overlap + "%" : ""}${o.reason ? " · " + o.reason : ""}`;
  }
  if (q.excludedBy === "manual") return "人工拒绝";
  return null;
}

function qcMatch(q, filter) {
  const failed = q.excluded && ["format", "formatLlm", "qCheck", "overlapGlobal", "overlap", "manual"].includes(q.excludedBy);
  if (filter === "failed") return failed;
  if (filter === "format") return failed && (q.excludedBy === "format" || q.excludedBy === "formatLlm" || (q.formatCheck && q.formatCheck.ok === false) || (q.formatLlm && q.formatLlm.keep === false));
  if (filter === "qcheck") return failed && (q.excludedBy === "qCheck" || (q.qCheck && q.qCheck.keep === false));
  if (filter === "overlap") return failed && (q.excludedBy === "overlapGlobal" || q.excludedBy === "overlap" || (q.qOverlapGlobal && q.qOverlapGlobal.keep === false));
  if (filter === "manual") return q.excludedBy === "manual";
  if (filter === "passed") return !failed;
  if (filter === "unchecked") return !q.qCheck;
  return true;
}

/** 问题覆盖的 chunk 键集合（<doc>::<chunk>），无 knowledgeTargets 时回退 sourceContexts。 */
function chunkKeysOf(q) {
  const keys = new Set((q.knowledgeTargets || []).map((t) => String(t).split("::").slice(0, 2).join("::")));
  if (!keys.size) for (const sc of q.sourceContexts || []) keys.add(`${sc.documentId}::${sc.chunkId}`);
  return keys;
}
/** 知识点序号（K 数字），用于 chunk 内排序。 */
function kpNumber(q) {
  const t = (q.knowledgeTargets || [])[0] || "";
  const m = String(t).match(/::K?(\d+)$/);
  return m ? Number(m[1]) : 9999;
}
/** 知识点类型中文标签。 */
const KT_LABEL = { definition: "定义", fact: "事实", concept: "概念", process: "过程", relationship: "关系", principle: "原理", quantitative: "定量", formula_based: "公式", generalization: "概括", example: "实例" };
function ktLabel(t) { return KT_LABEL[t] || t || ""; }

function renderBrowse() {
  if (!browseData) return;
  const type = $("browse-type").value;
  const status = $("browse-status").value;
  const qc = $("browse-qc").value;
  const runF = $("browse-run").value;
  const view = $("browse-view") ? $("browse-view").value : "";
  let list = browseData.questions.filter((q) => {
    if (type && q.generationType !== type) return false;
    if (runF && (!q._origin || q._origin.run !== runF)) return false;
    if (status === "kept" && q.excluded) return false;
    if (status === "excluded" && !q.excluded) return false;
    if (qc && !qcMatch(q, qc)) return false;
    return true;
  });
  const qs = browseData.qcSummary || {};
  $("qc-summary").textContent =
    `质控汇总：格式自查未通过 ${qs.formatFailed || 0}（规则）+ ${qs.formatLlmFailed || 0}（LLM） · Q 检查未通过 ${qs.qCheckFailed || 0}（已跑 Q 检查的问题 ${qs.qChecked || 0}） · 重合度未通过 ${qs.overlapFailed || 0} · 人工拒绝 ${qs.manualRejected || 0}`;
  const shown = view === "single" ? list.filter((q) => chunkKeysOf(q).size <= 1).length
    : view === "multi" ? list.filter((q) => chunkKeysOf(q).size > 1).length
    : list.length;
  $("workflow-status").textContent = `合并预览：${browseData.totalQuestions} 问（保留 ${browseData.keptQuestions}）· ${type ? "类型 " + type + " · " : ""}${qc ? "质控 " + qc + " · " : ""}当前显示 ${shown} 问`;

  const box = $("browse-list");
  box.innerHTML = "";
  if (view === "single") return renderChunkView(box, list);
  if (view === "multi") list = list.filter((q) => chunkKeysOf(q).size > 1);
  if (!list.length) {
    box.innerHTML = '<p class="hint">（无匹配问题——调整筛选条件，或点上方按钮运行质控检查）</p>';
    return;
  }
  const ol = document.createElement("ol");
  ol.className = "q-list";
  list.forEach((q) => ol.appendChild(buildQItem(q)));
  box.appendChild(ol);
}

/** 单条问题项（平铺 / chunk 视角共用）。 */
function buildQItem(q, opts = {}) {
  const li = document.createElement("li");
  li.className = "q-item" + (q.excluded ? " excluded" : "");
  li.dataset.qid = q.id;

  const line = document.createElement("div");
  const badge = document.createElement("span");
  badge.className = "ga-badge";
  badge.textContent = TYPE_LABEL[q.generationType] || q.generationType;
  line.appendChild(badge);
  const src = document.createElement("span");
  src.className = "hint";
  src.textContent = q._origin ? ` [${q._origin.run}]` : "";
  line.appendChild(src);
  if (q.manualReview) {
    const mr = document.createElement("span");
    mr.className = "mr-badge mr-" + q.manualReview;
    mr.textContent = MR_LABEL[q.manualReview] || q.manualReview;
    line.appendChild(mr);
  }
  if (q.excluded) {
    const m = document.createElement("span");
    m.className = "excluded-mark";
    m.textContent = " ✗ 已剔除";
    line.appendChild(m);
  }
  const span = document.createElement("span");
  span.textContent = " " + q.question;
  line.appendChild(span);
  li.appendChild(line);
  if ((q.question || "").includes("$")) typesetMath(line);

  // 单 chunk 视角：问题下方直接给出知识点命题行
  if (opts.inlineKp) {
    const kmap = (browseData && browseData.knowledgeMap) || {};
    for (const nodeId of q.knowledgeTargets || []) {
      const kp = kmap[nodeId];
      const p = document.createElement("p");
      p.className = "q-kp-line";
      if (kp) p.innerHTML = `↳ <span class="kp-type">${esc(ktLabel(kp.knowledgeType))}</span><span class="kp-id">${esc(kp.id)}</span>${esc(kp.proposition)}`;
      else p.innerHTML = `↳ <span class="kp-id">${esc(nodeId)}</span>`;
      li.appendChild(p);
      if (kp && (kp.proposition || "").includes("$")) typesetMath(p);
    }
  }

  // 质控结果行（失败原因直接列出）
  const reason = qcFailReason(q);
  const chip = document.createElement("div");
  chip.className = "qcheck-chip";
  const parts = [];
  if (reason) parts.push(`⚠ ${reason}`);
  parts.push(`Q 检查：${q.qCheck && (q.qCheck.keep !== undefined || q.qCheck.score != null) ? (q.qCheck.keep === false ? "未通过" : "通过") : "未运行"}${q.qCheck && q.qCheck.reason ? " · " + q.qCheck.reason : ""}`);
  if (q.formatCheck) parts.push(`格式：${q.formatCheck.ok === false ? "✗ " + (q.formatCheck.hits || []).join("；") : "✓"}`);
  if (!opts.inlineKp) parts.push(`targets: ${(q.knowledgeTargets || []).join(", ") || "—"}`);
  parts.push(`docs: ${(q.documentIds || []).join(", ")}`);
  if (q.tokens && Number.isFinite(q.tokens.totalTokens)) parts.push(`tokens: ${q.tokens.totalTokens}`);
  chip.textContent = parts.join("　");
  li.appendChild(chip);

  // 详情切换 + 审阅动作
  const actions = document.createElement("div");
  actions.className = "review-actions";
  const mk = (label, fn) => {
    const b = document.createElement("button");
    b.className = "secondary mini";
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", fn);
    return b;
  };
  actions.appendChild(mk("🔎 单问详情", () => toggleDetail(q)));
  actions.appendChild(mk("✓ 接受", async () => reviewAction(q, "accept")));
  actions.appendChild(mk("✗ 拒绝", async () => reviewAction(q, "reject")));
  actions.appendChild(mk("✏ 编辑", async () => {
    const next = prompt("编辑问题（保持自包含、不引用来源文档）：", q.question);
    if (next === null || !next.trim()) return;
    reviewAction(q, "edit", next.trim());
  }));
  li.appendChild(actions);

  if (selectedQId === q.id) li.appendChild(buildDetail(q));
  return li;
}

/**
 * 单 chunk 视角：知识点来自同一 chunk 的问题按 chunk 分组——先展示 chunk
 * （头部 + 可展开原文），其下列出该 chunk 的全部问题（带命题行与审阅动作）。
 */
function renderChunkView(box, pool) {
  const groups = new Map();
  for (const q of pool) {
    const keys = chunkKeysOf(q);
    if (keys.size > 1) continue;
    const key = keys.size ? [...keys][0] : "—::—";
    if (!groups.has(key)) groups.set(key, { questions: [], doc: key.split("::")[0], chunkId: key.split("::")[1] });
    groups.get(key).questions.push(q);
  }
  const sorted = [...groups.entries()].sort((a, b) => {
    const [, ga] = a, [, gb] = b;
    return ga.doc.localeCompare(gb.doc) || String(ga.chunkId).localeCompare(String(gb.chunkId), undefined, { numeric: true });
  });
  if (!sorted.length) {
    box.innerHTML = '<p class="hint">（无单 chunk 问题——当前筛选下全部为多 chunks 问题，请切换视角）</p>';
    return;
  }
  for (const [key, g] of sorted) {
    g.questions.sort((a, b) => kpNumber(a) - kpNumber(b) || String(a.id).localeCompare(String(b.id)));
    const grp = document.createElement("details");
    grp.className = "chunk-group";
    grp.open = true;
    const q0 = g.questions.find((q) => (q.sourceContexts || []).some((s) => `${s.documentId}::${s.chunkId}` === key)) || g.questions[0];
    const sc = (q0.sourceContexts || []).find((s) => `${s.documentId}::${s.chunkId}` === key) || {};
    const chap = (sc.chapterPath || []).join(" > ");
    const sum = document.createElement("summary");
    sum.innerHTML = `📄 <span class="chunk-doc">${esc(sc.documentTitle || sc.documentId || g.doc)}</span> · ${esc(g.chunkId)}${chap ? ` · ${esc(chap)}` : ""} <span class="hint">· ${g.questions.length} 问</span>`;
    grp.appendChild(sum);
    if (sc.content) {
      const cc = document.createElement("details");
      cc.className = "chunk-card";
      const cs = document.createElement("summary");
      cs.textContent = "chunk 原文";
      cc.appendChild(cs);
      const pre = document.createElement("pre");
      pre.textContent = sc.content;
      cc.appendChild(pre);
      grp.appendChild(cc);
      if ((sc.content || "").includes("$")) lazyMath(cc);
    }
    const ol = document.createElement("ol");
    ol.className = "q-list";
    for (const q of g.questions) ol.appendChild(buildQItem(q, { inlineKp: true }));
    grp.appendChild(ol);
    box.appendChild(grp);
  }
  const head = document.createElement("p");
  head.className = "hint";
  head.textContent = `单 chunk 视角：${sorted.length} 个 chunk · ${pool.filter((q) => chunkKeysOf(q).size <= 1).length} 问（跨 chunk 问题 ${pool.length - pool.filter((q) => chunkKeysOf(q).size <= 1).length} 问见「多 chunks」视角）`;
  box.insertBefore(head, box.firstChild);
}

/** 单问详情面板：完整元数据 + 各教材来源上下文 + 质控结果。 */
function buildDetail(q) {
  const det = document.createElement("div");
  det.className = "premise-box";
  const info = [];
  info.push(`id: ${q.id}`);
  info.push(`generationType: ${q.generationType} · scope: ${q.scope}`);
  info.push(`plan: ${q.planId || "—"}`);
  if (q.groupId) info.push(`group: ${q.groupId}${q.groupTitle ? `（${q.groupTitle}）` : ""}`);
  info.push(`知识目标: ${(q.knowledgeTargets || []).join(", ") || "—"}`);
  info.push(`教材: ${(q.documentIds || []).join(", ") || "—"}`);
  info.push(`chunks: ${(q.chunkRefs || []).map((c) => c.chunkId).join(", ") || "—"}`);
  if (q.evidence && q.evidence.quote) info.push(`证据: ${q.evidence.quote}`);
  if (q.tokens && Number.isFinite(q.tokens.totalTokens)) info.push(`tokens: ${q.tokens.totalTokens}（p ${q.tokens.promptTokens} + c ${q.tokens.completionTokens}）`);
  const reason = qcFailReason(q);
  if (reason) info.push(`⚠ 未通过原因: ${reason}`);
  const head = document.createElement("p");
  head.className = "hint";
  head.textContent = info.join(" · ");
  det.appendChild(head);
  // 依据知识点卡片（解析命题；knowledgeMap 由 browse 接口返回）
  const targets = q.knowledgeTargets || [];
  if (targets.length) {
    const kmap = (browseData && browseData.knowledgeMap) || {};
    const kh = document.createElement("div");
    kh.className = "sec-title";
    kh.textContent = `依据知识点（${targets.length}）`;
    det.appendChild(kh);
    const kpList = document.createElement("div");
    kpList.className = "kp-list";
    for (const nodeId of targets) {
      const kp = kmap[nodeId];
      const card = document.createElement("div");
      card.className = "kp-card" + (kp ? "" : " kp-missing");
      if (kp) {
        card.innerHTML = `${kp.knowledgeType ? `<span class="kp-type">${esc(ktLabel(kp.knowledgeType))}</span>` : ""}<span class="kp-id">${esc(kp.id)}</span><span class="kp-prop">${esc(kp.proposition)}</span>`;
        card.title = nodeId;
      } else {
        card.innerHTML = `<span class="kp-id">${esc(nodeId)}</span>`;
      }
      kpList.appendChild(card);
    }
    det.appendChild(kpList);
  }
  const scs = q.sourceContexts || [];
  for (const sc of scs) {
    const p = document.createElement("div");
    p.className = "source-context";
    p.innerHTML = `<b>${esc(sc.documentTitle || sc.documentId)}</b> · chunk ${esc(sc.chunkId)} · ${esc((sc.chapterPath || []).join(" > "))}${sc.truncated ? " · 截断" : ""}`;
    const pre = document.createElement("pre");
    pre.style.maxHeight = "240px";
    pre.style.overflow = "auto";
    pre.textContent = sc.content;
    p.appendChild(pre);
    det.appendChild(p);
    if ((sc.content || "").includes("$")) typesetMath(p);
  }
  if (!scs.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "（无来源上下文记录——旧产物）";
    det.appendChild(p);
  }
  return det;
}

function toggleDetail(q) {
  selectedQId = selectedQId === q.id ? null : q.id;
  renderBrowse();
  const el = document.querySelector(`[data-qid="${CSS.escape(q.id)}"]`);
  if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function reviewAction(q, action, question) {
  if (!q._origin) return alert("该问题无来源信息（旧产物），无法定位审阅");
  try {
    const r = await api("/api/question-review", { outDir: q._origin.outDir, run: q._origin.run, id: q.id, action, question });
    $("browse-summary").textContent = `${r.id} ${action} 成功（该 run 保留 ${r.counts.kept}/${r.counts.total}）`;
    await doBrowse();
  } catch (e) {
    alert("操作失败: " + e.message);
  }
}

// ---------------------------------------------------------------------------
// 质量控制运行按钮（format 即时 / qcheck、overlap 走 LLM）
// ---------------------------------------------------------------------------
function qcTargetOrigins() {
  const runF = $("browse-run").value;
  const origins = (browseData && browseData.origins) || [];
  return runF ? origins.filter((o) => o.run === runF) : origins;
}

async function runQcAll(kind, btn) {
  const targets = qcTargetOrigins();
  if (!targets.length) return alert("请先浏览（添加目录并刷新）");
  if (kind !== "format" && !confirm(`将对 ${targets.length} 个 run 运行 ${kind === "qcheck" ? "Q 检查（judge LLM 打分，低于阈值的问题将被剔除并给出原因）" : "重合度复核"}，确认？`)) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = "运行中…";
  const agg = { checked: 0, flagged: 0, failures: [] };
  try {
    const originErrors = [];
    for (const o of targets) {
      $("qc-summary").textContent = `正在运行 ${kind}：${o.run} …`;
      try {
        const r = await api("/api/qc-run", { outDir: o.outDir, run: o.run, kind, settings: currentSettings() });
        agg.checked += r.checked;
        agg.flagged += r.flagged;
        agg.failures.push(...r.failures);
        if (r.checked === 0) originErrors.push(`${o.run}: 检查了 0 问`);
      } catch (e) {
        originErrors.push(`${o.run}: ${e.message}`);
      }
    }
    if (originErrors.length) {
      $("qc-summary").textContent = `${kind} 未完成——${originErrors.join("；")}`;
      alert(`${kind} 未完成：\n${originErrors.join("\n")}`);
    } else {
      $("qc-summary").textContent = `${kind} 完成：检查 ${agg.checked} 问，未通过 ${agg.flagged}（原因已逐问列出，已自动切换到「未通过」筛选）`;
    }
    await doBrowse();
    $("browse-qc").value = kind === "qcheck" ? "qcheck" : "failed";
    renderBrowse();
  } catch (e) {
    alert(`${kind} 失败: ` + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}
$("qc-format-btn").addEventListener("click", () => runQcAll("format", $("qc-format-btn")));
$("qc-qcheck-btn").addEventListener("click", () => runQcAll("qcheck", $("qc-qcheck-btn")));
$("qc-overlap-btn").addEventListener("click", () => runQcAll("overlap", $("qc-overlap-btn")));

$("workflow-finalize-btn").addEventListener("click", async () => {
  const runF = $("browse-run").value;
  const targets = qcTargetOrigins();
  if (!targets.length) return alert("请先浏览一个结果");
  if (targets.length > 1) return alert("多个 run 合并预览时无法批量定稿——请先在「run 筛选」选择单个 run");
  const o = targets[0];
  try {
    const r = await api("/api/workflow-finalize", { outDir: o.outDir, run: o.run });
    alert(`审阅完成：reviewed ${r.counts.reviewed}/${r.counts.total}，工作流 → finalized`);
    doBrowse();
  } catch (e) {
    alert("完成审阅失败: " + e.message);
  }
});

$("selfcorrect-run-btn").addEventListener("click", async () => {
  const targets = qcTargetOrigins();
  if (!targets.length) return alert("请先浏览一个结果");
  if (targets.length > 1) return alert("多个 run 合并预览时无法批量自查纠错——请先在「run 筛选」选择单个 run");
  const o = targets[0];
  const btn = $("selfcorrect-run-btn");
  btn.disabled = true;
  btn.textContent = "自查纠错运行中…";
  try {
    const r = await api("/api/self-correct", { outDir: o.outDir, run: o.run, settings: currentSettings() });
    $("browse-summary").textContent = `自查纠错完成：${r.before.selfCheckRejected || 0} 问重跑 → 保留 ${r.keptQuestions}/${r.totalQuestions} · 报告 ${r.correctionPath}`;
    await doBrowse();
  } catch (e) {
    alert("自查纠错失败: " + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "自查纠错（对当前 run）";
  }
});

// ---------------------------------------------------------------------------
// 提示词库 / 预览
// ---------------------------------------------------------------------------
async function loadPromptLibrary() {
  try {
    const r = await api("/api/prompts", {});
    const sel = $("prompt-lib-select");
    sel.innerHTML = "";
    for (const p of r.prompts) {
      const opt = document.createElement("option");
      opt.value = p.key;
      opt.textContent = p.title;
      sel.appendChild(opt);
    }
    const render = () => {
      const item = r.prompts.find((p) => p.key === sel.value) || r.prompts[0];
      if (!item) return;
      $("prompt-lib-desc").textContent = `${item.description}${item.stage ? ` 阶段：${item.stage}。` : ""}${item.status ? ` 状态：${item.status}。` : ""} 占位符：${(item.placeholders || []).map((x) => `{{${x}}}`).join(" ") || "无"}。`;
      $("prompt-lib-text").value = item.content || "";
      $("prompt-lib-summary").textContent = `${item.chars} 字符`;
    };
    sel.addEventListener("change", render);
    render();
  } catch (e) {
    $("prompt-lib-desc").textContent = "提示词库加载失败：" + e.message;
  }
}

$("pprev-btn").addEventListener("click", async () => {
  const outDir = $("out-dir").value.trim();
  if (!outDir) return alert("请先填写输出目录");
  try {
    const r = await api("/api/prompt-preview", { run: $("run-name").value.trim() || "preview", outDir, settings: currentSettings() });
    $("pprev-path").textContent = "已写出：" + r.path;
  } catch (e) {
    alert("预览失败: " + e.message);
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
    flow.innerHTML = "<b>运行流程</b>";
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
    ga.innerHTML = `<b>生成类型</b>：[${(a.ga.generationTypes || []).join(", ")}] —— ${a.ga.note}`;
    body.appendChild(ga);
  } catch {
    $("about-body").textContent = "（加载失败）";
  }
}

async function init() {
  document.querySelectorAll("input, textarea, select").forEach((el) => el.addEventListener("change", scheduleSave));
  try {
    const r = await api("/api/info");
    defaults = r.defaults || {};
    providers = r.providers || [];
  } catch { /* 忽略 */ }
  try {
    const r = await api("/api/settings");
    applySettings(r.settings);
  } catch { /* 忽略 */ }
  addCrossDocRow();
  addCrossDocRow();
  renderBrowseDirs();
  loadPromptLibrary();
  loadAbout();
  try {
    const st = await api("/api/status", {});
    if (st.hasStop) {
      $("process-btn").disabled = true;
      $("stop-btn").classList.remove("hidden");
      startPolling("");
    }
  } catch { /* 忽略 */ }
}

$("clear-log-btn").addEventListener("click", () => ($("process-log").innerHTML = ""));
init();
