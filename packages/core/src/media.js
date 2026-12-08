/**
 * @resido/core/media — Host-agnostic multimodal image inspection, vision-token estimation,
 * placeholder formatting, and step-level tool-screenshot offload selection.
 *
 * Supports 4 standard image block schemas across LLM ecosystems:
 *   1. DSH:       { type: "image", attachment: { attachmentId, mediaType, bytes, width, height, name }, offloaded? }
 *   2. Anthropic: { type: "image", source: { type: "base64"|"url"|"file", media_type, data|url|file_id }, offloaded? }
 *   3. OpenAI:    { type: "image_url"|"input_image", image_url: string | { url, detail? }, detail?, offloaded? }
 *   4. MCP/Gen:   { type: "image", data, mimeType|mediaType, name?, width?, height?, ref?, offloaded? }
 */

export const OFFLOADED_IMAGE_TOKENS = 24;
export const DEFAULT_IMAGE_TOKENS = 1000;

export const DEFAULT_MEDIA_OFFLOAD_CONFIG = Object.freeze({
  imageOffloadEnabled: true,
  keepRecentToolImages: 2,
  imageOffloadMinTokens: 3000,
  imageOffloadMinCount: 3,
});

function shortRef(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("data:")) {
    // Avoid leaking raw base64 into placeholders/summaries
    const head = s.slice(0, 48);
    const semi = head.indexOf(";");
    return semi > 0 ? `inline:${head.slice(5, semi)}` : "inline:data";
  }
  if (s.startsWith("sha256:") && s.length > 19) return s.slice(0, 19);
  if (s.length > 44) return s.slice(0, 41) + "…";
  return s;
}

function posInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * Estimate vision token cost of one normalized image descriptor.
 * Uses a cross-model 512×512 tile approximation (clamped to [256, 2048]) when dimensions are known.
 */
export function estimateImageTokens(meta) {
  if (!meta || typeof meta !== "object") return 0;
  if (meta.offloaded === true) return OFFLOADED_IMAGE_TOKENS;
  if (String(meta.detail || "").toLowerCase() === "low") return 85;
  const w = posInt(meta.width);
  const h = posInt(meta.height);
  if (w > 0 && h > 0) {
    const tilesW = Math.ceil(Math.min(w, 2048) / 512);
    const tilesH = Math.ceil(Math.min(h, 2048) / 512);
    const est = 85 + 170 * tilesW * tilesH;
    return Math.max(256, Math.min(2048, est));
  }
  const bytes = posInt(meta.bytes);
  if (bytes > 0) {
    if (bytes < 50_000) return 512;
    if (bytes < 200_000) return 1024;
    return 1536;
  }
  return DEFAULT_IMAGE_TOKENS;
}

/**
 * Normalize one content block across DSH / Anthropic / OpenAI / MCP schemas.
 * Returns null if the block is not an image block.
 */
export function inspectMediaBlock(block) {
  if (!block || typeof block !== "object") return null;
  const t = String(block.type || "").toLowerCase();

  // 1. OpenAI Chat / Responses style: image_url / input_image
  if (t === "image_url" || t === "input_image") {
    const imgUrl = block.image_url;
    const url = typeof imgUrl === "string"
      ? imgUrl
      : (imgUrl && typeof imgUrl === "object" ? String(imgUrl.url || "") : String(block.url || ""));
    const detail = (imgUrl && typeof imgUrl === "object" && imgUrl.detail) || block.detail || "";
    const offloaded = block.offloaded === true;
    let bytes = posInt(block.bytes);
    let mediaType = String(block.mediaType || block.mimeType || "");
    if (url.startsWith("data:")) {
      const m = url.match(/^data:([^;,]+);base64,/i);
      if (m && !mediaType) mediaType = m[1];
      const comma = url.indexOf(",");
      if (comma > 0 && !bytes) bytes = Math.floor(((url.length - comma - 1) * 3) / 4);
    }
    const meta = {
      isImage: true,
      format: "openai",
      offloaded,
      ref: shortRef(block.ref || block.file_id || url),
      name: String(block.name || ""),
      mediaType: mediaType || "image/*",
      width: posInt(block.width),
      height: posInt(block.height),
      bytes,
      detail: String(detail || ""),
    };
    meta.estimatedTokens = estimateImageTokens(meta);
    return meta;
  }

  if (t !== "image") return null;

  const offloaded = block.offloaded === true;

  // 2. DSH native attachment block
  if (block.attachment && typeof block.attachment === "object") {
    const att = block.attachment;
    const meta = {
      isImage: true,
      format: "dsh",
      offloaded,
      ref: shortRef(att.attachmentId || att.id || att.sha256 || ""),
      name: String(att.name || att.filename || ""),
      mediaType: String(att.mediaType || att.mimeType || "image/*"),
      width: posInt(att.width),
      height: posInt(att.height),
      bytes: posInt(att.bytes || att.size),
      detail: "",
    };
    meta.estimatedTokens = estimateImageTokens(meta);
    return meta;
  }

  // 3. Anthropic source block
  if (block.source && typeof block.source === "object") {
    const src = block.source;
    const dataStr = typeof src.data === "string" ? src.data : "";
    const bytes = posInt(src.bytes || block.bytes) || (dataStr ? Math.floor((dataStr.length * 3) / 4) : 0);
    const meta = {
      isImage: true,
      format: "anthropic",
      offloaded,
      ref: shortRef(src.file_id || src.url || block.ref || (dataStr ? `base64:${bytes}B` : "")),
      name: String(block.name || src.name || ""),
      mediaType: String(src.media_type || src.mediaType || "image/*"),
      width: posInt(block.width || src.width),
      height: posInt(block.height || src.height),
      bytes,
      detail: "",
    };
    meta.estimatedTokens = estimateImageTokens(meta);
    return meta;
  }

  // 4. MCP / Generic image block: { type: "image", data, mimeType, ... }
  const dataStr = typeof block.data === "string" ? block.data : "";
  const bytes = posInt(block.bytes || block.size) || (dataStr ? Math.floor((dataStr.length * 3) / 4) : 0);
  const meta = {
    isImage: true,
    format: "mcp",
    offloaded,
    ref: shortRef(block.ref || block.attachmentId || block.url || (dataStr ? `base64:${bytes}B` : "")),
    name: String(block.name || block.filename || ""),
    mediaType: String(block.mimeType || block.mediaType || "image/*"),
    width: posInt(block.width),
    height: posInt(block.height),
    bytes,
    detail: String(block.detail || ""),
  };
  meta.estimatedTokens = estimateImageTokens(meta);
  return meta;
}

