"use strict";

/**
 * md-clean-factual Web 服务（零依赖，仅用 Node 内置模块）。
 *
 * 单文件工作流：
 *   Markdown 文件选择 → 输出目录选择 → 教材清洗选项 → 书名元数据 / 标签字段
 *   → LLM 设置与提示词 → 预览 → 处理 → 输出 <书名>-cleaned/ 三个文件。
 *
 * 端口默认 3213（md-clean 使用 3212，可同时运行）。
 * 全部设置持久化在 server/state.json。
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");

const clean = require("./clean");
const { renderChangeReport, changesToJson } = require("./changes");
const structure = require("./structure");
const meta = require("./meta");
const preview = require("./preview");
const llm = require("./llm");
const prompts = require("./prompts");
const { STATE_PATH, MODEL_PROVIDERS, TAG_FIELDS, DEFAULT_TAG_FIELDS, DEFAULT_OPTIONS, loadState, saveState, sanitizeSettings } = require("./state");

const PORT = Number(process.env.PORT) || 3213;
const ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(ROOT, "web");
const INBOX_DIR = path.join(__dirname, "inbox");

const CLEAN_DIR_SUFFIX = "-cleaned";
const PROCESSED_SUFFIX = "-processed.md";
const CHANGES_MD_SUFFIX = "-changes.md";
const CHANGES_JSON_SUFFIX = "-changes.json";
const TAGS_SUFFIX = "-tags.json";
const PREVIEW_SUFFIX = "-preview.html";
const MAX_BODY = 64 * 1024 * 1024;

const state = loadState();
const jobs = new Map(); // id → job
let jobSeq = 0;
const cleanCache = new Map(); // realpath → { mtimeMs, result }

// ---------------------------------------------------------------------------
// HTTP 工具
// ---------------------------------------------------------------------------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("Request body too large"));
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
        reject(new Error("Request body is not valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".md": "text/markdown; charset=utf-8",
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (file !== WEB_DIR && !file.startsWith(WEB_DIR + path.sep)) {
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

function readTextIfExists(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 输出名：去掉下载器前缀 "Author__"；单文件处理不会冲突 */
function deriveOutputStem(filePath) {
  const base = path.basename(String(filePath || "")).replace(/\.(?:md|markdown)$/i, "");
  const tail = base.includes("__") ? base.slice(base.lastIndexOf("__") + 2) : base;
  return (tail || base).replace(/[\\/:*?"<>|]/g, "_").trim() || "document";
}

function outputPaths(outputDir, stem) {
  const dir = path.join(outputDir, stem + CLEAN_DIR_SUFFIX);
  return {
    dir,
    processed: path.join(dir, stem + PROCESSED_SUFFIX),
    tags: path.join(dir, stem + TAGS_SUFFIX),
    preview: path.join(dir, stem + PREVIEW_SUFFIX),
    changesMd: path.join(dir, stem + CHANGES_MD_SUFFIX),
    changesJson: path.join(dir, stem + CHANGES_JSON_SUFFIX),
  };
}

/** 检查输出目录可写；不存在的目录只检查最近已存在父目录（验证阶段不产生空文件夹） */
function checkOutputDir(dir) {
  try {
    if (fs.existsSync(dir)) {
      if (!isDirectory(dir)) return { ok: false, error: "Output path is not a directory: " + dir };
      const probe = path.join(dir, ".mdclean-factual-write-test-" + process.pid);
      fs.writeFileSync(probe, "ok", "utf8");
      fs.unlinkSync(probe);
      return { ok: true, dir, willCreate: false };
    }
    let parent = path.dirname(dir);
    while (parent !== path.dirname(parent) && !fs.existsSync(parent)) parent = path.dirname(parent);
    if (!isDirectory(parent)) return { ok: false, error: "Parent directory is not a directory: " + parent };
    const probe = path.join(parent, ".mdclean-factual-write-test-" + process.pid);
    fs.writeFileSync(probe, "ok", "utf8");
    fs.unlinkSync(probe);
    return { ok: true, dir, willCreate: true, writableParent: parent };
  } catch (e) {
    return { ok: false, error: "Output directory is not writable: " + e.message };
  }
}

/** 处理阶段创建并校验输出目录 */
function ensureOutputDir(dir) {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!isDirectory(dir)) return { ok: false, error: "Output path is not a directory: " + dir };
    const probe = path.join(dir, ".mdclean-factual-write-test-" + process.pid);
    fs.writeFileSync(probe, "ok", "utf8");
    fs.unlinkSync(probe);
    return { ok: true, dir, created: false };
  } catch (e) {
    return { ok: false, error: "Output directory is not writable: " + e.message };
  }
}

