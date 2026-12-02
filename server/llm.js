"use strict";

/**
 * 最小 OpenAI 兼容聊天客户端（零依赖，直连；移植自 q-a-factual / qa-r）。
 *
 * - 支持大模型 API 与本地模型地址：http://host:port、http://host:port/v1、
 *   http://host:port/v1/chat/completions 三种写法自动尝试；
 * - 兼容 reasoning 模型：读取 reasoning_content / reasoning，正文为空时回退思考内容；
 * - 支持思考等级参数（reasoning_effort / thinking.type / chat_template_kwargs.enable_thinking），
 *   可在设置页扫描端点接受哪些写法（与 q-a-factual 相同策略）；
 * - 返回 usage / finish_reason / 原始思考过程，便于记录与错误分析。
 */

const https = require("https");
const http = require("http");

const UA = "md-clean-factual/1.0 (book md cleaner; local) Node/" + process.version;

function clip(s, n) {
  const t = String(s == null ? "" : s);
  return t.length > n ? t.slice(0, n) + "…" : t;
}

/**
 * HTTP(S) JSON 请求，跟随 ≤3 次重定向。
 * @returns {Promise<{status:number, ok:boolean, text:string, json:any, headers:object}>}
 */
function requestJson(url, opts = {}) {
  const { method = "GET", headers = {}, body = null, timeoutMs = 60000, _redirects = 0 } = opts;
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      return reject(new Error("Invalid URL: " + url));
    }
    const mod = target.protocol === "http:" ? http : https;
    const payload = body == null ? null : typeof body === "string" ? body : JSON.stringify(body);
    const req = mod.request(
      target,
      {
        method,
        headers: {
          "User-Agent": UA,
          Accept: "application/json",
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (_redirects >= 3) return reject(new Error("Too many redirects"));
          const next = new URL(res.headers.location, target).toString();
          return resolve(requestJson(next, { ...opts, _redirects: _redirects + 1 }));
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, text, json, headers: res.headers });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Request timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Endpoint 归一化与模型列表
// ---------------------------------------------------------------------------

function normalizeEndpoint(endpoint) {
  return String(endpoint || "")
    .trim()
    .replace(/:\/\/0\.0\.0\.0(:\d+)?/, "://127.0.0.1$1");
}

/** chat completions URL 候选（base / base/v1 / 完整 URL 均支持） */
function chatUrls(endpoint) {
  const base = normalizeEndpoint(endpoint).replace(/\/+$/, "");
  if (!base) return [];
  if (/\/chat\/completions$/i.test(base)) return [base];
  const urls = [`${base}/chat/completions`];
  if (!/\/v\d+$/i.test(base)) urls.push(`${base}/v1/chat/completions`);
  return [...new Set(urls)];
}

function modelsUrls(endpoint) {
  const base = normalizeEndpoint(endpoint).replace(/\/+$/, "");
  if (!base) return [];
  const urls = [`${base}/models`];
  if (!/\/v\d+$/i.test(base)) urls.push(`${base}/v1/models`);
  return [...new Set(urls)];
}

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
    const id = String(typeof m === "string" ? m : (m && (m.id || m.model || m.name)) || "").trim();
    if (id && !models.includes(id)) models.push(id);
  }
  return models;
}

