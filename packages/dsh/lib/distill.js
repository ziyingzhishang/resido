/** lib/distill.js — WI-133 B 路：宿主 compaction 产出后的工作集改写（推式无感生效）。
 *
 * 接缝依据：contextledger-bridge/compaction_seam.md（app.asar 解包实证）。
 * 观察点：session/event 捕获官方 checkpoint（user/message + source.kind==='compact-checkpoint'）
 * —— 即 "compaction 产出后"。生效动作：cl.py checkpoint 产工作集 →
 * selectShadowSpan(preserveSeqs 宪法段硬排除) → applyContextRefresh 用工作集 checkpoint
 * 替换阴影区间（含官方 checkpoint 节点）。
 *
 * 铁律（fail-soft）：仅当 config.distillCheckpoint（缺省 OFF）∧ plugin_gate=on ∧
 * 会话命中 sessions.json 白名单 才生效；否则/任何异常 → 原样保留官方 compaction-basic
 * 产出，绝不让会话压缩失败。每次实际生效记 audit.jsonl。
 * 防递归：本机制自产 compactionId 入册跳过 + 会话级冷却。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import {
  applyContextRefresh, selectShadowSpan, selectSubTurnShadowSpan, makeCompactionId,
  isCheckpointEvent, isInternalSystemSession, eventDelta, DISTILL_PROVIDER,
} from "./compact.js";
import { gateState, sessionGateCheck } from "../core/tools.js";
import { resolveDataRoot, auditLogPath } from "../core/paths.js";
import {
  effectiveLlmDistillSwitch,
  readLlmDistillConfig,
  distillWithLlm,
  LLM_DISTILL_TAG,
  OFFICIAL_PRESERVED_TAG,
} from "./llm_distill.js";
import { openStore } from "./store.js";
import { readMustKeep, readRecentSettledTasks } from "./mustkeep.js";
import { renderWorkingSet, buildFallbackWorkingSet, prependDeterministicGuards } from "./workset.js";
import { reduceExecutionState, ensureExecutionStateMaterialized, normalizeToolClassOverrides } from "./execution.js";
import { SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG } from "./compact.js";
import {
  readTriggerConfig, writeTriggerConfig, evaluateSnrTrigger, evaluateSubTurnTrigger,
  measureSpanSnr, computeWindowElasticScale, measureSurfaceUsage,
} from "./snr.js";
import { estimateTokens as _estimateTokens } from "./tokens.js";
import { ZSTD_MAGIC, rollbackZstdSessionToCompaction, restoreFromTailBackup } from "./zstd_rollback.js";

export { readTriggerConfig, writeTriggerConfig, evaluateSnrTrigger, evaluateSubTurnTrigger, measureSpanSnr, restoreFromTailBackup };

export const DEFAULT_STORAGE_CONFIG = Object.freeze({
  rollbackMode: "zero-copy",           // "zero-copy" (默认零拷贝帧截断) | "cow-snapshot"
  legacySnapshotMaxAgeDays: 7,         // 历史整文件 .jsonl.zstd 快照保留天数（默认 7 天后自动过期回收，0=关闭）
  tailBackupMaxTotalMb: 32,            // 回滚尾部差分备份全局体积上限（MB）
  tailBackupMaxPerSession: 5,          // 单会话最多保留的尾部差分备份份数
  auditMaxBytes: 2 * 1024 * 1024,      // audit.jsonl 轮转触发阈值（默认 2MB）
  auditKeepBytes: 512 * 1024,          // 轮转后保留尾部字节数（默认 512KB）
});

function clampInt(val, def, min, max) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function isExecutionPlanProtectEnabled(bridgeDir, config) {
  if (config && config.executionPlanProtect === false) return false;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(resolveDataRoot(bridgeDir), "pruner.json"), "utf8"));
    if (j && j.executionPlanProtect === false) return false;
  } catch { /* 默认开启 */ }
  return true;
}

function readToolClassOverrides(bridgeDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(resolveDataRoot(bridgeDir), "pruner.json"), "utf8"));
    const ov = normalizeToolClassOverrides(j && j.toolClassOverrides);
    return Object.keys(ov).length ? ov : null;
  } catch {
    return null;
  }
}

function normalizeStorageConfig(raw = {}) {
  const mode = raw && raw.rollbackMode === "cow-snapshot" ? "cow-snapshot" : "zero-copy";
  const auditMaxBytes = clampInt(raw && raw.auditMaxBytes, DEFAULT_STORAGE_CONFIG.auditMaxBytes, 256 * 1024, 20 * 1024 * 1024);
  const maxKeep = Math.max(64 * 1024, Math.floor(auditMaxBytes / 2));
  const auditKeepBytes = clampInt(raw && raw.auditKeepBytes, Math.min(DEFAULT_STORAGE_CONFIG.auditKeepBytes, maxKeep), 64 * 1024, maxKeep);
  return {
    rollbackMode: mode,
    legacySnapshotMaxAgeDays: clampInt(raw && raw.legacySnapshotMaxAgeDays, DEFAULT_STORAGE_CONFIG.legacySnapshotMaxAgeDays, 0, 365),
    tailBackupMaxTotalMb: clampInt(raw && raw.tailBackupMaxTotalMb, DEFAULT_STORAGE_CONFIG.tailBackupMaxTotalMb, 4, 512),
    tailBackupMaxPerSession: clampInt(raw && raw.tailBackupMaxPerSession, DEFAULT_STORAGE_CONFIG.tailBackupMaxPerSession, 1, 20),
    auditMaxBytes,
    auditKeepBytes,
  };
}

/** 读取零拷贝回滚与存储维护策略：data/storage.json。 */
export function readStorageConfig(bridgeDir) {
  try {
    const p = path.join(resolveDataRoot(bridgeDir), "storage.json");
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    return normalizeStorageConfig(j);
  } catch {
    return { ...DEFAULT_STORAGE_CONFIG };
  }
}

/** 写入零拷贝回滚与存储维护策略：data/storage.json。 */
export function writeStorageConfig(bridgeDir, patch = {}) {
  const cur = readStorageConfig(bridgeDir);
  const next = normalizeStorageConfig({ ...cur, ...(patch && typeof patch === "object" ? patch : {}) });
  const root = resolveDataRoot(bridgeDir);
  fs.mkdirSync(root, { recursive: true });
  const p = path.join(root, "storage.json");
  const tmp = p + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  fs.renameSync(tmp, p);
  return next;
}

