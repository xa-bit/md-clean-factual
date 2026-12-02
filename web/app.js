"use strict";

/**
 * md-clean-factual 前端交互。
 * 单文件工作流：输入文件 → 输出目录 → 清洗选项 → 元数据/标签 → LLM/提示词 → 预览与处理。
 * 设置自动保存到服务端 state.json；语言切换即时生效。
 */

/* global t, currentLang */

const $ = (id) => document.getElementById(id);

let info = {
  providers: [],
  promptTasks: [],
  defaultPrompts: {},
  defaultOptions: {},
  tagFields: [],
  defaultTagFields: {},
};
let promptState = {};
let promptTask = "keywords";
let currentFile = null;
let outputInfo = null;
let jobId = null;
let pollTimer = null;
let saveTimer = null;
let initialized = false;
let running = false;
let lastPreview = null;
let lastMetadata = null;
let lastResult = null;
let lastJobLogs = [];

const TAG_FIELD_KEYS = [
  "document_type",
  "title",
  "subtitle",
  "authors",
  "editors",
  "edition",
  "publication_year",
  "publication_date",
  "publisher",
  "place_of_publication",
  "isbn",
  "doi",
  "url",
  "language",
  "total_pages",
  "chapters",
  "keywords",
  "subject",
  "statistics",
];

const STAGE_KEYS = {
  starting: "stage_starting",
  reading: "stage_reading",
  cleaning: "stage_cleaning",
  writing: "stage_writing",
  metadata: "stage_metadata",
  "writing-tags": "stage_writing_tags",
  done: "stage_done",
  error: "stage_error",
};

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function deepCopy(o) {
  return JSON.parse(JSON.stringify(o == null ? {} : o));
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + " B";
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
  return (v / (1024 * 1024)).toFixed(2) + " MB";
}

async function api(pathname, body, method) {
  const opt = { method: method || (body === undefined ? "GET" : "POST"), headers: {} };
  if (body !== undefined && opt.method === "POST") {
    opt.headers["Content-Type"] = "application/json";
    opt.body = JSON.stringify(body);
  }
  const res = await fetch(pathname, opt);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function addLogLine(text, kind) {
  const li = document.createElement("li");
  if (kind) li.className = kind;
  li.textContent = text;
  $("process-log").appendChild(li);
  $("process-log").scrollTop = $("process-log").scrollHeight;
}

function renderLogs(lines) {
  const box = $("process-log");
  box.innerHTML = "";
  for (const line of lines || []) {
    const li = document.createElement("li");
    li.textContent = line;
    box.appendChild(li);
  }
  box.scrollTop = box.scrollHeight;
  lastJobLogs = (lines || []).slice();
}

function optionKeys() {
  return Object.keys(info.defaultOptions || {}).filter((k) => k !== "referenceMode");
}

function collectOptions() {
  const o = {};
  for (const k of optionKeys()) {
    const el = $("opt-" + k);
    if (el && el.type === "checkbox") o[k] = el.checked;
    else if (k === "removeInTextCitations") o[k] = $("opt-removeInTextCitations").checked;
  }
  o.mode = $("clean-mode").value || "conservative";
  o.referenceMode = $("ref-mode").value;
  o.removeInTextCitations = $("opt-removeInTextCitations").checked;
  return o;
}

function collectLlm() {
  return {
    provider: $("llm-provider").value || "custom",
    endpoint: $("llm-endpoint").value.trim(),
    apiKey: $("llm-api-key").value.trim(),
    modelId: $("llm-model-id").value.trim(),
    modelName: $("llm-model-id").value.trim(),
    temperature: Number($("llm-temperature").value) || 0,
    maxTokens: Number($("llm-max-tokens").value) || 4096,
    timeoutMs: Number($("llm-timeout").value) || 180000,
    reasoningId: $("llm-reasoning").value || "",
    tasks: {
      keywords: $("task-keywords").checked,
      documentType: $("task-doctype").checked,
      subject: $("task-subject").checked,
      bibliographic: $("task-biblio").checked,
    },
  };
}

function commitPromptEditors() {
  if (!promptTask) return;
  promptState[promptTask] = promptState[promptTask] || { system: "", user: "" };
  promptState[promptTask].system = $("prompt-system").value;
  promptState[promptTask].user = $("prompt-user").value;
}

function collectSettings() {
  commitPromptEditors();
  const fields = {};
  document.querySelectorAll("#tag-fields input[data-field]").forEach((el) => {
    fields[el.dataset.field] = el.checked;
  });
  return {
    inputPath: $("input-path").value.trim(),
    outputDir: $("output-dir").value.trim(),
    overwrite: $("overwrite").checked,
    tagsOnly: $("tags-only").checked,
    options: collectOptions(),
    tags: {
      enabled: $("tags-enabled").checked,
      fields,
      keywordCount: Number($("keyword-count").value) || 8,
      useCrossref: $("use-crossref").checked,
      useLlmDocType: $("use-llm-doctype").checked,
      useLlmBibliographic: $("use-llm-biblio").checked,
    },
    llm: collectLlm(),
    prompts: deepCopy(promptState),
  };
}

function scheduleSave() {
  if (!initialized) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    api("/api/settings", { settings: collectSettings() }).catch(() => {});
  }, 700);
}

