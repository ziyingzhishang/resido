    async function apiJson(url, opts) {
      const o = opts && typeof opts === "object" ? opts : {};
      let ac = null;
      let timer = null;
      let fetchOpts = o;
      if (!o.signal && typeof AbortController === "function") {
        ac = new AbortController();
        timer = setTimeout(() => { try { ac.abort(); } catch {} }, Number(o.timeoutMs) || 30000);
        fetchOpts = { ...o, signal: ac.signal };
      }
      try {
        const r = await fetch(url, fetchOpts);
        const txt = await r.text();
        let j = null;
        try { j = JSON.parse(txt); } catch { throw new Error("接口返回非 JSON（HTTP " + r.status + "）"); }
        if (!j || j.ok === false) throw new Error((j && j.error) || ("请求失败 HTTP " + r.status));
        return j;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }

    function fmtNum(v) {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "0";
    }

    function fmtTime(ms) {
      if (!ms) return "—";
      try {
        const d = new Date(Number(ms));
        const pad = (x) => String(x).padStart(2, "0");
        return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      } catch { return "—"; }
    }

    function shortSid(sid) {
      const s = String(sid || "");
      return s.replace(/^session-/, "").slice(0, 8) || "—";
    }

    function fmtTok(v) {
      const n = Number(v) || 0;
      if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
      if (n >= 1e4) return (n / 1e3).toFixed(1) + "K";
      if (n >= 1e3) return (n / 1e3).toFixed(2) + "K";
      return String(Math.round(n));
    }

    function fmtPct(v, d = 1) {
      if (v == null || !Number.isFinite(Number(v))) return "—";
      return (Number(v) * 100).toFixed(d) + "%";
    }

    function shortTitle(sess, maxChars = 11) {
      const raw = String((sess && sess.title) || "").replace(/（[^）]*）|\([^)]*\)/g, "").trim();
      if (!raw) return shortSid(sess && sess.sessionId);
      const pts = Array.from(raw);
      return pts.length > maxChars ? pts.slice(0, maxChars).join("") + "…" : raw;
    }

    function fmtBucketLabel(ms, range, granularity) {
      if (!ms) return "";
      try {
        const d = new Date(Number(ms));
        const pad = (x) => String(x).padStart(2, "0");
        const mmdd = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
        if (range === "24h" || granularity === "15m" || granularity === "30m" || granularity === "1h") return hhmm;
        if (granularity === "2h" || granularity === "6h" || range === "7d") return `${mmdd} ${pad(d.getHours())}:00`;
        return mmdd;
      } catch { return ""; }
    }

    function fmtBucketShortLabel(ms, range, granularity) {
      if (!ms) return "";
      try {
        const d = new Date(Number(ms));
        const pad = (x) => String(x).padStart(2, "0");
        const mmdd = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        if (range === "24h" || granularity === "15m" || granularity === "30m" || granularity === "1h") {
          return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }
        if (granularity === "2h" || granularity === "6h" || range === "7d") {
          return d.getHours() === 0 ? mmdd : `${pad(d.getHours())}h`;
        }
        return mmdd;
      } catch { return ""; }
    }

    function detectBucketDayBoundary(prevMs, curMs, bucketMs) {
      if (!prevMs || !curMs) return "";
      try {
        const a = new Date(Number(prevMs));
        const b = new Date(Number(curMs));
        const pad = (x) => String(x).padStart(2, "0");
        if (bucketMs < 24 * 3600 * 1000) {
          if (a.getDate() !== b.getDate() || a.getMonth() !== b.getMonth()) {
            return `${pad(b.getMonth() + 1)}-${pad(b.getDate())}`;
          }
          return "";
        }
        if (bucketMs <= 24 * 3600 * 1000 && b.getDay() === 1) {
          return `${pad(b.getMonth() + 1)}-${pad(b.getDate())}`;
        }
        return "";
      } catch { return ""; }
    }

    function fmtAgo(ms) {
      if (!ms) return "—";
      const diff = Math.max(0, Math.floor((Date.now() - Number(ms)) / 60000));
      if (diff < 1) return "刚刚";
      if (diff < 60) return diff + "m前";
      if (diff < 1440) return Math.floor(diff / 60) + "h前";
      return Math.floor(diff / 1440) + "d前";
    }

    function WorkbenchIcon() {
      return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" },
        h("path", { d: "M12 2L2 7l10 5 10-5-10-5z" }),
        h("path", { d: "M2 17l10 5 10-5" }),
        h("path", { d: "M2 12l10 5 10-5" }));
    }

    function readSavedPageSize(key, fallback, allowed) {
      try {
        if (typeof localStorage === "undefined") return fallback;
        const raw = localStorage.getItem(key);
        if (raw == null || raw === "") return fallback;
        const n = Number(raw);
        if (Number.isFinite(n) && (!allowed || allowed.includes(n))) return n;
      } catch { /* ignore */ }
      return fallback;
    }
    function savePageSize(key, val) {
      try { if (typeof localStorage !== "undefined") localStorage.setItem(key, String(val)); } catch { /* ignore */ }
    }
    function scrollAnchor(ref) {
      try {
        if (ref && ref.current && typeof ref.current.scrollIntoView === "function") {
          ref.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      } catch { /* ignore */ }
    }
    function buildPageList(page, totalPages) {
      if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
      const out = [1];
      const lo = Math.max(2, page - 1);
      const hi = Math.min(totalPages - 1, page + 1);
      if (lo > 2) out.push("...");
      for (let i = lo; i <= hi; i++) out.push(i);
      if (hi < totalPages - 1) out.push("...");
      out.push(totalPages);
      return out;
    }

    /** 统一轻量分页条：支持数字页码（mode="offset"）与栈式游标（mode="cursor"），低条数自动隐身。 */
    function PaginationBar(props) {
      const {
        mode = "offset",
        page = 1,
        total = 0,
        pageSize = 10,
        pageSizeOptions = null,
        onPageChange,
        onPageSizeChange,
        compact = false,
        // cursor 模式专用
        hasPrev = false,
        hasNext = false,
        pageCount = 0,
        spanLabel = "",
        loading = false,
        onFirst,
        onPrev,
        onNext,
        unitLabel = "条",
      } = props;

      if (mode === "cursor") {
        const showNav = hasPrev || hasNext || (pageSizeOptions && pageSizeOptions.length > 1 && pageCount > 0);
        if (!showNav) return null;
        return h("div", { className: "cl-pager" + (compact ? " compact" : "") },
          h("span", { className: "cl-pager-info ck-mono" },
            `第 ${page} 页 · 本页 ${pageCount} ${unitLabel}${spanLabel ? " · " + spanLabel : ""}`),
          h("div", { className: "cl-pager-nav" },
            h("button", { className: "cl-pg-btn", disabled: loading || !hasPrev, onClick: () => onFirst && onFirst(), title: "回到最新第 1 页" }, "⟪ 最新"),
            h("button", { className: "cl-pg-btn", disabled: loading || !hasPrev, onClick: () => onPrev && onPrev() }, "‹ 上一页"),
            h("span", { className: "cl-pg-btn on ck-mono", style: { cursor: "default" } }, `第 ${page} 页`),
            h("button", { className: "cl-pg-btn", disabled: loading || !hasNext, onClick: () => onNext && onNext() }, "下一页 ›")),
          pageSizeOptions && onPageSizeChange
            ? h("label", { className: "cl-pager-size" },
                "每页",
                h("select", {
                  value: String(pageSize),
                  onChange: (e) => onPageSizeChange(Number(e.target.value)),
                }, pageSizeOptions.map((opt) => h("option", { key: opt, value: String(opt) }, opt === 0 ? "全部" : `${opt} ${unitLabel}`))))
            : null);
      }

      // offset 数字分页模式
      const effSize = pageSize === 0 ? Math.max(1, total) : Math.max(1, pageSize);
      const totalPages = Math.max(1, Math.ceil(total / effSize));
      const minOpt = pageSizeOptions && pageSizeOptions.length
        ? Math.min(...pageSizeOptions.filter((x) => x > 0))
        : effSize;
      if (total <= minOpt && totalPages <= 1 && pageSize !== 0) return null;

      const cur = Math.max(1, Math.min(page, totalPages));
      const startIdx = total === 0 ? 0 : (cur - 1) * effSize + 1;
      const endIdx = Math.min(total, cur * effSize);
      const nums = compact ? [] : buildPageList(cur, totalPages);

      return h("div", { className: "cl-pager" + (compact ? " compact" : "") },
        h("span", { className: "cl-pager-info ck-mono" },
          `显示 ${startIdx}–${endIdx} / 共 ${total} ${unitLabel}`),
        totalPages > 1
          ? h("div", { className: "cl-pager-nav" },
              h("button", { className: "cl-pg-btn", disabled: cur <= 1, onClick: () => onPageChange && onPageChange(cur - 1) }, "‹ 上一页"),
              compact
                ? h("span", { className: "ck-mono", style: { padding: "0 6px", color: "var(--cl-ink)", fontWeight: 600 } }, `${cur} / ${totalPages}`)
                : [
                    ...nums.map((n, i) => n === "..."
                      ? h("span", { key: "d" + i, className: "cl-pg-dots" }, "…")
                      : h("button", {
                          key: "p" + n,
                          className: "cl-pg-btn cl-pg-num ck-mono" + (n === cur ? " on" : ""),
                          onClick: () => onPageChange && onPageChange(n),
                        }, String(n))),
                    h("span", { key: "short", className: "cl-pg-short ck-mono" }, `${cur} / ${totalPages}`),
                  ],
              h("button", { className: "cl-pg-btn", disabled: cur >= totalPages, onClick: () => onPageChange && onPageChange(cur + 1) }, "下一页 ›"))
          : null,
        pageSizeOptions && onPageSizeChange
          ? h("label", { className: "cl-pager-size" },
              "每页",
              h("select", {
                value: String(pageSize),
                onChange: (e) => onPageSizeChange(Number(e.target.value)),
              }, pageSizeOptions.map((opt) => h("option", { key: opt, value: String(opt) }, opt === 0 ? "全部" : `${opt} ${unitLabel}`))))
          : null);
    }

