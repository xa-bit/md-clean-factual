"use strict";

/**
 * 教材参考文献与文中引用处理（确定性解析）。
 *
 * 与期刊版 md-clean 的差异：
 * - 一本教材可能有**多个**参考文献章节（每章末 References / Further Reading / Suggested Reading），
 *   也可能只有一个全书书目（有时 MinerU 丢失了 References 标题，只剩一串 `- Author, Year: …` 条目）；
 * - 默认策略是 preserve：参考文献与文中引用原样保留，不合并章末书目；
 * - normalize 策略在原章节位置规范化（不移动、不合并），并按章作用域解析文中引用，
 *   保留“某章引用 → 该章书目”的对应关系；
 * - 数学公式区域不参与引用处理。
 */

const { maskInlineMath } = require("./textutil");
const { parseHeadingNumber, titleSim } = require("./structure");

/** 参考文献章节标题（独立成行；可带 # / ** 前缀） */
const REF_HEADING_RE =
  /^\s*(?:#{1,6}\s*)?(?:\*\*)?\s*(?:references?|bibliography|literature\s+cited|works\s+cited|further\s+reading|suggested\s+reading|references?\s+and\s+notes|bibliographic\s+notes|reference\s+list)\s*(?:\*\*)?\s*[.：:]?\s*$/i;

const PAREN_RE = /\(((?:[^()]|\[[^\]]*\])*)\)/g;

const MONTH_WORD_RE =
  /^(?:january|february|march|april|may|june|july|august|september|october|november|december|jan\.?|feb\.?|mar\.?|apr\.?|jun\.?|jul\.?|aug\.?|sept?\.?|oct\.?|nov\.?|dec\.?)$/i;

const UNIT_WORD_RE =
  /^(?:km|mm|cm|dm|nm|pm|fm|µm|kg|mg|ng|pg|µg|ms|ns|ps|µs|kv|mv|gv|ma|ka|ga|kyr|myr|gyr|mol|ml|cl|dl|bp|kb|mb|gb|tb|ha|db|ppm|ppt)$/i;

function normKey(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[''’]/g, "")
    .toLowerCase()
    .trim();
}

/** 屏蔽 DOI / URL（等长替换，保持偏移一致） */
function maskDoiUrl(s) {
  return s.replace(/(?:https?:\/\/|doi\.org\/|dx\.doi\.org\/|\bdoi\s*[:：]?\s*10\.|\b10\.\d{4,}\/)\S*/gi, (m) => " ".repeat(m.length));
}

// ---------------------------------------------------------------------------
// 作者链解析（与 md-clean 一致：姓前 / 名前 / AGU 混排）
// ---------------------------------------------------------------------------

const PARTICLE_ALT = "[Vv]an|[Vv]on|[Dd]e|[Dd]er|[Dd]a|[Dd]i|[Dd]u|[Dd]el|[Ll]a|[Ll]e|bin|ibn|[Aa]l";

// 名字缩写：A. / A. B. / Th. / Ch. / J.-P.（教材书目常见欧陆缩写）
const INITIALS_ALT = "[A-Z][a-z]?\\.(?:\\s*-?\\s*[A-Z][a-z]?\\.)*";
const SURNAME_FIRST_CHUNK = new RegExp(
  "^((?:(?:" + PARTICLE_ALT + ")\\s+)*[A-ZÀ-ÿ][A-Za-zÀ-ÿ''’.\\-]*[A-Za-zÀ-ÿ''’\\-])\\s*,\\s*(" + INITIALS_ALT + ")"
);
const GIVEN_FIRST_CHUNK = new RegExp(
  "^(" + INITIALS_ALT + ")\\s+((?:(?:" + PARTICLE_ALT + ")\\s+)*[A-ZÀ-ÿ][A-Za-zÀ-ÿ''’\\-]+)"
);

function parseAuthorChain(zone) {
  const authors = [];
  let etAl = false;
  let s = String(zone || "");
  for (;;) {
    let m = s.match(SURNAME_FIRST_CHUNK);
    if (m && authors.length >= 1) {
      const after = s.slice(m[0].length);
      if (/^\s+[A-ZÀ-ÿ][A-Za-z''’\-]+\s*,\s*\d/.test(after)) m = null;
    }
    if (m) {
      authors.push({ surname: m[1], initials: m[2] });
    } else {
      m = s.match(GIVEN_FIRST_CHUNK);
      if (m) authors.push({ surname: m[2], initials: m[1] });
    }
    if (!m) break;
    s = s.slice(m[0].length);
    const sep = s.match(/^(?:\s*[,;]\s*(?:and\s+)?|\s+and\s+|\s*&\s*|\s+)/);
    if (sep) s = s.slice(sep[0].length);
    const ea = s.match(/^[Ee]t\s+al\.?/);
    if (ea) {
      etAl = true;
      s = s.slice(ea[0].length);
      break;
    }
  }
  return { authors, etAl, rest: s };
}

