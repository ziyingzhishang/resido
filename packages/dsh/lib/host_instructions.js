/** lib/host_instructions.js — DSH 宿主全局与工作区指令只读观测器（Iter 14）。
 *
 * 设计红线（单一真源 SSOT）：
 *   - 仅用于工作台只读展示，**绝不**写入 SQLite、**绝不**拼入 ContextLedger 工作集正文或 Delta 蒸馏输入，
 *     避免与 DSH 宿主 System Prompt / dsh-agent-instructions 通道产生双份 Token 计费与双真源冲突。
 *   - 两路零侵入只读采集（mtime+size 缓存，<2ms，100% fail-soft）：
 *       1. 活会话内存中的 system/message（含预设工作手册与宿主注入指令）及 agent-instructions 事件；
 *       2. 磁盘标准指令文件（工作区 AGENTS.md/CLAUDE.md、DSH 全局 AGENTS.md / agent-bridge/shared/AGENTS.md、
 *          跨工具全局兼容 ~/.codex/AGENTS.md / ~/.claude/CLAUDE.md，按 realpath + 内容哈希严格去重）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateTokens } from "./tokens.js";

const _fileCache = new Map();
const MAX_FILE_BYTES = 128 * 1024;
const DEFAULT_MAX_PREVIEW = 4000;

function estTokens(text) {
  return estimateTokens(text, { minOne: true });
}

function sha1(text) {
  return crypto.createHash("sha1").update(String(text || ""), "utf8").digest("hex").slice(0, 12);
}

function extractText(ev) {
  if (!ev || !ev.data) return "";
  const msg = ev.data.message || ev.data;
  const c = msg && msg.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("\n");
  }
  return "";
}

/** 从 Markdown 或指令正文提取精炼要点（最多 maxLines 条，便于工作台默认折叠态一屏速览）。 */
export function extractSummaryLines(text, maxLines = 6) {
  const s = String(text || "").replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!s) return [];
  const out = [];
  const seen = new Set();
  for (const rawLine of s.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("```") || line.length < 4) continue;
    const isHeading = /^#{1,3}\s+/.test(line);
    const isBullet = /^(?:[-*•]|\d+[.)、])\s+/.test(line);
    const isBracketTitle = /^【[^】]{2,36}】/.test(line);
    if (!isHeading && !isBullet && !isBracketTitle) continue;
    const clean = line
      .replace(/^#{1,3}\s+/, "")
      .replace(/^(?:[-*•]|\d+[.)、])\s+/, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (clean.length < 4) continue;
    const short = clean.length > 120 ? clean.slice(0, 119) + "…" : clean;
    const key = short.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(short);
    if (out.length >= maxLines) break;
  }
  if (!out.length) {
    const first = s.replace(/\s+/g, " ").slice(0, 140);
    if (first) out.push(first + (s.length > 140 ? "…" : ""));
  }
  return out;
}

function readCachedTextFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_FILE_BYTES) return null;
    const real = (() => { try { return fs.realpathSync(filePath); } catch { return path.resolve(filePath); } })();
    const sig = `${st.mtimeMs}:${st.size}`;
    const hit = _fileCache.get(real);
    if (hit && hit.sig === sig) return hit;
    const content = fs.readFileSync(real, "utf8").trim();
    if (!content) return null;
    const rec = {
      sig,
      realPath: real,
      mtimeMs: st.mtimeMs,
      content,
      hash: sha1(content),
      tokens: estTokens(content),
      summaryLines: extractSummaryLines(content, 6),
    };
    if (_fileCache.size > 256) _fileCache.clear();
    _fileCache.set(real, rec);
    return rec;
  } catch {
    return null;
  }
}

