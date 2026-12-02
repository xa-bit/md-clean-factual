"use strict";

/**
 * md-clean-factual 配置管理。
 *
 * 全部设置持久化在 server/state.json（白名单深合并 + 类型收敛，与家族项目 qa-r / q-a-factual 同约定）。
 * 设置分四组，彼此独立：
 *   options  清洗选项（教材/专著结构适配）
 *   tags     标签文件字段与元数据策略
 *   llm      大模型接口（OpenAI 兼容；支持本地模型与 reasoning 模型）
 *   prompts  提示词模板（system / user，可编辑、可预览、可恢复默认）
 */

const fs = require("fs");
const path = require("path");

const { DEFAULT_PROMPTS, DEFAULT_TASK_FLAGS } = require("./prompts");

const STATE_PATH = path.join(__dirname, "state.json");

/** 模型供应商注册表（与 q-a-factual / qa-r 一致：选中后自动填接口地址） */
const MODEL_PROVIDERS = [
  { id: "custom", label: "自定义 / 本地（OpenAI 兼容）", endpoint: "" },
  { id: "local", label: "本地 llama-server", endpoint: "http://127.0.0.1:8080" },
  { id: "ollama", label: "Ollama", endpoint: "http://127.0.0.1:11434/v1" },
  { id: "deepseek", label: "DeepSeek", endpoint: "https://api.deepseek.com/v1" },
  { id: "openai", label: "OpenAI", endpoint: "https://api.openai.com/v1" },
  { id: "siliconflow", label: "SiliconFlow 硅基流动", endpoint: "https://api.siliconflow.cn/v1" },
  { id: "zhipu", label: "智谱 GLM", endpoint: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "moonshot", label: "Moonshot Kimi", endpoint: "https://api.moonshot.cn/v1" },
  { id: "openrouter", label: "OpenRouter", endpoint: "https://openrouter.ai/api/v1" },
  { id: "modelscope", label: "ModelScope", endpoint: "https://api-inference.modelscope.cn/v1" },
];