function validateInputPath(p) {
  const raw = String(p || "").trim();
  if (!raw) return { ok: false, error: "No input file selected" };
  const abs = path.resolve(raw);
  if (!fs.existsSync(abs)) return { ok: false, error: "File does not exist: " + abs };
  if (!isFile(abs)) return { ok: false, error: "Not a regular file: " + abs };
  if (!/\.(?:md|markdown)$/i.test(abs)) return { ok: false, error: "Select a .md or .markdown file" };
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (e) {
    return { ok: false, error: "Cannot stat file: " + e.message };
  }
  if (!stat.size) return { ok: false, error: "The selected file is empty" };
  return {
    ok: true,
    path: abs,
    name: path.basename(abs),
    dir: path.dirname(abs),
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    extension: path.extname(abs).toLowerCase(),
  };
}

function cachedClean(mdPath, options) {
  let stat;
  try {
    stat = fs.statSync(mdPath);
  } catch {
    stat = null;
  }
  const key = path.resolve(mdPath);
  const hit = cleanCache.get(key);
  if (hit && stat && hit.mtimeMs === stat.mtimeMs && hit.optionsKey === optionsKey(options)) return hit.result;
  const md = readTextIfExists(mdPath);
  if (md == null) throw new Error("Cannot read file: " + mdPath);
  const result = clean.cleanMarkdown(md, options);
  if (stat) cleanCache.set(key, { mtimeMs: stat.mtimeMs, optionsKey: optionsKey(options), result });
  if (cleanCache.size > 20) cleanCache.delete(cleanCache.keys().next().value);
  return result;
}

function optionsKey(o) {
  return JSON.stringify(o || {});
}

// ---------------------------------------------------------------------------
// 标签文件构造
// ---------------------------------------------------------------------------

const FIELD_NOTES = {
  document_type: "document_type",
  title: "title",
  subtitle: "subtitle",
  authors: "authors",
  editors: "editors",
  edition: "edition",
  publication_year: "publication_year",
  publication_date: "publication_date",
  publisher: "publisher",
  place_of_publication: "place_of_publication",
  isbn: "isbn",
  doi: "doi",
  url: "url",
  language: "language",
  total_pages: "total_pages",
};

