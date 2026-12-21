import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";

const RIDE_SIGNAL_RE = /(?:\b(?:bao\s*xe|bxe|bx\s*\d|xe\s*ghep|ghep|xg|san\s*bay|noi\s*bai|sbnb|2c|2\s*chieu|khu\s*hoi|gui\s*(?:do|hang)|ship|don\s*khach|can\s*xe|tim\s*xe)\b|\b\d+(?:[.,]\d+)?\s*(?:k|tr|trieu|nghin|ngan)\b|\b\d{1,2}\s*(?:h|gio|:)\s*\d{0,2}\b|->|→)/i;

const STOP_WORDS = new Set([
  "anh", "chi", "em", "bac", "minh", "ban", "cho", "cua", "voi", "nha", "nhe", "nhes", "nhung",
  "duoc", "khong", "chua", "roi", "di", "ve", "den", "toi", "tai", "tu", "va", "la", "co", "ai",
  "can", "tim", "xe", "bao", "ghep", "gia", "gio", "ngay", "luon", "gap", "don", "tra", "ok",
  "oke", "done", "chot", "nhan", "het", "the", "nào", "nay", "mai", "sang", "trua", "chieu", "toi",
  "dem", "khi", "ma", "ko", "kh", "dc", "r", "e", "a", "c", "b", "m", "t", "k", "h", "p", "v",
  "xin", "cam", "on", "hoi", "moi", "nhat", "gan", "xa", "it", "nhieu", "hon", "kem", "sau", "truoc",
  "https", "http", "www", "com", "vn", "zalo", "link",
]);

function foldSimple(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

export function redactPhones(text) {
  return String(text || "")
    .replace(/\b(0\d{2})[\s.-]?\d{3}[\s.-]?\d{4}\b/g, "$1xxxxxxx")
    .replace(/\b(0\d{2})\d[\s.-]?\d{3}[\s.-]?\d{3}\b/g, "$1xxxxxxx")
    .replace(/\b(0\d{2})\d{1,2}[\s.-]?\d{3}[\s.-]?\d{3}\b/g, "$1xxxxxxx");
}

export function createRideLearner({ dataDir = resolve(process.env.STATE_DIR || resolve(process.cwd(), "data")) } = {}) {
  const statsFile = resolve(dataDir, "ride-slang.json");
  const samplesFile = resolve(dataDir, "ride-samples.jsonl");
  const MAX_SAMPLES = 500;
  const MAX_TOKENS = 400;

  let enabled = true;
  let totalSamples = 0;
  let tokens = {}; // token -> { count, example }

  function load() {
    try {
      if (existsSync(statsFile)) {
        const parsed = JSON.parse(readFileSync(statsFile, "utf8"));
        if (typeof parsed.enabled === "boolean") enabled = parsed.enabled;
        if (Number.isFinite(parsed.totalSamples)) totalSamples = parsed.totalSamples;
        if (parsed.tokens && typeof parsed.tokens === "object") tokens = parsed.tokens;
      }
    } catch {}
  }

  let saveTimer = null;
  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flush();
    }, 3000);
    saveTimer.unref?.();
  }

  function flush() {
    try {
      mkdirSync(dataDir, { recursive: true });
      const entries = Object.entries(tokens)
        .sort((a, b) => (b[1].count || 0) - (a[1].count || 0))
        .slice(0, MAX_TOKENS);
      tokens = Object.fromEntries(entries);
      writeFileSync(statsFile, JSON.stringify({ enabled, totalSamples, tokens }, null, 2), "utf8");
    } catch {}
  }

  function observe(rawText, groupId = "") {
    if (!enabled) return false;
    const text = String(rawText || "").trim();
    if (!text || text.length < 6 || text.length > 500) return false;
    if (text.startsWith("/") || /^\s*locket/i.test(text)) return false;

    const folded = foldSimple(text);
    if (!RIDE_SIGNAL_RE.test(folded)) return false;

    const clean = redactPhones(text).replace(/\s+/g, " ").trim();
    totalSamples += 1;

    // Extract short candidate abbreviations (2–5 chars)
    const words = folded.match(/\b[a-z][a-z0-9]{1,4}\b/g) || [];
    const seenInMsg = new Set();
    for (const w of words) {
      if (STOP_WORDS.has(w) || /^\d+$/.test(w) || /^\d+[hkptr]$/.test(w) || seenInMsg.has(w)) continue;
      seenInMsg.add(w);
      if (!tokens[w]) tokens[w] = { count: 0, example: clean.slice(0, 120) };
      tokens[w].count += 1;
      if (!tokens[w].example) tokens[w].example = clean.slice(0, 120);
    }

    try {
      mkdirSync(dataDir, { recursive: true });
      if (totalSamples <= MAX_SAMPLES) {
        appendFileSync(samplesFile, JSON.stringify({ at: Date.now(), g: String(groupId || ""), t: clean }) + "\n", "utf8");
      }
    } catch {}

    saveSoon();
    return true;
  }

  function setEnabled(val) {
    enabled = Boolean(val);
    flush();
    return enabled;
  }

  function topTokens(limit = 20) {
    return Object.entries(tokens)
      .sort((a, b) => (b[1].count || 0) - (a[1].count || 0))
      .slice(0, limit)
      .map(([word, info]) => ({ word, count: info.count, example: info.example }));
  }

  function stats() {
    return {
      enabled,
      totalSamples,
      uniqueTokens: Object.keys(tokens).length,
      top: topTokens(20),
    };
  }

  function formatReport(limit = 15) {
    const list = topTokens(limit);
    if (!list.length) {
      return `📚 HỌC TỪ VIẾT TẮT CUỐC XE (${enabled ? "ĐANG BẬT" : "ĐANG TẮT"})\nChưa thu thập được mẫu nào. Cho bot ở trong nhóm xe để tự học thụ động.`;
    }
    const lines = list.map((x, i) => `${i + 1}. "${x.word}" (${x.count} lần) — ${x.example.slice(0, 55)}`);
    return `📚 TỪ VIẾT TẮT HỌC ĐƯỢC (${enabled ? "ĐANG BẬT" : "ĐANG TẮT"})\nĐã thu: ${totalSamples} mẫu tin cuốc · ${Object.keys(tokens).length} từ\n\n${lines.join("\n")}`;
  }

  function reset() {
    totalSamples = 0;
    tokens = {};
    try { writeFileSync(samplesFile, "", "utf8"); } catch {}
    flush();
  }

  load();
  return { observe, setEnabled, isEnabled: () => enabled, topTokens, stats, formatReport, reset, flush };
}