// ---------------------------------------------------------------------------
// 设置应用
// ---------------------------------------------------------------------------

function populateProviders() {
  const sel = $("llm-provider");
  sel.innerHTML = "";
  for (const p of info.providers || []) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.label || p.id;
    sel.appendChild(opt);
  }
}

function populatePromptTaskSelect() {
  const sel = $("prompt-task");
  sel.innerHTML = "";
  for (const task of info.promptTasks || []) {
    const opt = document.createElement("option");
    opt.value = task.id;
    opt.textContent = currentLang() === "zh" ? task.labelZh || task.label : task.label;
    sel.appendChild(opt);
  }
  sel.value = promptTask;
}

function applySettings(s) {
  if (!s) s = {};
  $("input-path").value = s.inputPath || "";
  $("output-dir").value = s.outputDir || "";
  $("overwrite").checked = !!s.overwrite;
  $("tags-only").checked = !!s.tagsOnly;
  $("tags-enabled").checked = !s.tags || s.tags.enabled !== false;

  const options = s.options || {};
  for (const k of optionKeys()) {
    const el = $("opt-" + k);
    if (!el) continue;
    if (k === "removeInTextCitations") el.checked = !!options.removeInTextCitations;
    else el.checked = options[k] !== false;
  }
  $("clean-mode").value = options.mode || "conservative";
  updateModeUi();
  $("ref-mode").value = options.referenceMode || "preserve";
  updateRefModeUi();

  const tg = s.tags || {};
  const fields = { ...(info.defaultTagFields || {}), ...(tg.fields || {}) };
  document.querySelectorAll("#tag-fields input[data-field]").forEach((el) => {
    el.checked = !!fields[el.dataset.field];
  });
  $("keyword-count").value = tg.keywordCount || 8;
  $("use-crossref").checked = tg.useCrossref !== false;
  $("use-llm-doctype").checked = tg.useLlmDocType !== false;
  $("use-llm-biblio").checked = !!tg.useLlmBibliographic;

  const l = s.llm || {};
  $("llm-provider").value = l.provider || "custom";
  $("llm-endpoint").value = l.endpoint || "";
  $("llm-api-key").value = l.apiKey || "";
  $("llm-model-id").value = l.modelId || "";
  $("llm-temperature").value = l.temperature != null ? l.temperature : 0.2;
  $("llm-max-tokens").value = l.maxTokens != null ? l.maxTokens : 4096;
  $("llm-timeout").value = l.timeoutMs != null ? l.timeoutMs : 180000;
  const tasks = l.tasks || {};
  $("task-keywords").checked = tasks.keywords !== false;
  $("task-doctype").checked = tasks.documentType !== false;
  $("task-subject").checked = !!tasks.subject;
  $("task-biblio").checked = !!tasks.bibliographic;
  setReasoningOptions(l.reasoningId || "");

  promptState = deepCopy(info.defaultPrompts || {});
  const sp = s.prompts || {};
  for (const task of Object.keys(promptState)) {
    if (sp[task]) {
      promptState[task].system = sp[task].system || promptState[task].system;
      promptState[task].user = sp[task].user || promptState[task].user;
    }
  }
  loadPromptTask(promptTask, true);
}

function setReasoningOptions(saved) {
  const sel = $("llm-reasoning");
  sel.innerHTML = "";
  sel.appendChild(new Option(t("reasoning_default"), ""));
  if (saved) {
    const opt = new Option(saved, saved);
    sel.appendChild(opt);
    sel.value = saved;
  }
}

/** 保守模式下，旧版“删除类”选项不参与清洗，置灰并禁用 */
function updateModeUi() {
  const legacy = $("clean-mode").value === "legacy";
  const box = $("legacy-options");
  if (!box) return;
  box.classList.toggle("is-disabled", !legacy);
  box.querySelectorAll("input, select, textarea").forEach((el) => {
    el.disabled = !legacy;
  });
}