/** 4 字节魔数快检（<0.05ms，绝不整读大文件）：判定会话文件是否为标准 Zstd 容器。 */
export function isZstdFile(filePath) {
  if (!filePath) return false;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const head = Buffer.alloc(4);
    const n = fs.readSync(fd, head, 0, 4, 0);
    return n === 4 && head.readUInt32LE(0) === ZSTD_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function safeFileSize(filePath) {
  try { return fs.statSync(filePath).size; } catch { return -1; }
}

/** audit.jsonl 自动轮转：超过 auditMaxBytes（默认 2MB）时原子截断至最近 auditKeepBytes（默认 512KB，按换行符对齐）。 */
export function maybeRotateAuditLog(bridgeDir, opts = {}) {
  try {
    const p = auditLogPath(bridgeDir);
    if (!fs.existsSync(p)) return { ok: true, rotated: false };
    const st = fs.statSync(p);
    const cfg = readStorageConfig(bridgeDir);
    const maxBytes = clampInt(opts.auditMaxBytes, cfg.auditMaxBytes, 64 * 1024, 50 * 1024 * 1024);
    const keepBytes = clampInt(opts.auditKeepBytes, cfg.auditKeepBytes, 16 * 1024, Math.max(16 * 1024, Math.floor(maxBytes / 2)));
    if (st.size <= maxBytes) return { ok: true, rotated: false, size: st.size };

    const fd = fs.openSync(p, "r");
    let tailText = "";
    try {
      const readLen = Math.min(st.size, keepBytes);
      const buf = Buffer.alloc(readLen);
      const n = fs.readSync(fd, buf, 0, readLen, st.size - readLen);
      tailText = buf.toString("utf8", 0, n);
      const nl = tailText.indexOf("\n");
      if (nl >= 0) tailText = tailText.slice(nl + 1);
    } finally {
      fs.closeSync(fd);
    }
    const tmp = p + ".rotate." + process.pid;
    fs.writeFileSync(tmp, tailText, "utf8");
    fs.renameSync(tmp, p);
    return { ok: true, rotated: true, beforeBytes: st.size, afterBytes: Buffer.byteLength(tailText, "utf8") };
  } catch (e) {
    return { ok: false, rotated: false, error: String((e && e.message) || e) };
  }
}

const KEEP_RECENT_TURNS = 2;
const COOLDOWN_MS = 2000;
export const DISTILL_VER = "v133";

/** WI-198 ①：写后自动剪枝节流窗（ms）。每轮蒸馏都落一份整会话副本，
 * 不自动剪枝则 4 天可长到 988 份 / 12G（实测）。 */
const AUTO_PRUNE_MIN_MS = Number(process.env.RESIDO_AUTO_PRUNE_MS || process.env.CL_AUTO_PRUNE_MS || 300000);

/** WI-207 E：同会话快照最小间隔（秒）。实测 13:23 出现 20 秒内 4 份 × 37MB（148MB 瞬时），
 * 换页入口没有闸，官方连续 compaction / 守门与节奏两条触发臂都会各落一份全量副本。
 * 0 = 关闭（逃生阀）。 */
const SNAP_MIN_INTERVAL_ENV = "RESIDO_SNAP_MIN_INTERVAL_SEC";
const LEGACY_SNAP_MIN_INTERVAL_ENV = "CL_SNAP_MIN_INTERVAL_SEC";
const SNAP_MIN_INTERVAL_DEF = 60;

export function snapMinIntervalSec(env = process.env) {
  const raw = env && (env[SNAP_MIN_INTERVAL_ENV] ?? env[LEGACY_SNAP_MIN_INTERVAL_ENV]);
  if (raw == null || raw === "") return SNAP_MIN_INTERVAL_DEF;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : SNAP_MIN_INTERVAL_DEF;
}

/** WI-216 步 2（D4 单副本化）：整份会话副本的写入时机。
 *  write（默认）= 只在**破坏性写入前**落副本（决策已采纳、真正要改会话的那一刻）；
 *  checkpoint（旧行为）= 候选轮一进来就落副本。
 *  等价性：两处之间没有任何会话写入，副本内容都是同一「写前状态」→ 回滚口径不变；
 *  差别只是「没被采纳的轮不再复制整份事实日志」（实测每轮 ≈49MB 无效副本）。 */
const SNAP_BEFORE_ENV = "RESIDO_SNAP_BEFORE";
const LEGACY_SNAP_BEFORE_ENV = "CL_SNAP_BEFORE";
export function snapBeforeMode(env = process.env) {
  const raw = env && (env[SNAP_BEFORE_ENV] ?? env[LEGACY_SNAP_BEFORE_ENV]);
  const v = String(raw == null ? "" : raw).trim().toLowerCase();
  return v === "checkpoint" || v === "legacy" ? "checkpoint" : "write";
}

/** 该会话上一份快照的时间戳（ms）：读 latest-<sid>.json 指针，读不到=0（视为无间隔约束）。 */
function lastSnapshotTs(bridgeDir, sid) {
  try {
    const p = path.join(resolveDataRoot(bridgeDir), "cl_snapshots",
      "latest-" + String(sid) + ".json");
    const ts = Number(JSON.parse(fs.readFileSync(p, "utf8")).ts);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch { return 0; }
}

/** 统计快照、尾部差分备份、孤儿指针、历史遗留与审计日志的磁盘占用。 */
export function inspectSnapshotsUsage(bridgeDir) {
  const dataRoot = resolveDataRoot(bridgeDir);
  const snapDir = path.join(dataRoot, "cl_snapshots");
  const tailsDir = path.join(snapDir, "tails");
  const out = {
    fullSnapshots: { count: 0, bytes: 0 },
    tailBackups: { count: 0, bytes: 0 },
    orphanMetaCount: 0,
    legacyFilesCount: 0,
    legacyBytes: 0,
    auditBytes: 0,
    totalFiles: 0,
    totalBytes: 0,
  };
  try {
    const ap = auditLogPath(bridgeDir);
    if (fs.existsSync(ap)) out.auditBytes = fs.statSync(ap).size;
  } catch { /* ignore */ }
  if (fs.existsSync(snapDir)) {
    for (const name of fs.readdirSync(snapDir)) {
      const full = path.join(snapDir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      if (name.endsWith(".jsonl.zstd")) {
        out.fullSnapshots.count += 1;
        out.fullSnapshots.bytes += st.size;
      } else if (name.startsWith("latest-") && name.endsWith(".json")) {
        let orphan = false;
        try {
          const j = JSON.parse(fs.readFileSync(full, "utf8"));
          if (!j || !j.backup || !fs.existsSync(j.backup)) orphan = true;
        } catch {
          orphan = true;
        }
        if (orphan) out.orphanMetaCount += 1;
      } else if (name.startsWith("resident-merge-") && name.endsWith(".json")) {
        out.legacyFilesCount += 1;
        out.legacyBytes += st.size;
      }
    }
  }
  if (fs.existsSync(tailsDir)) {
    for (const name of fs.readdirSync(tailsDir)) {
      const full = path.join(tailsDir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      if (name.endsWith(".tail.zstd")) {
        out.tailBackups.count += 1;
        out.tailBackups.bytes += st.size;
      }
    }
  }
  if (fs.existsSync(dataRoot)) {
    for (const name of fs.readdirSync(dataRoot)) {
      if (!name.startsWith("resident-merge-") || !name.endsWith(".json")) continue;
      const full = path.join(dataRoot, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          out.legacyFilesCount += 1;
          out.legacyBytes += st.size;
        }
      } catch { /* ignore */ }
    }
  }
  out.totalFiles = out.fullSnapshots.count + out.tailBackups.count + out.orphanMetaCount + out.legacyFilesCount;
  out.totalBytes = out.fullSnapshots.bytes + out.tailBackups.bytes + out.legacyBytes;
  return out;
}

/** 纯 Node 原生快照与存储维护剪枝（零 Python 子进程，<2ms）：
 *  1. 兼容清理历史整文件 `.jsonl.zstd` 快照（按会话/全局上限）；
 *  2. 清理指向不存在备份的孤儿 `latest-*.json` 与退役 v1 `resident-merge-*.json`；
 *  3. 清理 `cl_snapshots/tails/*.tail.zstd`（+ 配对 `.meta.json`）回滚差分备份；
 *  4. 超过 `auditMaxBytes` 时轮转 `audit.jsonl`。 */
export function pruneSnapshotsNative(bridgeDir, opts = {}) {
  const storageCfg = readStorageConfig(bridgeDir);
  const maxPerSession = Math.max(1, Number(opts.maxPerSession) || 3);
  const maxTotalFiles = Math.max(2, Number(opts.maxTotalFiles) || 20);
  const maxTotalBytes = Math.max(1024 * 1024, Number(opts.maxTotalBytes) || (512 * 1024 * 1024));
  const legacyMaxAgeDays = opts.legacySnapshotMaxAgeDays !== undefined
    ? clampInt(opts.legacySnapshotMaxAgeDays, storageCfg.legacySnapshotMaxAgeDays, 0, 365)
    : storageCfg.legacySnapshotMaxAgeDays;
  const legacyMaxAgeMs = legacyMaxAgeDays > 0 ? legacyMaxAgeDays * 24 * 60 * 60 * 1000 : 0;
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const tailMaxPerSession = Math.max(1, Number(opts.tailBackupMaxPerSession) || storageCfg.tailBackupMaxPerSession);
  const tailMaxTotalBytes = Math.max(1024 * 1024, (Number(opts.tailBackupMaxTotalMb) || storageCfg.tailBackupMaxTotalMb) * 1024 * 1024);

  const dataRoot = resolveDataRoot(bridgeDir);
  const snapDir = path.join(dataRoot, "cl_snapshots");
  const tailsDir = path.join(snapDir, "tails");

  let scanned = 0;
  let deleted = 0;
  let legacyExpiredDeleted = 0;
  let keptCount = 0;
  let tailsDeleted = 0;
  let orphansDeleted = 0;
  let legacyDeleted = 0;
  let freedBytes = 0;

  // 1) 历史整文件 .jsonl.zstd 快照剪枝（TTL 过期回收 + 会话/全局上限向后兼容）
  if (fs.existsSync(snapDir)) {
    const files = [];
    for (const name of fs.readdirSync(snapDir)) {
      if (!name.endsWith(".jsonl.zstd")) continue;
      const full = path.join(snapDir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      const m = name.match(/^(.*)-(\d{10,})\.jsonl\.zstd$/);
      const sid = m ? m[1] : name;
      const ts = m ? Number(m[2]) : st.mtimeMs;
      files.push({ name, full, sid, ts, size: st.size, mtimeMs: st.mtimeMs });
    }
    scanned = files.length;
    if (files.length) {
      const toDelete = new Set();
      const expired = new Set();
      const liveFiles = [];
      for (const f of files) {
        if (legacyMaxAgeMs > 0 && (nowMs - f.mtimeMs) > legacyMaxAgeMs) {
          toDelete.add(f);
          expired.add(f);
        } else {
          liveFiles.push(f);
        }
      }
      const bySid = new Map();
      for (const f of liveFiles) {
        if (!bySid.has(f.sid)) bySid.set(f.sid, []);
        bySid.get(f.sid).push(f);
      }
      const kept = [];
      for (const list of bySid.values()) {
        list.sort((a, b) => (b.ts - a.ts) || (b.mtimeMs - a.mtimeMs));
        list.forEach((f, idx) => {
          if (idx < maxPerSession) kept.push(f);
          else toDelete.add(f);
        });
      }
      kept.sort((a, b) => (b.ts - a.ts) || (b.mtimeMs - a.mtimeMs));
      let keptBytes = 0;
      for (let i = 0; i < kept.length; i++) {
        const f = kept[i];
        if (i >= maxTotalFiles || (i > 0 && keptBytes + f.size > maxTotalBytes)) {
          toDelete.add(f);
        } else {
          keptBytes += f.size;
        }
      }
      for (const f of toDelete) {
        try {
          fs.unlinkSync(f.full);
          deleted += 1;
          if (expired.has(f)) legacyExpiredDeleted += 1;
          freedBytes += f.size;
        } catch { /* ignore */ }
      }
      keptCount = files.length - deleted;
    }

    // 2) 清理孤儿 latest-*.json（指向已删除或不存在备份文件）与 cl_snapshots 内遗留 resident-merge-*.json
    for (const name of fs.readdirSync(snapDir)) {
      const full = path.join(snapDir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      if (name.startsWith("latest-") && name.endsWith(".json")) {
        let isOrphan = false;
        try {
          const j = JSON.parse(fs.readFileSync(full, "utf8"));
          if (!j || !j.backup || !fs.existsSync(j.backup)) isOrphan = true;
        } catch {
          isOrphan = true;
        }
        if (isOrphan) {
          try {
            fs.unlinkSync(full);
            orphansDeleted += 1;
            freedBytes += st.size;
          } catch { /* ignore */ }
        }
      } else if (name.startsWith("resident-merge-") && name.endsWith(".json")) {
        try {
          fs.unlinkSync(full);
          legacyDeleted += 1;
          freedBytes += st.size;
        } catch { /* ignore */ }
      }
    }
  }

  // 3) 清理 data/ 根目录中退役的 v1 resident-merge-*.json
  if (fs.existsSync(dataRoot)) {
    for (const name of fs.readdirSync(dataRoot)) {
      if (!name.startsWith("resident-merge-") || !name.endsWith(".json")) continue;
      const full = path.join(dataRoot, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          fs.unlinkSync(full);
          legacyDeleted += 1;
          freedBytes += st.size;
        }
      } catch { /* ignore */ }
    }
  }

  // 4) 清理回滚尾部差分备份 cl_snapshots/tails/*.tail.zstd + 孤儿 .meta.json
  if (fs.existsSync(tailsDir)) {
    const tailFiles = [];
    const tailStems = new Set();
    for (const name of fs.readdirSync(tailsDir)) {
      if (!name.endsWith(".tail.zstd")) continue;
      const full = path.join(tailsDir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      const stem = name.slice(0, -".tail.zstd".length);
      tailStems.add(stem);
      const metaPath = path.join(tailsDir, `${stem}.meta.json`);
      let sid = stem.split("-resido-")[0] || stem.split("-cl-")[0] || stem;
      let ts = st.mtimeMs;
      try {
        const m = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (m && m.sessionId) sid = String(m.sessionId);
        if (m && Number(m.createdAt) > 0) ts = Number(m.createdAt);
      } catch { /* ignore */ }
      tailFiles.push({ name, full, metaPath, sid, ts, size: st.size, mtimeMs: st.mtimeMs });
    }
    const bySid = new Map();
    for (const f of tailFiles) {
      if (!bySid.has(f.sid)) bySid.set(f.sid, []);
      bySid.get(f.sid).push(f);
    }
    const delTails = new Set();
    const keptTails = [];
    for (const list of bySid.values()) {
      list.sort((a, b) => (b.ts - a.ts) || (b.mtimeMs - a.mtimeMs));
      list.forEach((f, idx) => {
        if (idx < tailMaxPerSession) keptTails.push(f);
        else delTails.add(f);
      });
    }
    keptTails.sort((a, b) => (b.ts - a.ts) || (b.mtimeMs - a.mtimeMs));
    let keptTailBytes = 0;
    for (let i = 0; i < keptTails.length; i++) {
      const f = keptTails[i];
      if (i > 0 && keptTailBytes + f.size > tailMaxTotalBytes) {
        delTails.add(f);
      } else {
        keptTailBytes += f.size;
      }
    }
    for (const f of delTails) {
      try {
        fs.unlinkSync(f.full);
        tailsDeleted += 1;
        freedBytes += f.size;
      } catch { /* ignore */ }
      try {
        if (fs.existsSync(f.metaPath)) {
          const mst = fs.statSync(f.metaPath);
          fs.unlinkSync(f.metaPath);
          freedBytes += mst.size;
        }
      } catch { /* ignore */ }
    }
    // 清理没有配对 .tail.zstd 的孤儿 .meta.json
    for (const name of fs.readdirSync(tailsDir)) {
      if (!name.endsWith(".meta.json")) continue;
      const stem = name.slice(0, -".meta.json".length);
      if (!tailStems.has(stem)) {
        const full = path.join(tailsDir, name);
        try {
          const st = fs.statSync(full);
          fs.unlinkSync(full);
          orphansDeleted += 1;
          freedBytes += st.size;
        } catch { /* ignore */ }
      }
    }
  }

  // 5) 顺带检查 audit.jsonl 大小并按阈值轮转
  const auditRes = maybeRotateAuditLog(bridgeDir);

  return {
    ok: true,
    scanned,
    kept: keptCount,
    deleted,
    legacyExpiredDeleted,
    tailsDeleted,
    orphansDeleted,
    legacyDeleted,
    totalDeleted: deleted + tailsDeleted + orphansDeleted + legacyDeleted,
    freedBytes,
    auditRotated: !!(auditRes && auditRes.rotated),
  };
}

/** 写后自动剪枝（纯 Node 原生零子进程，默认节流 1h；失败/节流静默）。 */
export function maybeAutoPrune(bridgeDir, opts = {}) {
  try {
    const dataDir = path.join(resolveDataRoot(bridgeDir));
    const statePath = path.join(dataDir, ".auto-prune.json");
    const now = Date.now();
    let last = 0;
    try { last = Number(JSON.parse(fs.readFileSync(statePath, "utf8")).at || 0); } catch { /* 首次 */ }
    if (!opts.force && now - last < AUTO_PRUNE_MIN_MS) return { ok: true, throttled: true };
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ at: now }));
    if (typeof opts.runAsyncFn === "function") {
      const p = opts.runAsyncFn(bridgeDir, ["snapshots", "prune", "--apply", "--json"], { timeoutMs: 60000 });
      if (p && typeof p.catch === "function") p.catch(() => { /* 剪枝失败不影响换页 */ });
      return { ok: true, started: true };
    }
    const res = pruneSnapshotsNative(bridgeDir, opts);
    return { ok: true, started: true, native: true, ...res };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/** 粗略 token 估算（审计口径标注 estimated；与 cl.py tokenize 不混用）。 */
export function estimateTokens(text) {
  return _estimateTokens(text, { minOne: true });
}

/** 自证文件：data/distill_status.json（订阅挂没挂上/开关值/候选计数一眼可判）。 */
export function writeStatus(bridgeDir, patch) {
  try {
    const p = path.join(resolveDataRoot(bridgeDir), "distill_status.json");
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(p, "utf8")); } catch { /* 首次 */ }
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(next, null, 1));
    return next;
  } catch { return null; }
}

/** 有效 B 路开关：data/distill_switch 文件（on/off）优先于插件 config（快照可能过期）。 */
export function effectiveSwitch(bridgeDir, config) {
  try {
    const v = fs.readFileSync(path.join(resolveDataRoot(bridgeDir), "distill_switch"), "utf8").trim();
    if (v === "on") return true;
    if (v === "off") return false;
  } catch { /* 无文件=走 config */ }
  return !!config?.distillCheckpoint;
}

/** 显式检查 data/distill_switch 是否被手动置为 off（用于全链路统一止闸：SNR / sub-turn / pre-distill / day-0 adopt）。 */
function isDistillSwitchExplicitlyOff(bridgeDir) {
  try {
    const v = fs.readFileSync(path.join(resolveDataRoot(bridgeDir), "distill_switch"), "utf8").trim().toLowerCase();
    return v === "off" || v === "0" || v === "false";
  } catch {
    return false;
  }
}

/** 会话 id → 会话文件路径（~/.dsh/sessions/<ws>/<id>/session.v4.jsonl.zstd）；找不到=null。
 * 进程内正/负命中缓存（正命中封顶 512，负命中 TTL 3s 封顶 256）：避免每次 agent/pre-step 与 session/event 都同步遍历 ~/.dsh/sessions。 */
const _sessionFileCache = new Map();
const _sessionFileNegCache = new Map();
const SESSION_FILE_NEG_TTL_MS = 3000;
export function defaultSessionFile(id) {
  const key = String(id || "");
  if (!key) return null;
  const hit = _sessionFileCache.get(key);
  if (hit) {
    try {
      if (fs.existsSync(hit)) return hit;
    } catch { /* 失效重扫 */ }
    _sessionFileCache.delete(key);
  }
  const negAt = _sessionFileNegCache.get(key);
  if (negAt && (Date.now() - negAt) < SESSION_FILE_NEG_TTL_MS) {
    return null;
  }
  const root = path.join(os.homedir(), ".dsh", "sessions");
  const bare = key.replace(/^session-/, "");
  try {
    for (const d of fs.readdirSync(root)) {
      for (const cand of [key, "session-" + bare, bare]) {
        if (!cand) continue;
        const p = path.join(root, d, cand, "session.v4.jsonl.zstd");
        if (fs.existsSync(p)) {
          _sessionFileNegCache.delete(key);
          if (_sessionFileCache.size >= 512) {
            const oldest = _sessionFileCache.keys().next().value;
            if (oldest !== undefined) _sessionFileCache.delete(oldest);
          }
          _sessionFileCache.set(key, p);
          return p;
        }
      }
    }
  } catch { /* 视为不存在 */ }
  if (_sessionFileNegCache.size >= 256) {
    const oldest = _sessionFileNegCache.keys().next().value;
    if (oldest !== undefined) _sessionFileNegCache.delete(oldest);
  }
  _sessionFileNegCache.set(key, Date.now());
  return null;
}

/** 宿主以 user 角色注入的系统文本标记（与 gate.js WI-189 同口径）。 */
const INJECTED_USER_MARKS = ["<system-reminder>", "<available_skills>", "[MNEMON]",
  "MNEMON RUNTIME MEMORY SNAPSHOT", "Time sampled while preparing turn"];

/** 真实用户输入事件判定：有 source.kind 时仅 kind==="user" 算真实轮起点；
 * 老会话/测试桩无 source.kind 时排除宿主注入标记，避免系统重注入误推 cadence 轮计数。 */
function isRealUserTurnEvent(event) {
  if (!event || event.type !== "user/message") return false;
  const d = event.data || {};
  const kind = String((d.source && d.source.kind) || "");
  if (kind) return kind === "user";
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  const txt = Array.isArray(c) ? c.map((b) => (b && b.text) || "").join("") : String(c || "");
  return !INJECTED_USER_MARKS.some((m) => txt.includes(m));
}

function sessionIdOf(session) {
  return String((session && (session.id || session.sessionId)) || "");
}

export function parseCheckpointJson(out) {
  const lines = String(out || "").trim().split("\n").filter(Boolean);
  return JSON.parse(lines[lines.length - 1] || "null");
}

/** 开关来源标注（自证用）：distill_switch 文件 > config.distillCheckpoint。 */
function readSwitchSource(bridgeDir, config) {
  try {
    const v = fs.readFileSync(path.join(resolveDataRoot(bridgeDir), "distill_switch"), "utf8").trim();
    if (v === "on" || v === "off") return "file:" + v;
  } catch { /* 无文件 */ }
  return config && config.distillCheckpoint ? "config:on" : "config:off";
}

/** 官方 compaction/summary 原文快照（checkpoint 邻近反查，供归因；长列表截断）。 */
function findOfficialSummary(eventAt, cpSeq, compactionId) {
  if (cpSeq === null || !Number.isFinite(cpSeq)) return null;
  for (let s = cpSeq - 1; s >= cpSeq - 6 && s >= 0; s--) {
    const e = eventAt(s);
    if (e && e.type === "compaction/summary" && (!compactionId
        || (e.data && e.data.compactionId === compactionId))) {
      const d = e.data || {};
      const seqs = Array.isArray(d.shadowedSeqs) ? d.shadowedSeqs : [];
      return { seq: s, shadowedRange: d.shadowedRange || null,
               shadowedSeqsCount: seqs.length,
               shadowedSeqsHead: seqs.slice(0, 20),
               shadowedTokenCount: d.shadowedTokenCount ?? null };
    }
  }
  return null;
}

/** 官方 compaction/start 反查（触发源判定依据：sourceCommandId 有=手动 /compact，无=auto 压力）。 */
function findCompactionStart(eventAt, cpSeq, compactionId) {
  if (cpSeq === null || !Number.isFinite(cpSeq)) return null;
  for (let s = cpSeq - 1; s >= cpSeq - 8 && s >= 0; s--) {
    const e = eventAt(s);
    if (e && e.type === "compaction/start" && (!compactionId
        || (e.data && e.data.compactionId === compactionId))) {
      return { seq: s, sourceCommandId: (e.data && e.data.sourceCommandId) ?? null };
    }
  }
  return null;
}

/** 统一上下文窗口上限解析（P0-4）：严禁把单次最大输出 maxTokens 错当上下文窗口。
 *  优先级：tokenMeter.contextWindow → session.requestContext().contextWindow → requestHeader().config.contextWindow → null。 */
export function resolveContextWindow(session, pressureFn) {
  if (typeof pressureFn === "function") {
    try {
      const p = pressureFn(session) || {};
      if (Number(p.contextWindow) > 0) {
        return { contextWindow: Number(p.contextWindow), source: "tokenMeter" };
      }
    } catch { /* ignore */ }
  }
  try {
    const rc = session && typeof session.requestContext === "function" ? session.requestContext() : null;
    if (rc && Number(rc.contextWindow) > 0) {
      return { contextWindow: Number(rc.contextWindow), source: "requestContext.contextWindow" };
    }
  } catch { /* ignore */ }
  try {
    const hdr = session && typeof session.requestHeader === "function" ? session.requestHeader() : null;
    const cfg = hdr && hdr.config;
    if (cfg && Number(cfg.contextWindow) > 0) {
      return { contextWindow: Number(cfg.contextWindow), source: "requestHeader.contextWindow" };
    }
  } catch { /* ignore */ }
  return { contextWindow: null, source: "unavailable" };
}

/** 触发源判定 + 压力快照（WI-138 + P0-2/P0-4 统一口径；屏蔽宿主断网失败回传 pressureTokens=0 污染）。 */
export function collectSnapshot(session, event, official, pressureFn) {
  const cpSeq = Number.isFinite(event && event.seq) ? Number(event.seq) : null;
  const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
  const start = official ? findCompactionStart(eventAt, cpSeq, official.compactionId) : null;
  const triggerSource = !start ? "unknown" : (start.sourceCommandId ? "manual" : "auto");
  const triggerBasis = !start ? "compaction/start 未找到"
    : "compaction/start.sourceCommandId=" + (start.sourceCommandId || "absent");
  let surfaceNodes = null, surfaceTurns = null, nodesArr = [];
  try {
    nodesArr = Array.from((session.surface && session.surface.nodes) || []);
    surfaceNodes = nodesArr.length;
    surfaceTurns = nodesArr.filter((n) => {
      const e = eventAt(n);
      return e && e.type === "user/message" && !isCheckpointEvent(e);
    }).length;
  } catch { /* 表面不可读 */ }
  // 压力口径三级兜底链（v0.5 Iter 2：tokenMeter → assistant/message.data.usage 厂商精确计量 → 表面估算）
  let pressureTokens = null, contextWindow = null, basis = "unavailable", note = null;
  const usageSnap = nodesArr.length > 0 ? measureSurfaceUsage(nodesArr, eventAt) : { found: false };
  const cacheHitRatio = usageSnap.found ? usageSnap.cacheHitRatio : null;
  const cacheReadTokens = usageSnap.found ? usageSnap.cacheReadTokens : null;
  if (typeof pressureFn === "function") {
    try {
      const p = pressureFn(session) || {};
      const tmPressure = Number(p.pressureTokens);
      const tmWindow = Number(p.contextWindow);
      if (tmPressure > 0 || tmWindow > 0) {
        contextWindow = tmWindow > 0 ? tmWindow : null;
        if (tmPressure > 0) {
          pressureTokens = tmPressure;
          basis = "tokenMeter";
        } else if (usageSnap.found && usageSnap.totalTokens > 0) {
          pressureTokens = usageSnap.totalTokens;
          basis = "session-usage";
          note = `tokenMeter.pressureTokens<=0，已切用厂商精确 usage (${usageSnap.promptTokens}+${usageSnap.deltaTokens}增量)`;
        } else if (nodesArr.length > 0) {
          // 宿主 dsh-token-meter 在 LLM 断网失败（assistant/attempt 全零 usage）时会短暂将 pressureTokens 置 0；
          // 与 v2_api.js 对齐：拒绝采信 0，自动回退表面节点估算并保留 tokenMeter.contextWindow。
          pressureTokens = shadowPriceTokens(eventAt, nodesArr);
          basis = "tokenMeter-surface-fallback";
          note = "tokenMeter.pressureTokens<=0（如 LLM 断网失败清零），已回退表面节点估算值并保留 tokenMeter.contextWindow";
        } else {
          pressureTokens = 0;
          basis = "tokenMeter";
        }
      }
    } catch { /* tokenMeter 异常 → 走兜底 */ }
  }
  if (basis === "unavailable") {
    const win = resolveContextWindow(session, null);
    contextWindow = win.contextWindow;
    if (usageSnap.found && usageSnap.totalTokens > 0) {
      pressureTokens = usageSnap.totalTokens;
      basis = "session-usage";
      const hitStr = cacheHitRatio !== null ? ` · cacheHit=${Math.round(cacheHitRatio * 100)}%` : "";
      note = `厂商精确 usage (${usageSnap.promptTokens}+${usageSnap.deltaTokens}增量${hitStr})；contextWindow=${contextWindow !== null ? win.source : "unavailable"}`;
    } else {
      if (nodesArr.length > 0) {
        pressureTokens = shadowPriceTokens(eventAt, nodesArr);   // 表面节点全量准确 token 估算
      }
      basis = contextWindow !== null ? win.source : "estimated-surface";
      note = "ctx.tokenMeter 不可达；pressureTokens="
        + (pressureTokens !== null ? "表面节点估算值" : "不可得（表面为空）")
        + "；contextWindow=" + (contextWindow !== null ? win.source
          : "不可得（会话无 contextWindow 容量字段，仅走绝对体量兜底）");
    }
  }
  if (contextWindow === null) {
    const win = resolveContextWindow(session, null);
    if (win.contextWindow !== null) contextWindow = win.contextWindow;
  }
  const pressure = {
    surfaceNodes, surfaceTurns, pressureTokens, contextWindow,
    cacheHitRatio, cacheReadTokens,
    capacityBasis: basis, capacityNote: note,
  };
  return { triggerSource, triggerBasis, pressure };
}

/** 被阴影内容的准确 token 价（P0-2：与 snr.js measureSpanSnr 同源，覆盖 assistant/message 与 tool/result）。 */
export function shadowPriceTokens(eventAt, shadowedSeqs) {
  return measureSpanSnr(shadowedSeqs, eventAt).totalFoldTokens;
}

/** 可见性水印（WI-139）：工作集 checkpoint 正文首行元信息（<compacted-summary> 框架内）。
 * 例：〔ContextLedger 换页 · 37,736→1,982 tok · ⏱cadence · 14:50 · cl-xxxx〕 */
export function watermarkLine(opts) {
  const { triggerSource, beforeTokens, afterTokens, compactionId, ts = new Date(), tag = "" } = opts || {};
  const icon = (triggerSource === "manual" || triggerSource === "panel") ? "👆"
    : triggerSource === "snr-degraded" ? "📉"
    : triggerSource === "snr-coldstart" ? "🚀"
    : triggerSource === "capacity-ceiling" ? "🧱"
    : triggerSource === "cadence" ? "⏱"
    : triggerSource === "gate" ? "🛡"
    : triggerSource === "auto" ? "⚙" : "❔";
  const label = triggerSource === "manual" ? "manual"
    : triggerSource === "panel" ? "panel"
    : triggerSource === "snr-degraded" ? "snr"
    : triggerSource === "snr-coldstart" ? "coldstart"
    : triggerSource === "capacity-ceiling" ? "ceiling"
    : triggerSource === "cadence" ? "cadence"
    : triggerSource === "gate" ? "gate"
    : triggerSource === "auto" ? "auto" : "unknown";
  const fmt = (n) => Number(n || 0).toLocaleString("en-US");
  const hhmm = (() => {
    try { return new Date(ts).toTimeString().slice(0, 5); } catch { return "--:--"; }
  })();
  const extra = tag ? " · " + tag : "";
  return "〔ContextLedger 换页 · " + fmt(beforeTokens) + "→" + fmt(afterTokens)
    + " tok · " + icon + label + extra + " · " + hhmm + " · " + (compactionId || "-") + "〕";
}

/** 节奏换页配置：data/cadence.json {enabled, turns}（文件权威；缺省=开/6 轮，用户裁定混合口径）。 */
export function readCadenceConfig(bridgeDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(resolveDataRoot(bridgeDir), "cadence.json"), "utf8"));
    return {
      enabled: j.enabled !== false,
      turns: Number.isInteger(j.turns) && j.turns > 0 ? j.turns : 6,
    };
  } catch { return { enabled: true, turns: 6 }; }
}