/** 标签文件可选字段（顺序即界面顺序；输出字段名固定英文） */
const TAG_FIELDS = [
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

const DEFAULT_TAG_FIELDS = {
  document_type: true,
  title: true,
  subtitle: false,
  authors: true,
  editors: false,
  edition: false,
  publication_year: true,
  publication_date: false,
  publisher: true,
  place_of_publication: false,
  isbn: false,
  doi: false,
  url: false,
  language: true,
  total_pages: false,
  chapters: true,
  keywords: true,
  subject: false,
  statistics: false,
};

/** 清洗选项默认值：以“保留科学内容”为先，只移除提取伪影与出版包装 */
const DEFAULT_OPTIONS = {
  // 清洗模式：conservative = 只修排版、不删内容（默认）；legacy = 旧版深度清洗
  mode: "conservative",

  // 前置/后置内容
  removeTableOfContents: true, // 目录是结构信息：用于恢复章节编号，本身不进入正文
  removeCopyright: true, // 版权页、出版信息、ISBN 行等（元数据另行提取）
  removeIndexes: true, // Name Index / Subject Index（只有页码，无科学内容）
  removeBackCover: true, // 封底简介、作者简介等出版包装
  keepPreface: true, // Preface / Foreword 保留（常含科学背景）
  keepNomenclature: true, // List of Symbols / Abbreviations / Glossary 保留（高价值事实信息）
  removeAcknowledgments: false, // 致谢无语料价值，但默认保留，避免误删
  removeDataAvailability: false, // 教材中罕见，默认保留
  removeAuthorInfo: true, // 书名页作者/单位/出版行（前置区，逐行识别）

  // 结构与清洗伪影
  normalizeHeadings: true, // 章节层级规范化（编号深度优先，避免 MinerU 拍平）
  restoreChapterNumbers: true, // 丢失编号的章标题按本书目录恢复编号（不新造标题）
  insertMissingChapterHeadings: true, // 章标题完全丢失时按目录补回标题行（可关闭）
  dedupeRepeatedBlocks: true, // MinerU 跨页重复段落去重（仅完全相同的长段落）

  // 图表
  removeImages: true, // 图片行与 <details> OCR/ flowchart 块（图片内容无法进入语料）
  keepFigureCaptions: true, // 图注保留原位（事实型 QA 高价值）
  removeTables: false, // 表格默认保留（数值数据高价值）；HTML 表转 md 管道表
  removeFigureRefs: false, // 文中图表引用默认保留（与图注/表注对应）
  keepCaptions: false, // 可选：图注/表注集中到文末 Figures/Tables（md-clean 旧模式）

  // 参考文献与引用
  referenceMode: "preserve", // preserve | remove | normalize（分章保留，不合并）
  removeInTextCitations: false, // 可选：删除文中引用（默认保留作者-年份信息）

  // 出版伪影
  removeWatermarks: true, // DRAFT / PROOF / 页码 / 扫描水印
  removePublisherJunk: true, // DOI 行、ISSN、收稿日期、版权页脚等
};

const DEFAULT_SETTINGS = {
  inputPath: "",
  outputDir: "", // 空 = 输入文件所在目录
  overwrite: false,
  tagsOnly: false,
  options: { ...DEFAULT_OPTIONS },
  tags: {
    enabled: true,
    fields: { ...DEFAULT_TAG_FIELDS },
    keywordCount: 8,
    useCrossref: true, // 题名匹配 >= 阈值才采用；失败不影响确定性清洗
    useLlmDocType: true, // 规则无法分类时才调用 LLM
    useLlmBibliographic: false, // 可选：从版权页/前置页抽取书目字段
  },
  llm: {
    provider: "custom",
    endpoint: "",
    apiKey: "",
    modelId: "",
    modelName: "",
    temperature: 0.2,
    maxTokens: 4096,
    timeoutMs: 180000,
    reasoningId: "",
    tasks: { ...DEFAULT_TASK_FLAGS },
  },
  prompts: JSON.parse(JSON.stringify(DEFAULT_PROMPTS)),
};

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** 白名单深合并：未知键忽略；类型不符时尽量收敛（数字字符串 → 数字） */
function mergeInto(base, incoming) {
  if (!isPlainObject(incoming)) return base;
  for (const [k, v] of Object.entries(incoming)) {
    if (!(k in base)) continue;
    if (isPlainObject(base[k]) && isPlainObject(v)) mergeInto(base[k], v);
    else if (typeof base[k] === typeof v) base[k] = v;
    else if (typeof base[k] === "number" && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      base[k] = Number(v);
    }
  }
  return base;
}

/** 清洗选项单独收敛：referenceMode 枚举校验 */
function sanitizeOptions(incoming) {
  const out = mergeInto({ ...DEFAULT_OPTIONS }, incoming);
  if (!["preserve", "remove", "normalize"].includes(out.referenceMode)) out.referenceMode = "preserve";
  if (!["conservative", "legacy"].includes(out.mode)) out.mode = "conservative";
  return out;
}

function sanitizeSettings(incoming) {
  const s = structuredClone(DEFAULT_SETTINGS);
  mergeInto(s, incoming || {});
  const rawOptions = incoming && isPlainObject(incoming.options) ? incoming.options : pickLegacyOptions(incoming);
  s.options = sanitizeOptions(rawOptions);
  if (!["preserve", "remove", "normalize"].includes(s.options.referenceMode)) s.options.referenceMode = "preserve";
  // 提示词：空串回落默认（避免保存空模板后无法运行）
  for (const task of Object.keys(DEFAULT_PROMPTS)) {
    if (!isPlainObject(s.prompts[task])) s.prompts[task] = { ...DEFAULT_PROMPTS[task] };
    for (const part of ["system", "user"]) {
      if (typeof s.prompts[task][part] !== "string" || !s.prompts[task][part].trim()) {
        s.prompts[task][part] = DEFAULT_PROMPTS[task][part];
      }
    }
  }
  s.tags.fields = { ...DEFAULT_TAG_FIELDS, ...(isPlainObject(s.tags.fields) ? s.tags.fields : {}) };
  for (const k of TAG_FIELDS) s.tags.fields[k] = !!s.tags.fields[k];
  s.tags.keywordCount = Math.max(1, Math.min(40, Number(s.tags.keywordCount) || 8));
  s.llm.temperature = Math.max(0, Math.min(2, Number(s.llm.temperature) || 0));
  s.llm.maxTokens = Math.max(64, Math.min(128000, Number(s.llm.maxTokens) || 4096));
  s.llm.timeoutMs = Math.max(5000, Math.min(1800000, Number(s.llm.timeoutMs) || 180000));
  s.inputPath = String(s.inputPath || "").slice(0, 2000);
  s.outputDir = String(s.outputDir || "").slice(0, 2000);
  return s;
}

/** 兼容早期 journal 版字段（removeReferences / normalizeCitations …），仅用于迁移旧 state.json */
function pickLegacyOptions(incoming) {
  if (!isPlainObject(incoming)) return {};
  const map = {
    removeTableOfContents: incoming.removeTableOfContents,
    keepFigureCaptions: incoming.keepCaptions === undefined ? undefined : !!incoming.keepCaptions,
    normalizeHeadings: incoming.normalizeHeadings,
    removeImages: incoming.removeImages,
    removeTables: incoming.removeTables,
    removeFigureRefs: incoming.removeFigureRefs,
    removeAcknowledgments: incoming.removeAcknowledgments,
    removeDataAvailability: incoming.removeDataAvailability,
    removeAuthorInfo: incoming.removeAuthorInfo,
    removeInTextCitations: incoming.removeCitations,
  };
  const out = {};
  for (const [k, v] of Object.entries(map)) if (typeof v === "boolean") out[k] = v;
  if (incoming.normalizeCitations === true) out.referenceMode = "normalize";
  else if (incoming.removeReferences === true) out.referenceMode = "remove";
  return out;
}

function loadState() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    /* 首次运行无 state.json */
  }
  return { settings: sanitizeSettings(saved.settings || saved) };
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

module.exports = {
  STATE_PATH,
  MODEL_PROVIDERS,
  TAG_FIELDS,
  DEFAULT_TAG_FIELDS,
  DEFAULT_OPTIONS,
  DEFAULT_SETTINGS,
  sanitizeOptions,
  sanitizeSettings,
  loadState,
  saveState,
};
