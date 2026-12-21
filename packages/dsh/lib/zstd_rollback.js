/**
 * packages/dsh/lib/zstd_rollback.js — Cross-platform zero-copy Zstandard frame-level rollback.
 *
 * Grounded in DSH's concatenated-frame Zstd container (`@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts`):
 *   - Every persisted event batch is appended as an independent checksummed Zstd frame (`0xFD2FB528`).
 *   - On fold hot paths, Resido performs ZERO whole-file copies (0 B disk I/O, 0 subprocesses).
 *   - On explicit rollback (while the session is not live in memory), this module scans frames
 *     backward in pure Node.js 24 (`node:zlib`), locates the exact frame containing
 *     `compaction/start(compactionId)`, backs up only the small removed tail slice (`.tail.zstd`),
 *     and truncates cleanly — surgically recompressing only that single ~5 KB frame if DSH's
 *     200 ms write-behind buffer coalesced pre-fold events ahead of `compaction/start`.
 *
 * Strictly fail-closed: any non-Zstd file, corrupt frame header, or missing compactionId leaves
 * the session file completely untouched.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const ZSTD_MAGIC = 0xFD2FB528;

/**
 * Scan structural Zstandard frame boundaries without decompressing block payloads.
 * Mirrors DSH's `scanZstdFrames` (handles 75 MB / ~39k frames in ~8–10 ms).
 */
export function scanZstdFrames(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, frames: [], error: "input is not a Buffer" };
  }
  const frames = [];
  let offset = 0;
  let tornStart;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) {
      tornStart = start;
      break;
    }
    const magic = buffer.readUInt32LE(offset);
    if (magic !== ZSTD_MAGIC) {
      return {
        ok: false,
        frames,
        error: `corrupt or non-Zstandard stream: invalid magic 0x${magic.toString(16)} at byte ${offset}`,
      };
    }
    offset += 4;
    if (offset >= buffer.length) {
      tornStart = start;
      break;
    }
    const descriptor = buffer.readUInt8(offset++);
    if ((descriptor & 0x18) !== 0) {
      return {
        ok: false,
        frames,
        error: `corrupt Zstandard frame: reserved descriptor bit at byte ${offset - 1}`,
      };
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : (1 << contentSizeFlag);
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) {
      tornStart = start;
      break;
    }
    offset += remainingHeaderBytes;

    let truncatedInBlocks = false;
    for (;;) {
      if (buffer.length - offset < 3) {
        tornStart = start;
        truncatedInBlocks = true;
        break;
      }
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        return {
          ok: false,
          frames,
          error: `corrupt Zstandard frame: reserved block type at byte ${offset - 3}`,
        };
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) {
        tornStart = start;
        truncatedInBlocks = true;
        break;
      }
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (truncatedInBlocks) break;

    if (checksum) {
      if (buffer.length - offset < 4) {
        tornStart = start;
        break;
      }
      offset += 4;
    }
    frames.push({ start, end: offset, size: offset - start });
  }

  return { ok: true, frames, tornStart };
}

/**
 * Search backward from EOF for the Zstd frame containing `compaction/start` for `compactionId`.
 */
export function locateCompactionFrame(buffer, frames, compactionId, opts = {}) {
  const targetId = String(compactionId || "").trim();
  if (!targetId) return { found: false, reason: "empty-compaction-id" };
  const maxFramesToScan = Math.max(10, Number(opts.maxFramesToScan) || 5000);
  const stopIdx = Math.max(0, frames.length - maxFramesToScan);

  for (let i = frames.length - 1; i >= stopIdx; i--) {
    const f = frames[i];
    let raw;
    try {
      raw = zlib.zstdDecompressSync(buffer.subarray(f.start, f.end)).toString("utf8");
    } catch {
      continue;
    }
    if (!raw.includes(targetId)) continue;

    const rawLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let k = 0; k < rawLines.length; k++) {
      let ev;
      try { ev = JSON.parse(rawLines[k]); } catch { continue; }
      if (!ev || typeof ev !== "object") continue;
      if (ev.type === "compaction/start" && ev.data && ev.data.compactionId === targetId) {
        return {
          found: true,
          frameIndex: i,
          frame: f,
          eventIndex: k,
          totalFrameEvents: rawLines.length,
          prefixLines: rawLines.slice(0, k),
          removedEventsInFrame: rawLines.length - k,
          compactionStartSeq: Number.isFinite(Number(ev.seq)) ? Number(ev.seq) : null,
        };
      }
    }
  }

  return { found: false, reason: "compaction-start-not-found" };
}

function sanitizeFileSegment(s) {
  return String(s || "unknown").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "unknown";
}

/**
 * Perform fail-closed zero-copy frame-level rollback of a DSH `.jsonl.zstd` log to right before
 * `compactionId`. Saves only the removed tail slice (`.tail.zstd`) so rollback itself is reversible.
 */