function updateRefModeUi() {
  const normalize = $("ref-mode").value === "normalize";
  const cb = $("opt-removeInTextCitations");
  cb.disabled = normalize;
  if (normalize) cb.checked = false;
}

// ---------------------------------------------------------------------------
// 提示词编辑
// ---------------------------------------------------------------------------

function promptTaskMeta(taskId) {
  return (info.promptTasks || []).find((x) => x.id === taskId) || { placeholders: [], optional: [] };
}

function loadPromptTask(task, force) {
  if (!force) commitPromptEditors();
  promptTask = task;
  const p = promptState[task] || info.defaultPrompts[task] || { system: "", user: "" };
  $("prompt-system").value = p.system || "";
  $("prompt-user").value = p.user || "";
  $("prompt-task").value = task;
  updatePromptMeta();
}

function updatePromptMeta() {
  const meta = promptTaskMeta(promptTask);
  $("prompt-placeholders").textContent = t("prompt_placeholders", {
    required: (meta.placeholders || []).join(" ") || "—",
    optional: (meta.optional || []).join(" ") || "—",
  });
  updatePromptValidation();
}

function updatePromptValidation() {
  const meta = promptTaskMeta(promptTask);
  const system = $("prompt-system").value;
  const user = $("prompt-user").value;
  const missing = [];
  if (!system.trim()) missing.push("system");
  for (const ph of meta.placeholders || []) if (!user.includes(ph)) missing.push(ph);
  const el = $("prompt-validation");
  if (missing.length) {
    el.className = "summary warn";
    el.textContent = t("prompt_validation_missing", { missing: missing.join(", ") });
  } else {
    el.className = "summary ok";
    el.textContent = t("prompt_validation_ok");
  }
}

// ---------------------------------------------------------------------------
// 输入 / 输出校验
// ---------------------------------------------------------------------------

function renderFileInfo() {
  if (!currentFile) {
    $("file-info").textContent = t("no_file_selected");
    $("file-info").className = "info-box";
    return;
  }
  $("file-info").className = "info-box ok";
  $("file-info").textContent = t("file_ok", {
    name: currentFile.name,
    size: fmtBytes(currentFile.size),
    mtime: currentFile.mtime ? new Date(currentFile.mtime).toLocaleString() : "—",
  });
}

async function validateInput(showErrors) {
  const p = $("input-path").value.trim();
  if (!p) {
    currentFile = null;
    renderFileInfo();
    renderNaming();
    return false;
  }
  try {
    const r = await api("/api/validate-input", { path: p });
    currentFile = r;
    renderFileInfo();
    if (!$("output-dir").value.trim()) $("output-dir").placeholder = r.dir;
    await validateOutput(showErrors);
    return true;
  } catch (e) {
    currentFile = null;
    $("file-info").className = "info-box error";
    $("file-info").textContent = showErrors === false ? t("no_file_selected") : t("file_invalid", { msg: e.message });
    outputInfo = null;
    renderNaming();
    renderOutputStatus();
    return false;
  }
}

function renderOutputStatus() {
  const el = $("output-status");
  if (!outputInfo) {
    el.className = "info-box";
    el.textContent = t("output_status_default");
    return;
  }
  el.className = "info-box ok";
  let msg = t("output_ok", { dir: outputInfo.dir });
  const ex = outputInfo.existing || {};
  const existing = [
    ex.processed ? "processed.md" : "",
    ex.tags ? "tags.json" : "",
    ex.preview ? "preview.html" : "",
  ].filter(Boolean);
  if (existing.length) {
    const overwrite = $("overwrite").checked;
    msg += "\n" + (overwrite ? t("output_existing_overwrite", { files: existing.join(", ") }) : t("output_existing", { files: existing.join(", ") }));
    el.className = overwrite ? "info-box ok" : "info-box warn";
  }
  el.textContent = msg;
}

function renderNaming() {
  const el = $("naming-preview");
  if (!outputInfo || !outputInfo.paths) {
    el.textContent = t("naming_none");
    return;
  }
  const stem = outputInfo.stem;
  const dir = outputInfo.dir;
  el.textContent = t("naming_line", { dir, stem });
}

async function validateOutput(showErrors) {
  if (!currentFile) {
    outputInfo = null;
    renderOutputStatus();
    renderNaming();
    return false;
  }
  try {
    const r = await api("/api/validate-output", { mdPath: currentFile.path, dir: $("output-dir").value.trim() });
    outputInfo = r;
    renderOutputStatus();
    renderNaming();
    return true;
  } catch (e) {
    outputInfo = null;
    $("output-status").className = "info-box error";
    $("output-status").textContent = showErrors === false ? t("output_status_default") : t("output_invalid", { msg: e.message });
    renderNaming();
    return false;
  }
}