/**
 * Render a compact, provenance-preserving text placeholder for an image block.
 */
export function formatImagePlaceholder(meta, opts = {}) {
  if (!meta) return "";
  const label = opts.lang === "en" ? "image" : "图片";
  const parts = [];
  if (meta.name) parts.push(meta.name);
  if (meta.width > 0 && meta.height > 0) parts.push(`${meta.width}×${meta.height}`);
  if (meta.mediaType && meta.mediaType !== "image/*") parts.push(meta.mediaType);
  if (meta.ref) parts.push(`ref=${meta.ref}`);
  if (meta.offloaded) parts.push("offloaded");
  return parts.length ? `[${label}: ${parts.join(" · ")}]` : `[${label}]`;
}

/**
 * Extract raw content field (string or array of blocks) from a session event or plain message.
 */
export function extractEventContent(ev, opts = {}) {
  if (opts && opts.derivedMessage && opts.derivedMessage.content !== undefined) {
    return opts.derivedMessage.content;
  }
  if (!ev || typeof ev !== "object") return "";
  const d = ev.data || ev;
  if (d.message && d.message.content !== undefined) return d.message.content;
  if (d.result && d.result.content !== undefined) return d.result.content;
  if (d.content !== undefined) return d.content;
  if (d.text !== undefined) return d.text;
  if (d.output !== undefined) return d.output;
  return "";
}

/**
 * Inspect all image blocks in an event (optionally using a projected/derived message so
 * `offloaded: true` flags applied by host projections are respected).
 */
export function inspectEventMedia(ev, opts = {}) {
  const c = extractEventContent(ev, opts);
  if (!Array.isArray(c) || c.length === 0) {
    return {
      totalImages: 0,
      activeImages: 0,
      offloadedImages: 0,
      activeVisionTokens: 0,
      offloadedTokens: 0,
      blocks: [],
    };
  }
  let totalImages = 0;
  let activeImages = 0;
  let offloadedImages = 0;
  let activeVisionTokens = 0;
  let offloadedTokens = 0;
  const blocks = [];

  for (const blk of c) {
    const meta = inspectMediaBlock(blk);
    if (!meta) continue;
    const imageIndex = totalImages;
    totalImages += 1;
    if (meta.offloaded) {
      offloadedImages += 1;
      offloadedTokens += meta.estimatedTokens;
    } else {
      activeImages += 1;
      activeVisionTokens += meta.estimatedTokens;
    }
    blocks.push({ imageIndex, meta });
  }

  return {
    totalImages,
    activeImages,
    offloadedImages,
    activeVisionTokens,
    offloadedTokens,
    blocks,
  };
}

export function eventHasActiveImage(ev, opts = {}) {
  return inspectEventMedia(ev, opts).activeImages > 0;
}

/**
 * Extract visible text from an event while preserving compact image placeholders so
 * image-only user turns and visual tool outputs are never silently dropped during distillation.
 */
export function formatEventTextWithMedia(ev, opts = {}) {
  const c = extractEventContent(ev, opts);
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  const parts = [];
  for (const b of c) {
    if (!b) continue;
    if (typeof b === "string") {
      if (b) parts.push(b);
      continue;
    }
    if (typeof b.text === "string" && b.text) {
      parts.push(b.text);
      continue;
    }
    const meta = inspectMediaBlock(b);
    if (meta) {
      parts.push(formatImagePlaceholder(meta, opts));
    }
  }
  return parts.join("\n");
}

/**
 * Host-agnostic step-level selector for consumed `tool/result` screenshots eligible for pixel offload.
 * Never touches `user/message` reference images; keeps the latest `keepRecentToolImages` active
 * tool screenshots intact and batches older consumed images to avoid thrashing provider KV caches.
 */
