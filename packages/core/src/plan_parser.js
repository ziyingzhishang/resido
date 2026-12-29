/**
 * @resido/core/plan-parser — Zero-dep general plain-text execution plan parser.
 *
 * Converts inline numbered status lists (`1) Task [completed], 2) Task [in_progress]`)
 * and markdown checkbox lists (`- [x] Done`, `- [ ] Todo`) into normalized task items
 * for `@resido/core/execution`'s conservative Channel B fallback.
 */

const STATUS_MAP = Object.freeze({
  completed: "completed",
  done: "completed",
  finished: "completed",
  in_progress: "in_progress",
  active: "in_progress",
  doing: "in_progress",
  pending: "pending",
  todo: "pending",
  queued: "pending",
  blocked: "blocked",
});

/**
 * Parse an inline numbered/bracketed status plan or markdown checkbox list into
 * normalized `{ id, content, status }[]` items. Returns `null` if fewer than 2 items match.
 */
export function parseInlineTextPlan(text) {
  const s = String(text || "");
  if (!s) return null;
  const hasBracketStatus = /\[(?:completed|in_progress|pending|done|todo|blocked|active|doing|finished|queued)\]/i.test(s);
  const hasCheckbox = /^\s*[-*]\s*\[[ xX]\]/m.test(s);
  if (!hasBracketStatus && !hasCheckbox) return null;

  const items = [];
  if (hasBracketStatus) {
    const reNum = /(\d+)[.)、]\s*([^[\];,\n]{2,120}?)\s*\[(completed|in_progress|pending|done|todo|blocked|active|doing|finished|queued)\]/gi;
    let m;
    while ((m = reNum.exec(s)) !== null) {
      const content = m[2].trim();
      if (!content) continue;
      const rawStatus = m[3].toLowerCase();
      items.push({
        id: m[1],
        content,
        status: STATUS_MAP[rawStatus] || "pending",
      });
    }
  }

  if (items.length < 2 && hasCheckbox) {
    items.length = 0;
    const reBox = /^\s*[-*]\s*\[([ xX])\]\s+(.{2,160})$/gm;
    let m;
    let idx = 1;
    while ((m = reBox.exec(s)) !== null) {
      const content = m[2].trim();
      if (!content) continue;
      items.push({
        id: String(idx++),
        content,
        status: m[1].toLowerCase() === "x" ? "completed" : "pending",
      });
    }
  }

  return items.length >= 2 ? items : null;
}

export default {
  parseInlineTextPlan,
};