function updateDefaultOutputPlaceholder() {
  if (currentFile && !$("output-dir").value.trim()) $("output-dir").placeholder = currentFile.dir;
}

// ---------------------------------------------------------------------------
// 目录浏览弹窗
// ---------------------------------------------------------------------------

let pickMode = "file";
let pickDir = "";

function openPick(mode) {
  pickMode = mode;
  $("pick-title").textContent = mode === "dir" ? t("pick_title_dir") : t("pick_title_file");
  $("pick-choose-btn").classList.toggle("hidden", mode !== "dir");
  $("pick-hint").textContent = mode === "dir" ? t("pick_hint_dir") : t("pick_hint");
  const start = mode === "dir" ? $("output-dir").value.trim() || (currentFile ? currentFile.dir : "") : $("input-path").value.trim() || (currentFile ? currentFile.dir : "");
  $("pick-modal").classList.remove("hidden");
  loadPickDir(start).catch(() => {});
}

async function loadPickDir(dir) {
  $("pick-list").innerHTML = "<li class='muted'>" + escapeHtml(t("pick_loading")) + "</li>";
  try {
    const r = await api("/api/list-dir", { dir: dir || "", mode: pickMode });
    pickDir = r.dir;
    $("pick-path").value = r.dir;
    const list = $("pick-list");
    list.innerHTML = "";
    if (r.parent) {
      const li = document.createElement("li");
      li.className = "pick-item";
      li.innerHTML = "<span class='pick-icon'>⬆</span><span>" + escapeHtml(t("pick_up")) + "</span>";
      li.addEventListener("click", () => loadPickDir(r.parent));
      list.appendChild(li);
    }
    for (const d of r.dirs) {
      const li = document.createElement("li");
      li.className = "pick-item";
      li.innerHTML = "<span class='pick-icon'>📁</span><span>" + escapeHtml(d) + "</span>";
      li.addEventListener("click", () => loadPickDir(r.dir + "/" + d));
      list.appendChild(li);
    }
    if (pickMode === "file") {
      for (const f of r.files) {
        const li = document.createElement("li");
        li.className = "pick-item file";
        li.innerHTML = "<span class='pick-icon'>📄</span><span>" + escapeHtml(f) + "</span>";
        li.addEventListener("click", () => {
          $("input-path").value = r.dir + "/" + f;
          closePick();
          validateInput(true).then((ok) => ok && scheduleSave());
        });
        list.appendChild(li);
      }
    }
    if (!r.dirs.length && !(r.files && r.files.length) && !r.parent) {
      list.innerHTML = "<li class='muted'>" + escapeHtml(t("pick_empty")) + "</li>";
    }
  } catch (e) {
    $("pick-list").innerHTML = "<li class='muted'>" + escapeHtml(t("pick_error", { msg: e.message })) + "</li>";
  }
}

function closePick() {
  $("pick-modal").classList.add("hidden");
}

// ---------------------------------------------------------------------------
// 预览 / 元数据 / 提示词预览
// ---------------------------------------------------------------------------

function statsText(stats, title, chapters) {
  const s = stats || {};
  return t("preview_stats", {
    title: title || "—",
    chapters: chapters || s.chapterCount || 0,
    a: (lastPreview && lastPreview.originalLength) || "—",
    b: (lastPreview && lastPreview.cleanedLength) || "—",
    toc: s.tocRemoved ? s.tocEntries : 0,
    index: s.indexSections || 0,
    back: s.backCoverRemoved || 0,
    images: s.images || 0,
    details: s.detailBlocks || 0,
    dups: s.duplicateBlocks || 0,
    caps: s.captionsKept || 0,
    tabcaps: s.tableCaptionsKept || 0,
    tables: s.tablesConverted || 0,
    refs: s.referenceSections || 0,
    entries: s.referenceEntries || 0,
    math: s.mathBlocks || 0,
  });
}

function renderPreview() {
  if (!lastPreview) return;
  const box = $("preview-output");
  box.classList.remove("hidden");
  const chapters = (lastPreview.chapters || []).slice(0, 30).map((c) => `  ${c.chapter_id}｜${c.number} ${c.title}｜${c.start_section || "—"}–${c.end_section || "—"}`).join("\n");
  box.textContent =
    t("preview_ready") + "\n" +
    statsText(lastPreview.stats, lastPreview.title, (lastPreview.chapters || []).length) + "\n\n" +
    t("preview_chapters", { list: chapters || "—" }) + "\n\n" +
    t("preview_head") + "\n\n" + lastPreview.preview +
    (lastPreview.truncated ? t("preview_truncated") : "");
}

