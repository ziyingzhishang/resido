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
        try { j = JSON.parse(txt); } catch { throw new Error(t("api.nonJson", { status: r.status })); }
        if (!j || j.ok === false) throw new Error((j && j.error) ? localizeApiText(j.error) : t("api.httpFail", { status: r.status }));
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
      if (diff < 1) return t("common.justNow");
      if (diff < 60) return t("common.minsAgo", { n: diff });
      if (diff < 1440) return t("common.hoursAgo", { n: Math.floor(diff / 60) });
      return t("common.daysAgo", { n: Math.floor(diff / 1440) });
    }

    /** 紧凑语言选择器：默认跟随 DSH 宿主，同时支持一键切换全部 5 种受支持语言（自述原生语言名防迷路）。 */
    function LocalePicker(props) {
      const compact = !!(props && props.compact);
      const onChanged = props && typeof props.onChanged === "function" ? props.onChanged : null;
      const { pref, hostLocale, setLocalePref: applyPref } = useI18n();
      const autoLabel = t("lang.autoWith", { lang: localeNativeName(hostLocale) });
      return h("span", { className: "clv2-lang-wrap", title: t("lang.tooltip") },
        h("select", {
          className: "clv2-lang" + (compact ? " compact" : ""),
          "aria-label": t("lang.tooltip"),
          value: pref || "auto",
          onChange: (e) => {
            const v = e.target.value;
            applyPref(v);
            if (onChanged) {
              const eff = v === "auto" ? localeNativeName(hostLocale) : localeNativeName(v);
              onChanged(t("lang.switched", { lang: eff }));
            }
          },
        },
          h("option", { value: "auto" }, "🌐 " + autoLabel),
          CL_SUPPORTED_LOCALES.map((loc) =>
            h("option", { key: loc.id, value: loc.id }, loc.nativeName))));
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
        const legacyKey = key.startsWith("resido-") ? key.replace(/^resido-/, "cl-v2-") : null;
        const raw = localStorage.getItem(key) ?? (legacyKey ? localStorage.getItem(legacyKey) : null);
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
        unitLabel = null,
      } = props;
      const effUnit = unitLabel != null ? unitLabel : t("common.unitItems");
      const fmtOpt = (opt) => (opt === 0 ? t("pager.all") : (effUnit ? `${opt} ${effUnit}` : String(opt)));

      if (mode === "cursor") {
        const hasTotal = total != null && Number.isFinite(Number(total)) && Number(total) >= 0;
        const knownTotal = hasTotal ? Math.max(0, Math.round(Number(total))) : null;
        const effSize = Math.max(1, Number(pageSize) || 15);
        const totalPages = knownTotal != null ? Math.max(1, Math.ceil(knownTotal / effSize)) : null;
        const startIdx = pageCount > 0 ? (page - 1) * effSize + 1 : 0;
        const endIdx = pageCount > 0
          ? (knownTotal != null ? Math.min(knownTotal, startIdx + pageCount - 1) : (startIdx + pageCount - 1))
          : 0;
        const effHasPrev = !!hasPrev && page > 1;
        const effHasNext = !!hasNext && pageCount > 0 && (knownTotal == null || endIdx < knownTotal);
        const showNav = effHasPrev || effHasNext || (pageSizeOptions && pageSizeOptions.length > 1 && pageCount > 0);
        if (!showNav) return null;
        const infoText = knownTotal != null && pageCount > 0
          ? t("pager.offsetInfo", { start: startIdx, end: endIdx, total: knownTotal, unit: effUnit }).trim()
          : t("pager.cursorInfo", { page, count: pageCount, unit: effUnit, span: spanLabel ? " · " + spanLabel : "" }).replace(/\s+·/g, " ·");
        const pageBadge = totalPages != null ? `${page} / ${totalPages}` : t("pager.pageNum", { page });
        return h("div", { className: "cl-pager" + (compact ? " compact" : "") },
          h("span", { className: "cl-pager-info ck-mono" }, infoText),
          h("div", { className: "cl-pager-nav" },
            h("button", { type: "button", className: "cl-pg-btn", disabled: loading || !effHasPrev, onClick: () => onFirst && onFirst(), title: t("pager.latestTip") }, t("pager.latest")),
            h("button", { type: "button", className: "cl-pg-btn", disabled: loading || !effHasPrev, onClick: () => onPrev && onPrev() }, t("pager.prev")),
            h("span", { className: "cl-pg-btn on ck-mono", style: { cursor: "default" } }, pageBadge),
            h("button", { type: "button", className: "cl-pg-btn", disabled: loading || !effHasNext, onClick: () => onNext && onNext() }, t("pager.next"))),
          pageSizeOptions && onPageSizeChange
            ? h("label", { className: "cl-pager-size" },
                t("pager.perPage"),
                h("select", {
                  value: String(pageSize),
                  onChange: (e) => onPageSizeChange(Number(e.target.value)),
                }, pageSizeOptions.map((opt) => h("option", { key: opt, value: String(opt) }, fmtOpt(opt)))))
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
          t("pager.offsetInfo", { start: startIdx, end: endIdx, total, unit: effUnit }).trim()),
        totalPages > 1
          ? h("div", { className: "cl-pager-nav" },
              h("button", { className: "cl-pg-btn", disabled: cur <= 1, onClick: () => onPageChange && onPageChange(cur - 1) }, t("pager.prev")),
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
              h("button", { className: "cl-pg-btn", disabled: cur >= totalPages, onClick: () => onPageChange && onPageChange(cur + 1) }, t("pager.next")))
          : null,
        pageSizeOptions && onPageSizeChange
          ? h("label", { className: "cl-pager-size" },
              t("pager.perPage"),
              h("select", {
                value: String(pageSize),
                onChange: (e) => onPageSizeChange(Number(e.target.value)),
              }, pageSizeOptions.map((opt) => h("option", { key: opt, value: String(opt) }, fmtOpt(opt)))))
          : null);
    }

    /** 查找最近的可纵向滚动容器（用于估算 2 屏可视区高度与 IntersectionObserver root）。 */
    function findScrollAncestor(el) {
      if (!el || typeof window === "undefined" || typeof window.getComputedStyle !== "function") return null;
      let cur = el;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        try {
          const st = window.getComputedStyle(cur);
          const oy = st && st.overflowY;
          if ((oy === "auto" || oy === "scroll" || oy === "overlay") && cur.clientHeight >= 160) {
            return cur;
          }
        } catch { /* ignore */ }
        cur = cur.parentElement;
      }
      return null;
    }

    /** 按 2 个可视区域高度动态估算单批游标加载条数（避免硬编码过小或一次拉取过重）。 */
    function calcViewportBatchSize(el, itemHeightPx = 80, minBatch = 12, maxBatch = 40) {
      let vh = 500;
      try {
        const sc = findScrollAncestor(el);
        if (sc && sc.clientHeight >= 160) vh = sc.clientHeight;
        else if (el && el.clientHeight >= 160) vh = el.clientHeight;
        else if (typeof window !== "undefined" && Number(window.innerHeight) > 0) vh = Math.round(window.innerHeight * 0.55);
      } catch { /* ignore */ }
      const raw = Math.ceil((Math.max(240, vh) * 2) / Math.max(20, Number(itemHeightPx) || 80));
      return clampNum(raw, minBatch, maxBatch);
    }

    /** 游标增量加载底部条（不展示总条数与页码：滚近底部自动触发 + 显式「显示更多」兜底按钮）。 */
    function LoadMoreFooter(props) {
      const { hasMore = false, loading = false, itemCount = 0, onLoadMore = null, compact = false } = props;
      const sentinelRef = useRef(null);
      const onLoadMoreRef = useRef(onLoadMore);
      onLoadMoreRef.current = onLoadMore;

      useEffect(() => {
        if (!hasMore || loading) return;
        const node = sentinelRef.current;
        if (!node || typeof IntersectionObserver !== "function") return;
        let obs = null;
        try {
          const root = findScrollAncestor(node.parentElement || node);
          obs = new IntersectionObserver((entries) => {
            if (entries && entries.some((e) => e && e.isIntersecting)) {
              if (typeof onLoadMoreRef.current === "function") onLoadMoreRef.current();
            }
          }, { root: root || null, rootMargin: "120px 0px" });
          obs.observe(node);
        } catch { /* fail-soft */ }
        return () => { try { if (obs) obs.disconnect(); } catch {} };
      }, [hasMore, loading, itemCount]);

      if (!hasMore && itemCount <= 0) return null;

      return h("div", { ref: sentinelRef, className: "cl-loadmore" + (compact ? " compact" : "") },
        hasMore
          ? h("button", {
              type: "button",
              className: "clv2-btn sm cl-loadmore-btn",
              disabled: loading,
              onClick: () => { if (!loading && typeof onLoadMore === "function") onLoadMore(); },
            }, loading ? t("pager.loadingMore") : t("pager.loadMore"))
          : h("span", { className: "cl-loadmore-end" }, t("pager.allLoaded")));
    }

    // ==================== v2.9 数值格式化、VM 安全 Observer 与高分屏 Canvas 绘图器 ====================
    function clampNum(v, min, max) {
      const n = Number(v);
      if (!Number.isFinite(n)) return min;
      return Math.max(min, Math.min(max, n));
    }

    function fmtSignedTok(v) {
      const n = Number(v) || 0;
      const abs = Math.abs(n);
      const s = fmtTok(abs);
      if (n > 0) return "+" + s;
      if (n < 0) return "-" + s;
      return "0";
    }

    function useContainerWidth(ref, fallback = 520) {
      const [width, setWidth] = useState(fallback);
      useEffect(() => {
        const el = ref && ref.current;
        if (!el) return;
        const measure = () => {
          try {
            const w = Math.floor(el.clientWidth || (el.getBoundingClientRect && el.getBoundingClientRect().width) || 0);
            if (w >= 120) setWidth((prev) => (Math.abs(prev - w) >= 2 ? w : prev));
          } catch { /* vm fail-soft */ }
        };
        measure();
        if (typeof ResizeObserver !== "function") return;
        let rafId = 0;
        const ro = new ResizeObserver(() => {
          if (typeof requestAnimationFrame === "function") {
            if (rafId) cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(measure);
          } else {
            measure();
          }
        });
        try { ro.observe(el); } catch { /* ignore */ }
        return () => {
          if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
          try { ro.disconnect(); } catch { /* ignore */ }
        };
      }, [ref]);
      return width;
    }

    function useDocumentVisible() {
      const [vis, setVis] = useState(() => (typeof document === "undefined" ? true : document.visibilityState !== "hidden"));
      useEffect(() => {
        if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
        const onVis = () => setVis(document.visibilityState !== "hidden");
        document.addEventListener("visibilitychange", onVis);
        return () => { try { document.removeEventListener("visibilitychange", onVis); } catch {} };
      }, []);
      return vis;
    }

    function readCanvasTheme(canvas) {
      const fallback = {
        ink: "#1f2937", ink2: "#4b5563", ink3: "#6b7280",
        line: "rgba(148,163,184,0.28)", acc: "#3b82f6", ok: "#10b981",
        warn: "#f59e0b", crit: "#ef4444", bg: "transparent", card: "#ffffff",
      };
      if (!canvas || typeof getComputedStyle !== "function") return fallback;
      try {
        const cs = getComputedStyle(canvas);
        const pick = (v, fb) => { const s = (cs.getPropertyValue(v) || "").trim(); return s || fb; };
        return {
          ink: pick("--cl-ink", fallback.ink),
          ink2: pick("--cl-ink2", fallback.ink2),
          ink3: pick("--cl-ink3", fallback.ink3),
          line: pick("--cl-line", fallback.line),
          acc: pick("--cl-acc", fallback.acc),
          ok: pick("--cl-ok", fallback.ok),
          warn: pick("--cl-warn", fallback.warn),
          crit: pick("--cl-crit", fallback.crit),
          bg: pick("--cl-bg", fallback.bg),
          card: pick("--cl-card", fallback.card),
        };
      } catch {
        return fallback;
      }
    }

    function prepHiDpiCanvas(canvas, cssW, cssH, minW = 160) {
      if (!canvas || typeof canvas.getContext !== "function") return null;
      const w = Math.max(minW, Math.floor(cssW || canvas.clientWidth || 480));
      const h = Math.max(120, Math.floor(cssH || canvas.clientHeight || 240));
      const dpr = (typeof window !== "undefined" && window.devicePixelRatio) ? Math.min(2, window.devicePixelRatio) : 1;
      if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
      if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return null;
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx2d.clearRect(0, 0, w, h);
      return { ctx2d, w, h };
    }

    function drawRoundRect(ctx2d, x, y, w, h, r) {
      if (typeof ctx2d.roundRect === "function") {
        ctx2d.beginPath();
        ctx2d.roundRect(x, y, w, h, r);
        return;
      }
      const rad = typeof r === "number" ? r : (Array.isArray(r) ? r[0] : 0);
      ctx2d.beginPath();
      ctx2d.moveTo(x + rad, y);
      ctx2d.lineTo(x + w - rad, y);
      ctx2d.quadraticCurveTo(x + w, y, x + w, y + rad);
      ctx2d.lineTo(x + w, y + h - rad);
      ctx2d.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
      ctx2d.lineTo(x + rad, y + h);
      ctx2d.quadraticCurveTo(x, y + h, x, y + h - rad);
      ctx2d.lineTo(x, y + rad);
      ctx2d.quadraticCurveTo(x, y, x + rad, y);
      ctx2d.closePath();
    }

    function drawCanvasReadout(ctx2d, text, hx, y, ml, pw, th) {
      ctx2d.font = "500 11.5px ui-monospace, SFMono-Regular, Menlo, monospace";
      const tw = ctx2d.measureText(text).width + 14;
      const bx = clampNum(hx - tw / 2, ml + 4, Math.max(ml + 4, ml + pw - tw - 4));
      ctx2d.fillStyle = th.card;
      ctx2d.strokeStyle = th.line;
      ctx2d.lineWidth = 1;
      drawRoundRect(ctx2d, bx, y, tw, 22, 5);
      ctx2d.fill();
      ctx2d.stroke();
      ctx2d.fillStyle = th.ink;
      ctx2d.textAlign = "left";
      ctx2d.textBaseline = "middle";
      ctx2d.fillText(text, bx + 7, y + 11);
    }

    /** 计算股票级自适应精细刻度（5~6 档干净步长，彻底避免强锁 0 轴压扁真实波动或重复标签）。 */
    function computeFineYAxis(rawMin, rawMax, opts = {}) {
      const isPct = !!opts.isPct;
      const minSpan = isPct ? 8 : Math.max(400, Math.abs(rawMax) * 0.04);
      const rawSpan = Math.max(0, rawMax - rawMin);
      const effSpan = Math.max(minSpan, rawSpan);
      const pad = rawSpan > 0 ? effSpan * 0.16 : effSpan * 0.5;
      let lo = rawMin - pad;
      let hi = rawMax + pad;
      if (isPct) {
        lo = Math.max(0, lo);
        hi = Math.min(100, Math.max(lo + 8, hi));
        if (opts.softCeilPct != null && rawMax >= opts.softCeilPct - 8 && hi < opts.softCeilPct + 2) {
          hi = Math.min(100, opts.softCeilPct + 3);
        }
      } else if (rawMin >= 0 && lo < 0 && rawMin < effSpan * 0.25) {
        lo = 0;
      }
      const targetIntervals = 5;
      const roughStep = Math.max(isPct ? 0.5 : 10, (hi - lo) / targetIntervals);
      const pow10 = Math.pow(10, Math.floor(Math.log10(roughStep)));
      const norm = roughStep / pow10;
      const niceNorm = norm <= 1.2 ? 1 : norm <= 2.2 ? 2 : norm <= 3.5 ? 2.5 : norm <= 6 ? 5 : 10;
      const step = niceNorm * pow10;
      const snappedLo = isPct ? Math.max(0, Math.floor(lo / step) * step) : Math.floor(lo / step) * step;
      let snappedHi = Math.ceil(hi / step) * step;
      if (snappedHi <= snappedLo) snappedHi = snappedLo + step * 4;
      const ticks = [];
      for (let v = snappedLo; v <= snappedHi + step * 0.001 && ticks.length < 9; v += step) {
        ticks.push(Number(v.toFixed(4)));
      }
      return { lo: ticks[0], hi: ticks[ticks.length - 1], step, ticks };
    }

    /** 根据步长自适应格式化精细刻度值，确保相邻刻度永不因过度取整而雷同。 */
    function fmtFineAxisVal(v, step, isPct) {
      if (isPct) {
        return step < 2 ? `${Number(v).toFixed(1)}%` : `${Math.round(v)}%`;
      }
      const n = Number(v) || 0;
      const abs = Math.abs(n);
      const sign = n < 0 ? "-" : "";
      if (abs >= 1_000_000) {
        const dec = step < 100_000 ? 2 : 1;
        return `${sign}${(abs / 1_000_000).toFixed(dec)}M`;
      }
      if (abs >= 1_000) {
        const dec = step < 200 ? 2 : (step < 1000 ? 1 : (abs < 10_000 ? 1 : 0));
        return `${sign}${(abs / 1_000).toFixed(dec)}K`;
      }
      return `${sign}${Math.round(abs)}`;
    }

    /** 近 8H 股票级实时分时绘图器（自适应精细刻度 + 整点双轴网格 + 8H 起点基准线 + 高低极值 + 压力双线 + 三色底柱）。 */