function buildTagsPayload({ settings, metaResult, cleanResult, sourcePath }) {
  const f = settings.tags.fields;
  const m = metaResult;
  const payload = {
    _schema: "md-clean-factual/book-tags/v1",
    _generated_at: new Date().toISOString(),
    _source_file: sourcePath,
    _selected_fields: TAG_FIELDS.filter((k) => f[k]),
  };

  if (f.document_type) {
    payload.document_type = m.document_type.document_type;
    payload.document_type_source = m.document_type.document_type_source;
    payload.document_type_confidence = m.document_type.document_type_confidence;
    if (m.document_type.document_type_evidence && m.document_type.document_type_evidence.length) {
      payload.document_type_evidence = m.document_type.document_type_evidence;
    }
  }
  if (f.title) {
    payload.title = m.fields.title || "";
    payload.title_source = m.provenance.title || "not_found";
  }
  if (f.subtitle) {
    payload.subtitle = m.fields.subtitle || "";
    payload.subtitle_source = m.provenance.subtitle || "not_found";
  }
  if (f.authors) {
    payload.authors = m.fields.authors || [];
    payload.authors_source = m.provenance.authors || "not_found";
  }
  if (f.editors) {
    payload.editors = m.fields.editors || [];
    payload.editors_source = m.provenance.editors || "not_found";
  }
  if (f.edition) {
    payload.edition = m.fields.edition || "";
    payload.edition_source = m.provenance.edition || "not_found";
  }
  if (f.publication_year) {
    payload.publication_year = m.fields.publication_year == null ? null : m.fields.publication_year;
    payload.publication_year_source = m.provenance.publication_year || "not_found";
  }
  if (f.publication_date) {
    payload.publication_date = m.fields.publication_date || "";
    payload.publication_date_source = m.provenance.publication_date || "not_found";
  }
  if (f.publisher) {
    payload.publisher = m.fields.publisher || "";
    payload.publisher_source = m.provenance.publisher || "not_found";
  }
  if (f.place_of_publication) {
    payload.place_of_publication = m.fields.place_of_publication || "";
    payload.place_of_publication_source = m.provenance.place_of_publication || "not_found";
  }
  if (f.isbn) {
    payload.isbn = m.fields.isbn || [];
    payload.isbn_source = m.provenance.isbn || "not_found";
  }
  if (f.doi) {
    payload.doi = m.fields.doi || "";
    payload.doi_source = m.provenance.doi || "not_found";
  }
  if (f.url) {
    payload.url = m.fields.url || "";
    payload.url_source = m.provenance.url || "not_found";
  }
  if (f.language) {
    payload.language = m.fields.language || "";
    payload.language_source = m.provenance.language || "not_found";
  }
  if (f.total_pages) {
    payload.total_pages = m.fields.total_pages == null ? null : m.fields.total_pages;
    payload.total_pages_source = m.provenance.total_pages || "not_found";
  }
  if (f.chapters) {
    payload.chapters = m.chapters || [];
    payload.chapters_source = m.chapters_source || "not_found";
  }
  if (f.keywords) {
    payload.keywords = m.keywords.keywords || [];
    payload.keywords_source = m.keywords.source || "not_found";
    payload.keywords_model = m.keywords.model || "";
    if (m.keywords.error) payload.keywords_error = m.keywords.error;
  }
  if (f.subject) {
    payload.subject = m.subject.subject || "";
    payload.subject_topics = m.subject.topics || [];
    payload.subject_source = m.subject.source || "not_found";
    if (m.subject.error) payload.subject_error = m.subject.error;
  }
  if (f.statistics) {
    payload.statistics = m.statistics;
  }
  if (m.notes && m.notes.length) payload._notes = m.notes;
  return payload;
}

// ---------------------------------------------------------------------------
// 处理任务
// ---------------------------------------------------------------------------

function newJob() {
  const id = String(++jobSeq) + "-" + Date.now().toString(36);
  const job = {
    id,
    createdAt: new Date().toISOString(),
    running: true,
    logs: [],
    result: null,
    error: null,
    files: {},
    progress: { stage: "starting", percent: 0 },
  };
  jobs.set(id, job);
  while (jobs.size > 20) jobs.delete(jobs.keys().next().value);
  return job;
}

function jobLog(job, line) {
  const text = String(line == null ? "" : line).slice(0, 1000);
  job.logs.push(text);
  try {
    console.log("  [" + job.id + "] " + text);
  } catch {
    /* ignore */
  }
}

/**
 * 执行单文件处理。确定性清洗先完成并写出；元数据/LLM 失败不中断清洗结果。
 */