function renderMetadataPreview() {
  if (!lastMetadata) return;
  const box = $("metadata-preview");
  box.classList.remove("hidden");
  const payload = {
    fields: lastMetadata.fields,
    provenance: lastMetadata.provenance,
    document_type: lastMetadata.document_type,
    chapters: (lastMetadata.chapters || []).slice(0, 25),
    chapter_count: (lastMetadata.chapters || []).length,
    statistics: lastMetadata.statistics,
    notes: lastMetadata.notes,
  };
  box.textContent = t("metadata_ready") + "\n" + JSON.stringify(payload, null, 2);
}

function renderResult() {
  const box = $("result-box");
  if (!lastResult) {
    box.classList.add("hidden");
    return;
  }
  const r = lastResult;
  box.classList.remove("hidden");
  box.innerHTML = "";
  const h = document.createElement("div");
  h.className = "result-title";
  h.textContent = t("job_done") + " — " + (r.title || r.stem || "");
  box.appendChild(h);

  if (r.tagsError) {
    const w = document.createElement("div");
    w.className = "notice warn";
    w.textContent = t("result_error_tags", { msg: r.tagsError });
    box.appendChild(w);
  }
  if (r.tagsOnly) {
    const n = document.createElement("div");
    n.className = "notice";
    n.textContent = t("tags_only_result");
    box.appendChild(n);
  }

  const p = document.createElement("div");
  p.className = "result-path";
  p.textContent = r.outputFolder;
  box.appendChild(p);

  const actions = document.createElement("div");
  actions.className = "download-bar";
  if (r.processedPath) {
    const a = document.createElement("a");
    a.className = "button-like";
    a.href = `/api/job-file?id=${encodeURIComponent(jobId)}&kind=processed&download=1`;
    a.textContent = "processed.md";
    actions.appendChild(a);
  }
  if (r.tagsPath) {
    const a = document.createElement("a");
    a.className = "button-like";
    a.href = `/api/job-file?id=${encodeURIComponent(jobId)}&kind=tags&download=1`;
    a.textContent = "tags.json";
    actions.appendChild(a);
  }
  if (r.previewPath) {
    const a = document.createElement("a");
    a.className = "button-like";
    a.href = `/api/job-file?id=${encodeURIComponent(jobId)}&kind=preview`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = t("open_preview");
    actions.appendChild(a);
  }
  const openBtn = document.createElement("button");
  openBtn.className = "secondary";
  openBtn.type = "button";
  openBtn.textContent = t("open_folder");
  openBtn.addEventListener("click", () => api("/api/open-dir", { dir: r.outputFolder }).catch(() => {}));
  actions.appendChild(openBtn);
  box.appendChild(actions);

  const list = document.createElement("ul");
  list.className = "result-files";
  for (const [label, p2] of [
    ["processed", r.processedPath],
    ["tags", r.tagsPath],
    ["preview", r.previewPath],
  ]) {
    if (!p2) continue;
    const li = document.createElement("li");
    li.textContent = label + ": " + p2;
    list.appendChild(li);
  }
  box.appendChild(list);

  if (r.stats) {
    const s = document.createElement("div");
    s.className = "summary";
    s.textContent =
      t("chapters_n", { n: (r.chapters || []).length }) +
      ` · TOC ${r.stats.tocRemoved ? r.stats.tocEntries : 0} · images ${r.stats.images} · equations ${r.stats.mathBlocks} · captions ${r.stats.captionsKept} · refs ${r.stats.referenceEntries}`;
    box.appendChild(s);
  }

  // 展示实际发送给 LLM 的提示词（占位符已用本书数据填充）
  if (r.prompts) {
    const sent = Object.entries(r.prompts).filter(([, v]) => v && (v.system || v.user));
    if (sent.length) {
      const details = document.createElement("details");
      details.className = "prompt-sent";
      const summary = document.createElement("summary");
      summary.textContent = t("prompts_sent", { n: sent.length });
      details.appendChild(summary);
      const pre = document.createElement("pre");
      pre.className = "command-preview";
      pre.textContent = sent
        .map(([task, v]) => `===== ${task} =====\n\n[SYSTEM]\n${v.system}\n\n[USER]\n${v.user}`)
        .join("\n\n");
      details.appendChild(pre);
      box.appendChild(details);
    }
  }
}

// ---------------------------------------------------------------------------
// 处理任务
// ---------------------------------------------------------------------------

function setBusy(busy) {
  running = busy;
  $("start-btn").disabled = busy;
  $("preview-btn").disabled = busy;
  $("metadata-preview-btn").disabled = busy;
}