function authorListDisplay(e) {
  if (!e.authors || !e.authors.length) return "";
  const names = e.authors.map((a) => {
    const ini = ((a.initials || "").match(/[A-Z][a-z]?/g) || []).join(" ");
    return a.surname.replace(/\.$/, "") + (ini ? " " + ini : "");
  });
  let head = names.slice(0, 3).join(", ");
  if (e.etAl || names.length > 3) head += ", et al.";
  return e.year ? head + " (" + e.year + (e.suffix || "") + ")" : head;
}

function citationDisplay(e) {
  if (!e.surname) return "";
  const ini = ((e.initials || "").match(/[A-Z][a-z]?/g) || []).join(" ");
  const base = e.surname + (ini ? " " + ini : "") + (e.multi ? ", et al." : "");
  return e.year ? base + " (" + e.year + (e.suffix || "") + ")" : base;
}

/**
 * 解析单条参考文献（编号可选）：第一作者、年份、作者列表、剩余文本。
 * 失败字段留空，不影响原始条目保留。
 */
function parseReferenceEntry(text, num, id) {
  const raw = String(text || "").replace(/^[-*•]\s+/, "").trim();
  const masked = maskDoiUrl(raw);
  const cands = [];
  const yrRe = /(19|20)\d{2}[a-z]?/g;
  let m;
  while ((m = yrRe.exec(masked))) {
    const before = m.index > 0 ? masked[m.index - 1] : "";
    const after = masked.slice(m.index + m[0].length);
    // 页码 / 卷页 / 区间中的数字不是年份：33, 2031–2048 / 31-73 / 1990-1995
    if (/[\d/.,\-–—]/.test(before)) continue;
    if (/^[-–—\s]*\d/.test(after)) continue;
    if (/^[-–—]/.test(after)) continue;
    // “(reprinted 1977)” / “originally published 1977” 不是本条目的出版年
    const beforeWord = masked.slice(Math.max(0, m.index - 24), m.index).toLowerCase();
    if (/reprint|originally|first\s+published/.test(beforeWord)) continue;
    cands.push({ str: m[0], index: m.index, pri: 1 });
  }
  for (const c of cands) {
    const after = masked.slice(c.index + c.str.length);
    if (/^\s*:/.test(after)) c.pri = 5; // AGU / 图书：Author, 1967: Title
    else if (masked[c.index - 1] === "(" && /^\)/.test(after)) c.pri = 4; // Nature：Author (2019)
    else if (c.index + c.str.length >= masked.trimEnd().length - 12) c.pri = 3; // 条目末尾
  }
  cands.sort((a, b) => b.pri - a.pri);
  const pick = cands[0] || null;
  const yearStr = pick ? pick.str : "";
  const year = yearStr.slice(0, 4);
  const suffix = yearStr.slice(4);

  let azEnd = pick ? pick.index : raw.length;
  if (pick && azEnd > 0 && raw[azEnd - 1] === "(") azEnd -= 1;
  const authorZone = azEnd > 0 ? raw.slice(0, azEnd) : raw;

  const chain = parseAuthorChain(authorZone);
  const authors = chain.authors;
  let surname = "";
  let initials = "";
  if (authors.length) {
    surname = authors[0].surname;
    initials = authors[0].initials;
  } else {
    const guess = authorZone.match(/^([A-ZÀ-ÿ][A-Za-zÀ-ÿ'’\-]+)/);
    if (guess) surname = guess[1];
  }
  surname = surname.replace(/\.$/, "");
  const multi = authors.length > 1 || chain.etAl;

  let rest = null;
  if (authors.length) {
    let yearEnd = -1;
    let after = "";
    if (pick) {
      yearEnd = pick.index + pick.str.length;
      if (raw[pick.index - 1] === "(" && raw[yearEnd] === ")") yearEnd += 1;
      after = raw.slice(yearEnd);
    }
    rest = (chain.rest + " " + after)
      .replace(/\s+/g, " ")
      .replace(/^[\s,:;.–—]+/, "")
      .replace(/\s+([.,;:])/g, "$1")
      .replace(/,\s*\./g, ".")
      .replace(/\.\s*\./g, ".")
      .replace(/[\s,;:]+$/, "")
      .trim();
  }

  const key = normKey(surname);
  const keys = key ? (key.includes(" ") ? [key, key.split(/\s+/).pop()] : [key]) : [];
  return {
    id,
    num: num != null ? num : null,
    surname,
    initials,
    authors,
    etAl: chain.etAl,
    multi,
    year,
    suffix,
    keys,
    raw,
    rest,
    display: authors.length ? citationDisplay({ surname, initials, multi, year, suffix }) : "",
    displayList: authorListDisplay({ authors, etAl: chain.etAl, year, suffix }),
  };
}

// ---------------------------------------------------------------------------
// 参考文献章节识别
// ---------------------------------------------------------------------------

/** 行首编号条目：[1] … / 1. … / 1) … */
const NUM_MARKER_RE = /^(?:\[(\d{1,3})\]|(\d{1,3})[.)])\s+/;

/** 条目续行判断：小写或括号开头，或上一行未以句末标点结束 */
function isContinuation(prev, line) {
  if (/^[a-z(]/.test(line)) return true;
  // 条目以引号 / 括号收尾时，句末标点在收尾符之前：… 135–141."
  const cleaned = String(prev || "").replace(/["'”’)\]}]+$/, "");
  return !/[.!?]$/.test(cleaned);
}

/** 参考文献章节正文 → 条目数组（编号版式与无编号版式均支持，列表符剥除） */
function parseReferenceEntries(bodyLines) {
  const raw = (bodyLines || []).map((l) => l.trim()).filter(Boolean);
  if (!raw.length) return [];
  const lines = raw.map((l) => l.replace(/^[-*•]\s+/, ""));
  const marked = lines.filter((l) => NUM_MARKER_RE.test(l)).length;
  const numbered = marked >= 2 && marked >= lines.length / 2;
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isBullet = /^[-*•]\s+/.test(raw[i]);
    const m = numbered ? line.match(NUM_MARKER_RE) : null;
    if (m) items.push({ num: Number(m[1] || m[2]), text: line.slice(m[0].length).trim() });
    // 列表符本身就是条目分隔：每个 "- " 行都是新条目（即使上一行没有句末标点）
    else if (!items.length || numbered || isBullet || !isContinuation(items[items.length - 1].text, line)) items.push({ num: null, text: line });
    else items[items.length - 1].text += " " + line;
  }
  return items.map((it, i) => parseReferenceEntry(it.text, it.num, i + 1));
}

/** 书目条目特征（用于识别无标题书目段） */
function looksLikeBibliographyEntry(line) {
  const t = String(line || "").replace(/^[-*•]\s+/, "").trim();
  if (t.length < 25) return false;
  if (!/(?:19|20)\d{2}/.test(t)) return false;
  if (!/^[-*•]\s+/.test(line)) return false;
  return /(?:^[A-ZÀ-ÿ][A-Za-zÀ-ÿ'’\-]+,\s*(?:[A-Z]\.|[A-Z][a-z]+)|^[A-Z]\.\s|[A-Za-z]+,\s*[A-Z]\.)/.test(t) || /[:.]\s/.test(t);
}

/** 该行之前的最近章 / 附录（用于参考文献作用域） */
function nearestChapter(lines, idx, mask) {
  for (let i = Math.min(idx, lines.length - 1); i >= 0; i--) {
    if (mask && mask[i]) continue;
    const p = parseHeadingNumber(lines[i]);
    if (p && (p.kind === "chapter" || p.kind === "roman-chapter" || p.kind === "appendix")) {
      return { number: String(p.number), kind: p.kind === "appendix" ? "appendix" : "chapter" };
    }
  }
  return { number: "", kind: "" };
}

/** 是否还有后续章标题（用于判断全书书目 vs 章末书目） */
function hasLaterChapter(lines, idx, mask) {
  for (let i = idx + 1; i < lines.length; i++) {
    if (mask && mask[i]) continue;
    const p = parseHeadingNumber(lines[i]);
    if (p && (p.kind === "chapter" || p.kind === "roman-chapter" || p.kind === "appendix")) return true;
  }
  return false;
}

/**
 * 识别所有参考文献章节（有标题 / 无标题书目段 / 无标题编号段）。
 * @returns {object[]} [{start,end,heading,headingLevel,scope,entries,insertHeading}]
 */
function detectReferenceSections(lines, opts = {}) {
  const mask = opts.mask;
  const toc = opts.toc;
  const sections = [];
  const used = new Uint8Array(lines.length);

  // 1) 有标题的参考文献章节
  for (let i = 0; i < lines.length; i++) {
    if (mask && mask[i]) continue;
    const t = lines[i].trim();
    if (!REF_HEADING_RE.test(t)) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*#{1,6}\s+/.test(lines[j])) {
        end = j;
        break;
      }
    }
    if (used[i]) continue;
    for (let j = i; j < end; j++) used[j] = 1;
    const level = (t.match(/^#{1,6}/) || ["##"])[0].length;
    const entries = parseReferenceEntries(lines.slice(i + 1, end));
    const near = nearestChapter(lines, i, mask);
    const isGlobal = !hasLaterChapter(lines, i, mask) && !near.number;
    sections.push({
      start: i,
      end,
      heading: t.replace(/^#{1,6}\s*/, "").trim(),
      headingLevel: level,
      scope: isGlobal ? "global" : near.number || "global",
      entries,
      insertHeading: false,
      kind: "headed",
    });
  }

  // 2) 无标题书目段（MinerU 丢失 References 标题；条目为 `- Author, Year: …`）
  if (!sections.length) {
    const runs = [];
    let cur = null;
    for (let i = 0; i < lines.length; i++) {
      if (mask && mask[i]) continue;
      const line = lines[i];
      if (/^\s*[-*•]\s+/.test(line) && looksLikeBibliographyEntry(line)) {
        if (!cur) cur = { start: i, end: i + 1, count: 1 };
        else {
          cur.end = i + 1;
          cur.count++;
        }
      } else if (cur && !line.trim()) {
        // 空行允许出现在条目之间
        continue;
      } else if (cur) {
        // 续行（缩进或非列表文本）仍归入书目段，直到标题 / 索引
        if (/^\s*#{1,6}\s+/.test(line)) break;
        cur.end = i + 1;
      }
    }
    if (cur) runs.push(cur);
    const best = runs.sort((a, b) => b.count - a.count)[0];
    const threshold = Math.max(8, Math.floor(lines.length * 0.3));
    if (best && best.count >= 15 && best.start > threshold) {
      // 收紧末尾：去掉书目段末尾的索引 / 封底 / 非条目尾巴
      let end = best.start;
      for (let i = best.start; i < best.end; i++) {
        if (/^\s*[-*•]\s+/.test(lines[i])) end = i + 1;
        else if (lines[i].trim() && !/^\s*#{1,6}\s+/.test(lines[i])) end = i + 1;
      }
      const entries = parseReferenceEntries(lines.slice(best.start, end).filter((l) => !/^\s*#{1,6}\s+/.test(l)));
      sections.push({
        start: best.start,
        end,
        heading: "",
        headingLevel: 2,
        scope: "global",
        entries,
        insertHeading: true,
        kind: "unheaded-bullet",
      });
    }
  }

  // 3) 无标题编号段兜底（[1] [2] … 连续递增，文档后部）
  if (!sections.length) {
    const run = detectNumberedReferenceRun(lines, mask);
    if (run) sections.push(run);
  }

  // 统一重新编号输出 id：单章节用 ref-N，多章节用 ref-<节序号>-<N>
  sections.sort((a, b) => a.start - b.start);
  const multi = sections.length > 1;
  sections.forEach((sec, si) => {
    sec.index = si + 1;
    sec.entries.forEach((e, ei) => {
      e.outId = multi ? `ref-${si + 1}-${ei + 1}` : `ref-${ei + 1}`;
    });
  });
  return sections;
}

/** 无标题编号条目段兜底：[1] … [2] … 连续递增 */
function detectNumberedReferenceRun(lines, mask) {
  const RUN_ENTRY_RE = /^\[(\d{1,3})\]\s+\S/;
  let best = { start: -1, end: -1, count: 0 };
  let i = 0;
  while (i < lines.length) {
    if (mask && mask[i]) {
      i++;
      continue;
    }
    const m = lines[i].match(RUN_ENTRY_RE);
    if (!m || Number(m[1]) !== 1) {
      i++;
      continue;
    }
    const runStart = i;
    let expect = 2;
    let count = 1;
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j].trim();
      if (!l) {
        j++;
        continue;
      }
      const mm = l.match(RUN_ENTRY_RE);
      if (mm && Number(mm[1]) === expect) {
        expect++;
        count++;
        j++;
        continue;
      }
      break;
    }
    if (count > best.count) best = { start: runStart, end: j, count };
    i = Math.max(j, runStart + 1);
  }
  if (best.count < 3 || best.start <= Math.floor(lines.length * 0.25)) return null;
  const entries = parseReferenceEntries(lines.slice(best.start, best.end));
  return {
    start: best.start,
    end: best.end,
    heading: "References",
    headingLevel: 2,
    scope: "global",
    entries,
    insertHeading: true,
    kind: "unheaded-numbered",
  };
}

// ---------------------------------------------------------------------------
// 章节内规范化输出
// ---------------------------------------------------------------------------

/** 统一条目显示：[ref-N] Surname I, et al. (Year) — 题目/期刊/卷页/DOI */
function formatNormalizedEntry(e) {
  if (e.displayList) return `[${e.outId}] ${e.displayList}${e.rest ? " — " + e.rest : ""}`;
  return `[${e.outId}] ${e.display ? e.display + " — " : ""}${e.raw}`;
}

/**
 * 在原位置规范化一个参考文献章节（不移动、不合并）：
 * - 有标题：保留标题行，正文替换为统一条目；
 * - 无标题：补 `## References`（目录中存在 References 时为恢复结构标题）；
 * 返回替换后的行数组（调用方负责替换 [start,end)）。
 */
function renderNormalizedSection(section) {
  const out = [];
  if (section.insertHeading) out.push("#".repeat(Math.min(6, section.headingLevel || 2)) + " References", "");
  else out.push("");
  for (const e of section.entries) out.push(formatNormalizedEntry(e));
  out.push("");
  return out;
}

// ---------------------------------------------------------------------------
// 引用索引与解析（按章作用域）
// ---------------------------------------------------------------------------

function buildIndex(entries) {
  const byNumber = new Map();
  const byNameYear = new Map();
  let numbered = false;
  for (const e of entries) {
    if (e.num != null) {
      numbered = true;
      if (!byNumber.has(e.num)) byNumber.set(e.num, e);
    }
    for (const k of e.keys) {
      const key = k + "|" + e.year;
      if (!byNameYear.has(key)) byNameYear.set(key, []);
      byNameYear.get(key).push(e);
    }
  }
  return { entries, byNumber, byNameYear, numbered };
}

function resolveByNameYearIndex(idx, surname, yearStr) {
  if (!idx || !surname || !yearStr) return null;
  const y = yearStr.slice(0, 4);
  const suf = yearStr.slice(4);
  const sKey = normKey(surname);
  const tryKeys = sKey.includes(" ") ? [sKey, sKey.split(/\s+/).pop()] : [sKey];
  for (const k of tryKeys) {
    const list = idx.byNameYear.get(k + "|" + y);
    if (!list || !list.length) continue;
    if (suf) {
      const exact = list.find((e) => e.suffix === suf);
      if (exact) return exact;
    }
    return list.find((e) => !e.suffix) || list[0];
  }
  return null;
}

/**
 * 构造按作用域解析的引用索引。
 * - 每章自己的参考文献优先；本章没有时退回全书书目；
 * - 数字引用只在文献表本身带编号时解析（不按位置猜测，避免编造引用关系）。
 */
function buildResolver(sections) {
  const globalEntries = [];
  const scopeEntries = new Map();
  for (const sec of sections) {
    const target = sec.scope && sec.scope !== "global" ? scopeEntries : null;
    if (target) {
      if (!target.has(sec.scope)) target.set(sec.scope, []);
      target.get(sec.scope).push(...sec.entries);
    } else {
      globalEntries.push(...sec.entries);
    }
  }
  const cache = new Map();
  const idxFor = (entries) => {
    if (!cache.has(entries)) cache.set(entries, buildIndex(entries));
    return cache.get(entries);
  };
  const globalIdx = idxFor(globalEntries);
  let currentScope = "global";
  return {
    setScope(scope) {
      currentScope = scope || "global";
    },
    get scope() {
      return currentScope;
    },
    /** 当前作用域优先的条目集 */
    currentEntries() {
      return scopeEntries.get(currentScope) || globalEntries;
    },
    lookupNumber(n) {
      const local = scopeEntries.get(currentScope);
      if (local) {
        const hit = idxFor(local).byNumber.get(n);
        if (hit) return hit;
      }
      return globalIdx.numbered ? globalIdx.byNumber.get(n) || null : null;
    },
    resolveByNameYear(surname, yearStr) {
      const local = scopeEntries.get(currentScope);
      if (local) {
        const hit = resolveByNameYearIndex(idxFor(local), surname, yearStr);
        if (hit) return hit;
      }
      return resolveByNameYearIndex(globalIdx, surname, yearStr);
    },
    hasEntries() {
      return globalEntries.length > 0 || scopeEntries.size > 0;
    },
  };
}

// ---------------------------------------------------------------------------
// 文中引用规范化（数学公式区域不处理）
// ---------------------------------------------------------------------------

/** 括号内容是否为作者-年份引用组 */
function isCitationGroup(s) {
  if (!s || s.length > 400) return false;
  if (!/\b(?:19|20)\d{2}[a-z]?\b/.test(s)) return false;
  if (!/[A-Za-z]/.test(s)) return false;
  if (/\bfig|\btable|\btab\.|eq\.|equation/i.test(s)) return false;
  return /[,;]|et\s+al|e\.\s*g\./i.test(s);
}

/** “1,2” / “10-15” → 数字数组；无法解析返回 null */
function expandNumbers(inner) {
  const parts = String(inner || "").split(/\s*[,;]\s*/);
  const out = [];
  for (const p of parts) {
    const r = p.match(/^(\d{1,4})\s*[-–—]\s*(\d{1,4})$/);
    if (r) {
      const a = Number(r[1]);
      const b = Number(r[2]);
      if (b <= a || b - a > 500) return null;
      for (let i = a; i <= b; i++) out.push(i);
    } else if (/^\d{1,4}$/.test(p)) out.push(Number(p));
    else return null;
  }
  return out.length ? out : null;
}

/**
 * 单行引用规范化：各种版式 → <span cite="ref-N">Surname I (Year)</span>。
 * 数学公式（$…$ / $$…$$ / \(…\)）先屏蔽后恢复，保证公式不被改写。
 */
function normalizeCitationsInLine(line, resolver, stats) {
  const { masked, restore } = maskInlineMath(line);
  let text = masked;
  const spanFor = (e, citedYear) => {
    let disp = e.display || "Ref. " + e.outId.replace(/^ref-/, "");
    if (citedYear && e.year && e.year + (e.suffix || "") !== citedYear) {
      disp = disp.replace(/\(\d{4}[a-z]?\)$/, "(" + citedYear + ")");
    }
    stats.citationTags = (stats.citationTags || 0) + 1;
    return `<span cite="${e.outId}">${disp}</span>`;
  };
  const inSpan = (offset, full) => full.slice(Math.max(0, offset - 2), offset) === '">';

  // 1) 括号作者-年份组
  text = text.replace(PAREN_RE, (whole, inner) => {
    if (!isCitationGroup(inner)) return whole;
    const units = inner.split(";").map((u) => u.trim()).filter(Boolean);
    let any = false;
    const out = units.map((u) => {
      const r = convertUnit(u);
      if (r == null) return u;
      any = true;
      return r;
    });
    if (!any) {
      stats.citationUnresolved = (stats.citationUnresolved || 0) + 1;
      return whole;
    }
    return "(" + out.join("; ") + ")";
  });

  function convertUnit(u) {
    let s = u.trim();
    let lead = "";
    const lm = s.match(/^(?:see\s+also|e\.g\.|i\.e\.|cf\.|see|also|after|following)\.?,?\s+/i);
    if (lm) {
      lead = lm[0];
      s = s.slice(lm[0].length);
    }
    const ym = s.match(/((?:19|20)\d{2}[a-z]?(?:\s*,\s*(?:19|20)\d{2}[a-z]?)*)\s*[.,]?\s*$/);
    if (!ym) return null;
    const years = ym[1].split(/\s*,\s*/);
    const namePart = s.slice(0, ym.index).replace(/[\s,]+$/, "");
    const nm = namePart.match(/\b[A-ZÀ-ÿ][^\s,;()]*/);
    if (!nm) return null;
    const surname = nm[0].replace(/\.+$/, "");
    if (MONTH_WORD_RE.test(surname)) return null;
    let any = false;
    const parts = years.map((y) => {
      const e = resolver.resolveByNameYear(surname, y);
      if (e) {
        any = true;
        return spanFor(e, y);
      }
      return surname + " " + y;
    });
    return any ? lead + parts.join("; ") : null;
  }

  // 2) 叙述式 Schmidt (1990)
  const NARRATIVE_RE =
    /\b([A-ZÀ-ÿ][A-Za-zÀ-ÿ''’.\-]+(?:\s+(?:et\s+al\.?|and|&)\s*[A-ZÀ-ÿ][A-Za-zÀ-ÿ''’.\-]+)*(?:\s+et\s+al\.?)?)\s*\(\s*((?:19|20)\d{2}[a-z]?(?:\s*[,;]\s*(?:19|20)\d{2}[a-z]?)*)\s*\)/g;
  text = text.replace(NARRATIVE_RE, (m, name, yrs, offset, full) => {
    if (inSpan(offset, full)) return m;
    const nm = name.match(/\b[A-ZÀ-ÿ][^\s,;()]*/);
    if (!nm || MONTH_WORD_RE.test(nm[0])) return m;
    const years = yrs.split(/\s*[,;]\s*/);
    let any = false;
    const parts = years.map((y) => {
      const e = resolver.resolveByNameYear(nm[0], y);
      if (e) {
        any = true;
        return spanFor(e, y);
      }
      return name + " (" + y + ")";
    });
    return any ? parts.join("; ") : m;
  });

  // 3) 裸式 by Schmidt, 1990
  const BARE_RE =
    /\b(by|of|from|in)\s+([A-ZÀ-ÿ][A-Za-zÀ-ÿ''’.\-]+(?:\s+(?:et\s+al\.?|and\s+[A-ZÀ-ÿ][A-Za-zÀ-ÿ''’.\-]+))?)(?:\s+et\s+al\.?)?,?\s+((?:19|20)\d{2}[a-z]?)\b/g;
  text = text.replace(BARE_RE, (m, prep, name, y, offset, full) => {
    if (inSpan(offset, full)) return m;
    if (MONTH_WORD_RE.test(name)) return m;
    const e = resolver.resolveByNameYear(name.split(/\s+/)[0], y);
    return e ? prep + " " + spanFor(e, y) : m;
  });

  // 4) 方括号年份 Kawase[1996]
  text = text.replace(/([A-ZÀ-ÿ][A-Za-zÀ-ÿ''’.\-]+)\s*\[\s*((?:19|20)\d{2}[a-z]?)\s*\]/g, (m, name, y, offset, full) => {
    if (inSpan(offset, full)) return m;
    const e = resolver.resolveByNameYear(name, y);
    return e ? spanFor(e, y) : m;
  });

  // 5) 数字方括号 [1] / [2,3] / [10-15]（markdown 链接除外）
  text = text.replace(/\[\s*(\d{1,4}(?:\s*[,;–—-]\s*\d{1,4})*)\s*\](?!\s*\()/g, (m, inner) => {
    const nums = expandNumbers(inner);
    if (!nums) return m;
    const es = nums.map((n) => resolver.lookupNumber(n));
    if (es.some((e) => !e)) {
      stats.citationUnresolved = (stats.citationUnresolved || 0) + 1;
      return m;
    }
    return es.map((e) => spanFor(e)).join("; ");
  });

  // 6) 上标多编号 $^{1,2}$
  text = text.replace(/\$?\^\{?(\d{1,3}(?:\s*[,–—-]\s*\d{1,3})+)\}?\$/g, (m, inner) => {
    const nums = expandNumbers(inner);
    if (!nums) return m;
    const es = nums.map((n) => resolver.lookupNumber(n));
    if (es.some((e) => !e)) {
      stats.citationUnresolved = (stats.citationUnresolved || 0) + 1;
      return m;
    }
    return " " + es.map((e) => spanFor(e)).join("; ");
  });

  // 7) 上标单编号 word $^{51}$（单位幂次排除）
  text = text.replace(/([A-Za-z]{2,}\.?) ?\$\^\{(\d{1,3})\}\$/g, (m, word, n) => {
    if (UNIT_WORD_RE.test(word.replace(/\.$/, ""))) return m;
    const e = resolver.lookupNumber(Number(n));
    return e ? word + " " + spanFor(e) : m;
  });

  return restore(text);
}


// ---------------------------------------------------------------------------
// 文中引用删除（可选策略；数学公式区域不处理）
// ---------------------------------------------------------------------------

const RM_OPEN = "\u0002";
const RM_CLOSE = "\u0003";

/** 数字编号引用：[1] / [2,3] / [10-15]（markdown 链接除外） */
const NUMERIC_BRACKET_RE = /\[\s*\d{1,4}(?:\s*[,;–—-]\s*\d{1,4})*\s*\](?!\s*\()/g;
const FOOTNOTE_RE = /\[\^[^\]\s]+\]/g;
const LAST_ACCESS_PAREN_RE = /\(\s*last\s+access\s*[:：][^()]*\)/gi;
const SUPERSCRIPT_CITATION_RE = /\$?\^\{?\d{1,3}(?:\s*[,–—-]\s*\d{1,3})+\}?\$/g;
const SUPERSCRIPT_SINGLE_RE = /([A-Za-z]{2,}\.?) ?\$\^\{(\d{1,3})\}\$/g;
const BRACKET_YEAR_RE = /\[\s*(?:19|20)\d{2}[a-z]?\s*\]/g;
const NARRATIVE_CITATION_RE =
  /\b([A-Z][A-Za-z''’.-]+(?:\s+(?:et al\.?|and|&)\s*[A-Z][A-Za-z''’.-]+)*(?:\s+et al\.?)?)\s*\(\s*(?:19|20)\d{2}[a-z]?(?:\s*[,;]\s*(?:19|20)\d{2}[a-z]?)*\s*\)/g;
const BARE_CITATION_RE =
  /\b(by|of|from|in)\s+([A-Z][A-Za-z''’.-]+(?:\s+(?:et al\.?|and\s+[A-Z][A-Za-z''’.-]+))?)(?:\s+et al\.?)?,?\s+((?:19|20)\d{2}[a-z]?)\b/g;
const MONTHS_RE =
  /^(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\.|Feb\.|Mar\.|Apr\.|Jun\.|Jul\.|Aug\.|Sept?\.|Oct\.|Nov\.|Dec\.)$/i;

/** 括号内容是否为作者-年份引用（删除用：要求年份 + 字母 + 分隔符） */
function isAuthorYearParenDelete(s) {
  const t = String(s || "").trim();
  if (!t || t.length > 260) return false;
  if (!/\b(?:19|20)\d{2}[a-z]?\b/.test(t)) return false;
  if (!/[A-Za-z]/.test(t)) return false;
  if (/\b(?:table|tab\.|fig|eq\.|equation)/i.test(t)) return false;
  return /[,;]|et\s+al|e\.\s*g\.|i\.\s*e\.|cf\.|\bsee\b/i.test(t);
}

/**
 * 删除一行中的文中引用（可选的 referenceMode=preserve + removeInTextCitations）。
 * annotate=true 时保留被删文本并以 RM 标记包裹，供高亮预览。
 */
function removeCitationsInLine(line, stats, annotate) {
  const { masked, restore } = maskInlineMath(line);
  const mark = (s2) => (annotate ? RM_OPEN + s2 + RM_CLOSE : "");
  const rmRest = (m, kept) => (annotate ? kept + RM_OPEN + m.slice(kept.length) + RM_CLOSE : kept);
  let text = masked;
  let count = 0;

  text = text.replace(NARRATIVE_CITATION_RE, (m, name) => {
    count++;
    return rmRest(m, name);
  });
  text = text.replace(BARE_CITATION_RE, (m, prep, name) => {
    if (MONTHS_RE.test(name)) return m;
    count++;
    return rmRest(m, `${prep} ${name}`);
  });
  text = text.replace(BRACKET_YEAR_RE, (m) => {
    count++;
    return mark(m);
  });
  text = text.replace(NUMERIC_BRACKET_RE, (m) => {
    count++;
    return mark(m);
  });
  text = text.replace(FOOTNOTE_RE, (m) => {
    count++;
    return mark(m);
  });
  text = text.replace(LAST_ACCESS_PAREN_RE, (m) => {
    count++;
    return mark(m);
  });
  text = text.replace(SUPERSCRIPT_CITATION_RE, (m) => {
    count++;
    return mark(m);
  });
  text = text.replace(SUPERSCRIPT_SINGLE_RE, (m, word) => {
    count++;
    return rmRest(m, word);
  });
  for (let pass = 0; pass < 3; pass++) {
    let n = 0;
    text = text.replace(PAREN_RE, (whole, inner) => {
      if (annotate && inner.includes(RM_OPEN)) return whole;
      if (isAuthorYearParenDelete(inner)) {
        n++;
        return mark(whole);
      }
      return whole;
    });
    count += n;
    if (!n) break;
  }
  stats.citations = (stats.citations || 0) + count;
  return { text: restore(text), count };
}

module.exports = {
  REF_HEADING_RE,
  parseReferenceEntries,
  parseReferenceEntry,
  parseAuthorChain,
  detectReferenceSections,
  formatNormalizedEntry,
  renderNormalizedSection,
  buildResolver,
  normalizeCitationsInLine,
  citationDisplay,
  authorListDisplay,
  normKey,
  isCitationGroup,
  expandNumbers,
  removeCitationsInLine,
};
