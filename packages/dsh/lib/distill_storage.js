/** lib/distill_storage.js — Disk snapshot, rollback backup, storage config, and audit log helpers for DSH distiller. */
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { resolveDataRoot, auditLogPath } from "../core/paths.js";
import { readConfigSection, writeConfigSection, atomicWriteFileSync } from "@resido/core/config";
import { ZSTD_MAGIC } from "./zstd_rollback.js";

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

const STORAGE_LEGACY_SPECS = Object.freeze([{ file: "storage.json", kind: "json" }]);

/** 读取零拷贝回滚与存储维护策略：经 @resido/core/config 统一读取 settings.json[storage]（兼容 storage.json）。 */
export function readStorageConfig(bridgeDir) {
  const sec = readConfigSection(bridgeDir, "storage", STORAGE_LEGACY_SPECS);
  return sec.raw && typeof sec.raw === "object"
    ? normalizeStorageConfig(sec.raw)
    : { ...DEFAULT_STORAGE_CONFIG };
}

/** 写入零拷贝回滚与存储维护策略：统一写入 settings.json（v0.5.x 兼容镜像 storage.json）。 */
export function writeStorageConfig(bridgeDir, patch = {}) {
  const cur = readStorageConfig(bridgeDir);
  const next = normalizeStorageConfig({ ...cur, ...(patch && typeof patch === "object" ? patch : {}) });
  writeConfigSection(bridgeDir, "storage", next, { legacyFile: "storage.json" });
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
      try { fs.closeSync(fd); } catch (_err) { /* 关闭句柄善后 */ void _err; }
    }
  }
}

export function safeFileSize(filePath) {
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
    atomicWriteFileSync(p, tailText);
    return { ok: true, rotated: true, beforeBytes: st.size, afterBytes: Buffer.byteLength(tailText, "utf8") };
  } catch (e) {
    return { ok: false, rotated: false, error: String((e && e.message) || e) };
  }
}

/** WI-198 ①：写后自动剪枝节流窗（ms）。每轮蒸馏都落一份整会话副本，
 * 不自动剪枝则 4 天可长到 988 份 / 12G（实测）。 */
const AUTO_PRUNE_MIN_MS = Number(process.env.RESIDO_AUTO_PRUNE_MS || process.env.CL_AUTO_PRUNE_MS || 300000);

/** WI-207 E：同会话快照最小间隔（秒）。实测 13:23 出现 20 秒内 4 份 × 37MB（148MB 瞬时），
 * 换页入口没有闸，官方连续 compaction / 守门与节奏两条触发臂都会各落一份全量副本。
 * 0 = 关闭（逃生阀）。 */
export const SNAP_MIN_INTERVAL_ENV = "RESIDO_SNAP_MIN_INTERVAL_SEC";
export const LEGACY_SNAP_MIN_INTERVAL_ENV = "CL_SNAP_MIN_INTERVAL_SEC";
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
export function lastSnapshotTs(bridgeDir, sid) {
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
  } catch (_err) { /* 审计文件可选 */ void _err; }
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
      } catch (_err) { /* 并发移除忽略 */ void _err; }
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
        } catch (_err) { /* 快照删除失败跳过 */ void _err; }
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
          } catch (_err) { /* 孤儿指针清理失败跳过 */ void _err; }
        }
      } else if (name.startsWith("resident-merge-") && name.endsWith(".json")) {
        try {
          fs.unlinkSync(full);
          legacyDeleted += 1;
          freedBytes += st.size;
        } catch (_err) { /* 遗留文件清理失败跳过 */ void _err; }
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
      } catch (_err) { /* 元数据缺失回退文件名解析 */ void _err; }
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
      } catch (_err) { /* 尾备份删除失败跳过 */ void _err; }
      try {
        if (fs.existsSync(f.metaPath)) {
          const mst = fs.statSync(f.metaPath);
          fs.unlinkSync(f.metaPath);
          freedBytes += mst.size;
        }
      } catch (_err) { /* 尾备份元信息删除失败跳过 */ void _err; }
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
        } catch (_err) { /* 孤儿 meta 删除失败跳过 */ void _err; }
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
    try { last = Number(JSON.parse(fs.readFileSync(statePath, "utf8")).at || 0); } catch (_err) { /* 首次无节流状态 */ void _err; }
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

/** 异步版会话文件快照（绝不阻塞 DSH Node 主事件循环；APFS clonefile / FICLONE 优先，大文件禁止在非 COW 文件系统物理深拷贝）。 */
export async function snapshotSessionAsync(bridgeDir, sid, sessionPath, opts = {}) {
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
      if (process.platform === "darwin") {
        try {
          await new Promise((resolve, reject) => {
            execFile("/bin/cp", ["-c", sessionPath, bak], { timeout: 120000 }, (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
          cloned = true;
        } catch { cloned = false; }
      }
      if (!cloned) {
        try {
          await fs.promises.copyFile(sessionPath, bak, fs.constants.COPYFILE_FICLONE);
          cloned = true;
        } catch {
          if (forbidLargeDeepCopy && sz > maxDeepCopyBytes) {
            try { if (fs.existsSync(bak)) fs.unlinkSync(bak); } catch (_err) { /* 半成品备份清理善后 */ void _err; }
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
export async function prepareFoldRollbackBackup(bridgeDir, sid, sessionPath, log = () => {}) {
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
export function snapshotSession(bridgeDir, sid, sessionPath) {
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
      if (process.platform === "darwin") {
        try {
          execFileSync("/bin/cp", ["-c", sessionPath, bak], { stdio: "ignore", timeout: 120000 });
          cloned = true;
        } catch { cloned = false; }
      }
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
  } catch (_err) { /* 无审计文件返回空 */ void _err; }
  return out;
}