function setProgress(percent, label) {
  $("progress-bar").style.width = Math.max(0, Math.min(100, Number(percent) || 0)) + "%";
  $("progress-label").textContent = label || "";
}

async function startProcessing() {
  if (running) return;
  lastResult = null;
  renderResult();
  const okFile = await validateInput(true);
  if (!okFile) return alert(t("select_file_first"));
  const okOut = await validateOutput(true);
  if (!okOut) return alert(t("output_not_ready"));

  setBusy(true);
  setProgress(2, t("job_starting"));
  $("process-log").innerHTML = "";
  const settings = collectSettings();
  settings.outputDir = $("output-dir").value.trim();
  const body = { mdPath: currentFile.path, outputDir: $("output-dir").value.trim(), settings };

  try {
    let r;
    try {
      r = await api("/api/process", body);
    } catch (e) {
      if (e.status === 409 && e.data && e.data.existing) {
        const files = (e.data.existing || []).join("\n");
        if (!window.confirm(t("confirm_overwrite", { files }))) {
          setBusy(false);
          setProgress(0, "");
          return;
        }
        $("overwrite").checked = true;
        settings.overwrite = true;
        body.settings = collectSettings();
        body.settings.overwrite = true;
        r = await api("/api/process", body);
      } else throw e;
    }
    jobId = r.jobId;
    addLogLine(t("job_starting") + " " + (r.outputFolder || ""));
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(pollJob, 700);
    pollJob();
  } catch (e) {
    setBusy(false);
    setProgress(100, t("job_failed", { msg: e.message }));
    addLogLine(t("job_failed", { msg: e.message }), "fail");
  }
}

async function pollJob() {
  if (!jobId) return;
  try {
    const r = await api("/api/job", { id: jobId });
    const job = r.job;
    renderLogs(job.logs || []);
    const p = job.progress || {};
    const stageKey = STAGE_KEYS[p.stage] || "";
    const stageText = stageKey ? t(stageKey) : p.stage || "";
    setProgress(p.percent || 0, t("job_running", { stage: stageText, percent: p.percent || 0 }));
    if (!job.running) {
      clearInterval(pollTimer);
      pollTimer = null;
      setBusy(false);
      if (job.error) {
        setProgress(100, t("job_failed", { msg: job.error }));
        addLogLine(t("job_failed", { msg: job.error }), "fail");
      } else {
        lastResult = job.result;
        renderResult();
        setProgress(100, t("job_done"));
      }
    }
  } catch (e) {
    clearInterval(pollTimer);
    pollTimer = null;
    setBusy(false);
    setProgress(100, t("job_failed", { msg: e.message }));
  }
}

// ---------------------------------------------------------------------------
// LLM 操作
// ---------------------------------------------------------------------------

function modelRequest() {
  return {
    endpoint: $("llm-endpoint").value.trim(),
    apiKey: $("llm-api-key").value.trim(),
    modelId: $("llm-model-id").value.trim(),
  };
}

async function scanModels() {
  const endpoint = $("llm-endpoint").value.trim();
  const out = $("llm-test-out");
  if (!endpoint) {
    out.textContent = "✗ " + t("llm_not_configured");
    return;
  }
  out.textContent = t("models_scanning");
  try {
    const r = await api("/api/list-models", { model: { endpoint, apiKey: $("llm-api-key").value.trim() } });
    if (r.ok && r.models && r.models.length) {
      let dl = $("llm-model-options");
      if (!dl) {
        dl = document.createElement("datalist");
        dl.id = "llm-model-options";
        document.body.appendChild(dl);
      }
      dl.innerHTML = "";
      for (const m of r.models) {
        const opt = document.createElement("option");
        opt.value = m;
        dl.appendChild(opt);
      }
      $("llm-model-id").setAttribute("list", "llm-model-options");
      if (!$("llm-model-id").value.trim()) $("llm-model-id").value = r.models[0];
      out.textContent = t("models_ok", { detail: r.detail || `${r.models.length} models` });
      scheduleSave();
    } else {
      out.textContent = t("models_fail", { detail: r.detail || t("no_models") });
    }
  } catch (e) {
    out.textContent = t("models_fail", { detail: e.message });
  }
}