/** 扫描端点可用模型（GET /models）；失败不抛错，返回 {ok:false, detail} */
async function listModels(cfg) {
  const endpoint = String((cfg && cfg.endpoint) || "").trim();
  if (!endpoint) return { ok: false, models: [], detail: "Endpoint is not configured" };
  const headers = {};
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  let lastErr = null;
  for (const url of modelsUrls(endpoint)) {
    try {
      const res = await requestJson(url, { headers, timeoutMs: 15000 });
      if (res.status === 404 || res.status === 405) {
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}: ${clip(res.text, 140)}`);
        continue;
      }
      const models = parseModelList(res.json);
      if (!models) {
        lastErr = new Error(`Unrecognized response: ${clip(res.text, 140)}`);
        continue;
      }
      return { ok: true, models, detail: `${models.length} models` };
    } catch (e) {
      lastErr = e;
    }
  }
  return { ok: false, models: [], detail: lastErr ? lastErr.message : "Connection failed" };
}

// ---------------------------------------------------------------------------
// 响应解析
// ---------------------------------------------------------------------------

function messageOf(json) {
  return (json && json.choices && json.choices[0] && json.choices[0].message) || null;
}

/** 正文；reasoning 模型正文为空时回退思考内容（部分网关把正文放在 reasoning） */
function extractContent(json) {
  const msg = messageOf(json);
  if (msg) {
    const c = String(msg.content == null ? "" : msg.content).trim();
    if (c) return c;
    return String(msg.reasoning_content || msg.reasoning || "").trim();
  }
  if (json && typeof json.output_text === "string") return json.output_text.trim();
  if (json && json.choices && json.choices[0] && typeof json.choices[0].text === "string") return json.choices[0].text.trim();
  return "";
}

function extractReasoning(json) {
  const msg = messageOf(json);
  if (!msg) return "";
  return String(msg.reasoning_content || msg.reasoning || "").trim();
}

function extractFinishReason(json) {
  const ch = json && json.choices && json.choices[0];
  if (!ch) return null;
  const fr = ch.finish_reason != null ? ch.finish_reason : ch.finishReason;
  return fr ? String(fr) : null;
}

function extractUsage(json) {
  const u = json && json.usage;
  if (!u) return null;
  const promptTokens = Number(u.prompt_tokens) || 0;
  const completionTokens = Number(u.completion_tokens) || 0;
  return { promptTokens, completionTokens, totalTokens: Number(u.total_tokens) || promptTokens + completionTokens };
}

// ---------------------------------------------------------------------------
// 思考等级（与 q-a-factual 相同的探测策略）
// ---------------------------------------------------------------------------

const REASONING_PROBES = [
  { id: "effort:minimal", label: "minimal (reasoning_effort)", body: { reasoning_effort: "minimal" } },
  { id: "effort:low", label: "low (reasoning_effort)", body: { reasoning_effort: "low" } },
  { id: "effort:medium", label: "medium (reasoning_effort)", body: { reasoning_effort: "medium" } },
  { id: "effort:high", label: "high (reasoning_effort)", body: { reasoning_effort: "high" } },
  { id: "thinking:enabled", label: "enabled (thinking.type=enabled)", body: { thinking: { type: "enabled" } } },
  { id: "thinking:disabled", label: "disabled (thinking.type=disabled)", body: { thinking: { type: "disabled" } } },
  { id: "qwen:on", label: "enabled (enable_thinking)", body: { chat_template_kwargs: { enable_thinking: true } } },
  { id: "qwen:off", label: "disabled (enable_thinking=false)", body: { chat_template_kwargs: { enable_thinking: false } } },
];

function reasoningBodyFor(id) {
  const p = REASONING_PROBES.find((x) => x.id === id);
  return p ? p.body : null;
}

/** 逐候选发极小请求，探测端点接受的思考等级；金丝雀值判断参数是否被静默忽略 */
async function scanReasoningLevels(cfg) {
  const endpoint = String((cfg && cfg.endpoint) || "").trim();
  const model = String((cfg && (cfg.modelId || cfg.modelName)) || "").trim();
  if (!endpoint) return { ok: false, model, levels: [], detail: "Endpoint is not configured" };
  if (!model) return { ok: false, model, levels: [], detail: "Select or enter a model ID first" };
  const headers = { "content-type": "application/json" };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

  const probeOnce = async (extra) => {
    for (const url of chatUrls(endpoint)) {
      try {
        const res = await requestJson(url, {
          method: "POST",
          headers,
          body: { model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false, ...extra },
          timeoutMs: 30000,
        });
        if (res.status === 404 || res.status === 405) continue;
        return { responded: true, ok: res.ok, detail: res.ok ? "accepted" : clip(`HTTP ${res.status}: ${res.text}`, 100) };
      } catch (e) {
        return { responded: false, ok: false, detail: e.message };
      }
    }
    return { responded: false, ok: false, detail: "No usable endpoint URL" };
  };

  const levels = [];
  let networkErr = null;
  for (const probe of REASONING_PROBES) {
    const r = await probeOnce(probe.body);
    if (!r.responded && !networkErr) networkErr = r.detail;
    levels.push({ id: probe.id, label: probe.label, supported: r.ok, ignored: false, detail: r.detail });
  }
  if (levels.every((l) => l.detail === networkErr)) {
    return { ok: false, model, levels, detail: `Connection failed: ${networkErr || "unknown error"}` };
  }
  const families = [...new Set(REASONING_PROBES.map((p) => p.id.split(":")[0]))];
  const ignoredFamilies = new Set();
  for (const family of families) {
    const canary = {
      effort: { reasoning_effort: "__invalid_value__" },
      thinking: { thinking: { type: "__invalid_value__" } },
      qwen: { chat_template_kwargs: { enable_thinking: "__invalid_value__" } },
    }[family];
    if (!canary) continue;
    const r = await probeOnce(canary);
    if (r.responded && r.ok) ignoredFamilies.add(family);
  }
  for (const l of levels) {
    if (l.supported && ignoredFamilies.has(l.id.split(":")[0])) {
      l.ignored = true;
      l.note = "Endpoint accepts invalid values for this parameter family, so it may be silently ignored";
    }
  }
  const accepted = levels.filter((l) => l.supported).length;
  const trusted = levels.filter((l) => l.supported && !l.ignored).length;
  const suffix = ignoredFamilies.size ? `; possibly ignored: ${[...ignoredFamilies].join("/")}` : "";
  return { ok: true, model, levels, detail: `${accepted}/${levels.length} candidates accepted (${trusted} trusted)${suffix}` };
}

// ---------------------------------------------------------------------------
// 对话补全
// ---------------------------------------------------------------------------

/**
 * 单轮对话补全。
 * @param {object} cfg {endpoint, apiKey, modelId|modelName, temperature, maxTokens, reasoningId, timeoutMs}
 * @param {object} opts {system, user, timeoutMs, retries, onUsage}
 * @returns {Promise<string>} 正文（reasoning 模型正文为空时为思考内容）
 */
async function chatCompletion(cfg, opts = {}) {
  if (!cfg || !cfg.endpoint) throw new Error("LLM endpoint is not configured");
  const urls = chatUrls(cfg.endpoint);
  const timeoutMs = Number(opts.timeoutMs || cfg.timeoutMs) || 180000;
  const retries = Number.isFinite(opts.retries) ? opts.retries : 1;
  const messages = [];
  if (opts.system && String(opts.system).trim()) messages.push({ role: "system", content: String(opts.system) });
  messages.push({ role: "user", content: String(opts.user || opts.prompt || "") });
  const headers = { "content-type": "application/json" };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  let lastErr = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    for (const url of urls) {
      try {
        const body = {
          model: cfg.modelId || cfg.modelName || "default",
          messages,
          temperature: cfg.temperature != null ? cfg.temperature : 0.2,
          max_tokens: cfg.maxTokens != null ? cfg.maxTokens : 4096,
          stream: false,
        };
        const reasoning = reasoningBodyFor(cfg.reasoningId);
        if (reasoning) Object.assign(body, reasoning);
        const res = await requestJson(url, { method: "POST", headers, body, timeoutMs });
        if (res.status === 404 || res.status === 405) {
          lastErr = new Error(`HTTP ${res.status}`);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${clip(res.text, 400)}`);
        const content = extractContent(res.json);
        if (!content) throw new Error(`Empty response: ${clip(res.text, 300)}`);
        if (opts.onUsage) {
          try {
            opts.onUsage({ usage: extractUsage(res.json), reasoning: extractReasoning(res.json), finishReason: extractFinishReason(res.json) });
          } catch {
            /* 回调失败不影响调用 */
          }
        }
        return content;
      } catch (e) {
        lastErr = e;
      }
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  throw new Error(`LLM call failed (${cfg.modelId || cfg.endpoint}): ${lastErr ? lastErr.message : "unknown error"}`);
}

/** 连通性测试 */
async function testModel(cfg) {
  try {
    const out = await chatCompletion(cfg, { user: "Reply with exactly: OK", timeoutMs: 60000, retries: 0, maxTokens: 2048 });
    return { ok: out.length > 0, detail: clip(out.replace(/\s+/g, " "), 120) };
  } catch (e) {
    return { ok: false, detail: e.message };
  }
}

module.exports = {
  requestJson,
  normalizeEndpoint,
  chatUrls,
  modelsUrls,
  parseModelList,
  listModels,
  chatCompletion,
  testModel,
  extractContent,
  extractReasoning,
  extractFinishReason,
  extractUsage,
  REASONING_PROBES,
  reasoningBodyFor,
  scanReasoningLevels,
  clip,
};