async function runJob(job, input) {
  const settings = input.settings;
  const mdPath = input.mdPath;
  const outDir = input.outputDir;
  const tagsOnly = !!settings.tagsOnly;
  const stem = deriveOutputStem(mdPath);
  const paths = outputPaths(outDir, stem);

  jobLog(job, `Input: ${mdPath}`);
  jobLog(job, `Output folder: ${paths.dir}`);
  job.progress = { stage: "reading", percent: 5 };

  const md = readTextIfExists(mdPath);
  if (md == null) throw new Error("Cannot read input file: " + mdPath);
  jobLog(job, `Source: ${md.length.toLocaleString()} chars, ${md.split("\n").length.toLocaleString()} lines`);

  job.progress = { stage: "cleaning", percent: 15 };
  const cleaned = clean.cleanMarkdown(md, settings.options);
  const s = cleaned.stats;
  if (s.mode === "conservative") {
    jobLog(
      job,
      `Cleaned to ${cleaned.text.length.toLocaleString()} chars (conservative formatting: no content removed); paragraphs merged ${s.paragraphMerges}, hyphen repairs ${s.hyphenRepairs}, headings levelled ${s.headingLevelsFixed}`
    );
    jobLog(
      job,
      `Preserved: equations ${s.mathBlocks}, tables ${s.tables}, figure OCR blocks ${s.detailBlocks}, images ${s.images}, chapters ${s.chapterCount}`
    );
    if (cleaned.validation) {
      jobLog(
        job,
        cleaned.validation.ok
          ? `Preservation check: PASSED (${cleaned.validation.tokensBefore} word tokens, 0 lost)`
          : `Preservation check: FAILED (${cleaned.validation.missingCount} lost token types)`
      );
    }
  } else {
    jobLog(
      job,
      `Cleaned to ${cleaned.text.length.toLocaleString()} chars; chapters ${s.chapterCount}, headings fixed ${s.headingLevelsFixed}, chapter numbers restored ${s.chapterNumbersRestored}, chapters inserted ${s.chaptersInserted}`
    );
    jobLog(
      job,
      `Removed: TOC ${s.tocRemoved ? s.tocEntries + " entries" : "0"}, index sections ${s.indexSections}, back cover ${s.backCoverRemoved}, images ${s.images}, figure OCR blocks ${s.detailBlocks}, duplicate blocks ${s.duplicateBlocks}, watermarks ${s.watermarkLines}`
    );
    jobLog(
      job,
      `Kept: figure captions ${s.captionsKept}, table captions ${s.tableCaptionsKept}, tables converted ${s.tablesConverted}, reference sections ${s.referenceSections} (${s.referenceEntries} entries), equations protected ${s.mathBlocks}`
    );
  }

  let processedPath = null;
  let previewPath = null;
  if (!tagsOnly) {
    job.progress = { stage: "writing", percent: 35 };
    ensureOutputDir(paths.dir);
    processedPath = paths.processed;
    fs.writeFileSync(processedPath, cleaned.text, "utf8");
    jobLog(job, `Processed Markdown: ${processedPath}`);

    const annotated = clean.annotateMarkdown(md, settings.options);
    previewPath = paths.preview;
    fs.writeFileSync(
      previewPath,
      preview.renderPreviewHtml({
        annotated: annotated.text,
        title: cleaned.title,
        stats: cleaned.stats,
        sourcePath: mdPath,
        previewPath,
        mode: cleaned.stats && cleaned.stats.mode === "conservative" ? "conservative" : "legacy",
      }),
      "utf8"
    );
    jobLog(job, `Highlight preview: ${previewPath}`);
    job.files.processed = processedPath;
    job.files.preview = previewPath;

    // 保守模式：写出变更报告（Markdown + JSON）并附在任务产物里
    if (s.mode === "conservative" && cleaned.changes && cleaned.validation) {
      const reportMd = renderChangeReport({
        sourcePath: mdPath,
        title: cleaned.title,
        stats: cleaned.blockStats || {},
        validation: cleaned.validation,
        changes: cleaned.changes,
      });
      fs.writeFileSync(paths.changesMd, reportMd, "utf8");
      fs.writeFileSync(
        paths.changesJson,
        JSON.stringify(
          changesToJson({
            sourcePath: mdPath,
            title: cleaned.title,
            stats: cleaned.blockStats || {},
            validation: cleaned.validation,
            changes: cleaned.changes,
          }),
          null,
          2
        ) + "\n",
        "utf8"
      );
      job.files.changes = paths.changesMd;
      job.files.changesJson = paths.changesJson;
      jobLog(job, `Change report: ${paths.changesMd} (${cleaned.changes.length} changes)`);
    }
  } else {
    jobLog(job, "Tags-only mode: skipping processed Markdown and preview output");
  }

  let tagsPath = null;
  let tags = null;
  let tagsError = "";
  let promptsSent = null;
  if (settings.tags.enabled && TAG_FIELDS.some((k) => settings.tags.fields[k])) {
    job.progress = { stage: "metadata", percent: 55 };
    const tagsSettings = JSON.parse(JSON.stringify(settings));
    tagsSettings.tags.fields.keywords = !!settings.tags.fields.keywords && settings.llm.tasks.keywords !== false;
    tagsSettings.tags.fields.subject = !!settings.tags.fields.subject && settings.llm.tasks.subject !== false;
    tagsSettings.tags.useLlmDocType = !!settings.tags.useLlmDocType && settings.llm.tasks.documentType !== false;
    tagsSettings.tags.useLlmBibliographic = !!settings.tags.useLlmBibliographic && settings.llm.tasks.bibliographic !== false;
    try {
      const metaResult = await meta.buildBookMetadata({
        md,
        cleanResult: cleaned,
        filePath: mdPath,
        settings: tagsSettings,
        log: (line) => jobLog(job, line),
      });
      for (const n of metaResult.notes) jobLog(job, "Metadata note: " + n);
      jobLog(
        job,
        `Metadata: type=${metaResult.document_type.document_type} (${metaResult.document_type.document_type_source}), title="${metaResult.fields.title}", authors=${metaResult.fields.authors.length}, chapters=${metaResult.chapters.length}`
      );
      jobLog(
        job,
        `Provenance: ` +
          ["title", "authors", "publisher", "publication_year", "isbn", "doi", "language"]
            .map((k) => `${k}=${metaResult.provenance[k] || "not_found"}`)
            .join(", ")
      );
      job.progress = { stage: "writing-tags", percent: 85 };
      ensureOutputDir(paths.dir);
      promptsSent = metaResult.prompts || null;
      tags = buildTagsPayload({ settings: tagsSettings, metaResult, cleanResult: cleaned, sourcePath: mdPath });
      tagsPath = paths.tags;
      fs.writeFileSync(tagsPath, JSON.stringify(tags, null, 2) + "\n", "utf8");
      jobLog(job, `Tag file: ${tagsPath}`);
      job.files.tags = tagsPath;
      job.resultPrompts = promptsSent;
    } catch (e) {
      tagsError = e.message;
      jobLog(job, "Tag generation failed: " + e.message);
    }
  } else {
    jobLog(job, "Tag file generation is disabled or no fields are selected");
  }

  job.progress = { stage: "done", percent: 100 };
  return {
    ok: !tagsError,
    tagsError,
    sourcePath: mdPath,
    outputDir: outDir,
    outputFolder: paths.dir,
    stem,
    tagsOnly,
    processedPath,
    previewPath,
    tagsPath,
    stats: s,
    title: cleaned.title,
    chapters: cleaned.chapters || [],
    tags,
    prompts: promptsSent,
    files: job.files,
  };
}