async function scanReasoning() {
  const out = $("llm-test-out");
  const req = modelRequest();
  if (!req.endpoint || !req.modelId) {
    out.textContent = "✗ " + t("llm_not_configured");
    return;
  }
  out.textContent = t("reasoning_scanning");
  try {
    const r = await api("/api/scan-reasoning", { model: req });
    if (!r.ok) {
      out.textContent = t("reasoning_fail", { detail: r.detail || "" });
      return;
    }
    const sel = $("llm-reasoning");
    const current = sel.value;
    sel.innerHTML = "";
    sel.appendChild(new Option(t("reasoning_default"), ""));
    for (const l of r.levels.filter((x) => x.supported && !x.ignored)) sel.appendChild(new Option(l.label, l.id));
    for (const l of r.levels.filter((x) => x.supported && x.ignored)) sel.appendChild(new Option(l.label + " — " + (l.note || "ignored?"), l.id));
    for (const l of r.levels.filter((x) => !x.supported)) {
      const opt = new Option(l.label + " — ✗", l.id);
      opt.disabled = true;
      sel.appendChild(opt);
    }
    if (current && ![...sel.options].some((o) => o.value === current)) sel.appendChild(new Option(current + " (saved)", current));
    sel.value = current || "";
    out.textContent = t("reasoning_ok", { detail: r.detail || "" });
    scheduleSave();
  } catch (e) {
    out.textContent = t("reasoning_fail", { detail: e.message });
  }
}

async function testModel() {
  const out = $("llm-test-out");
  out.textContent = t("model_testing");
  try {
    const r = await api("/api/test-model", { model: collectLlm() });
    out.textContent = r.ok ? t("model_test_ok", { detail: r.detail }) : t("model_test_fail", { detail: r.detail });
  } catch (e) {
    out.textContent = t("model_test_fail", { detail: e.message });
  }
}

async function previewPrompt() {
  if (!currentFile) return alert(t("prompt_need_file"));
  commitPromptEditors();
  const box = $("prompt-preview-out");
  box.classList.remove("hidden");
  box.textContent = t("prompt_loading");
  try {
    const r = await api("/api/prompt-preview", {
      task: promptTask,
      prompt: promptState[promptTask],
      mdPath: currentFile.path,
      options: collectOptions(),
      settings: collectSettings(),
    });
    if (!r.ok) {
      box.textContent = t("prompt_failed", { msg: r.error || r.validation?.message || "" });
      return;
    }
    box.textContent = t("prompt_ready", { chars: r.chars }) + "\n\n===== SYSTEM =====\n\n" + r.system + "\n\n===== USER =====\n\n" + r.user;
  } catch (e) {
    box.textContent = t("prompt_failed", { msg: e.message });
  }
}

// ---------------------------------------------------------------------------
// 预览按钮
// ---------------------------------------------------------------------------

async function previewCleaning() {
  const ok = await validateInput(true);
  if (!ok) return alert(t("select_file_first"));
  const box = $("preview-output");
  box.classList.remove("hidden");
  box.textContent = t("preview_loading");
  try {
    const r = await api("/api/preview", { mdPath: currentFile.path, options: collectOptions() });
    lastPreview = r;
    renderPreview();
    if (!outputInfo) await validateOutput(false);
  } catch (e) {
    box.textContent = t("preview_failed", { msg: e.message });
  }
}