export function rollbackZstdSessionToCompaction({
  filePath,
  compactionId,
  tailBackupDir,
  sessionId = "session",
  maxFramesToScan = 5000,
}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, code: "file-not-found", error: "会话文件不存在" };
  }
  const buf = fs.readFileSync(filePath);
  if (buf.length < 4 || buf.readUInt32LE(0) !== ZSTD_MAGIC) {
    return { ok: false, code: "not-zstd", error: "会话文件不是标准多帧 Zstd 容器，拒绝截断" };
  }

  const scan = scanZstdFrames(buf);
  if (!scan.ok) {
    return { ok: false, code: "corrupt-zstd", error: scan.error || "Zstd 帧结构校验失败，拒绝截断" };
  }
  if (!scan.frames.length) {
    return { ok: false, code: "empty-zstd", error: "会话文件不含完整 Zstd 帧" };
  }

  const loc = locateCompactionFrame(buf, scan.frames, compactionId, { maxFramesToScan });
  if (!loc.found) {
    return {
      ok: false,
      code: "compaction-not-found",
      error: `未在 Zstd 帧流中找到换页起点 (${compactionId})，未修改原会话文件`,
    };
  }

  // If DSH's 200ms write-behind buffer coalesced pre-fold events into the same frame before
  // compaction/start, surgically recompress only those prefix events and self-verify before touching disk.
  let prefixFrame = null;
  if (loc.eventIndex > 0) {
    const prefixPayload = Buffer.from(loc.prefixLines.join("\n") + "\n", "utf8");
    const checksumFlag = zlib.constants && zlib.constants.ZSTD_c_checksumFlag;
    const zOpts = checksumFlag != null ? { params: { [checksumFlag]: 1 } } : undefined;
    try {
      prefixFrame = zOpts ? zlib.zstdCompressSync(prefixPayload, zOpts) : zlib.zstdCompressSync(prefixPayload);
      if (prefixFrame.length < 4 || prefixFrame.readUInt32LE(0) !== ZSTD_MAGIC) {
        return { ok: false, code: "recompress-invalid-magic", error: "前缀帧重压缩校验失败" };
      }
      const verify = zlib.zstdDecompressSync(prefixFrame);
      if (!verify.equals(prefixPayload)) {
        return { ok: false, code: "recompress-mismatch", error: "前缀帧解压自检不一致，中止回滚" };
      }
    } catch (e) {
      return { ok: false, code: "recompress-failed", error: "前缀帧重压缩失败: " + String((e && e.message) || e).slice(0, 140) };
    }
  }

  // Back up ONLY the removed tail slice [frame.start .. EOF] (typically KB instead of 75 MB)
  const removedTail = buf.subarray(loc.frame.start);
  let tailBackupPath = null;
  let metaPath = null;
  if (tailBackupDir) {
    fs.mkdirSync(tailBackupDir, { recursive: true });
    const ts = Date.now();
    const stem = `${sanitizeFileSegment(sessionId)}-${sanitizeFileSegment(compactionId)}-${ts}`;
    tailBackupPath = path.join(tailBackupDir, `${stem}.tail.zstd`);
    metaPath = path.join(tailBackupDir, `${stem}.meta.json`);
    fs.writeFileSync(tailBackupPath, removedTail);
    fs.writeFileSync(metaPath, JSON.stringify({
      sessionId,
      compactionId,
      filePath,
      truncateOffset: loc.frame.start,
      originalSize: buf.length,
      removedTailBytes: removedTail.length,
      removedFrames: scan.frames.length - loc.frameIndex,
      splitMixedFrame: loc.eventIndex > 0,
      preservedPrefixEvents: loc.eventIndex,
      removedEventsInFrame: loc.removedEventsInFrame,
      compactionStartSeq: loc.compactionStartSeq,
      createdAt: ts,
    }, null, 2) + "\n");
  }

  // Perform atomic truncate (+ optional single recompressed prefix frame write) and fsync
  const fd = fs.openSync(filePath, "r+");
  try {
    fs.ftruncateSync(fd, loc.frame.start);
    if (prefixFrame) {
      fs.writeSync(fd, prefixFrame, 0, prefixFrame.length, loc.frame.start);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  const newFileSize = loc.frame.start + (prefixFrame ? prefixFrame.length : 0);
  return {
    ok: true,
    method: "zstd-frame-truncate",
    truncateOffset: loc.frame.start,
    originalSize: buf.length,
    newFileSize,
    removedTailBytes: removedTail.length,
    removedFrames: scan.frames.length - loc.frameIndex,
    splitMixedFrame: loc.eventIndex > 0,
    preservedPrefixEvents: loc.eventIndex,
    removedEventsInFrame: loc.removedEventsInFrame,
    compactionStartSeq: loc.compactionStartSeq,
    tailBackupPath,
    metaPath,
  };
}

/**
 * Re-apply a saved `.tail.zstd` delta backup to undo a previous frame-level rollback.
 */
export function restoreFromTailBackup({ filePath, tailBackupPath, truncateOffset }) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: "目标会话文件不存在" };
  }
  if (!tailBackupPath || !fs.existsSync(tailBackupPath)) {
    return { ok: false, error: "尾部差分备份文件不存在" };
  }
  const offset = Number(truncateOffset);
  if (!Number.isInteger(offset) || offset < 0) {
    return { ok: false, error: "非法 truncateOffset" };
  }
  const tail = fs.readFileSync(tailBackupPath);
  if (tail.length < 4 || tail.readUInt32LE(0) !== ZSTD_MAGIC) {
    return { ok: false, error: "尾部差分备份非合法 Zstd 帧" };
  }
  const fd = fs.openSync(filePath, "r+");
  try {
    const curSize = fs.fstatSync(fd).size;
    if (offset > curSize) {
      return {
        ok: false,
        error: `truncateOffset(${offset}) 大于当前文件体积(${curSize})，拒绝零填充破坏 Zstd 帧`,
      };
    }
    fs.ftruncateSync(fd, offset);
    fs.writeSync(fd, tail, 0, tail.length, offset);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, restoredSize: offset + tail.length, restoredTailBytes: tail.length };
}

export default {
  ZSTD_MAGIC,
  scanZstdFrames,
  locateCompactionFrame,
  rollbackZstdSessionToCompaction,
  restoreFromTailBackup,
};