// ---------------------------------------------------------------------------
// 提示词预览
// ---------------------------------------------------------------------------

function promptPreview({ task, prompt, settings, mdPath, options }) {
  const def = prompts.TASK_DEFS[task];
  if (!def) return { ok: false, error: "Unknown prompt task: " + task };
  const tpl = prompt && typeof prompt === "object" ? prompt : settings.prompts[task];
  const validation = prompts.validatePrompt(task, tpl);
  const md = mdPath ? readTextIfExists(mdPath) : null;
  if (md == null) {
    return { ok: false, error: "Select an existing Markdown file to preview the prompt with real document information", validation };
  }
  const cleaned = cachedClean(mdPath, options || settings.options);
  const vars = meta.buildPromptVars({ md, cleanResult: cleaned, title: cleaned.title }, task, settings.tags);
  const built = prompts.buildPrompt(task, tpl, vars);
  return {
    ok: true,
    task,
    validation,
    placeholders: { required: def.placeholders, optional: def.optional },
    varsUsed: Object.keys(vars).reduce((o, k) => ({ ...o, [k]: String(vars[k] || "").length }), {}),
    system: built.system,
    user: built.user,
    chars: built.system.length + built.user.length,
  };
}

// ---------------------------------------------------------------------------
// API 路由
// ---------------------------------------------------------------------------