/** 异步版会话文件快照（绝不阻塞 DSH Node 主事件循环；APFS clonefile / FICLONE 优先，大文件禁止在非 COW 文件系统物理深拷贝）。 */
async function snapshotSessionAsync(bridgeDir, sid, sessionPath, opts = {}) {
  const forbidLargeDeepCopy = !!(opts && opts.forbidLargeDeepCopy);
  const maxDeepCopyBytes = Math.max(256 * 1024, Number(opts && opts.maxDeepCopyBytes) || (10 * 1024 * 1024));
  try {
    const dir = path.join(resolveDataRoot(bridgeDir), "cl_snapshots");
    await fs.promises.mkdir(dir, { recursive: true });
    const ts = Date.now();
    const rec = { id: String(sid), ts, file: sessionPath, backup: null, clone: false };
    if (sessionPath && fs.existsSync(sessionPath)) {
      const sz = safeFileSize(sessionPath);
      const bak = path.join(dir, String(sid) + "-" + ts + ".jsonl.zstd");
      let cloned = false;
      try {
        await new Promise((resolve, reject) => {
          execFile("/bin/cp", ["-c", sessionPath, bak], { timeout: 120000 }, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
        cloned = true;
      } catch { cloned = false; }
      if (!cloned) {
        try {
          await fs.promises.copyFile(sessionPath, bak, fs.constants.COPYFILE_FICLONE);
          cloned = true;
        } catch {
          if (forbidLargeDeepCopy && sz > maxDeepCopyBytes) {
            try { if (fs.existsSync(bak)) fs.unlinkSync(bak); } catch { /* ignore */ }
            return { id: String(sid), ts, file: sessionPath, backup: null, clone: false, skippedLargeCopy: true, size: sz };
          }
          await fs.promises.copyFile(sessionPath, bak);
        }
      }
      rec.backup = bak;
      rec.clone = cloned;
    }
    await fs.promises.writeFile(path.join(dir, "latest-" + String(sid) + ".json"), JSON.stringify(rec, null, 1));
    return rec;
  } catch { return null; }
}

/**
 * 换页热路径备份决策（跨平台零拷贝优先）：
 *  - 默认 `rollbackMode === "zero-copy"`：对真实多帧 Zstd 日志执行 **0 字节拷贝**（`rollbackKind="zstd-tail"`），
 *    彻底消除每次换页整文件拷贝与 `latest-*.json` 孤儿文件；仅对 <=256KB 的非 Zstd 历史/测试文本桩保留轻量备份。
 *  - `rollbackMode === "cow-snapshot"`：尝试 APFS/Btrfs/XFS COW 克隆；若底层非 COW 且文件 >10MB，自动拒绝物理深拷贝并降级为 `"zstd-tail"`。
 */
async function prepareFoldRollbackBackup(bridgeDir, sid, sessionPath, log = () => {}) {
  if (!sessionPath || !fs.existsSync(sessionPath)) {
    return { ok: true, snapRec: null, rollbackKind: "logical" };
  }
  const storageCfg = readStorageConfig(bridgeDir);
  const zstd = isZstdFile(sessionPath);
  const sz = safeFileSize(sessionPath);

  if (storageCfg.rollbackMode === "zero-copy") {
    if (zstd) {
      maybeAutoPrune(bridgeDir);
      return { ok: true, snapRec: null, rollbackKind: "zstd-tail" };
    }
    // 非 Zstd 小型桩文件（<=256KB，如历史纯文本 mock）沿用轻量写前备份保持向后兼容
    if (sz >= 0 && sz <= 256 * 1024) {
      const snapRec = await snapshotSessionAsync(bridgeDir, sid, sessionPath);
      if (!snapRec || !snapRec.backup) return { ok: false, reason: "snapshot-failed" };
      maybeAutoPrune(bridgeDir);
      return { ok: true, snapRec, rollbackKind: "snapshot" };
    }
    maybeAutoPrune(bridgeDir);
    return { ok: true, snapRec: null, rollbackKind: "logical" };
  }

  // cow-snapshot 模式：允许 COW 克隆，拒绝 >10MB 非 COW 物理深拷贝
  const snapRec = await snapshotSessionAsync(bridgeDir, sid, sessionPath, {
    forbidLargeDeepCopy: zstd,
    maxDeepCopyBytes: 10 * 1024 * 1024,
  });
  if (snapRec && snapRec.skippedLargeCopy && zstd) {
    log(`cow-snapshot unavailable for ${(snapRec.size / (1024 * 1024)).toFixed(1)}MB file; falling back to zero-copy zstd-tail`);
    maybeAutoPrune(bridgeDir);
    return { ok: true, snapRec: null, rollbackKind: "zstd-tail", cowFallback: true };
  }
  if (!snapRec || !snapRec.backup) return { ok: false, reason: "snapshot-failed" };
  maybeAutoPrune(bridgeDir);
  return { ok: true, snapRec, rollbackKind: "snapshot" };
}

/** 会话文件快照（同步版，仅供同步 rollbackCheckpoint 留备份使用）。 */
function snapshotSession(bridgeDir, sid, sessionPath) {
  try {
    const dir = path.join(resolveDataRoot(bridgeDir), "cl_snapshots");
    fs.mkdirSync(dir, { recursive: true });
    const ts = Date.now();
    const rec = { id: String(sid), ts, file: sessionPath, backup: null };
    if (sessionPath && fs.existsSync(sessionPath)) {
      const bak = path.join(dir, String(sid) + "-" + ts + ".jsonl.zstd");
      // WI-225（D4 单副本化）：APFS clonefile 优先——会话文件是**追加写**，快照
      // 只需 COW 共享已有块，不再真复制整份（实测每轮 54MB、磁盘实占≈0）。
      // 语义不变：仍是「写前状态」的完整副本（源后续 append 触发 COW，旧块留给快照）。
      // 注意：Node 的 COPYFILE_FICLONE 在 darwin 上实测不生效（df 实占 +204MB），
      // 故用 /bin/cp -c（clonefile 系统调用）；失败则退回普通复制，绝不阻断换页。
      let cloned = false;
      try {
        execFileSync("/bin/cp", ["-c", sessionPath, bak], { stdio: "ignore", timeout: 120000 });
        cloned = true;
      } catch { cloned = false; }
      if (!cloned) {
        try {
          fs.copyFileSync(sessionPath, bak, fs.constants.COPYFILE_FICLONE);
        } catch {
          fs.copyFileSync(sessionPath, bak);
        }
      }
      rec.backup = bak;
      rec.clone = cloned;
    }
    fs.writeFileSync(path.join(dir, "latest-" + String(sid) + ".json"), JSON.stringify(rec, null, 1));
    return rec;
  } catch { return null; }
}

/**
 * 创建 B 路改写器。opts 全部可注入（测试桩），缺省=真实实现。
 * opts: { bridgeDir, config, runClFn, gateStateFn, sessionGateFn, defer,
 *         sessionFileFn, auditFn, log }
 */
export function createDistiller(opts) {
  const {
    bridgeDir,
    config = {},
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    defer = (fn) => setTimeout(fn, 0),
    sessionFileFn = defaultSessionFile,
    pressureFn = null,
    llm = null,                   // DSH ctx.llm，供主动换页与预蒸馏做结构化 LLM 蒸馏
    llmDistillFn = null,          // 测试可注入替身（缺省走 llm_distill.distillWithLlm）
    store = null,                 // v2 SQLite 存储实例（唯一生产引擎，零 Python 子进程）
    mustKeepFn = null,            // 测试可注入替身（缺省走 lib/mustkeep.readMustKeep）
    resolveSessionCwd = null,     // 链式反查会话 cwd（供 mustkeep.js 严格隔离同/异项目未结项）
    auditFn = null,
    log = () => {},
  } = opts || {};

  let _lazyStore = null;
  const isV2Mode = () => true;
  const getV2Store = () => {
    if (store) return store;
    if (!_lazyStore) _lazyStore = openStore(bridgeDir);
    return _lazyStore;
  };

  const mine = new Set();        // 本机制产出的 compactionId（防递归）
  const lastRun = new Map();     // 会话 → 上次处理时刻（冷却）
  const inflight = new Set();    // 在途改写（drain() 供测试/收尾等待）
  const counters = { candidates: 0, lastCandidateTs: null, lastDecision: null };
  const turnCounts = new Map();   // 会话 → 节奏轮计数（turns 兼容模式）
  const inComp = new Map();       // compaction/start→end 进行中的会话 sid → startTs（带 180s TTL 防官方异常永久死锁）
  const IN_COMP_TTL_MS = 180 * 1000;
  const isInComp = (sid) => {
    const ts = inComp.get(sid);
    if (!ts) return false;
    if ((Date.now() - ts) > IN_COMP_TTL_MS) {
      inComp.delete(sid);
      return false;
    }
    return true;
  };
  const boundSet = (set, val, cap = 512) => {
    if (set.size >= cap && !set.has(val)) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(val);
  };
  const boundMap = (map, key, val, cap = 512) => {
    if (map.size >= cap && !map.has(key)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, val);
  };
  const activeSessions = new Set(); // 同会话在途换页互斥锁（防 25s LLM 蒸馏窗口内与 B 路/G2/pruner 撞车）
  const preDistillCache = new Map();       // Iter 6：跨轮后台预蒸馏缓存 sid → { startSeq, endSeq, seqCount, memVersion, dr, createdAt }
  const preDistillInflight = new Map();    // Iter 6：跨轮在途后台预蒸馏合并 sid → { startSeq, endSeq, seqCount, promise }
  const subTurnPreCache = new Map();       // v0.5 Iter 1：超长单轮 sub-turn 精确前缀预蒸馏缓存
  const subTurnPreInflight = new Map();    // v0.5 Iter 1：超长单轮 sub-turn 在途预蒸馏合并
  const lastSubTurnAtBySid = new Map();    // Iter 6：同会话单轮分段换页冷却时间戳
  const adoptedSessions = new Set();       // Iter 8：已完成/在途只读建基的既有会话（防重复触发）
  const PRE_DISTILL_TTL_MS = 30 * 60 * 1000;
  const SUBTURN_PRE_TTL_MS = 5 * 60 * 1000;
  function spanMatchesPre(rec, shadow, curMemVersion = null) {
    if (!(rec && shadow && Array.isArray(shadow.shadowedSeqs)
      && rec.startSeq === shadow.startSeq
      && rec.endSeq === shadow.endSeq
      && rec.seqCount === shadow.shadowedSeqs.length)) return false;
    if (curMemVersion != null && rec.memVersion != null && rec.memVersion !== curMemVersion) return false;
    return true;
  }
  /** v0.5 Iter 1：检验 sub-turn 预蒸馏前缀缓存是否仍是当前 targetShadow 的合法平衡前缀（零信息丢失、零破配对）。 */
  function matchSubTurnPre(rec, targetShadow, eventAt, curMemVersion = null, targetNoiseTokens = 0) {
    if (!rec || !targetShadow || !targetShadow.subTurn || !Array.isArray(targetShadow.shadowedSeqs)) return null;
    if (rec.startSeq !== targetShadow.startSeq) return null;
    if (curMemVersion != null && rec.memVersion != null && rec.memVersion !== curMemVersion) return null;
    if (rec.createdAt && (Date.now() - rec.createdAt) >= SUBTURN_PRE_TTL_MS) return null;
    const endPos = targetShadow.shadowedSeqs.indexOf(rec.endSeq);
    if (endPos < 1) return null;
    const snappedSeqs = targetShadow.shadowedSeqs.slice(0, endPos + 1);
    // 严格核验切口 tool-call 配对余额 === 0（防止 pruner 替换节点后引入悬挂调用）
    let bal = 0;
    for (const sq of snappedSeqs) bal += eventDelta(eventAt(sq));
    if (bal !== 0) return null;
    // 覆盖率底线：至少覆盖当前可折叠区 50% 节点或 55% 噪声，避免复用过小陈旧前缀
    const seqRatio = snappedSeqs.length / Math.max(1, targetShadow.shadowedSeqs.length);
    const noiseRatio = (targetNoiseTokens > 0 && rec.noiseTokens > 0) ? (rec.noiseTokens / targetNoiseTokens) : 0;
    if (seqRatio < 0.5 && noiseRatio < 0.55) return null;
    return {
      shadow: {
        ...targetShadow,
        startSeq: snappedSeqs[0],
        endSeq: snappedSeqs[snappedSeqs.length - 1],
        shadowedSeqs: snappedSeqs,
        endIdx: Number.isInteger(targetShadow.startIdx) ? (targetShadow.startIdx + snappedSeqs.length - 1) : targetShadow.endIdx,
      },
      dr: rec.dr || null,
    };
  }
  // 节奏自证（WI-150 断点定位）：双信号计数——轮起点(user/message)已实证送达；
  // turn/end 在真实环境未观测送达订阅面（零痕迹），仅计数观察不驱动触发。
  const cadenceSelf = { turnSignal: "user-message-turn-start",
                        turnEndSeen: 0, userTurnSeen: 0, lastTriggerTs: null };
  function cadenceState() {
    return {
      subscribed: "session/event(global)", turnSignal: cadenceSelf.turnSignal,
      turnCount: turnCounts.size ? [...turnCounts.values()] : [0],
      turnEndSeen: cadenceSelf.turnEndSeen, userTurnSeen: cadenceSelf.userTurnSeen,
      lastTriggerTs: cadenceSelf.lastTriggerTs,
      config: readCadenceConfig(bridgeDir),
    };
  }

  function audit(entry) {
    try {
      (auditFn || ((e) => {
        const p = auditLogPath(bridgeDir);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.appendFileSync(p, JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n");
        maybeRotateAuditLog(bridgeDir);
      }))({ action: "distill-checkpoint", ...entry });
    } catch { /* 审计失败不影响主流程（官方产出已保留） */ }
  }

  function extractOfficialBody(ev) {
    if (!ev || !ev.data) return "";
    const d = ev.data;
    const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
    const raw = Array.isArray(c) ? c.map((b) => (b && b.text) || "").join("\n") : String(c || "");
    const i1 = raw.indexOf(SUMMARY_OPEN_TAG);
    const i2 = raw.lastIndexOf(SUMMARY_CLOSE_TAG);
    if (i1 < 0 || i2 <= i1) return "";
    const body = raw.slice(i1 + SUMMARY_OPEN_TAG.length, i2).trim();
    return body.length >= 20 ? body : "";
  }

  /** 单次改写内核（全部失败路径=返回 {applied:false}，官方 checkpoint 原样保留）。 */
  async function _rewriteInner(session, event, snap = null) {
    const t0 = Date.now();
    const official = (event.data && event.data.source) || {};
    const sid = sessionIdOf(session);
    if (activeSessions.has(sid)) {
      return { applied: false, reason: "refresh-in-progress" };
    }
    activeSessions.add(sid);
    try {
      const sessionPath = sessionFileFn(sid);
      const v2 = isV2Mode();
      // ---- 闸门（缺一即回退）----
      if (gateStateFn(bridgeDir) !== "on") {
        return { applied: false, reason: "gate-off" };
      }
      if (!sessionPath && !v2) {
        return { applied: false, reason: "session-path-unknown" };
      }
      if (sessionPath) {
        const g = sessionGateFn(bridgeDir, sessionPath);
        if (!g || !g.allowed) {
          return { applied: false, reason: "whitelist-miss" };
        }
      }
      // ---- 工作集取数：纯 SQLite + mustKeep（零 Python 子进程）----
      const v2Store = getV2Store();
      const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const parentSessionId = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
      const v2Mk = (mustKeepFn || readMustKeep)({ sessionId: sid, parentSessionId, cwd: sessCwd, store: v2Store, resolveSessionCwd });
      const v2Mems = v2Store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 200 });
      // ---- 折叠区间 ----
      let nodes;
      try {
        nodes = Array.from((session.surface && session.surface.nodes) || []);
      } catch {
        return { applied: false, reason: "surface-read-failed" };
      }
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
      const preserveSeqs = [];
      const preserveSet = new Set();
      // 锚点=官方 checkpoint 节点自身（事件身份，非区间猜测；官方 summary 证明单节点替换合法）
      let cpSeq = Number.isFinite(event.seq) ? Number(event.seq) : null;
      if (cpSeq === null || !nodes.includes(cpSeq)) {
        cpSeq = nodes.find((n) => {
          const e = eventAt(n);
          return e && e.data && e.data.source && official.compactionId
            && e.data.source.compactionId === official.compactionId;
        }) ?? null;
      }
      const cfgKeepTurns = readTriggerConfig(bridgeDir, { defaultMode: "snr" }).keepRecentTurns;
      const shadow0 = selectShadowSpan(nodes, eventAt, {
        keepRecentTurns: cfgKeepTurns, preserveSeqs,
      });
      // 快照（无论走哪条路都留档，下次一眼归因）
      const inputs = {
        nodes: nodes.length, nodesTail: nodes.slice(-8),
        keepRecentTurns: cfgKeepTurns,
        select: shadow0 ? (shadow0.skipped ? "skipped:" + shadow0.reason
          : "range[" + shadow0.startSeq + ".." + shadow0.endSeq + "]") : "null",
        officialSummary: findOfficialSummary(eventAt, cpSeq, official.compactionId),
        anchor: cpSeq,
      };
      let shadow = null;
      if (shadow0 && !shadow0.skipped && cpSeq !== null
          && shadow0.startIdx <= nodes.indexOf(cpSeq) && nodes.indexOf(cpSeq) <= shadow0.endIdx) {
        shadow = shadow0;                       // 增强路径：区间含 checkpoint，顺带折叠残留旧史
        inputs.decision = "span";
      } else if (cpSeq !== null && nodes.includes(cpSeq)) {
        if (preserveSet.has(cpSeq)) {
          writeStatus(bridgeDir, { lastInputs: inputs, lastDecision: "skip:anchor-in-preserve" });
          return { applied: false, reason: "anchor-in-preserve" };
        }
        // 锚定 fallback：单节点替换（与官方 compactRegion start=end 同形态）
        shadow = { startSeq: cpSeq, endSeq: cpSeq, shadowedSeqs: [cpSeq],
                   startIdx: nodes.indexOf(cpSeq), endIdx: nodes.indexOf(cpSeq),
                   preservedCount: 0, preservedSeqs: [], anchored: true };
        inputs.decision = "anchor";
      } else {
        writeStatus(bridgeDir, { lastInputs: inputs, lastDecision: "skip:anchor-missing" });
        return { applied: false, reason: "anchor-missing", inputs: inputs };
      }
      writeStatus(bridgeDir, { lastInputs: inputs });
      // ---- 改写前备份策略（默认零拷贝 zstd-tail：真实 Zstd 会话 0 字节拷贝）----
      const backupPrep = await prepareFoldRollbackBackup(bridgeDir, sid, sessionPath, log);
      if (!backupPrep.ok) {
        return { applied: false, reason: backupPrep.reason || "snapshot-failed" };
      }
      const snapRec = backupPrep.snapRec;
      const rollbackKind = backupPrep.rollbackKind;
      const preFoldSeq = Number.isInteger(session && session.seq) && session.seq > 0
        ? session.seq - 1
        : (nodes.length ? nodes[nodes.length - 1] : null);
      // ---- 改写（compact.js 4 事件事务；失败=官方产出保留 + end{error} 释锁）----
      const compactionId = makeCompactionId();
      boundSet(mine, compactionId, 512);
      const price = shadowPriceTokens(eventAt, shadow.shadowedSeqs);
      let chosenWs = "";
      let distillMode = "sqlite-fallback";
      let wmTag = "";
      const officialBody = extractOfficialBody(event);
      const llmCfg = readLlmDistillConfig(bridgeDir, config);
      const deriveMsg = (session && typeof session.deriveEventMessage === "function")
        ? (e) => session.deriveEventMessage(e) : null;
      const execState = !isExecutionPlanProtectEnabled(bridgeDir, config)
        ? null
        : reduceExecutionState(nodes, eventAt, { shadowedSeqs: shadow.shadowedSeqs, deriveMessage: deriveMsg, toolClassOverrides: readToolClassOverrides(bridgeDir) });
      const checkpointExecState = (execState && execState.shouldRender && !execState.inTail) ? execState : null;
      if (llmCfg.officialMode !== "preserve-official" && v2Mems.length > 0) {
        // Schema v2 默认 B 路护栏：已有结构化活跃记忆时优先渲染严格 6 槽工作集，避免被宿主自由文本散文摘要覆写
        const rendered = renderWorkingSet({ mustKeep: v2Mk, memories: v2Mems, executionState: checkpointExecState });
        chosenWs = rendered.text;
        distillMode = "official-structured";
        wmTag = LLM_DISTILL_TAG;
      } else if (officialBody && effectiveLlmDistillSwitch(bridgeDir, config)) {
        chosenWs = prependDeterministicGuards(officialBody, { mustKeep: v2Mk, memories: v2Mems, executionState: checkpointExecState });
        distillMode = "official-preserved";
        wmTag = OFFICIAL_PRESERVED_TAG;
      } else {
        const fb = buildFallbackWorkingSet({ mustKeep: v2Mk, memories: v2Mems, executionState: checkpointExecState, shadow, eventAt });
        chosenWs = fb.text;
      }
      if (checkpointExecState) {
        chosenWs = ensureExecutionStateMaterialized(chosenWs, checkpointExecState);
      }
      const beforeTok = Math.max(price, Number(snap && snap.pressure && snap.pressure.pressureTokens) || 0);
      const afterTok = estimateTokens(chosenWs);
      const watermarked = watermarkLine({
        triggerSource: (snap && snap.triggerSource) || "unknown",
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        compactionId,
        tag: wmTag,
      }) + "\n" + chosenWs;
      const r = applyContextRefresh(session, {
        compactionId,
        workingSet: watermarked,
        shadow,
        shadowedTokenCount: price > 0 ? price : estimateTokens(chosenWs),
        provider: DISTILL_PROVIDER,
        model: "cl-v2-official",
        focusId: null,
      });
      if (!r || !r.ok) {
        return { applied: false, reason: "apply-failed", error: r && r.error };
      }
      if (v2Store) {
        try {
          const snrBefore = (snap && snap.snr && Number.isFinite(Number(snap.snr.snr)))
            ? Number(snap.snr.snr) : null;
          let snrAfter = null;
          try {
            const postNodes = Array.from((session && session.surface && session.surface.nodes) || []);
            if (postNodes.length > 0) {
              const evAtPost = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
              const mAfter = measureSpanSnr(postNodes, evAtPost);
              if (mAfter && Number.isFinite(Number(mAfter.snr))) snrAfter = Number(mAfter.snr);
            }
          } catch { /* ignore */ }
          v2Store.recordCheckpoint({
            id: compactionId,
            sessionId: sid,
            officialCompactionId: official.compactionId || null,
            triggerSource: (snap && snap.triggerSource) || "auto",
            triggerBasis: (snap && snap.triggerBasis) || "official-compaction",
            distillMode,
            status: "applied",
            shadowStartSeq: shadow.startSeq,
            shadowEndSeq: shadow.endSeq,
            shadowedCount: shadow.shadowedSeqs.length,
            beforeTokens: beforeTok,
            afterTokens: afterTok,
            workingSet: chosenWs,
            snapshotPath: (snapRec && snapRec.backup) || null,
            preFoldSeq,
            rollbackKind,
            snrBefore,
            snrAfter,
            durationMs: Date.now() - t0,
          });
        } catch { /* 留痕失败不阻断换页 */ }
      }
      audit({
        session: sid, sessionPath,
        compactionId, officialCompactionId: official.compactionId || null,
        triggerSource: (snap && snap.triggerSource) || "unknown",
        triggerBasis: (snap && snap.triggerBasis) || null,
        pressure: (snap && snap.pressure) || null,
        mode: shadow.anchored ? "anchor" : "span",
        distillMode,
        shadowedCount: shadow.shadowedSeqs.length,
        preservedCount: shadow.preservedCount || 0,
        preservedSeqs: shadow.preservedSeqs || [],
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        snapshotPath: (snapRec && snapRec.backup) || null,
        preFoldSeq,
        rollbackKind,
      });
      log("distill-checkpoint applied: " + compactionId);
      return { applied: true, compactionId, shadowedCount: shadow.shadowedSeqs.length };
    } catch (e) {
      // 铁律兜底：任何异常 → 官方 checkpoint 原样保留
      return { applied: false, reason: "exception", error: String((e && e.message) || e).slice(0, 160) };
    } finally {
      activeSessions.delete(sid);
    }
  }

  /** 单次改写（决策单出口：生效记 distill-checkpoint，未生效记 distill-skip 供对账）。 */
  async function rewrite(session, event, snap = null) {
    const r = await _rewriteInner(session, event, snap);
    if (!r.applied) {
      audit({ action: "distill-skip",
              session: sessionIdOf(session),
              officialCompactionId: ((event.data || {}).source || {}).compactionId || null,
              triggerSource: (snap && snap.triggerSource) || "unknown",
              triggerBasis: (snap && snap.triggerBasis) || null,
              pressure: (snap && snap.pressure) || null,
              reason: r.reason, error: r.error || null });
    }
    return r;
  }

  /** 换页流水线（WI-139 节奏 / WI-150 G2 gate / 面板人工触发共用，唯一写回出口=applyContextRefresh）。
   * v2 模式零 Python 子进程：直读 SQLite + mustkeep + LLM 增量蒸馏，并落盘完整 workingSet 与 diff。 */
  async function refreshPipeline(session, snap, triggerBasis, deadline = null, abortSignal = null, extraOpts = {}) {
    const t0 = Date.now();
    const sid = sessionIdOf(session);
    const v2 = isV2Mode();
    const forceApplyMemories = !!(extraOpts && extraOpts.forceApplyMemories);
    const bypassMinInterval = !!(extraOpts && extraOpts.bypassMinInterval);
    const keepTurns = (extraOpts && Number.isInteger(extraOpts.keepRecentTurns) && extraOpts.keepRecentTurns >= 1)
      ? extraOpts.keepRecentTurns
      : (readTriggerConfig(bridgeDir, { defaultMode: "snr" }).keepRecentTurns || KEEP_RECENT_TURNS);
    const skip = (reason, extra) => {
      const ex = extra || {};
      audit({ action: "distill-skip", session: sid, officialCompactionId: null,
              triggerSource: snap.triggerSource, triggerBasis, pressure: snap.pressure,
              reason, memoriesPersisted: !!ex.memoriesPersisted, error: ex.error || null });
      if (v2) {
        try {
          const pInfo = snap && snap.pressure;
          const pRatio = (pInfo && Number(pInfo.contextWindow) > 0 && Number.isFinite(Number(pInfo.pressureTokens)))
            ? Number(pInfo.pressureTokens) / Number(pInfo.contextWindow) : null;
          const snrVal = (snap && snap.snr && Number.isFinite(Number(snap.snr.snr)))
            ? Number(snap.snr.snr) : null;
          getV2Store().recordCheckpoint({
            id: "skip-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
            sessionId: sid,
            triggerSource: snap.triggerSource,
            triggerBasis,
            distillMode: ex.distillMode || (forceApplyMemories ? "manual-apply" : "llm"),
            provider: (ex.llmMeta && ex.llmMeta.provider) || null,
            model: (ex.llmMeta && ex.llmMeta.model) || null,
            reasoningEffort: (ex.llmMeta && ex.llmMeta.reasoningEffort) || null,
            status: "skipped",
            skipReason: ex.memoriesPersisted ? (reason + ":memories-saved") : reason,
            workingSet: ex.workingSet || null,
            diff: ex.diff || null,
            durationMs: Date.now() - t0,
            snrBefore: snrVal,
            pressureRatioBefore: pRatio,
          });
        } catch { /* 留痕失败不阻断 */ }
      }
      return { applied: false, reason, memoriesPersisted: !!ex.memoriesPersisted };
    };
    if (abortSignal && abortSignal.aborted) return skip("aborted");
    if (gateStateFn(bridgeDir) !== "on") return skip("gate-off");
    if (isInComp(sid)) return skip("compaction-in-progress");       // 防撞车：官方事务进行中跳过本轮（带 TTL）
    if (activeSessions.has(sid)) return skip("refresh-in-progress"); // 同会话在途换页互斥（防 25s LLM 窗口撞车）
    activeSessions.add(sid);
    try {
      const sessionPath = sessionFileFn(sid);
      if (!sessionPath && !v2) return skip("session-path-unknown");
      if (sessionPath) {
        const g = sessionGateFn(bridgeDir, sessionPath);
        if (!g || !g.allowed) return skip("whitelist-miss");
      }
      const minGapSec = snapMinIntervalSec();
      if (!bypassMinInterval && minGapSec > 0) {
        let lastTs = lastSnapshotTs(bridgeDir, sid);
        try {
          const prevCk = getV2Store().getLatestCheckpoint(sid, "applied");
          if (prevCk && prevCk.createdAt > lastTs) lastTs = prevCk.createdAt;
        } catch { /* ignore */ }
        const gapMs = Date.now() - lastTs;
        if (gapMs >= 0 && gapMs < minGapSec * 1000) return skip("min-interval");
      }
      let snapRec = null;
      let rollbackKind = "logical";
      const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const parentSessionId = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
      const v2Store = getV2Store();
      const v2Mk = (mustKeepFn || readMustKeep)({ sessionId: sid, parentSessionId, cwd: sessCwd, store: v2Store, resolveSessionCwd });
      const v2PrevMems = v2Store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 200 });
      const ck = null;
      let nodes;
      try {
        nodes = Array.from((session.surface && session.surface.nodes) || []);
      } catch {
        return skip("surface-read-failed");
      }
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
      const preserveSeqs = [];
      let shadow = (extraOpts && extraOpts.subTurnShadow)
        ? extraOpts.subTurnShadow
        : selectShadowSpan(nodes, eventAt, { keepRecentTurns: keepTurns, preserveSeqs });
      // 面板点击「立即应用已编辑记忆」时，即使近期回合数不足，若已有 checkpoint 节点可直接原地更新最新 checkpoint
      if ((!shadow || shadow.skipped) && v2 && forceApplyMemories) {
        let cpIdx = -1;
        for (let i = nodes.length - 1; i >= 0; i--) {
          if (isCheckpointEvent(eventAt(nodes[i]))) { cpIdx = i; break; }
        }
        if (cpIdx >= 0) {
          const cpSeq = nodes[cpIdx];
          shadow = {
            startSeq: cpSeq, endSeq: cpSeq, shadowedSeqs: [cpSeq],
            startIdx: cpIdx, endIdx: cpIdx, preservedCount: 0, preservedSeqs: [], anchored: true,
          };
        }
      }
      if (!shadow) return skip("no-foldable");
      if (shadow.skipped) return skip(shadow.reason);
      if (deadline && Date.now() > deadline) return skip("deadline");

      const curMemVersion = (v2 && v2Store && typeof v2Store.getMemoryVersion === "function")
        ? v2Store.getMemoryVersion(sid, { projectKey: sessCwd })
        : null;
      let preDistillHit = false;
      let preSnappedDr = null;
      // v0.5 Iter 1：sub-turn 精确前缀预蒸馏复用（先合流在途请求，再将 shadow 精确收敛至预热前缀，保证下游 price/execState/回滚 100% 对齐）
      if (v2 && shadow.subTurn && !forceApplyMemories) {
        const targetNoise = (snap && snap.snr && Number(snap.snr.noiseTokens)) || 0;
        const inflightSub = subTurnPreInflight.get(sid);
        if (inflightSub && matchSubTurnPre(inflightSub, shadow, eventAt, curMemVersion, targetNoise)) {
          try { await inflightSub.promise; } catch { /* 预蒸馏异常回退现算 */ }
        }
        const cachedSub = subTurnPreCache.get(sid);
        const matchedSub = cachedSub ? matchSubTurnPre(cachedSub, shadow, eventAt, curMemVersion, targetNoise) : null;
        if (matchedSub && matchedSub.dr) {
          subTurnPreCache.delete(sid);
          shadow = matchedSub.shadow;
          preSnappedDr = matchedSub.dr;
          preDistillHit = true;
        }
      }

      const compactionId = makeCompactionId();
      boundSet(mine, compactionId, 512);
      const price = shadowPriceTokens(eventAt, shadow.shadowedSeqs);
      const deriveMsg = (session && typeof session.deriveEventMessage === "function")
        ? (e) => session.deriveEventMessage(e) : null;
      const execState = !isExecutionPlanProtectEnabled(bridgeDir, config)
        ? null
        : reduceExecutionState(nodes, eventAt, { shadowedSeqs: shadow.shadowedSeqs, deriveMessage: deriveMsg, toolClassOverrides: readToolClassOverrides(bridgeDir) });
      // Tier 0.5 物化原则：仅当最新执行状态位于待折叠区间（!inTail）时物化进 Checkpoint；若在未折叠尾窗则留原文零重复
      const checkpointExecState = (execState && execState.shouldRender && !execState.inTail) ? execState : null;

      let chosenWs = "";
      let distillMode = v2 ? "sqlite-fallback" : "rules";
      let llmMeta = null;
      let wmTag = "";
      let diffObj = null;
      let pendingLlmDr = null;
      const runLlmDistill = llmDistillFn || distillWithLlm;

      if (v2 && forceApplyMemories) {
        const rendered = renderWorkingSet({ mustKeep: v2Mk, memories: v2PrevMems, executionState: checkpointExecState });
        chosenWs = rendered.text || buildFallbackWorkingSet({ mustKeep: v2Mk, memories: v2PrevMems, executionState: checkpointExecState, shadow, eventAt }).text;
        distillMode = "manual-apply";
        wmTag = "🔒apply";
      } else if (snap.triggerSource !== "gate" || !deadline || (deadline - Date.now()) >= 5000) {
        const lockedMems = v2 ? v2PrevMems.filter((m) => m.userLocked) : null;
        const unlockedMems = v2 ? v2PrevMems.filter((m) => !m.userLocked) : null;
        try {
          // Iter 6 + Phase 1 + v0.5 Iter 1：优先复用后台预蒸馏（跨轮精确匹配 / sub-turn 精确前缀收敛）
          let dr = preSnappedDr;
          if (!dr && v2 && !shadow.subTurn) {
            const inflightPre = preDistillInflight.get(sid);
            if (inflightPre && spanMatchesPre(inflightPre, shadow, curMemVersion)) {
              try { await inflightPre.promise; } catch { /* 预蒸馏异常回退现算 */ }
            }
            const cachedPre = preDistillCache.get(sid);
            if (cachedPre && spanMatchesPre(cachedPre, shadow, curMemVersion) && (Date.now() - cachedPre.createdAt) < PRE_DISTILL_TTL_MS) {
              preDistillCache.delete(sid);
              dr = cachedPre.dr;
              preDistillHit = true;
            }
          }
          if (!dr) {
            let settledTasksText = "";
            try {
              settledTasksText = readRecentSettledTasks({ sessionId: sid, parentSessionId }).text || "";
            } catch { /* fail-soft */ }
            dr = await runLlmDistill({
              llm, session, shadow, eventAt, ck, bridgeDir, config, deadline,
              existingMemories: unlockedMems, lockedMemories: lockedMems, settledTasksText,
              executionState: checkpointExecState,
              timeoutMsOverride: (shadow.subTurn || snap.triggerSource === "snr-coldstart") ? 35000 : null,
            });
          }
          if (dr && dr.used && (dr.parsed || dr.workingSet)) {
            if (preDistillHit) {
              writeStatus(bridgeDir, {
                lastPreDistill: {
                  at: new Date().toISOString(),
                  session: sid,
                  kind: shadow.subTurn ? "sub-turn" : "cross-turn",
                  status: "hit",
                  ms: Date.now() - t0,
                  span: [shadow.startSeq, shadow.endSeq],
                },
              });
            }
            pendingLlmDr = dr;
            if (!v2 || !dr.parsed) {
              chosenWs = dr.workingSet;
            }
            distillMode = preDistillHit ? "llm-predistill" : (dr.deltaMode ? "llm-delta" : "llm");
            wmTag = preDistillHit ? "⚡llm-pre" : (dr.deltaMode ? "⚡llm-delta" : LLM_DISTILL_TAG);
            llmMeta = {
              used: true, preDistillHit, deltaMode: !!dr.deltaMode, deltaMeta: dr.deltaMeta || null,
              provider: dr.provider || null, model: dr.model || null,
              modelSource: dr.modelSource || null, reasoningEffort: dr.reasoningEffort ?? null,
              usage: dr.usage || null,
              ms: preDistillHit ? (Date.now() - t0) : (dr.ms || 0),
              preDistillMs: preDistillHit ? (dr.ms || 0) : null,
              inChars: dr.inChars || 0, rawOutChars: dr.rawOutChars || 0, outChars: dr.outChars || 0, counts: dr.counts || null,
            };
          } else if (dr) {
            llmMeta = { used: false, reason: dr.reason || "fallback", error: dr.error || null, ms: dr.ms || 0 };
          }
        } catch (e) {
          llmMeta = { used: false, reason: "exception", error: String((e && e.message) || e).slice(0, 120) };
        }
      } else {
        // Phase 1 防失忆硬护栏：G2 守门 2s 紧预算无法跑 LLM 蒸馏时，绝不允许用旧轮次 sqlite-fallback 盲折未蒸馏新对话！
        // 改为跳过同步折叠并延后异步发起完整 LLM 蒸馏换页（不丢新进展、不阻断出站）。
        llmMeta = { used: false, reason: "gate-deadline-skip" };
        if (v2 && !shadow.anchored) {
          scheduleDeferred(() => refreshPipeline(session, { ...snap, triggerSource: "gate-deferred" }, triggerBasis, null, null, {
            bypassMinInterval: true,
          }));
          return skip("gate-defer-llm", { distillMode: "llm", llmMeta });
        }
      }

      if (!chosenWs && !(v2 && pendingLlmDr && pendingLlmDr.parsed)) {
        // Iter 8 防失忆硬护栏：单轮分段换页折叠的是当前轮尚未入库的新步骤，
        // 若 LLM 蒸馏超时/失败，绝不允许用旧轮次 sqlite-fallback 覆盖并抹掉本轮前 N 步进展！
        if (shadow.subTurn) {
          const llmErr = llmMeta && (llmMeta.error || llmMeta.reason) ? `${llmMeta.reason || "err"}:${llmMeta.error || ""}` : null;
          return skip("subturn-llm-failed", { distillMode: "llm", llmMeta, error: llmErr });
        }
        // 实机复核加固：snr-coldstart / snr-degraded 遇瞬时 LLM 超时/报错且压力未达 70% 紧急线时，
        // 跳过本次折叠等下轮重试，绝不用 500 tok 的 sqlite-fallback 盲折数万 tok 未蒸馏对话！
        const llmTransientFail = !!(llmMeta && (llmMeta.reason === "timeout" || llmMeta.reason === "llm-error" || llmMeta.reason === "exception"));
        const pInfoGuard = snap && snap.pressure;
        const pRatioGuard = (pInfoGuard && Number(pInfoGuard.contextWindow) > 0 && Number.isFinite(Number(pInfoGuard.pressureTokens)))
          ? (Number(pInfoGuard.pressureTokens) / Number(pInfoGuard.contextWindow)) : 0;
        if (v2 && llmTransientFail
            && (snap.triggerSource === "snr-coldstart" || snap.triggerSource === "snr-degraded")
            && pRatioGuard < 0.70) {
          const llmErr = `${llmMeta.reason || "err"}:${llmMeta.error || ""}`;
          return skip("llm-failed-skip", { distillMode: "llm", llmMeta, error: llmErr });
        }
        if (v2) {
          chosenWs = buildFallbackWorkingSet({ mustKeep: v2Mk, memories: v2PrevMems, executionState: checkpointExecState, shadow, eventAt }).text;
          distillMode = "sqlite-fallback";
        } else {
          chosenWs = ck.workingSet;
          distillMode = "rules";
        }
      }

      // 写回前二次校验（Phase 1 消除 SQLite/Surface 状态撕裂）：
      // 先校验 abort/deadline/inComp/surface-changed，再决定提交方式：
      //   - abort/deadline/inComp：零写 SQLite 直接跳过；
      //   - surface-changed：仅做非破坏性增量落库（不归档旧记忆、不重复累加 survivalCount、不提前晋升），既不白烧 15s LLM 又不撕裂状态。
      const checkSurfaceIntact = () => {
        const curNodes = Array.from((session.surface && session.surface.nodes) || []);
        const sIdx = curNodes.indexOf(shadow.startSeq);
        const eIdx = curNodes.indexOf(shadow.endSeq);
        return sIdx >= 0 && eIdx >= sIdx
          && (eIdx - sIdx + 1) === shadow.shadowedSeqs.length
          && shadow.shadowedSeqs.every((sq, idx) => curNodes[sIdx + idx] === sq);
      };

      if (abortSignal && abortSignal.aborted) return skip("aborted", { distillMode, llmMeta });
      if (deadline && Date.now() > deadline) return skip("deadline", { distillMode, llmMeta });
      if (isInComp(sid)) return skip("compaction-in-progress", { distillMode, llmMeta });
      let surfaceIntact = false;
      try { surfaceIntact = checkSurfaceIntact(); } catch { return skip("surface-read-failed", { distillMode, llmMeta }); }
      if (!surfaceIntact) {
        let nonDestructiveDiff = null;
        let savedWs = chosenWs || null;
        if (v2 && pendingLlmDr && pendingLlmDr.parsed) {
          try {
            const applied = v2Store.applyDistilledSlots(sid, pendingLlmDr.parsed, {
              checkpointId: compactionId,
              projectKey: sessCwd,
              sourceSeqs: (pendingLlmDr.sourceSeqs && pendingLlmDr.sourceSeqs.length) ? pendingLlmDr.sourceSeqs : shadow.shadowedSeqs,
              archiveMissing: false,
              bumpSurvival: false,
              autoPromote: false,
            });
            nonDestructiveDiff = applied.diff;
            savedWs = renderWorkingSet({ mustKeep: v2Mk, memories: applied.memories, executionState: checkpointExecState }).text || pendingLlmDr.workingSet || savedWs;
          } catch { /* fail-soft */ }
        }
        return skip("surface-changed", {
          memoriesPersisted: !!(v2 && nonDestructiveDiff),
          diff: nonDestructiveDiff,
          workingSet: savedWs,
          distillMode,
          llmMeta,
        });
      }

      // 换页前备份策略（默认 zero-copy：真实 Zstd 日志 0 字节拷贝，仅记 preFoldSeq + rollbackKind="zstd-tail"）
      const backupPrep = await prepareFoldRollbackBackup(bridgeDir, sid, sessionPath, log);
      if (!backupPrep.ok) return skip(backupPrep.reason || "snapshot-failed", { distillMode, llmMeta });
      snapRec = backupPrep.snapRec;
      rollbackKind = backupPrep.rollbackKind;

      // 备份准备后极速复核 surface 未在窗口内飘移，再落库 SQLite 并提交 surface
      try { if (!checkSurfaceIntact()) return skip("surface-changed", { distillMode, llmMeta }); }
      catch { return skip("surface-read-failed", { distillMode, llmMeta }); }

      const preFoldSeq = Number.isInteger(session && session.seq) && session.seq > 0
        ? session.seq - 1
        : (nodes.length ? nodes[nodes.length - 1] : null);

      let preMemoriesSnapshot = null;
      if (v2 && v2Store && typeof v2Store.captureSessionMemoriesSnapshot === "function") {
        try { preMemoriesSnapshot = v2Store.captureSessionMemoriesSnapshot(sid, { projectKey: sessCwd }); }
        catch { preMemoriesSnapshot = null; }
      }
      if (v2 && pendingLlmDr && pendingLlmDr.parsed) {
        const applied = v2Store.applyDistilledSlots(sid, pendingLlmDr.parsed, {
          checkpointId: compactionId,
          projectKey: sessCwd,
          sourceSeqs: (pendingLlmDr.sourceSeqs && pendingLlmDr.sourceSeqs.length) ? pendingLlmDr.sourceSeqs : shadow.shadowedSeqs,
        });
        const rendered = renderWorkingSet({ mustKeep: v2Mk, memories: applied.memories, executionState: checkpointExecState });
        chosenWs = rendered.text || pendingLlmDr.workingSet;
        diffObj = applied.diff;
      }

      // Iter 6：单轮分段换页时，若当前轮的原始用户诉求落入被折叠区间，确定性置顶保留原文，绝不让模型丢失当前任务目标
      if (shadow.subTurn && shadow.activeTurnUserText && !chosenWs.includes("〔本轮原始诉求〕")) {
        chosenWs = `〔本轮原始诉求〕\n  - ${shadow.activeTurnUserText}\n\n` + chosenWs;
      }
      // v0.7 Iter 1 硬不变量（先物化、后清理）：若最新执行计划位于待折叠区间，提交前必含 Tier 0.5 〔当前执行计划〕
      if (checkpointExecState) {
        chosenWs = ensureExecutionStateMaterialized(chosenWs, checkpointExecState);
      }

      const beforeTok = v2
        ? Math.max(price, Number(snap && snap.pressure && snap.pressure.pressureTokens) || 0)
        : (Number(ck && ck.stats && ck.stats.fullTokens) || 0);
      const afterTok = (v2 || distillMode.startsWith("llm"))
        ? estimateTokens(chosenWs)
        : (Number(ck && ck.stats && ck.stats.residentTokens) || 0);
      const watermarked = watermarkLine({
        triggerSource: snap.triggerSource,
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        compactionId,
        tag: wmTag,
      }) + "\n" + chosenWs;

      const r = applyContextRefresh(session, {
        compactionId,
        workingSet: watermarked,
        shadow,
        shadowedTokenCount: price > 0 ? price : estimateTokens(chosenWs),
        provider: DISTILL_PROVIDER,
        model: distillMode.startsWith("llm") && llmMeta && llmMeta.model
          ? ("cl-llm:" + llmMeta.model)
          : (v2 ? ("cl-v2-" + distillMode) : ("cl-distill-" + DISTILL_VER)),
        turn: null,
        focusId: null,
      });
      if (!r || !r.ok) {
        // Phase 3D 原子补偿：若 surface 提交失败，立即用换页前快照还原 SQLite，避免台账与表面分裂
        if (v2 && v2Store && preMemoriesSnapshot && typeof v2Store.restoreMemoriesFromSnapshotJson === "function") {
          try { v2Store.restoreMemoriesFromSnapshotJson(sid, preMemoriesSnapshot, compactionId, { recordCuration: false }); }
          catch { /* ignore */ }
        }
        return skip("apply-failed", { error: r && r.error, distillMode, llmMeta });
      }

      preDistillCache.delete(sid);
      subTurnPreCache.delete(sid);
      if (shadow.subTurn) boundMap(lastSubTurnAtBySid, sid, Date.now(), 512);

      if (v2 && v2Store) {
        try {
          let snrBefore = (snap && snap.snr && Number.isFinite(Number(snap.snr.snr)))
            ? Number(snap.snr.snr) : null;
          if (snrBefore === null && shadow && Array.isArray(shadow.shadowedSeqs) && shadow.shadowedSeqs.length) {
            try {
              const evAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
              const m = measureSpanSnr(shadow.shadowedSeqs, evAt);
              if (m && Number.isFinite(Number(m.snr))) snrBefore = Number(m.snr);
            } catch { /* ignore */ }
          }
          let snrAfter = null;
          try {
            const postNodes = Array.from((session && session.surface && session.surface.nodes) || []);
            if (postNodes.length > 0) {
              const evAtPost = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
              const mAfter = measureSpanSnr(postNodes, evAtPost);
              if (mAfter && Number.isFinite(Number(mAfter.snr))) snrAfter = Number(mAfter.snr);
            }
          } catch { /* ignore */ }
          const pInfo = snap && snap.pressure;
          const pressureRatioBefore = (pInfo && Number(pInfo.contextWindow) > 0 && Number.isFinite(Number(pInfo.pressureTokens)))
            ? Number(pInfo.pressureTokens) / Number(pInfo.contextWindow) : null;
          v2Store.recordCheckpoint({
            id: compactionId,
            sessionId: sid,
            triggerSource: snap.triggerSource,
            triggerBasis,
            distillMode,
            provider: (llmMeta && llmMeta.provider) || null,
            model: (llmMeta && llmMeta.model) || null,
            reasoningEffort: (llmMeta && llmMeta.reasoningEffort) || null,
            status: "applied",
            shadowStartSeq: shadow.startSeq,
            shadowEndSeq: shadow.endSeq,
            shadowedCount: shadow.shadowedSeqs.length,
            beforeTokens: beforeTok,
            afterTokens: afterTok,
            workingSet: chosenWs,
            diff: diffObj,
            snapshotPath: (snapRec && snapRec.backup) || null,
            preFoldSeq,
            rollbackKind,
            durationMs: Date.now() - t0,
            snrBefore,
            snrAfter,
            pressureRatioBefore,
            llmInputTokens: (llmMeta && llmMeta.usage && llmMeta.usage.inputTokens) || 0,
            llmOutputTokens: (llmMeta && llmMeta.usage && llmMeta.usage.outputTokens) || 0,
            llmCachedTokens: (llmMeta && llmMeta.usage && llmMeta.usage.cachedInputTokens) || 0,
            usageSource: (llmMeta && llmMeta.usage && llmMeta.usage.source) || null,
            memoriesSnapshotJson: preMemoriesSnapshot,
          });
        } catch { /* 留痕失败不阻断 */ }
      }

      audit({
        action: "distill-checkpoint", session: sid, sessionPath,
        compactionId, officialCompactionId: null,
        triggerSource: snap.triggerSource, triggerBasis,
        pressure: snap.pressure,
        snr: snap.snr || null,
        coldStart: snap.coldStart ?? null,
        effectiveKeepTurns: keepTurns,
        mode: shadow.anchored ? "anchor" : "span",
        distillMode,
        llmDistill: llmMeta,
        shadowedCount: shadow.shadowedSeqs.length,
        preservedCount: shadow.preservedCount || 0,
        preservedSeqs: shadow.preservedSeqs || [],
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        snapshotPath: (snapRec && snapRec.backup) || null,
        preFoldSeq,
        rollbackKind,
      });
      log(snap.triggerSource + " 换页 applied: " + compactionId);
      return {
        applied: true,
        compactionId,
        distillMode,
        preDistillHit,
        subTurn: !!shadow.subTurn,
        shadowedCount: shadow.shadowedSeqs.length,
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        diff: diffObj,
      };
    } finally {
      activeSessions.delete(sid);
    }
  }

  function trackInflight(promise) {
    inflight.add(promise);
    promise.finally(() => inflight.delete(promise));
    return promise;
  }

  /** G2 执行臂入口（gate 有据 suboptimal → 换页重排；deadline=2s 硬预算）。
   *  Phase 1 防失忆：若为 constitution/mustKeep 丢失且表面已有 Checkpoint，走 <15ms 零 LLM 原地重渲染（forceApplyMemories）；
   *  否则不盲折未蒸馏新对话，由 refreshPipeline 延后异步走完整 LLM 蒸馏。 */
  function triggerRefresh(session, opts) {
    const triggerSource = (opts && opts.triggerSource) || "gate";
    const triggerBasis = (opts && opts.triggerBasis) || "suboptimal";
    const crit = (opts && opts.criteria) || null;
    const isGuardRepair = !!(crit && (crit.constitution === false || crit.mustKeep === false)
      && crit.redundancy !== false && crit.focus !== false);
    const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
    const snap = { triggerSource, triggerBasis, pressure: snap0.pressure };
    return trackInflight(refreshPipeline(
      session, snap, triggerBasis,
      (opts && opts.deadline) || null,
      (opts && opts.abortSignal) || null,
      isGuardRepair ? { forceApplyMemories: true } : {},
    ));
  }

  /** 面板人工触发入口：mode="distill"（立即 LLM 蒸馏换页）| mode="apply-memories"（立刻将已编辑记忆应用到当前会话）。 */
  function manualRefresh(session, opts = {}) {
    const mode = opts && opts.mode === "apply-memories" ? "apply-memories" : "distill";
    const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
    const snap = { triggerSource: "panel", triggerBasis: mode, pressure: snap0.pressure };
    return trackInflight(refreshPipeline(session, snap, mode, null, null, {
      forceApplyMemories: mode === "apply-memories",
      bypassMinInterval: true,
    }));
  }

  /** 按 checkpointId 回滚至该次换页前状态：
   *  - 优先兼容已有整文件写前快照（snapshotPath 存在时）；
   *  - 默认零拷贝模式（无整文件快照）：在纯 Node 24 中对多帧 Zstd 日志执行精准帧截断并备份极小 `.tail.zstd` 差分尾段，
   *    随后原子还原 SQLite 换页前记忆态（保留换页后人工锁定项）。
   *  Phase 1 活会话护栏：若目标会话正处于内存打开态（opts.isLiveSession=true）且未传 opts.force=true，
   *  拒绝裸覆写磁盘文件以免与内存态互相覆盖损坏日志。 */
  function rollbackCheckpoint(checkpointId, opts = {}) {
    const st = getV2Store();
    const cp = st.getCheckpoint(checkpointId);
    if (!cp) return { ok: false, error: "未找到换页记录: " + checkpointId };
    if (opts && opts.memoriesOnly) {
      const memoryRollback = typeof st.restoreSessionMemoriesSnapshot === "function"
        ? st.restoreSessionMemoriesSnapshot(cp.id)
        : { restored: false, reason: "unsupported" };
      if (!memoryRollback.restored) {
        return { ok: false, error: "该次换页无可用的记忆态快照: " + (memoryRollback.reason || "unknown"), memoryRollback };
      }
      st.markCheckpointStatus(cp.id, "rolled_back");
      audit({ action: "distill-rollback-memories", session: cp.sessionId, checkpointId: cp.id, memoryRollback });
      return { ok: true, method: "memories-only", checkpointId: cp.id, sessionId: cp.sessionId, restoredFrom: null, memoryRollback };
    }
    if (opts && opts.isLiveSession && !opts.force) {
      return { ok: false, code: "session-live", error: "该会话正在内存中打开，请先关闭或切换离开该会话后再回滚（避免内存态覆写磁盘快照）" };
    }
    const targetPath = sessionFileFn(cp.sessionId);
    // 路径 1：历史/显式整文件快照恢复（向后兼容）
    if (cp.snapshotPath && fs.existsSync(cp.snapshotPath)) {
      const snapRoot = path.resolve(resolveDataRoot(bridgeDir), "cl_snapshots");
      const resolvedSnap = path.resolve(cp.snapshotPath);
      if (!resolvedSnap.startsWith(snapRoot + path.sep)) {
        return { ok: false, error: "快照路径越界，拒绝回滚" };
      }
      if (!targetPath || !fs.existsSync(targetPath)) {
        return { ok: false, error: "找不到对应会话文件: " + cp.sessionId };
      }
      // 回滚前留一份当前文件安全副本，保证回滚本身也可逆
      const preBak = snapshotSession(bridgeDir, cp.sessionId + "-pre-rollback", targetPath);
      fs.copyFileSync(resolvedSnap, targetPath);
      // Phase 3D：同步原子还原 SQLite 换页前记忆态（保留换页后人工锁定项）
      const memoryRollback = typeof st.restoreSessionMemoriesSnapshot === "function"
        ? st.restoreSessionMemoriesSnapshot(cp.id)
        : { restored: false, reason: "unsupported" };
      st.markCheckpointStatus(cp.id, "rolled_back");
      audit({
        action: "distill-rollback",
        method: "snapshot-restore",
        session: cp.sessionId,
        checkpointId: cp.id,
        restoredFrom: resolvedSnap,
        preRollbackBackup: preBak && preBak.backup || null,
        memoryRollback,
      });
      return { ok: true, method: "snapshot-restore", checkpointId: cp.id, sessionId: cp.sessionId, restoredFrom: resolvedSnap, memoryRollback };
    }

    // 路径 2：默认跨平台零拷贝 Zstd 帧级回滚（仅保存极小 .tail.zstd 差分备份）
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, error: "该次换页无写前快照文件，且找不到对应会话文件: " + cp.sessionId };
    }
    if (!isZstdFile(targetPath)) {
      return { ok: false, error: "该次换页无可用的写前快照文件，且会话文件非标准 Zstd 容器" };
    }
    const tailBackupDir = path.join(resolveDataRoot(bridgeDir), "cl_snapshots", "tails");
    const zRes = rollbackZstdSessionToCompaction({
      filePath: targetPath,
      compactionId: cp.id,
      tailBackupDir,
      sessionId: cp.sessionId,
    });
    if (!zRes || !zRes.ok) {
      return {
        ok: false,
        code: (zRes && zRes.code) || "zstd-rollback-failed",
        error: (zRes && zRes.error) || "Zstd 帧级回滚失败",
      };
    }
    const memoryRollback = typeof st.restoreSessionMemoriesSnapshot === "function"
      ? st.restoreSessionMemoriesSnapshot(cp.id)
      : { restored: false, reason: "unsupported" };
    st.markCheckpointStatus(cp.id, "rolled_back");
    maybeAutoPrune(bridgeDir);
    audit({
      action: "distill-rollback",
      method: "zstd-frame-truncate",
      session: cp.sessionId,
      checkpointId: cp.id,
      truncateOffset: zRes.truncateOffset,
      removedTailBytes: zRes.removedTailBytes,
      removedFrames: zRes.removedFrames,
      splitMixedFrame: zRes.splitMixedFrame,
      tailBackupPath: zRes.tailBackupPath,
      memoryRollback,
    });
    return {
      ok: true,
      method: "zstd-frame-truncate",
      checkpointId: cp.id,
      sessionId: cp.sessionId,
      restoredFrom: null,
      tailBackupPath: zRes.tailBackupPath,
      truncateOffset: zRes.truncateOffset,
      removedTailBytes: zRes.removedTailBytes,
      removedFrames: zRes.removedFrames,
      splitMixedFrame: zRes.splitMixedFrame,
      memoryRollback,
    };
  }

  /** 将异步任务真正推迟到 defer(...)（默认 setTimeout(0)）之后再启动，同时纳入 inflight 供 drain() 等待。 */
  function scheduleDeferred(taskFn) {
    let done;
    const p = new Promise((resolve) => { done = resolve; });
    inflight.add(p);
    p.finally(() => inflight.delete(p));
    defer(() => {
      Promise.resolve()
        .then(taskFn)
        .catch(() => {})
        .finally(() => done());
    });
    return p;
  }

  /** Iter 6：助手答复完成（无未决 tool-call）后，利用用户阅读空窗在后台只读预蒸馏下一轮的可折叠区间，
   *  不改动 session.surface（零 KV Cache 扰动、零并发冲突），待下轮真人输入到达时实现 <15ms 零等待换页。 */
  async function maybePreDistill(session) {
    try {
      if (!session || !isV2Mode()) return { started: false, reason: "not-v2" };
      const sid = sessionIdOf(session);
      if (!sid) return { started: false, reason: "no-sid" };
      if (gateStateFn(bridgeDir) !== "on") return { started: false, reason: "gate-off" };
      if (isDistillSwitchExplicitlyOff(bridgeDir)) return { started: false, reason: "distill-switch-off" };
      if (activeSessions.has(sid) || isInComp(sid)) return { started: false, reason: "busy" };
      const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      if (!trigCfg.enabled || trigCfg.mode !== "snr" || !trigCfg.preDistillEnabled) {
        return { started: false, reason: "predistill-disabled" };
      }
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { started: false, reason: "whitelist-miss" };
      }
      let nodes = [];
      try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
      // 关键几何对齐：当前轮刚结束时的 keepRecentTurns-1 恰好等于下轮真人输入到达后的 keepRecentTurns！
      const lookaheadKeep = Math.max(1, (trigCfg.keepRecentTurns || 2) - 1);
      const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
      let hasPriorCheckpoint = false;
      try { hasPriorCheckpoint = !!getV2Store().getLatestCheckpoint(sid, "applied"); } catch { /* ignore */ }
      const ev = evaluateSnrTrigger({
        nodes,
        eventAt,
        hasPriorCheckpoint,
        lastCheckpointAt: 0,
        pressureTokens: snap0.pressure && snap0.pressure.pressureTokens,
        contextWindow: snap0.pressure && snap0.pressure.contextWindow,
        config: { ...trigCfg, keepRecentTurns: lookaheadKeep, minIntervalSec: 0 },
      });
      let shadow = (ev.shouldTrigger && ev.shadow && !ev.shadow.skipped) ? ev.shadow : null;
      // Iter 8 冷启第 1 轮早轮风暴预热：当仅完成第 1 轮（realTurns === 1）且工具噪声已越过早轮风暴阈值，
      // 下一轮真人消息到来时 keep=1 折叠的正是当前第 1 轮全部平衡节点，可提前在阅读空窗预蒸馏！
      if (!shadow && ev.realTurns === 1 && nodes.length >= 2) {
        const isConv = (t) => t === "user/message" || t === "assistant/message" || t === "tool/result";
        let sIdx = -1;
        let bal = 0;
        let lastBalancedIdx = -1;
        for (let i = 0; i < nodes.length; i++) {
          const e = eventAt(nodes[i]);
          if (sIdx < 0 && e && isConv(e.type)) sIdx = i;
          bal += eventDelta(e);
          if (sIdx >= 0 && bal === 0) lastBalancedIdx = i;
        }
        if (sIdx >= 0 && lastBalancedIdx >= sIdx) {
          const seqs = nodes.slice(sIdx, lastBalancedIdx + 1);
          const m1 = measureSpanSnr(seqs, eventAt);
          if (m1.noiseTokens >= trigCfg.earlyTurnStormNoiseTokens) {
            shadow = {
              startSeq: seqs[0],
              endSeq: seqs[seqs.length - 1],
              shadowedSeqs: seqs,
              startIdx: sIdx,
              endIdx: lastBalancedIdx,
              preservedCount: 0,
              preservedSeqs: [],
            };
          }
        }
      }
      if (!shadow) {
        writeStatus(bridgeDir, {
          lastPreDistill: {
            at: new Date().toISOString(),
            session: sid,
            status: "skip",
            reason: ev.reason || "not-needed",
          },
        });
        return { started: false, reason: ev.reason || "not-needed" };
      }
      const v2Store = getV2Store();
      const preCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const preMemVersion = typeof v2Store.getMemoryVersion === "function"
        ? v2Store.getMemoryVersion(sid, { projectKey: preCwd })
        : null;
      const curCached = preDistillCache.get(sid);
      if (curCached && spanMatchesPre(curCached, shadow, preMemVersion) && (Date.now() - curCached.createdAt) < PRE_DISTILL_TTL_MS) {
        return { started: false, reason: "already-cached" };
      }
      const curInflight = preDistillInflight.get(sid);
      if (curInflight && spanMatchesPre(curInflight, shadow, preMemVersion)) {
        return { started: false, reason: "already-inflight" };
      }
      const prevMems = v2Store.listMemories({ sessionId: sid, projectKey: preCwd, status: "active", includeShared: true, limit: 200 });
      const lockedMems = prevMems.filter((m) => m.userLocked);
      const unlockedMems = prevMems.filter((m) => !m.userLocked);
      const runLlmDistill = llmDistillFn || distillWithLlm;
      const promise = (async () => {
        try {
          const preParentSid = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
          let settledTasksText = "";
          try {
            settledTasksText = readRecentSettledTasks({ sessionId: sid, parentSessionId: preParentSid }).text || "";
          } catch { /* fail-soft */ }
          const preDeriveMsg = (session && typeof session.deriveEventMessage === "function")
            ? (e) => session.deriveEventMessage(e) : null;
          const preExecState = !isExecutionPlanProtectEnabled(bridgeDir, config)
            ? null
            : reduceExecutionState(nodes, eventAt, { shadowedSeqs: shadow.shadowedSeqs, deriveMessage: preDeriveMsg, toolClassOverrides: readToolClassOverrides(bridgeDir) });
          const preCheckpointExecState = (preExecState && preExecState.shouldRender && !preExecState.inTail) ? preExecState : null;
          const dr = await runLlmDistill({
            llm, session, shadow, eventAt, ck: null, bridgeDir, config, deadline: null,
            existingMemories: unlockedMems, lockedMemories: lockedMems, settledTasksText,
            executionState: preCheckpointExecState,
          });
          if (dr && dr.used && (dr.parsed || dr.workingSet)) {
            boundMap(preDistillCache, sid, {
              startSeq: shadow.startSeq,
              endSeq: shadow.endSeq,
              seqCount: shadow.shadowedSeqs.length,
              memVersion: preMemVersion,
              dr,
              createdAt: Date.now(),
            }, 128);
            writeStatus(bridgeDir, {
              lastPreDistill: {
                at: new Date().toISOString(),
                session: sid,
                status: "ready",
                ms: dr.ms || 0,
                span: [shadow.startSeq, shadow.endSeq],
              },
            });
            log(`pre-distill ready: sid=${sid.slice(0, 12)} span=[${shadow.startSeq}..${shadow.endSeq}] (${dr.ms || 0}ms)`);
            return { ok: true, cached: true };
          }
          writeStatus(bridgeDir, {
            lastPreDistill: {
              at: new Date().toISOString(),
              session: sid,
              status: "skip",
              reason: (dr && dr.reason) || "llm-unused",
            },
          });
          return { ok: false, reason: (dr && dr.reason) || "llm-unused" };
        } catch (e) {
          return { ok: false, reason: "exception", error: String((e && e.message) || e).slice(0, 120) };
        } finally {
          const cur = preDistillInflight.get(sid);
          if (cur && cur.promise === promise) preDistillInflight.delete(sid);
        }
      })();
      preDistillInflight.set(sid, {
        startSeq: shadow.startSeq,
        endSeq: shadow.endSeq,
        seqCount: shadow.shadowedSeqs.length,
        memVersion: preMemVersion,
        promise,
      });
      inflight.add(promise);
      promise.finally(() => inflight.delete(promise));
      return { started: true, startSeq: shadow.startSeq, endSeq: shadow.endSeq, promise };
    } catch {
      return { started: false, reason: "error" };
    }
  }

  /** v0.5 Iter 1：超长单轮 sub-turn 后台精确前缀预蒸馏（不加 activeSessions 锁、零阻塞工具执行与 pruner）。 */
  function maybeSubTurnPreDistill(session, opts = {}) {
    try {
      if (!session || !isV2Mode()) return { started: false, reason: "not-v2" };
      if (isInternalSystemSession(session)) return { started: false, reason: "internal-system-session" };
      const sid = sessionIdOf(session);
      if (!sid) return { started: false, reason: "no-sid" };
      if (gateStateFn(bridgeDir) !== "on") return { started: false, reason: "gate-off" };
      if (isDistillSwitchExplicitlyOff(bridgeDir)) return { started: false, reason: "distill-switch-off" };
      if (activeSessions.has(sid) || isInComp(sid)) return { started: false, reason: "busy" };
      const trigCfg = opts.trigCfg || readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      if (!trigCfg.enabled || !trigCfg.subTurnEnabled || !trigCfg.preDistillEnabled) {
        return { started: false, reason: "predistill-disabled" };
      }
      const step = Number(opts && opts.step);
      const earlyStep = Math.max(3, Math.min(trigCfg.subTurnMinStep, Number(trigCfg.subTurnEarlyStep) || 6));
      if (!Number.isFinite(step) || step < earlyStep) return { started: false, reason: "below-min-step" };
      const lastSubAt = lastSubTurnAtBySid.get(sid) || 0;
      if (trigCfg.subTurnCooldownSec > 0 && lastSubAt > 0 && ((Date.now() - lastSubAt) / 1000) < trigCfg.subTurnCooldownSec) {
        return { started: false, reason: "subturn-cooldown" };
      }
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { started: false, reason: "whitelist-miss" };
      }
      let nodes = opts.nodes;
      if (!Array.isArray(nodes)) {
        try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }
      }
      const eventAt = opts.eventAt || ((seq) => { try { return session.eventAt(seq); } catch { return undefined; } });
      const snap0 = opts.snap0 || collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
      const retainSteps = Math.max(4, Math.min(6, Number(trigCfg.subTurnRetainSteps) || 6));
      const preShadow = selectSubTurnShadowSpan(nodes, eventAt, {
        retainTailSteps: retainSteps,
        minFoldSteps: 4,
        protectUserTurnImages: trigCfg.protectUserTurnImages !== false,
      });
      if (!preShadow || !Array.isArray(preShadow.shadowedSeqs) || preShadow.shadowedSeqs.length < 2) {
        return { started: false, reason: "no-subturn-span" };
      }
      const preMetrics = measureSpanSnr(preShadow.shadowedSeqs, eventAt);
      const elasticScale = computeWindowElasticScale(snap0.pressure && snap0.pressure.contextWindow, trigCfg);
      const preNoiseMin = Math.round(trigCfg.subTurnNoiseTokens * elasticScale * 0.68);
      const preVolMin = Math.round(trigCfg.subTurnHardFoldTokens * elasticScale * 0.72);
      const noiseWarm = preMetrics.snr < Math.max(trigCfg.snrThreshold, 0.45) && preMetrics.noiseTokens >= preNoiseMin;
      const volWarm = preMetrics.newFoldTokens >= preVolMin;
      if (!noiseWarm && !volWarm) {
        return { started: false, reason: "below-preheat-threshold", noiseTokens: preMetrics.noiseTokens, preNoiseMin };
      }

      const v2Store = getV2Store();
      const preCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const preMemVersion = typeof v2Store.getMemoryVersion === "function"
        ? v2Store.getMemoryVersion(sid, { projectKey: preCwd })
        : null;
      const curCached = subTurnPreCache.get(sid);
      if (curCached && curCached.startSeq === preShadow.startSeq
          && (preMemVersion == null || curCached.memVersion == null || curCached.memVersion === preMemVersion)
          && (Date.now() - curCached.createdAt) < SUBTURN_PRE_TTL_MS) {
        return { started: false, reason: "already-cached" };
      }
      const curInflight = subTurnPreInflight.get(sid);
      if (curInflight && curInflight.startSeq === preShadow.startSeq
          && (preMemVersion == null || curInflight.memVersion == null || curInflight.memVersion === preMemVersion)) {
        return { started: false, reason: "already-inflight" };
      }

      const prevMems = v2Store.listMemories({ sessionId: sid, projectKey: preCwd, status: "active", includeShared: true, limit: 200 });
      const lockedMems = prevMems.filter((m) => m.userLocked);
      const unlockedMems = prevMems.filter((m) => !m.userLocked);
      const runLlmDistill = llmDistillFn || distillWithLlm;
      const promise = (async () => {
        try {
          const preParentSid = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
          let settledTasksText = "";
          try {
            settledTasksText = readRecentSettledTasks({ sessionId: sid, parentSessionId: preParentSid }).text || "";
          } catch { /* fail-soft */ }
          const preDeriveMsg = (session && typeof session.deriveEventMessage === "function")
            ? (e) => session.deriveEventMessage(e) : null;
          const preExecState = !isExecutionPlanProtectEnabled(bridgeDir, config)
            ? null
            : reduceExecutionState(nodes, eventAt, { shadowedSeqs: preShadow.shadowedSeqs, deriveMessage: preDeriveMsg, toolClassOverrides: readToolClassOverrides(bridgeDir) });
          const preCheckpointExecState = (preExecState && preExecState.shouldRender && !preExecState.inTail) ? preExecState : null;
          const dr = await runLlmDistill({
            llm, session, shadow: preShadow, eventAt, ck: null, bridgeDir, config, deadline: null,
            existingMemories: unlockedMems, lockedMemories: lockedMems, settledTasksText,
            executionState: preCheckpointExecState,
            timeoutMsOverride: 35000,
          });
          if (dr && dr.used && (dr.parsed || dr.workingSet)) {
            boundMap(subTurnPreCache, sid, {
              startSeq: preShadow.startSeq,
              endSeq: preShadow.endSeq,
              seqCount: preShadow.shadowedSeqs.length,
              noiseTokens: preMetrics.noiseTokens,
              memVersion: preMemVersion,
              dr,
              createdAt: Date.now(),
            }, 128);
            writeStatus(bridgeDir, {
              lastPreDistill: {
                at: new Date().toISOString(),
                session: sid,
                kind: "sub-turn",
                status: "ready",
                ms: dr.ms || 0,
                span: [preShadow.startSeq, preShadow.endSeq],
              },
            });
            log(`sub-turn pre-distill ready: sid=${sid.slice(0, 12)} span=[${preShadow.startSeq}..${preShadow.endSeq}] (${dr.ms || 0}ms)`);
            return { ok: true, cached: true };
          }
          return { ok: false, reason: (dr && dr.reason) || "llm-unused" };
        } catch (e) {
          return { ok: false, reason: "exception", error: String((e && e.message) || e).slice(0, 120) };
        } finally {
          const cur = subTurnPreInflight.get(sid);
          if (cur && cur.promise === promise) subTurnPreInflight.delete(sid);
        }
      })();
      subTurnPreInflight.set(sid, {
        startSeq: preShadow.startSeq,
        endSeq: preShadow.endSeq,
        seqCount: preShadow.shadowedSeqs.length,
        noiseTokens: preMetrics.noiseTokens,
        memVersion: preMemVersion,
        promise,
      });
      inflight.add(promise);
      promise.finally(() => inflight.delete(promise));
      return { started: true, startSeq: preShadow.startSeq, endSeq: preShadow.endSeq, noiseTokens: preMetrics.noiseTokens, promise };
    } catch {
      return { started: false, reason: "error" };
    }
  }

  /** Iter 6 + v0.5 Iter 1：超长单轮分段换页入口（挂在 agent/pre-step，在进入工具循环高步数且噪声越线时触发；未越线但进入预热区时静默触发后台预蒸馏）。
   *  同步置位 activeSessions 锁（在首个 await 前），保证同步内的 pruner.js 自动避让零碰撞。 */
  function maybeSubTurnRefresh(session, opts = {}) {
    try {
      if (!session || !isV2Mode()) return { triggered: false, reason: "not-v2" };
      if (isInternalSystemSession(session)) return { triggered: false, reason: "internal-system-session" };
      const sid = sessionIdOf(session);
      if (!sid) return { triggered: false, reason: "no-sid" };
      if (gateStateFn(bridgeDir) !== "on") return { triggered: false, reason: "gate-off" };
      if (isDistillSwitchExplicitlyOff(bridgeDir)) return { triggered: false, reason: "distill-switch-off" };
      if (activeSessions.has(sid) || isInComp(sid)) return { triggered: false, reason: "busy" };
      const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      if (!trigCfg.enabled || !trigCfg.subTurnEnabled) return { triggered: false, reason: "subturn-disabled" };
      const step = Number(opts && opts.step);
      const earlyStep = Math.max(3, Math.min(trigCfg.subTurnMinStep, Number(trigCfg.subTurnEarlyStep) || 6));
      if (!Number.isFinite(step) || step < earlyStep) return { triggered: false, reason: "below-min-step" };
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { triggered: false, reason: "whitelist-miss" };
      }
      let nodes = [];
      try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
      const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
      const ev = evaluateSubTurnTrigger({
        nodes,
        eventAt,
        step,
        config: trigCfg,
        contextWindow: snap0.pressure && snap0.pressure.contextWindow,
        pressureTokens: snap0.pressure && snap0.pressure.pressureTokens,
        lastSubTurnAt: lastSubTurnAtBySid.get(sid) || 0,
      });
      if (!ev.shouldTrigger || !ev.shadow) {
        // v0.5 Iter 1：未达正式分段线时，顺手检查是否进入 70% 预热区，后台非阻塞启动 sub-turn 预蒸馏
        if (trigCfg.preDistillEnabled && (ev.reason === "subturn-healthy" || ev.reason === "below-min-step")) {
          maybeSubTurnPreDistill(session, { step, nodes, eventAt, trigCfg, snap0 });
        }
        return { triggered: false, reason: ev.reason || "subturn-healthy" };
      }
      const snap = {
        triggerSource: "sub-turn",
        triggerBasis: ev.triggerBasis,
        pressure: snap0.pressure,
        snr: ev.metrics,
        coldStart: false,
        effectiveKeepTurns: 0,
      };
      // 直接启动 refreshPipeline（首个 await 前会同步写入 activeSessions.add(sid)），
      // 使得紧随其后的 pruner.js 立刻感知到在途蒸馏并避让，彻底消除并发串扰。
      const p = refreshPipeline(session, snap, ev.triggerBasis, null, null, {
        subTurnShadow: ev.shadow,
        bypassMinInterval: true,
      }).then((r) => {
        writeStatus(bridgeDir, {
          lastSubTurn: {
            at: new Date().toISOString(),
            session: sid,
            step,
            triggerBasis: ev.triggerBasis,
            decision: r && r.applied ? "applied" : ("skip:" + (r && r.reason)),
          },
        });
        return r;
      }).catch(() => null);
      inflight.add(p);
      p.finally(() => inflight.delete(p));
      return { triggered: true, reason: ev.reason, triggerBasis: ev.triggerBasis, promise: p };
    } catch {
      return { triggered: false, reason: "error" };
    }
  }

  /** Iter 8（Day-0 既有会话 Shadow-First 只读建基）：
   *  首次遇到从未入库 SQLite 的既有长会话（含已被宿主官方 compaction-basic 压缩过的 B 类会话）时，
   *  轻扫其历史事件流（历次真人 user/message + 历次 compaction/summary + 当前表面关键对话），
   *  后台只读提炼结构化记忆写入 SQLite（origin='adopted'），绝不立刻强改 session.surface（保 KV Cache、零扰动）。 */
  async function adoptExistingSession(session, opts = {}) {
    const t0 = Date.now();
    try {
      if (!session || !isV2Mode()) return { adopted: false, reason: "not-v2" };
      const sid = sessionIdOf(session);
      if (!sid) return { adopted: false, reason: "no-sid" };
      if (!opts.force && adoptedSessions.has(sid)) return { adopted: false, reason: "already-adopted" };
      if (gateStateFn(bridgeDir) !== "on") return { adopted: false, reason: "gate-off" };
      if (!opts.force && isDistillSwitchExplicitlyOff(bridgeDir)) return { adopted: false, reason: "distill-switch-off" };
      if (activeSessions.has(sid) || isInComp(sid)) return { adopted: false, reason: "busy" };

      const v2Store = getV2Store();
      if (!opts.force) {
        const existingMems = v2Store.listMemories({ sessionId: sid, status: "active", includeShared: false, limit: 1 });
        const existingCk = v2Store.getLatestCheckpoint(sid, "applied", { includePrune: false });
        if (existingMems.length > 0 || existingCk) {
          adoptedSessions.add(sid);
          return { adopted: false, reason: "has-baseline" };
        }
      }

      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { adopted: false, reason: "whitelist-miss" };
      }

      adoptedSessions.add(sid);
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
      let nodes = [];
      try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }

      // 轻扫历史事件流（上限 100,000 seq，仅提取历次 compaction/summary 与被官方折走的早期真人提问，O(N) <10ms）
      const priorSummaries = [];
      const histUserSeqs = [];
      const surfaceSet = new Set(nodes);
      const maxSeq = Number.isInteger(session.seq) && session.seq > 0
        ? Math.min(session.seq, 100000)
        : (nodes.length ? Math.min(nodes[nodes.length - 1] + 1, 100000) : 0);

      for (let seq = 0; seq < maxSeq; seq++) {
        const ev = eventAt(seq);
        if (!ev || !ev.type) continue;
        if (ev.type === "compaction/summary") {
          const sb = ev.data && ev.data.summary;
          const txt = Array.isArray(sb)
            ? sb.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\n").trim()
            : String(sb || "").trim();
          if (txt.length >= 20) priorSummaries.push(txt.slice(0, 2000));
        } else if (ev.type === "user/message" && !surfaceSet.has(seq) && isRealUserTurnEvent(ev)) {
          histUserSeqs.push(seq);
        }
      }

      // 组合建基输入：保留早期被官方折走的真人提问（首 5 条 + 末 5 条）+ 当前 surface 全部非 system 对话节点
      const pickedHistUsers = histUserSeqs.length <= 10
        ? histUserSeqs
        : [...histUserSeqs.slice(0, 5), ...histUserSeqs.slice(-5)];
      const convSurface = nodes.filter((seq) => {
        const ev = eventAt(seq);
        return ev && (ev.type === "user/message" || ev.type === "assistant/message" || ev.type === "tool/result");
      });
      const combinedSeqs = [...new Set([...pickedHistUsers, ...convSurface])].sort((a, b) => a - b);
      if (!combinedSeqs.length && !priorSummaries.length) {
        return { adopted: false, reason: "empty-history" };
      }

      const syntheticShadow = {
        startSeq: combinedSeqs[0] ?? 0,
        endSeq: combinedSeqs[combinedSeqs.length - 1] ?? 0,
        shadowedSeqs: combinedSeqs,
        adoptReadOnly: true,
      };
      const runLlmDistill = llmDistillFn || distillWithLlm;
      const dr = await runLlmDistill({
        llm, session, shadow: syntheticShadow, eventAt, ck: null, bridgeDir, config, deadline: null,
        existingMemories: [], lockedMemories: [],
        priorSummaries: priorSummaries.slice(-3),
        timeoutMsOverride: 35000,
      });

      if (!dr || !dr.used || !dr.parsed) {
        adoptedSessions.delete(sid); // 允许后续重试
        writeStatus(bridgeDir, {
          lastAdoption: {
            at: new Date().toISOString(),
            session: sid,
            status: "skip",
            reason: (dr && dr.reason) || "llm-unused",
          },
        });
        return { adopted: false, reason: (dr && dr.reason) || "llm-unused" };
      }

      const adoptId = "adopt-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
      const adoptCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const applied = v2Store.applyDistilledSlots(sid, dr.parsed, {
        checkpointId: adoptId,
        projectKey: adoptCwd,
        sourceSeqs: (dr.sourceSeqs && dr.sourceSeqs.length) ? dr.sourceSeqs : combinedSeqs.slice(-12),
        origin: "adopted",
      });
      v2Store.recordCheckpoint({
        id: adoptId,
        sessionId: sid,
        triggerSource: "day0-adopt",
        triggerBasis: `adopt:histUsers=${histUserSeqs.length},priorSummaries=${priorSummaries.length},surf=${convSurface.length}`,
        distillMode: "adopt-readonly",
        provider: dr.provider || null,
        model: dr.model || null,
        reasoningEffort: dr.reasoningEffort ?? null,
        llmInputTokens: (dr.usage && dr.usage.inputTokens) || 0,
        llmOutputTokens: (dr.usage && dr.usage.outputTokens) || 0,
        llmCachedTokens: (dr.usage && dr.usage.cachedInputTokens) || 0,
        usageSource: (dr.usage && dr.usage.source) || null,
        status: "adopted",
        shadowStartSeq: syntheticShadow.startSeq,
        shadowEndSeq: syntheticShadow.endSeq,
        shadowedCount: combinedSeqs.length,
        beforeTokens: 0,
        afterTokens: 0,
        workingSet: dr.workingSet || "",
        diff: applied.diff,
        durationMs: Date.now() - t0,
      });
      writeStatus(bridgeDir, {
        lastAdoption: {
          at: new Date().toISOString(),
          session: sid,
          status: "adopted",
          memoriesAdded: (applied.diff && applied.diff.added && applied.diff.added.length) || 0,
          priorSummaries: priorSummaries.length,
          histUsers: histUserSeqs.length,
          ms: Date.now() - t0,
        },
      });
      log(`day0-adopt ready (readonly): sid=${sid.slice(0, 12)} memories=${(applied.diff && applied.diff.added && applied.diff.added.length) || 0} (${Date.now() - t0}ms)`);
      return {
        adopted: true,
        adoptId,
        memoriesCount: (applied.memories && applied.memories.length) || 0,
        diff: applied.diff,
        priorSummariesCount: priorSummaries.length,
        histUsersCount: histUserSeqs.length,
      };
    } catch (e) {
      return { adopted: false, reason: "error", error: String((e && e.message) || e).slice(0, 120) };
    }
  }

  /** session/event 观察入口（生产注册于 index.js，须传 {global:true} 绕过 Scoped 作用域过滤）。
   * 候选（官方 compact-checkpoint）无论开关都写 distill_status.json 自证计数；开关开才走改写。 */
  function onSessionEvent(session, event) {
    try {
      if (!event || !event.type) return;
      if (isInternalSystemSession(session)) return;
      const sid = sessionIdOf(session) || "unknown";
      // ---- compaction 事务跟踪（节奏防撞车，带 TTL 防官方异常永久死锁） ----
      if (event.type === "compaction/start") { boundMap(inComp, sid, Date.now(), 256); return; }
      if (event.type === "compaction/end") { inComp.delete(sid); return; }
      // ---- Iter 6 后台预蒸馏触发点：助手刚完成一轮最终回复（无未决 tool-call）进入用户阅读空窗 ----
      if (event.type === "assistant/message") {
        if (eventDelta(event) === 0 && isV2Mode()) {
          scheduleDeferred(() => maybePreDistill(session));
        }
        return;
      }
      // ---- turn/end 仅自证计数（真实环境未观测送达订阅面；触发不依赖它） ----
      if (event.type === "turn/end") {
        cadenceSelf.turnEndSeen += 1;
        writeStatus(bridgeDir, { cadence: cadenceState() });
        return;
      }
      if (event.type !== "user/message") return;
      if (!isCheckpointEvent(event)) {
        // 排除宿主注入的 user/message（skill-catalog / runtime-context / dsh-mnemon 等），
        // 避免每次系统注入都同步读写状态文件并误推触发评估。
        if (!isRealUserTurnEvent(event)) return;
        cadenceSelf.userTurnSeen += 1;
        const v2 = isV2Mode();
        const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: v2 ? "snr" : "turns" });
        if (!trigCfg.enabled || isDistillSwitchExplicitlyOff(bridgeDir)) {
          const c = (turnCounts.get(sid) || 0) + 1;
          boundMap(turnCounts, sid, c, 512);
          writeStatus(bridgeDir, { cadence: cadenceState(), triggerMode: trigCfg.mode });
          return;
        }
        // ---- 分支 A（默认生产路径）：信噪比（SNR）+ 噪声底线 + 冷启引导 + 容量兜底 ----
        if (trigCfg.mode === "snr") {
          let nodes = [];
          try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }
          const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
          const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
          let hasPriorCheckpoint = false;
          let lastCkAt = lastSnapshotTs(bridgeDir, sid);
          if (v2) {
            try {
              const prevCk = getV2Store().getLatestCheckpoint(sid, "applied");
              if (prevCk) {
                hasPriorCheckpoint = true;
                if (prevCk.createdAt > lastCkAt) lastCkAt = prevCk.createdAt;
              }
            } catch { /* 查库异常按冷启处理 */ }
          } else {
            hasPriorCheckpoint = lastCkAt > 0;
          }
          // 兼容 RESIDO_SNAP_MIN_INTERVAL_SEC / CL_SNAP_MIN_INTERVAL_SEC 环境变量（如测试中置 0）
          const envMinRaw = process.env && (process.env[SNAP_MIN_INTERVAL_ENV] ?? process.env[LEGACY_SNAP_MIN_INTERVAL_ENV]);
          const effectiveMinInterval = (envMinRaw !== undefined && envMinRaw !== "")
            ? snapMinIntervalSec() : trigCfg.minIntervalSec;
          const ev = evaluateSnrTrigger({
            nodes,
            eventAt,
            hasPriorCheckpoint,
            lastCheckpointAt: lastCkAt,
            pressureTokens: snap0.pressure && snap0.pressure.pressureTokens,
            contextWindow: snap0.pressure && snap0.pressure.contextWindow,
            config: { ...trigCfg, minIntervalSec: effectiveMinInterval },
          });
          writeStatus(bridgeDir, {
            triggerMode: "snr",
            lastSnrEval: {
              at: new Date().toISOString(),
              session: sid,
              coldStart: ev.coldStart,
              realTurns: ev.realTurns,
              effectiveKeepTurns: ev.effectiveKeepTurns,
              shouldTrigger: ev.shouldTrigger,
              triggerSource: ev.triggerSource,
              reason: ev.reason,
              snr: ev.metrics && ev.metrics.snr,
              noiseTokens: ev.metrics && ev.metrics.noiseTokens,
              mediaNoiseTokens: ev.metrics && ev.metrics.mediaNoiseTokens,
              activeImageCount: ev.metrics && ev.metrics.activeImageCount,
              signalTokens: ev.metrics && ev.metrics.signalTokens,
              totalFoldTokens: ev.metrics && ev.metrics.totalFoldTokens,
            },
            cadence: cadenceState(),
          });
          if (!ev.shouldTrigger) {
            // Iter 8 Day-0 Shadow-First 只读建基：
            // 当既有会话（已被官方压缩过的 B 类，或已有 >=3 轮历史但尚无 SQLite 记忆的 A/C 类）未触发换页时，
            // 后台只读提取既有目标/约束/决策落库（零 surface 改动、零 KV Cache 扰动）。
            if (v2 && ev.coldStart && !adoptedSessions.has(sid)
                && (ev.hasOfficialCheckpointOnly || ev.realTurns >= 3)) {
              scheduleDeferred(() => adoptExistingSession(session));
            }
            return;
          }
          const snap = {
            triggerSource: ev.triggerSource,
            triggerBasis: ev.triggerBasis,
            pressure: snap0.pressure,
            snr: ev.metrics,
            coldStart: ev.coldStart,
            effectiveKeepTurns: ev.effectiveKeepTurns,
          };
          scheduleDeferred(() => refreshPipeline(session, snap, snap.triggerBasis, null, null, {
            keepRecentTurns: ev.effectiveKeepTurns,
            bypassMinInterval: ev.coldStart || effectiveMinInterval === 0,
          }).then((r) => {
            cadenceSelf.lastTriggerTs = new Date().toISOString();
            writeStatus(bridgeDir, {
              lastCadence: {
                at: cadenceSelf.lastTriggerTs,
                mode: "snr",
                triggerSource: ev.triggerSource,
                triggerBasis: ev.triggerBasis,
                decision: r.applied ? "applied" : "skip:" + r.reason,
              },
              cadence: cadenceState(),
            });
            return r;
          }));
          return;
        }
        // ---- 分支 B（旧兼容路径 mode="turns"）：按真实轮计数触发 ----
        const cad = readCadenceConfig(bridgeDir);
        const c = (turnCounts.get(sid) || 0) + 1;
        if (c < cad.turns) {
          turnCounts.set(sid, c);
          writeStatus(bridgeDir, { cadence: cadenceState(), triggerMode: "turns" });
          return;
        }
        turnCounts.set(sid, 0);                     // 先清零防同窗重入；若因瞬态阻断跳过则在回调里回退 1 轮重试
        writeStatus(bridgeDir, { cadence: cadenceState(), triggerMode: "turns" });
        const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
        const snap = { triggerSource: "cadence",
                       triggerBasis: "turns=" + cad.turns, pressure: snap0.pressure };
        scheduleDeferred(() => refreshPipeline(session, snap, snap.triggerBasis, null)
          .then((r) => {
            if (r && !r.applied && (r.reason === "compaction-in-progress"
                || r.reason === "min-interval" || r.reason === "refresh-in-progress"
                || r.reason === "surface-changed")) {
              // 瞬态阻断：保留到 turns-1，使下一轮真人消息可立即重试，而非再白等完整 N 轮
              if ((turnCounts.get(sid) || 0) === 0) {
                turnCounts.set(sid, Math.max(0, cad.turns - 1));
              }
            }
            cadenceSelf.lastTriggerTs = new Date().toISOString();
            writeStatus(bridgeDir, { lastCadence: {
              at: cadenceSelf.lastTriggerTs,
              decision: r.applied ? "applied" : "skip:" + r.reason,
              turns: cad.turns,
            }, cadence: cadenceState() });
            return r;
          }));
        return;
      }
      const src = (event.data && event.data.source) || {};
      if (src.compactionId && mine.has(src.compactionId)) return;   // 自产 checkpoint 防递归
      // ---- 自证：候选计数 + 触发源/压力快照（开关关也留痕，判定"订阅挂没挂上/闸门卡在哪"） ----
      counters.candidates += 1;
      counters.lastCandidateTs = new Date().toISOString();
      const snap = collectSnapshot(session, event, src, pressureFn);
      const sw = effectiveSwitch(bridgeDir, config);
      writeStatus(bridgeDir, {
        subscribed: "session/event(global)", candidates: counters.candidates,
        lastCandidateTs: counters.lastCandidateTs,
        switchOn: sw, switchSource: readSwitchSource(bridgeDir, config),
        triggerSource: snap.triggerSource, pressure: snap.pressure,
      });
      if (!sw) {
        counters.lastDecision = "switch-off";
        writeStatus(bridgeDir, { lastDecision: "switch-off" });
        return;                 // B 路开关关（缺省 OFF=纯官方）
      }
      const key = sessionIdOf(session) || "unknown";
      const now = Date.now();
      if (lastRun.has(key) && now - lastRun.get(key) < COOLDOWN_MS) return;
      lastRun.set(key, now);
      // 真正延后到 defer（默认 setTimeout(0)）执行：绝不夹在官方 compaction 4 事件事务中间
      scheduleDeferred(() => rewrite(session, event, snap).then((r) => {
        writeStatus(bridgeDir, { lastDecision: (r.applied ? "applied" : "skip:" + r.reason),
                                 lastDecisionTs: new Date().toISOString() });
        return r;
      }));
    } catch { /* fail-soft */ }
  }

  /** 等待全部在途改写落定（测试/收尾）。 */
  async function drain() {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
  }

  /** 查询指定会话是否正在执行异步蒸馏/换页（供 pruner.js 避让，杜绝自造 surface-changed）。 */
  function isSessionDistilling(sid) {
    return activeSessions.has(String(sid || ""));
  }

  /** 查询是否存在任意在途异步改写（供插件 dispose 判断同步还是延后关闭 SQLite）。 */
  function hasInflight() {
    return inflight.size > 0 || activeSessions.size > 0;
  }

  return {
    onSessionEvent, rewrite, drain, hasInflight, mine,
    isSessionDistilling, maybePreDistill, maybeSubTurnPreDistill, maybeSubTurnRefresh, adoptExistingSession,
    triggerRefresh, manualRefresh, rollbackCheckpoint,
  };
}