async function previewMetadata() {
  const ok = await validateInput(true);
  if (!ok) return alert(t("select_file_first"));
  const box = $("metadata-preview");
  box.classList.remove("hidden");
  box.textContent = t("metadata_loading");
  try {
    const r = await api("/api/metadata-preview", {
      mdPath: currentFile.path,
      options: collectOptions(),
      settings: collectSettings(),
    });
    lastMetadata = r;
    renderMetadataPreview();
  } catch (e) {
    box.textContent = t("metadata_failed", { msg: e.message });
  }
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------

function bindEvents() {
  $("pick-file-btn").addEventListener("click", () => openPick("file"));
  $("pick-dir-btn").addEventListener("click", () => openPick("dir"));
  $("pick-close-btn").addEventListener("click", closePick);
  $("pick-go-btn").addEventListener("click", () => loadPickDir($("pick-path").value.trim()));
  $("pick-up-btn").addEventListener("click", () => {
    const parent = pickDir ? pickDir.replace(/\/[^/]+\/?$/, "") : "";
    loadPickDir(parent || pickDir);
  });
  $("pick-choose-btn").addEventListener("click", () => {
    $("output-dir").value = pickDir;
    closePick();
    validateOutput(true).then(() => scheduleSave());
  });
  $("pick-path").addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadPickDir($("pick-path").value.trim());
  });
  $("pick-modal").addEventListener("click", (e) => {
    if (e.target === $("pick-modal")) closePick();
  });

  $("native-file-btn").addEventListener("click", () => $("native-file").click());
  $("native-file").addEventListener("change", async () => {
    const file = $("native-file").files && $("native-file").files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const r = await api("/api/import-file", { name: file.name, content: text });
      $("input-path").value = r.path;
      addLogLine(t("browser_import_ok", { path: r.path }));
      await validateInput(true);
      scheduleSave();
    } catch (e) {
      alert(t("browser_import_fail", { msg: e.message }));
    } finally {
      $("native-file").value = "";
    }
  });

  $("validate-file-btn").addEventListener("click", () => validateInput(true).then(() => scheduleSave()));
  $("input-path").addEventListener("change", () => validateInput(true).then(() => scheduleSave()));
  $("output-dir").addEventListener("change", () => validateOutput(true).then(() => scheduleSave()));
  $("use-input-dir-btn").addEventListener("click", () => {
    $("output-dir").value = "";
    validateOutput(true).then(() => scheduleSave());
  });
  $("overwrite").addEventListener("change", () => {
    renderOutputStatus();
    scheduleSave();
  });

  $("clean-mode").addEventListener("change", () => {
    updateModeUi();
    scheduleSave();
  });

  $("ref-mode").addEventListener("change", () => {
    updateRefModeUi();
    scheduleSave();
  });

  document.querySelectorAll("#tag-fields input[data-field]").forEach((el) => el.addEventListener("change", scheduleSave));
  ["tags-enabled", "tags-only", "keyword-count", "use-crossref", "use-llm-doctype", "use-llm-biblio"].forEach((id) => {
    $(id).addEventListener("change", scheduleSave);
  });

  $("metadata-preview-btn").addEventListener("click", previewMetadata);
  $("preview-btn").addEventListener("click", previewCleaning);
  $("start-btn").addEventListener("click", startProcessing);
  $("clear-log-btn").addEventListener("click", () => {
    $("process-log").innerHTML = "";
    lastJobLogs = [];
  });

  $("llm-provider").addEventListener("change", () => {
    const p = (info.providers || []).find((x) => x.id === $("llm-provider").value);
    if (p && p.endpoint) $("llm-endpoint").value = p.endpoint;
    scheduleSave();
  });
  ["llm-endpoint", "llm-api-key", "llm-model-id", "llm-temperature", "llm-max-tokens", "llm-timeout"].forEach((id) => {
    $(id).addEventListener("change", scheduleSave);
  });
  $("scan-models-btn").addEventListener("click", scanModels);
  $("scan-reasoning-btn").addEventListener("click", scanReasoning);
  $("test-model-btn").addEventListener("click", testModel);
  ["task-keywords", "task-doctype", "task-subject", "task-biblio"].forEach((id) => $(id).addEventListener("change", scheduleSave));

  $("prompt-task").addEventListener("change", () => {
    loadPromptTask($("prompt-task").value);
    scheduleSave();
  });
  $("prompt-system").addEventListener("input", () => {
    commitPromptEditors();
    updatePromptValidation();
    scheduleSave();
  });
  $("prompt-user").addEventListener("input", () => {
    commitPromptEditors();
    updatePromptValidation();
    scheduleSave();
  });
  $("prompt-reset-btn").addEventListener("click", () => {
    const def = info.defaultPrompts[promptTask];
    if (!def) return;
    promptState[promptTask] = deepCopy(def);
    loadPromptTask(promptTask, true);
    scheduleSave();
  });
  $("prompt-preview-btn").addEventListener("click", previewPrompt);

  document.querySelectorAll("input, textarea, select").forEach((el) => {
    if (["input-path", "output-dir", "prompt-system", "prompt-user"].includes(el.id)) return;
    el.addEventListener("change", scheduleSave);
  });

  document.addEventListener("langchange", () => {
    populatePromptTaskSelect();
    updatePromptMeta();
    renderFileInfo();
    renderOutputStatus();
    renderNaming();
    renderPreview();
    renderMetadataPreview();
    renderResult();
  });
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

async function init() {
  try {
    info = await api("/api/info");
  } catch (e) {
    alert("Failed to load app info: " + e.message);
    return;
  }
  populateProviders();
  populatePromptTaskSelect();
  // 先按服务端默认值初始化控件，再应用已保存设置
  const defaults = {
    options: info.defaultOptions || {},
    tags: { fields: info.defaultTagFields || {} },
    llm: {},
    prompts: info.defaultPrompts || {},
  };
  applySettings(defaults);
  try {
    const r = await api("/api/settings");
    if (r.settings) applySettings(r.settings);
  } catch {
    /* 首次运行无设置 */
  }
  bindEvents();
  initialized = true;
  updateDefaultOutputPlaceholder();
  if ($("input-path").value.trim()) await validateInput(false);
  else {
    renderFileInfo();
    renderNaming();
  }
}

init();