async function handleApi(req, res, pathname, body) {
  // 基本信息
  if (pathname === "/api/info") {
    return sendJson(res, 200, {
      ok: true,
      name: "md-clean-factual",
      port: PORT,
      processedSuffix: PROCESSED_SUFFIX,
      tagsSuffix: TAGS_SUFFIX,
      previewSuffix: PREVIEW_SUFFIX,
      cleanDirSuffix: CLEAN_DIR_SUFFIX,
      providers: MODEL_PROVIDERS,
      tagFields: TAG_FIELDS,
      defaultTagFields: DEFAULT_TAG_FIELDS,
      defaultOptions: DEFAULT_OPTIONS,
      promptTasks: Object.entries(prompts.TASK_DEFS).map(([id, d]) => ({
        id,
        label: d.label,
        labelZh: d.labelZh,
        placeholders: d.placeholders,
        optional: d.optional,
        description: d.description,
        descriptionZh: d.descriptionZh,
      })),
      defaultPrompts: prompts.DEFAULT_PROMPTS,
      defaultTaskFlags: prompts.DEFAULT_TASK_FLAGS,
    });
  }

  // 设置持久化
  if (pathname === "/api/settings") {
    if (req.method === "GET") return sendJson(res, 200, { ok: true, settings: state.settings });
    const s = body.settings && typeof body.settings === "object" ? body.settings : null;
    if (!s) return sendJson(res, 400, { error: "Missing settings" });
    state.settings = sanitizeSettings(s);
    saveState(state);
    return sendJson(res, 200, { ok: true, settings: state.settings });
  }

  // 目录 / 文件浏览（图形化选择器）
  if (pathname === "/api/list-dir") {
    let dir = String(body.dir || "").trim();
    if (!dir) {
      const last = state.settings.inputPath ? path.dirname(state.settings.inputPath) : "";
      dir = last && isDirectory(last) ? last : os.homedir();
    }
    dir = path.resolve(dir);
    if (isFile(dir)) dir = path.dirname(dir);
    if (!isDirectory(dir)) return sendJson(res, 400, { ok: false, error: "Directory does not exist: " + dir });
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "Cannot read directory: " + e.message });
    }
    const dirs = [];
    const files = [];
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      if (["node_modules", "__pycache__", "MinerU output"].includes(ent.name)) continue;
      if (ent.isDirectory()) dirs.push(ent.name);
      else if (/\.(?:md|markdown)$/i.test(ent.name)) files.push(ent.name);
    }
    dirs.sort((a, b) => a.localeCompare(b));
    files.sort((a, b) => a.localeCompare(b));
    return sendJson(res, 200, {
      ok: true,
      dir,
      parent: path.dirname(dir) === dir ? null : path.dirname(dir),
      dirs,
      files,
      mode: body.mode === "dir" ? "dir" : "file",
    });
  }

  // 浏览器原生文件选择器导入（File System Access / <input type=file> 无绝对路径，复制到 inbox）
  if (pathname === "/api/import-file") {
    const name = String(body.name || "imported.md").trim();
    const content = body.content;
    if (typeof content !== "string" || !content.length) return sendJson(res, 400, { ok: false, error: "Empty file content" });
    if (content.length > 60 * 1024 * 1024) return sendJson(res, 400, { ok: false, error: "File is too large (limit 60 MB)" });
    if (!/\.(?:md|markdown)$/i.test(name)) return sendJson(res, 400, { ok: false, error: "Only .md / .markdown files can be imported" });
    try {
      fs.mkdirSync(INBOX_DIR, { recursive: true });
      const safe = path.basename(name).replace(/[\\/:*?"<>|]/g, "_");
      const target = path.join(INBOX_DIR, safe);
      fs.writeFileSync(target, content, "utf8");
      return sendJson(res, 200, { ok: true, path: target, name: safe, size: Buffer.byteLength(content), note: "A copy was imported into the application inbox." });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: "Import failed: " + e.message });
    }
  }

  // 输入文件校验
  if (pathname === "/api/validate-input") {
    const v = validateInputPath(body.path);
    return sendJson(res, v.ok ? 200 : 400, v);
  }

  // 输出目录校验 / 命名预览
  if (pathname === "/api/validate-output") {
    const input = validateInputPath(body.mdPath);
    if (!input.ok) return sendJson(res, 400, { ok: false, error: "Select a valid input file first" });
    const dir = String(body.dir || "").trim() ? path.resolve(String(body.dir).trim()) : input.dir;
    const writable = checkOutputDir(dir);
    if (!writable.ok) return sendJson(res, 400, { ok: false, error: writable.error, dir });
    const stem = deriveOutputStem(input.path);
    const paths = outputPaths(dir, stem);
    const existing = {
      folder: fs.existsSync(paths.dir),
      processed: fs.existsSync(paths.processed),
      tags: fs.existsSync(paths.tags),
      preview: fs.existsSync(paths.preview),
      changesMd: fs.existsSync(paths.changesMd),
      changesJson: fs.existsSync(paths.changesJson),
    };
    return sendJson(res, 200, { ok: true, dir, stem, paths, existing, willCreate: !!writable.willCreate, defaulted: !String(body.dir || "").trim() });
  }

  // 清洗预览（不写文件）
  if (pathname === "/api/preview") {
    try {
      const v = validateInputPath(body.mdPath);
      if (!v.ok) return sendJson(res, 400, { ok: false, error: v.error });
      const options = body.options && typeof body.options === "object" ? body.options : state.settings.options;
      const result = cachedClean(v.path, options);
      const text = result.text;
      return sendJson(res, 200, {
        ok: true,
        title: result.title,
        stats: result.stats,
        chapters: result.chapters || [],
        originalLength: (readTextIfExists(v.path) || "").length,
        cleanedLength: text.length,
        preview: text.slice(0, 16000),
        truncated: text.length > 16000,
        outputStem: deriveOutputStem(v.path),
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // 确定性元数据预览（不联网、不调用 LLM）
  if (pathname === "/api/metadata-preview") {
    try {
      const v = validateInputPath(body.mdPath);
      if (!v.ok) return sendJson(res, 400, { ok: false, error: v.error });
      const md = readTextIfExists(v.path);
      const cleaned = cachedClean(v.path, body.options || state.settings.options);
      const settings = sanitizeSettings({ ...state.settings, ...(body.settings || {}) });
      settings.tags.useCrossref = false;
      settings.tags.useLlmDocType = false;
      settings.tags.useLlmBibliographic = false;
      settings.tags.fields.keywords = false;
      const r = await meta.buildBookMetadata({ md, cleanResult: cleaned, filePath: v.path, settings, log: () => {} });
      return sendJson(res, 200, {
        ok: true,
        fields: r.fields,
        provenance: r.provenance,
        document_type: r.document_type,
        chapters: r.chapters,
        statistics: r.statistics,
        notes: r.notes,
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // 提示词预览（真实文档替换占位符）
  if (pathname === "/api/prompt-preview") {
    try {
      const settings = sanitizeSettings({ ...state.settings, ...(body.settings || {}) });
      const r = promptPreview({
        task: String(body.task || "keywords"),
        prompt: body.prompt,
        settings,
        mdPath: String(body.mdPath || settings.inputPath || "").trim(),
        options: body.options || settings.options,
      });
      return sendJson(res, r.ok ? 200 : 400, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // LLM 接口
  if (pathname === "/api/list-models") {
    const r = await llm.listModels(body.model || {});
    return sendJson(res, 200, { ok: true, ...r });
  }
  if (pathname === "/api/test-model") {
    const r = await llm.testModel(body.model || {});
    return sendJson(res, 200, { ok: true, ...r });
  }
  if (pathname === "/api/scan-reasoning") {
    const r = await llm.scanReasoningLevels(body.model || {});
    return sendJson(res, 200, { ok: true, ...r });
  }

  // 开始处理（异步任务，前端轮询 /api/job）
  if (pathname === "/api/process") {
    try {
      const v = validateInputPath(body.mdPath || (body.settings && body.settings.inputPath));
      if (!v.ok) return sendJson(res, 400, { ok: false, error: v.error });
      const settings = sanitizeSettings({ ...state.settings, ...(body.settings || {}) });
      if (settings.tagsOnly && (!settings.tags.enabled || !TAG_FIELDS.some((k) => settings.tags.fields[k]))) {
        return sendJson(res, 400, { ok: false, error: "Tags-only mode requires tag generation to be enabled with at least one field selected" });
      }
      const outDir = String(body.outputDir || settings.outputDir || "").trim() ? path.resolve(String(body.outputDir || settings.outputDir).trim()) : v.dir;
      const writable = ensureOutputDir(outDir);
      if (!writable.ok) return sendJson(res, 400, { ok: false, error: writable.error });

      const stem = deriveOutputStem(v.path);
      const paths = outputPaths(outDir, stem);
      const anyTagFields = TAG_FIELDS.some((k) => settings.tags.fields[k]);
      const wantTags = settings.tags.enabled && anyTagFields;
      const conservative = !settings.options || settings.options.mode !== "legacy";
      const required = settings.tagsOnly
        ? (wantTags ? [paths.tags] : [])
        : [
            paths.processed,
            paths.preview,
            ...(conservative ? [paths.changesMd, paths.changesJson] : []),
            ...(wantTags ? [paths.tags] : []),
          ];
      const existing = required.filter((p) => fs.existsSync(p));
      if (existing.length && !settings.overwrite) {
        return sendJson(res, 409, {
          ok: false,
          error: "Output already exists. Enable \"overwrite existing outputs\" to replace it.",
          existing,
          outputFolder: paths.dir,
        });
      }

      const job = newJob();
      job.files = {};
      runJob(job, { settings, mdPath: v.path, outputDir: outDir })
        .then((result) => {
          job.running = false;
          job.result = result;
          jobLog(job, result.tagsError ? "Finished with tag-generation error" : "Finished successfully");
        })
        .catch((e) => {
          job.running = false;
          job.error = e.message || String(e);
          job.progress = { stage: "error", percent: 100 };
          jobLog(job, "Failed: " + job.error);
        });
      return sendJson(res, 200, { ok: true, jobId: job.id, outputFolder: paths.dir, stem });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === "/api/job") {
    const job = jobs.get(String(body.id || ""));
    if (!job) return sendJson(res, 404, { ok: false, error: "Job not found" });
    return sendJson(res, 200, { ok: true, job });
  }

  if (pathname === "/api/job-file") {
    const job = jobs.get(String(body.id || ""));
    if (!job) return sendJson(res, 404, { ok: false, error: "Job not found" });
    const kind = String(body.kind || "");
    const file = job.files[kind];
    if (!file || !isFile(file)) return sendJson(res, 404, { ok: false, error: "Output file is not available" });
    const download = body.download === true || body.download === "1";
    const name = path.basename(file);
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${encodeURIComponent(name)}"`,
      "Cache-Control": "no-store",
    });
    return fs.createReadStream(file).pipe(res);
  }

  // 打开输出目录（macOS open / Windows start / Linux xdg-open）
  if (pathname === "/api/open-dir") {
    const dir = String(body.dir || "").trim();
    if (!dir) return sendJson(res, 400, { error: "Directory is required" });
    const abs = path.resolve(dir);
    if (!isDirectory(abs)) return sendJson(res, 400, { error: "Directory does not exist: " + abs });
    const opener =
      process.platform === "win32"
        ? { cmd: "cmd", args: ["/c", "start", "", abs] }
        : process.platform === "darwin"
          ? { cmd: "open", args: [abs] }
          : { cmd: "xdg-open", args: [abs] };
    try {
      execFile(opener.cmd, opener.args, { cwd: ROOT }, () => {});
    } catch {
      /* 打不开就只返回路径 */
    }
    return sendJson(res, 200, { ok: true, path: abs });
  }

  return sendJson(res, 404, { error: "Unknown API endpoint" });
}

// ---------------------------------------------------------------------------
// 服务启动
// ---------------------------------------------------------------------------

function main() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    try {
      if (req.method === "GET" && ["/api/info", "/api/settings", "/api/job-file"].includes(url.pathname)) {
        const q = Object.fromEntries(url.searchParams.entries());
        return await handleApi(req, res, url.pathname, q);
      }
      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        const body = await readBody(req);
        return await handleApi(req, res, url.pathname, body);
      }
      if (req.method === "GET") return serveStatic(req, res, url.pathname);
      return sendJson(res, 405, { error: "Method Not Allowed" });
    } catch (e) {
      return sendJson(res, 500, { error: e.message || "Internal server error" });
    }
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`✗ Port ${PORT} is already in use. Start with PORT=xxxx npm start to change it.`);
      process.exit(1);
    }
    throw err;
  });

  server.listen(PORT, () => {
    console.log("");
    console.log("  md-clean-factual —— 教材 / 专著 Markdown 清洗与图书标签生成");
    console.log("  Textbook & scientific-book Markdown cleaner / book metadata generator");
    console.log("");
    console.log(`  ➜  Local:   http://localhost:${PORT}`);
    console.log(`  ➜  Network: http://<your-ip>:${PORT}`);
    console.log("");
    console.log("  Press Ctrl+C to stop / 按 Ctrl+C 停止");
    console.log("");
  });
}

if (require.main === module) main();

module.exports = { outputPaths, deriveOutputStem, buildTagsPayload };
