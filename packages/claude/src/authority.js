/**
 * @resido/claude/authority — Read-only CLAUDE.md AuthoritySourcePort adapter.
 *
 * Scans `<cwd>/CLAUDE.md`, `<cwd>/.claude/CLAUDE.md`, and `<home>/.claude/CLAUDE.md`
 * strictly read-only with bounded 64KB reads and an mtime/size cache.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { looksLikeHardConstraint } from "@resido/core/store";

export const CLAUDE_MUSTKEEP_HEADER = "〔CLAUDE.md 规则·只读参考〕";
const MAX_FILE_BYTES = 64 * 1024;
const MAX_RULES = 12;
const MAX_RULE_LEN = 160;
const CACHE_MAX = 128;

const RULE_HINT_RE = /\b(?:must|never|always|do not|don't|required|forbidden|strictly)\b|(?:必须|严禁|禁止|不得|不要|务必|始终|绝不|默认)/i;
const BULLET_PREFIX_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;

const _fileCache = new Map();

function boundSet(map, key, val) {
  if (map.size >= CACHE_MAX && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

function emptyEnvelope(dir = "") {
  return {
    status: "no-source",
    scopeMode: "none",
    dir: String(dir || ""),
    header: CLAUDE_MUSTKEEP_HEADER,
    lines: [],
    markers: [],
    items: [],
    total: 0,
    shown: 0,
    peerHeader: "",
    peerLines: [],
    peerItems: [],
    peerTotal: 0,
    peerShown: 0,
    filtered: {},
  };
}

function extractRulesFromMarkdown(text) {
  const rules = [];
  const seen = new Set();
  let inFence = false;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || trimmed.startsWith("#")) continue;
    const isBullet = BULLET_PREFIX_RE.test(rawLine);
    const cleaned = trimmed.replace(BULLET_PREFIX_RE, "").replace(/\s+/g, " ").trim();
    if (cleaned.length < 8) continue;
    if (!isBullet && !looksLikeHardConstraint(cleaned)) continue;
    if (!RULE_HINT_RE.test(cleaned) && !looksLikeHardConstraint(cleaned)) continue;
    const clipped = cleaned.length > MAX_RULE_LEN ? cleaned.slice(0, MAX_RULE_LEN - 1) + "…" : cleaned;
    const dedupKey = clipped.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    rules.push(clipped);
    if (rules.length >= MAX_RULES) break;
  }
  return rules;
}

function readCachedRules(filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
  } catch (_err) {
    void _err;
    return [];
  }
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = _fileCache.get(filePath);
  if (hit && hit.sig === sig) return hit.rules;

  let text = "";
  let fd = null;
  try {
    const toRead = Math.min(st.size, MAX_FILE_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    fd = fs.openSync(filePath, "r");
    const n = fs.readSync(fd, buf, 0, toRead, 0);
    text = buf.subarray(0, n).toString("utf8");
  } catch (_err) {
    void _err;
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_err) { void _err; }
    }
  }
  const rules = extractRulesFromMarkdown(text);
  boundSet(_fileCache, filePath, { sig, rules });
  return rules;
}

function canonicalSafe(p) {
  try {
    return fs.realpathSync(path.resolve(String(p)));
  } catch (_err) {
    void _err;
    return path.resolve(String(p));
  }
}

/**
 * Read-only scan of Claude Code instruction files (`CLAUDE.md`) returning an
 * `AuthoritySourcePort`-compatible envelope.
 */
export function readClaudeMdRules(opts = {}) {
  const cwd = opts.cwd ? path.resolve(String(opts.cwd)) : "";
  const homeDir = opts.homeDir !== undefined ? String(opts.homeDir || "") : os.homedir();
  const candidates = [];
  if (cwd) {
    candidates.push({ file: path.join(cwd, "CLAUDE.md"), source: "project" });
    candidates.push({ file: path.join(cwd, ".claude", "CLAUDE.md"), source: "project-dotdir" });
    candidates.push({ file: path.join(cwd, "AGENTS.md"), source: "agents-md" });
  }
  if (homeDir) {
    candidates.push({ file: path.join(homeDir, ".claude", "CLAUDE.md"), source: "user" });
  }

  const visited = new Set();
  const items = [];
  const lines = [];
  const markers = [];
  const seenRule = new Set();

  for (const cand of candidates) {
    const key = canonicalSafe(cand.file);
    if (visited.has(key)) continue;
    visited.add(key);
    const rules = readCachedRules(cand.file);
    for (const rule of rules) {
      const dk = rule.toLowerCase();
      if (seenRule.has(dk)) continue;
      seenRule.add(dk);
      const id = `CM-${items.length + 1}`;
      const mark = `[${id}|${cand.source}]`;
      items.push({ id, state: cand.source, title: rule, source: "claude-md", path: cand.file });
      markers.push(mark);
      lines.push(`  - ${mark} ${rule}`);
      if (items.length >= MAX_RULES) break;
    }
    if (items.length >= MAX_RULES) break;
  }

  if (items.length === 0) return emptyEnvelope(cwd);
  return {
    status: "ok",
    scopeMode: "project",
    dir: cwd,
    header: CLAUDE_MUSTKEEP_HEADER,
    lines,
    markers,
    items,
    total: items.length,
    shown: items.length,
    peerHeader: "",
    peerLines: [],
    peerItems: [],
    peerTotal: 0,
    peerShown: 0,
    filtered: {},
  };
}

export function createClaudeAuthoritySourcePort(defaultOpts = {}) {
  return Object.freeze({
    readMustKeep(opts = {}) {
      return readClaudeMdRules({ ...defaultOpts, ...opts });
    },
    readRecentSettledTasks: () => ({ lines: [], text: "" }),
    resolveSessionCwd: (sessionOrId) => {
      if (sessionOrId && typeof sessionOrId === "object") {
        return String(sessionOrId.cwd || (sessionOrId.header && sessionOrId.header.cwd) || "");
      }
      return String(defaultOpts.cwd || "");
    },
  });
}

/** Return deduplicated rule strings from `CLAUDE.md` and `AGENTS.md` (read-only). */
export function readAuthorityRuleTexts(opts = {}) {
  const env = readClaudeMdRules(opts);
  return env.status === "ok" ? env.items.map((it) => it.title).filter(Boolean) : [];
}

export function clearClaudeAuthorityCache() {
  _fileCache.clear();
}

export default {
  CLAUDE_MUSTKEEP_HEADER,
  readClaudeMdRules,
  readAuthorityRuleTexts,
  createClaudeAuthoritySourcePort,
  clearClaudeAuthorityCache,
};