/** 从活会话系统消息中筛选高价值宿主指令段落（如预设工作手册、用户全局指令），过滤泛化工具用法样板。 */
function extractLiveSystemDirectives(fullText) {
  const s = String(fullText || "").trim();
  if (!s) return { highlights: [], digest: "" };
  const paragraphs = s.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const boilerplateRe = /^(?:You are an AI agent powered by DeepSeek Harness|Tokens prefixed with @|Check the \[exit code:|Use the read tool|Read an existing file|Read a file before editing|Use the glob tool|Use the grep tool|Track every background job|web_search results are external|Prefer showing the primary results|The runtime context names the DeepSeek Harness|You are interacting with the user through the DeepSeek Harness Web GUI|Mnemon memory snapshots|MNEMON SCOPED|MNEMON OPTIONAL|Use the exact offered Source routes)/i;
  const kept = [];
  for (const p of paragraphs) {
    if (boilerplateRe.test(p)) continue;
    kept.push(p);
  }
  const digest = kept.join("\n\n");
  const highlights = extractSummaryLines(digest || s, 6);
  return { highlights, digest: digest || s };
}

/** 读取当前会话生效的 DSH 宿主全局与工作区指令（纯只读投影，绝不写入工作集正文）。 */
export function readHostInstructions({
  session = null,
  cwd = "",
  homeDir = os.homedir(),
  maxPreviewChars = DEFAULT_MAX_PREVIEW,
} = {}) {
  const sources = [];
  const seenHashes = new Set();
  const seenRealPaths = new Set();

  // 1) 活会话内存中的宿主原生 system/message 与 agent-instructions 事件
  if (session && typeof session.eventAt === "function") {
    const seqsToScan = [];
    const seenSeq = new Set();
    try {
      const nodes = Array.from((session.surface && session.surface.nodes) || []);
      for (const sq of nodes.slice(0, 30)) {
        if (!seenSeq.has(sq)) { seenSeq.add(sq); seqsToScan.push(sq); }
      }
    } catch { /* ignore */ }
    for (let sq = 0; sq <= 20; sq++) {
      if (!seenSeq.has(sq)) { seenSeq.add(sq); seqsToScan.push(sq); }
    }

    let gotSystem = false;
    for (const sq of seqsToScan) {
      let ev = null;
      try { ev = session.eventAt(sq); } catch { ev = null; }
      if (!ev) continue;
      const src = (ev.data && (ev.data.source || (ev.data.message && ev.data.message.source))) || {};
      if (ev.type === "system/message" && !gotSystem) {
        const text = extractText(ev).trim();
        if (text) {
          gotSystem = true;
          const h = sha1(text);
          seenHashes.add(h);
          const preset = (session.header && session.header.agentPreset) || "";
          const { highlights, digest } = extractLiveSystemDirectives(text);
          const preview = digest.length > maxPreviewChars ? (digest.slice(0, maxPreviewChars - 1) + "…") : digest;
          sources.push({
            id: `sys-${h}`,
            scope: "system",
            kind: "system-prompt",
            label: preset ? `宿主系统指令 · ${preset}` : "宿主系统指令（System Prompt）",
            path: "DSH System Prompt (原生直注)",
            tokens: estTokens(text),
            chars: text.length,
            mtimeMs: Number(ev.time) || 0,
            summaryLines: highlights,
            content: preview,
          });
        }
      } else if (ev.type === "user/message" && (src.kind === "agent-instructions" || src.kind === "instructions")) {
        const text = extractText(ev).trim();
        if (text) {
          const h = sha1(text);
          if (!seenHashes.has(h)) {
            seenHashes.add(h);
            const preview = text.length > maxPreviewChars ? (text.slice(0, maxPreviewChars - 1) + "…") : text;
            sources.push({
              id: `inst-${h}`,
              scope: "global",
              kind: "agent-instructions",
              label: "宿主注入指令（dsh-agent-instructions）",
              path: "DSH runtime-context (原生直注)",
              tokens: estTokens(text),
              chars: text.length,
              mtimeMs: Number(ev.time) || 0,
              summaryLines: extractSummaryLines(text, 6),
              content: preview,
            });
          }
        }
      }
    }
  }

  // 2) 磁盘全局与工作区指令文件（按 realpath + 内容哈希严格去重）
  const candidates = [];
  const cleanCwd = cwd ? path.resolve(String(cwd)) : "";
  if (cleanCwd) {
    candidates.push(
      { scope: "workspace", label: "工作区指令 · AGENTS.md", filePath: path.join(cleanCwd, "AGENTS.md") },
      { scope: "workspace", label: "工作区指令 · CLAUDE.md", filePath: path.join(cleanCwd, "CLAUDE.md") },
      { scope: "workspace", label: "工作区指令 · .dsh/AGENTS.md", filePath: path.join(cleanCwd, ".dsh", "AGENTS.md") },
    );
  }
  const cleanHome = homeDir ? path.resolve(String(homeDir)) : "";
  if (cleanHome) {
    candidates.push(
      { scope: "global", label: "DSH 全局指令 · AGENTS.md", filePath: path.join(cleanHome, ".dsh", "AGENTS.md") },
      { scope: "global", label: "DSH 全局指令 · CLAUDE.md", filePath: path.join(cleanHome, ".dsh", "CLAUDE.md") },
      { scope: "global", label: "DSH 全局指令 · instructions.md", filePath: path.join(cleanHome, ".dsh", "instructions.md") },
      { scope: "global", label: "跨项目全局约定 · agent-bridge/AGENTS.md", filePath: path.join(cleanHome, ".dsh", "agent-bridge", "shared", "AGENTS.md") },
      { scope: "global-compat", label: "全局兼容指令 · ~/.codex/AGENTS.md", filePath: path.join(cleanHome, ".codex", "AGENTS.md") },
      { scope: "global-compat", label: "全局兼容指令 · ~/.claude/CLAUDE.md", filePath: path.join(cleanHome, ".claude", "CLAUDE.md") },
    );
  }

  for (const c of candidates) {
    const rec = readCachedTextFile(c.filePath);
    if (!rec) continue;
    if (seenRealPaths.has(rec.realPath) || seenHashes.has(rec.hash)) continue;
    seenRealPaths.add(rec.realPath);
    seenHashes.add(rec.hash);
    const preview = rec.content.length > maxPreviewChars
      ? (rec.content.slice(0, maxPreviewChars - 1) + "…")
      : rec.content;
    sources.push({
      id: `file-${rec.hash}`,
      scope: c.scope,
      kind: "file",
      label: c.label,
      path: rec.realPath,
      tokens: rec.tokens,
      chars: rec.content.length,
      mtimeMs: rec.mtimeMs,
      summaryLines: rec.summaryLines,
      content: preview,
    });
  }

  const totalTokens = sources.reduce((acc, s) => acc + (s.tokens || 0), 0);
  return {
    status: sources.length ? "ok" : "none",
    readOnly: true,
    note: "由 DSH 宿主原生通道直注（单一真源），仅作工作台全景对照，绝不重复写入 ContextLedger 工作集。",
    totalSources: sources.length,
    totalTokens,
    sources,
  };
}

export function clearHostInstructionsCache() {
  _fileCache.clear();
}

export default {
  readHostInstructions,
  extractSummaryLines,
  clearHostInstructionsCache,
};