export function selectOffloadableToolImagesFromEvents(nodes, eventAt, opts = {}) {
  const cfg = { ...DEFAULT_MEDIA_OFFLOAD_CONFIG, ...(opts.config || opts || {}) };
  const keepRecent = Math.max(0, Number.isFinite(Number(cfg.keepRecentToolImages)) ? Math.round(Number(cfg.keepRecentToolImages)) : 2);
  const minTokens = Math.max(0, Number.isFinite(Number(cfg.imageOffloadMinTokens)) ? Math.round(Number(cfg.imageOffloadMinTokens)) : 3000);
  const minCount = Math.max(1, Number.isFinite(Number(cfg.imageOffloadMinCount)) ? Math.round(Number(cfg.imageOffloadMinCount)) : 3);
  const deriveMessage = typeof opts.deriveMessage === "function" ? opts.deriveMessage : null;

  const arr = Array.isArray(nodes) ? nodes : [];
  if (!arr.length) {
    return {
      targets: [],
      candidateImageCount: 0,
      reclaimableVisionTokens: 0,
      totalActiveToolImages: 0,
      shouldOffload: false,
      reason: "empty-surface",
    };
  }

  const evs = arr.map((seq) => eventAt(seq));
  // Only offload tool/result screenshots that precede at least one assistant/message (consumed by model)
  let lastAsstIdx = -1;
  for (let i = 0; i < evs.length; i++) {
    if (evs[i] && evs[i].type === "assistant/message") lastAsstIdx = i;
  }
  if (lastAsstIdx < 0) {
    return {
      targets: [],
      candidateImageCount: 0,
      reclaimableVisionTokens: 0,
      totalActiveToolImages: 0,
      shouldOffload: false,
      reason: "no-consumed-assistant",
    };
  }

  // Collect all active (non-offloaded) tool/result image occurrences in chronological order
  const activeToolOccurrences = [];
  for (let i = 0; i < evs.length; i++) {
    const ev = evs[i];
    if (!ev || ev.type !== "tool/result") continue;
    const seq = arr[i];
    let derivedMessage = null;
    if (deriveMessage) {
      try { derivedMessage = deriveMessage(ev); } catch { derivedMessage = null; }
    }
    const info = inspectEventMedia(ev, { derivedMessage });
    if (!info.activeImages) continue;
    for (const entry of info.blocks) {
      if (entry.meta.offloaded) continue;
      activeToolOccurrences.push({
        idx: i,
        seq,
        imageIndex: entry.imageIndex,
        estTokens: Math.max(0, entry.meta.estimatedTokens - OFFLOADED_IMAGE_TOKENS),
        ref: entry.meta.ref || "",
        name: entry.meta.name || "",
      });
    }
  }

  const totalActiveToolImages = activeToolOccurrences.length;
  if (totalActiveToolImages <= keepRecent) {
    return {
      targets: [],
      candidateImageCount: 0,
      reclaimableVisionTokens: 0,
      totalActiveToolImages,
      shouldOffload: false,
      reason: "within-keep-recent",
    };
  }

  const eligibleCount = totalActiveToolImages - keepRecent;
  const bySeq = new Map();
  let candidateImageCount = 0;
  let reclaimableVisionTokens = 0;

  for (let i = 0; i < eligibleCount; i++) {
    const occ = activeToolOccurrences[i];
    // Never offload unconsumed tool screenshots occurring after the latest assistant turn
    if (occ.idx >= lastAsstIdx) break;
    let rec = bySeq.get(occ.seq);
    if (!rec) {
      rec = { seq: occ.seq, imageIndexes: [], estTokens: 0, refs: [] };
      bySeq.set(occ.seq, rec);
    }
    rec.imageIndexes.push(occ.imageIndex);
    rec.estTokens += occ.estTokens;
    if (occ.ref) rec.refs.push(occ.ref);
    candidateImageCount += 1;
    reclaimableVisionTokens += occ.estTokens;
  }

  const targets = Array.from(bySeq.values());
  const shouldOffload = cfg.imageOffloadEnabled !== false
    && candidateImageCount > 0
    && (reclaimableVisionTokens >= minTokens || candidateImageCount >= minCount);

  return {
    targets,
    candidateImageCount,
    reclaimableVisionTokens,
    totalActiveToolImages,
    shouldOffload,
    reason: !cfg.imageOffloadEnabled
      ? "disabled"
      : (candidateImageCount === 0
          ? "no-consumed-candidates"
          : (shouldOffload ? "ready" : "below-batch-threshold")),
  };
}

export default {
  OFFLOADED_IMAGE_TOKENS,
  DEFAULT_IMAGE_TOKENS,
  DEFAULT_MEDIA_OFFLOAD_CONFIG,
  estimateImageTokens,
  inspectMediaBlock,
  formatImagePlaceholder,
  extractEventContent,
  inspectEventMedia,
  eventHasActiveImage,
  formatEventTextWithMedia,
  selectOffloadableToolImagesFromEvents,
};