const COMPACTIONS_TAIL_BYTES = 512 * 1024;   // 有限尾读上限（512KB）：避免同步整读数 MB audit.jsonl 阻塞事件循环

/** 压缩时机时间线：从 audit.jsonl 尾部有限读取并解析 distill-checkpoint/distill-skip（dash blocks.compactions 同源口径）。 */
export function readCompactions(bridgeDir) {
  const out = [];
  try {
    const p = auditLogPath(bridgeDir);
    const st = fs.statSync(p);
    let raw = "";
    if (st.size <= COMPACTIONS_TAIL_BYTES) {
      raw = fs.readFileSync(p, "utf8");
    } else {
      const fd = fs.openSync(p, "r");
      try {
        const buf = Buffer.alloc(COMPACTIONS_TAIL_BYTES);
        const start = Math.max(0, st.size - COMPACTIONS_TAIL_BYTES);
        const n = fs.readSync(fd, buf, 0, COMPACTIONS_TAIL_BYTES, start);
        raw = buf.toString("utf8", 0, n);
        const nl = raw.indexOf("\n");
        if (nl >= 0) raw = raw.slice(nl + 1); // 丢弃可能被半截切开的首行
      } finally {
        fs.closeSync(fd);
      }
    }
    const lines = raw.split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.action !== "distill-checkpoint" && j.action !== "distill-skip") continue;
      const pressure = j.pressure || {};
      out.push({
        ts: j.ts || "",
        session: j.session || "",
        triggerSource: j.triggerSource || "unknown",
        triggerBasis: j.triggerBasis || null,
        mode: j.mode || (j.action === "distill-skip" ? "official" : "unknown"),
        beforeTokens: Number(j.beforeTokens) || 0,
        afterTokens: Number(j.afterTokens) || 0,
        officialCompactionId: j.officialCompactionId || "",
        clCompactionId: j.compactionId || "",
        pressure: {
          surfaceNodes: pressure.surfaceNodes ?? null,
          surfaceTurns: pressure.surfaceTurns ?? null,
          pressureTokens: pressure.pressureTokens ?? null,
          contextWindow: pressure.contextWindow ?? null,
          capacityBasis: pressure.capacityBasis || "unavailable",
        },
      });
    }
  } catch { /* 无审计=空 */ }
  return out;
}

export default createDistiller;
