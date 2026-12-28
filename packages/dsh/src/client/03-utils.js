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
    function renderLiveStockCanvas(canvas, opts = {}) {
      const t0 = typeof performance !== "undefined" ? performance.now() : 0;
      const pts = Array.isArray(opts.points) ? opts.points : [];
      const metric = opts.metric === "pressure" ? "pressure" : "saved";
      const hoverX = opts.hoverX != null ? Number(opts.hoverX) : null;
      const softCeil = Number(opts.pressureCeiling) || CLIENT_FALLBACKS.softCeiling;
      const windowMs = Math.max(60 * 1000, Number(opts.windowMs) || (8 * 3600 * 1000));
      const prep = prepHiDpiCanvas(canvas, opts.width, opts.height || 240);
      if (!prep) return null;
      const { ctx2d, w, h } = prep;
      const th = readCanvasTheme(canvas);
      const isNet = metric !== "pressure";
      const lineCol = isNet ? th.ok : th.acc;

      const padL = 8, padR = 64, padT = 14, padB = 24;
      const plotW = Math.max(40, w - padL - padR);
      const plotH = Math.max(40, h - padT - padB);
      const volH = 42;
      const mainH = Math.max(48, plotH - volH - 6);

      if (pts.length === 0) {
        ctx2d.strokeStyle = th.line;
        for (let g = 0; g <= 4; g++) {
          const y = padT + (mainH * g) / 4;
          ctx2d.beginPath(); ctx2d.moveTo(padL, Math.round(y) + 0.5); ctx2d.lineTo(padL + plotW, Math.round(y) + 0.5); ctx2d.stroke();
        }
        ctx2d.fillStyle = th.ink3;
        ctx2d.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx2d.textAlign = "center";
        ctx2d.textBaseline = "middle";
        ctx2d.fillText(opts.emptyLabel || "", padL + plotW / 2, padT + mainH / 2);
        return { hoverInfo: null, drawMs: 0.1, stats: null };
      }

      const vals = pts.map((p) => (isNet ? Number(p.cumSaved) || 0 : (Number(p.maxPressure) || 0) * 100));
      const avgVals = !isNet ? pts.map((p) => (Number(p.avgPressure) || 0) * 100) : null;
      const allYVals = avgVals ? [...vals, ...avgVals.filter((v) => v > 0)] : vals;
      const rawMin = Math.min(...allYVals), rawMax = Math.max(...allYVals);
      const axis = computeFineYAxis(rawMin, rawMax, { isPct: !isNet, softCeilPct: softCeil * 100 });
      const { lo, hi, step, ticks } = axis;

      const firstTs = Number(pts[0].ts) || 0;
      const lastTs = Number(pts[pts.length - 1].ts) || firstTs;
      const winEnd = Math.max(lastTs, Number(opts.windowEndMs) || lastTs);
      const dataSpan = Math.max(0, winEnd - firstTs);
      const winStart = dataSpan >= windowMs * 0.45
        ? (winEnd - windowMs)
        : Math.min(firstTs, winEnd - Math.max(60 * 1000, dataSpan));
      const effSpan = Math.max(60 * 1000, winEnd - winStart);
      const xOfTs = (ts) => padL + clampNum(((Number(ts) || winStart) - winStart) / effSpan, 0, 1) * plotW;
      const xOf = (i) => (pts.length === 1 ? padL + plotW * 0.96 : xOfTs(pts[i].ts));
      const yOf = (v) => padT + mainH - ((v - lo) / Math.max(1e-6, hi - lo)) * mainH;
      const fmtY = (v) => fmtFineAxisVal(v, step, !isNet);
      const fmtClock = (ms) => {
        const d = new Date(Number(ms) || 0), p = (x) => String(x).padStart(2, "0");
        return `${p(d.getHours())}:${p(d.getMinutes())}`;
      };

      // 1) 垂直整点时间网格线（按 8H 整点每 1H 细分，短窗自适应 30m/15m/5m/1m）
      const xStepCandidates = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 3600_000, 2 * 3600_000];
      const targetXTicks = plotW >= 460 ? 8 : (plotW >= 320 ? 6 : 4);
      const xStepMs = xStepCandidates.find((s) => effSpan / s <= targetXTicks + 1) || 2 * 3600_000;
      const firstGridTs = Math.ceil(winStart / xStepMs) * xStepMs;
      const volTop = padT + mainH + 6;
      const xTicks = [];
      for (let t = firstGridTs; t < winEnd - xStepMs * 0.25 && xTicks.length < 12; t += xStepMs) {
        xTicks.push(t);
      }
      ctx2d.save();
      ctx2d.strokeStyle = th.line;
      ctx2d.globalAlpha = 0.55;
      ctx2d.lineWidth = 1;
      ctx2d.setLineDash([2, 3]);
      for (const tsTick of xTicks) {
        const tx = Math.round(xOfTs(tsTick)) + 0.5;
        ctx2d.beginPath();
        ctx2d.moveTo(tx, padT);
        ctx2d.lineTo(tx, volTop + volH);
        ctx2d.stroke();
      }
      ctx2d.restore();

      // 2) 横向精细网格（5~6 档 niceStep + 右轴刻度短线与精标）
      ctx2d.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textAlign = "left";
      ctx2d.textBaseline = "middle";
      for (let ti = 0; ti < ticks.length; ti++) {
        const tv = ticks[ti];
        const y = Math.round(yOf(tv)) + 0.5;
        ctx2d.strokeStyle = th.line;
        ctx2d.globalAlpha = ti === 0 || ti === ticks.length - 1 ? 0.9 : 0.6;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        ctx2d.moveTo(padL, y);
        ctx2d.lineTo(padL + plotW, y);
        ctx2d.stroke();
        // 右轴精细短刻度线
        ctx2d.globalAlpha = 0.9;
        ctx2d.beginPath();
        ctx2d.moveTo(padL + plotW, y);
        ctx2d.lineTo(padL + plotW + 3, y);
        ctx2d.stroke();
        ctx2d.globalAlpha = 1;
        ctx2d.fillStyle = th.ink3;
        ctx2d.fillText(fmtY(tv), padL + plotW + 6, y);
      }
      // 右侧纵轴细边线
      ctx2d.strokeStyle = th.line;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(Math.round(padL + plotW) + 0.5, padT);
      ctx2d.lineTo(Math.round(padL + plotW) + 0.5, volTop + volH);
      ctx2d.stroke();

      // 3) 8H 起点基准虚线（类似股票开盘/昨收参考线）
      const baseV = vals[0];
      const baseY = yOf(baseV);
      if (baseY >= padT + 4 && baseY <= padT + mainH - 4) {
        ctx2d.save();
        ctx2d.setLineDash([2, 3]);
        ctx2d.strokeStyle = th.ink3;
        ctx2d.globalAlpha = 0.5;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath(); ctx2d.moveTo(padL, baseY); ctx2d.lineTo(padL + plotW, baseY); ctx2d.stroke();
        ctx2d.restore();
        ctx2d.fillStyle = th.ink3;
        ctx2d.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx2d.textAlign = "left";
        ctx2d.textBaseline = "bottom";
        ctx2d.fillText(t("ui.start", { v: fmtY(baseV) }), padL + 3, Math.max(padT + 11, baseY - 2));
      }

      // 4) 压力模式软阈值虚线（在视域内绘制并带清晰微标签）
      if (!isNet && softCeil * 100 >= lo && softCeil * 100 <= hi) {
        const yCeil = yOf(softCeil * 100);
        ctx2d.save();
        ctx2d.strokeStyle = th.warn;
        ctx2d.lineWidth = 1.2;
        ctx2d.setLineDash([4, 3]);
        ctx2d.beginPath(); ctx2d.moveTo(padL, yCeil); ctx2d.lineTo(padL + plotW, yCeil); ctx2d.stroke();
        ctx2d.restore();
        ctx2d.fillStyle = th.warn;
        ctx2d.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx2d.textAlign = "right";
        ctx2d.textBaseline = "bottom";
        ctx2d.fillText(t("ui.softCeil", { pct: Math.round(softCeil * 100) }), padL + plotW - 4, Math.max(padT + 11, yCeil - 2));
      }

      // 5) 主图与底部活跃脉搏区清晰分割线
      ctx2d.strokeStyle = th.line;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(padL, Math.round(volTop) + 0.5);
      ctx2d.lineTo(padL + plotW, Math.round(volTop) + 0.5);
      ctx2d.stroke();

      // 6) 底部三色活跃脉冲柱（柔和轮次活跃 + 蓝色换页 + 青色瘦身）
      const maxTurn = Math.max(1, ...pts.map((p) => Number(p.turnEvt) || 0));
      const maxOp = Math.max(1, ...pts.map((p) => (Number(p.pageEvt) || 0) + (Number(p.pruneEvt) || 0)));
      const hasTurn = pts.some((p) => (Number(p.turnEvt) || 0) > 0);
      const hasOp = pts.some((p) => (Number(p.pageEvt) || 0) + (Number(p.pruneEvt) || 0) > 0);
      const barW = Math.max(2, Math.min(6, (plotW / Math.max(24, pts.length)) * 0.65));
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i], x = xOf(i);
        const tv = Number(p.turnEvt) || 0;
        const pv = Number(p.pageEvt) || 0;
        const prv = Number(p.pruneEvt) || 0;
        if (tv > 0) {
          const bh = Math.max(3, (tv / maxTurn) * (volH - 8) * 0.65);
          ctx2d.fillStyle = th.ink3;
          ctx2d.globalAlpha = 0.28;
          ctx2d.fillRect(x - barW / 2, volTop + volH - bh, barW, bh);
        }
        if (pv > 0) {
          const bh = Math.max(5, (pv / maxOp) * (volH - 5));
          ctx2d.fillStyle = th.acc;
          ctx2d.globalAlpha = 0.9;
          ctx2d.fillRect(x - barW / 2, volTop + volH - bh, barW, bh);
        }
        if (prv > 0) {
          const bh = Math.max(5, (prv / maxOp) * (volH - 5));
          ctx2d.fillStyle = "#06b6d4";
          ctx2d.globalAlpha = 0.9;
          ctx2d.fillRect(x - barW / 2 + (pv > 0 ? 1.5 : 0), volTop + volH - bh, barW, bh);
        }
      }
      ctx2d.globalAlpha = 1;
      // 底部脉搏区右侧标尺
      ctx2d.fillStyle = th.ink3;
      ctx2d.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textAlign = "left";
      ctx2d.textBaseline = "top";
      ctx2d.fillText(hasOp ? t("ui.timesUnit", { n: maxOp }) : (hasTurn ? t("ui.turnsUnit", { n: maxTurn }) : t("ui.pulse")), padL + plotW + 6, volTop + 4);

      // 7) 渐变面积填充
      const grad = ctx2d.createLinearGradient(0, padT, 0, padT + mainH);
      grad.addColorStop(0, lineCol);
      grad.addColorStop(1, "transparent");
      ctx2d.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const x = xOf(i), y = yOf(vals[i]);
        if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
      }
      ctx2d.lineTo(xOf(pts.length - 1), padT + mainH);
      ctx2d.lineTo(xOf(0), padT + mainH);
      ctx2d.closePath();
      ctx2d.save();
      ctx2d.globalAlpha = 0.16;
      ctx2d.fillStyle = grad;
      ctx2d.fill();
      ctx2d.restore();

      // 8) 压力模式次曲线（活跃会话均值压力虚线）
      if (avgVals && avgVals.some((v, i) => v > 0 && Math.abs(v - vals[i]) >= 0.4)) {
        ctx2d.save();
        ctx2d.setLineDash([4, 3]);
        ctx2d.strokeStyle = th.ink2;
        ctx2d.globalAlpha = 0.72;
        ctx2d.lineWidth = 1.4;
        ctx2d.beginPath();
        for (let i = 0; i < pts.length; i++) {
          const x = xOf(i), y = yOf(avgVals[i]);
          if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
        }
        ctx2d.stroke();
        ctx2d.restore();
      }

      // 9) 主折线
      ctx2d.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const x = xOf(i), y = yOf(vals[i]);
        if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
      }
      ctx2d.strokeStyle = lineCol;
      ctx2d.lineWidth = 2;
      ctx2d.lineJoin = "round";
      ctx2d.stroke();

      // 10) 区间最高/最低极值点标注（存在真实波动时清晰标出）
      let maxI = 0, minI = 0;
      for (let i = 1; i < vals.length; i++) {
        if (vals[i] > vals[maxI]) maxI = i;
        if (vals[i] < vals[minI]) minI = i;
      }
      const pMaxV = vals[maxI], pMinV = vals[minI];
      if (pMaxV - pMinV > (isNet ? 10 : 0.2)) {
        const drawExt = (idx, prefix, above) => {
          const ex = xOf(idx), ey = yOf(vals[idx]);
          ctx2d.beginPath();
          ctx2d.arc(ex, ey, 2.8, 0, Math.PI * 2);
          ctx2d.fillStyle = lineCol;
          ctx2d.fill();
          ctx2d.fillStyle = th.ink2;
          ctx2d.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx2d.textAlign = ex > padL + plotW * 0.72 ? "right" : (ex < padL + plotW * 0.22 ? "left" : "center");
          ctx2d.textBaseline = above ? "bottom" : "top";
          ctx2d.fillText(`${prefix} ${fmtY(vals[idx])}`, ex, above ? Math.max(padT + 10, ey - 5) : Math.min(padT + mainH - 10, ey + 5));
        };
        drawExt(maxI, t("ui.high"), true);
        if (Math.abs(xOf(minI) - xOf(maxI)) > 36) drawExt(minI, t("ui.low"), false);
      }

      // 11) 最新价位虚线 + 右侧圆角高亮徽标 + 发光脉动尾点
      const lastV = vals[vals.length - 1], lastX = xOf(pts.length - 1), lastY = yOf(lastV);
      ctx2d.save();
      ctx2d.setLineDash([4, 3]);
      ctx2d.strokeStyle = lineCol;
      ctx2d.globalAlpha = 0.65;
      ctx2d.beginPath(); ctx2d.moveTo(padL, lastY); ctx2d.lineTo(padL + plotW, lastY); ctx2d.stroke();
      ctx2d.restore();

      const tagW = 58, tagH = 19, tagX = padL + plotW + 3;
      const tagY = clampNum(lastY - tagH / 2, padT, padT + mainH - tagH);
      ctx2d.fillStyle = lineCol;
      drawRoundRect(ctx2d, tagX, tagY, tagW, tagH, 4);
      ctx2d.fill();
      ctx2d.fillStyle = "#ffffff";
      ctx2d.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textAlign = "center";
      ctx2d.textBaseline = "middle";
      ctx2d.fillText(fmtY(lastV), tagX + tagW / 2, tagY + tagH / 2 + 0.5);

      ctx2d.beginPath(); ctx2d.arc(lastX, lastY, 6.5, 0, Math.PI * 2); ctx2d.fillStyle = lineCol; ctx2d.globalAlpha = 0.25; ctx2d.fill();
      ctx2d.globalAlpha = 1;
      ctx2d.beginPath(); ctx2d.arc(lastX, lastY, 3.2, 0, Math.PI * 2); ctx2d.fillStyle = lineCol; ctx2d.fill();

      // 12) 底部精细时间轴（整点刻度 + 右端「实时」）
      ctx2d.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.fillStyle = th.ink3;
      ctx2d.textBaseline = "top";
      ctx2d.textAlign = "left";
      ctx2d.fillText(fmtClock(winStart), padL, h - 17);
      let prevLblRight = padL + 42;
      const liveLblLeft = padL + plotW - 36;
      for (const tsTick of xTicks) {
        const tx = xOfTs(tsTick);
        if (tx - 20 > prevLblRight && tx + 20 < liveLblLeft) {
          ctx2d.textAlign = "center";
          ctx2d.fillText(fmtClock(tsTick), tx, h - 17);
          prevLblRight = tx + 22;
        }
      }
      ctx2d.textAlign = "right";
      ctx2d.fillStyle = lineCol;
      ctx2d.fillText(opts.liveLabel || fmtClock(winEnd), padL + plotW, h - 17);

      // 13) 十字准星 + 画布内悬浮读数卡片（含较起点涨跌与事件数）
      let hoverInfo = null;
      if (hoverX != null && hoverX >= padL && hoverX <= padL + plotW) {
        let idx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < pts.length; i++) {
          const d = Math.abs(xOf(i) - hoverX);
          if (d < bestDist) { bestDist = d; idx = i; }
        }
        const pt = pts[idx], hx = xOf(idx), hy = yOf(vals[idx]);
        ctx2d.save();
        ctx2d.setLineDash([3, 3]);
        ctx2d.strokeStyle = th.ink3;
        ctx2d.beginPath();
        ctx2d.moveTo(hx, padT); ctx2d.lineTo(hx, volTop + volH);
        ctx2d.moveTo(padL, hy); ctx2d.lineTo(padL + plotW, hy);
        ctx2d.stroke();
        ctx2d.restore();
        ctx2d.beginPath(); ctx2d.arc(hx, hy, 4, 0, Math.PI * 2);
        ctx2d.fillStyle = th.card; ctx2d.fill();
        ctx2d.strokeStyle = lineCol; ctx2d.lineWidth = 2; ctx2d.stroke();
        const deltaBase = vals[idx] - baseV;
        const deltaTxt = isNet
          ? fmtSignedTok(deltaBase)
          : `${deltaBase >= 0 ? "+" : ""}${deltaBase.toFixed(1)}%`;
        const evParts = [];
        if ((Number(pt.pageEvt) || 0) > 0) evParts.push(`${t("ui.page")} ${pt.pageEvt}`);
        if ((Number(pt.pruneEvt) || 0) > 0) evParts.push(`${t("ui.prune")} ${pt.pruneEvt}`);
        if ((Number(pt.turnEvt) || 0) > 0) evParts.push(t("ui.turnsSp", { n: pt.turnEvt }));
        const avgHint = !isNet && avgVals && avgVals[idx] > 0 && Math.abs(avgVals[idx] - vals[idx]) >= 0.4
          ? t("ui.avgPct", { v: avgVals[idx].toFixed(1) })
          : "";
        const evTxt = evParts.length ? ` · ${evParts.join("/")}` : "";
        drawCanvasReadout(
          ctx2d,
          `${fmtClock(pt.ts)} | ${fmtY(vals[idx])}${avgHint} (${deltaTxt})${evTxt}`,
          hx, padT + 2, padL, plotW, th
        );
        hoverInfo = { idx, point: pt, val: vals[idx], x: hx, y: hy };
      }
      const drawMs = typeof performance !== "undefined" ? Math.max(0.1, Number((performance.now() - t0).toFixed(2))) : 0.2;
      return {
        hoverInfo,
        drawMs,
        stats: {
          min: pMinV,
          max: pMaxV,
          start: baseV,
          last: lastV,
          delta: lastV - baseV,
          step,
        },
      };
    }

    function calcStacked24hWidth(viewportW, bucketCount = 144) {
      const vw = Math.max(200, Math.floor(Number(viewportW) || 460));
      return Math.max(vw * 3, Math.max(144, Number(bucketCount) || 144) * 9);
    }

    /** 旧后端未返回 buckets24h 时的前端无感降级合成：用 cockpit timeline.buckets + live-pulse globalPoints 铺满 24H×10m（144 桶）。 */
    function synthesize24hBucketsFallback(timelineBuckets, globalPoints, nowMs = Date.now()) {
      const STEP_MS = 10 * 60 * 1000;
      const COUNT = 144;
      const endMs = Math.ceil(nowMs / STEP_MS) * STEP_MS;
      const originMs = endMs - COUNT * STEP_MS;
      const out = Array.from({ length: COUNT }, (_, i) => ({
        startMs: originMs + i * STEP_MS,
        endMs: originMs + (i + 1) * STEP_MS,
        pageTok: 0,
        pruneTok: 0,
        recallTok: 0,
        gateChecks: 0,
        pageEvt: 0,
        pruneEvt: 0,
        maxPressure: 0,
        avgPressure: 0,
      }));
      const idxOf = (ts) => {
        const t = Number(ts) || 0;
        if (t < originMs || t > endMs) return -1;
        const idx = Math.floor((t - originMs) / STEP_MS);
        return idx >= COUNT ? COUNT - 1 : idx;
      };
      if (Array.isArray(timelineBuckets)) {
        for (const tb of timelineBuckets) {
          const s = Number(tb && tb.startMs) || 0;
          const e = Number(tb && tb.endMs) || s;
          if (e < originMs || s > endMs) continue;
          const i0 = Math.max(0, Math.floor((Math.max(s, originMs) - originMs) / STEP_MS));
          const i1 = Math.min(COUNT - 1, Math.floor((Math.max(s, Math.min(e - 1, endMs - 1)) - originMs) / STEP_MS));
          const slots = Math.max(1, i1 - i0 + 1);
          const pShare = Math.round((Number(tb.pageTok) || 0) / slots);
          const prShare = Math.round((Number(tb.pruneTok) || 0) / slots);
          const gShare = Math.round((Number(tb.gateChecks) || 0) / slots);
          const rcShare = Math.round(((Number(tb.recallInj) || 0) * 180) / slots);
          for (let k = i0; k <= i1; k++) {
            out[k].pageTok += pShare;
            out[k].pruneTok += prShare;
            out[k].gateChecks += gShare;
            out[k].recallTok += rcShare;
          }
        }
      }
      if (Array.isArray(globalPoints)) {
        for (const p of globalPoints) {
          const bi = idxOf(p && p.ts);
          if (bi < 0) continue;
          const mp = Number(p.maxPressure) || 0;
          const ap = Number(p.avgPressure) || mp;
          if (mp > out[bi].maxPressure) out[bi].maxPressure = mp;
          if (ap > 0) out[bi].avgPressure = out[bi].avgPressure > 0 ? Number(((out[bi].avgPressure + ap) * 0.5).toFixed(4)) : ap;
          out[bi].pageEvt += Number(p.pageEvt) || 0;
          out[bi].pruneEvt += Number(p.pruneEvt) || 0;
          out[bi].gateChecks = Math.max(out[bi].gateChecks, Number(p.turnEvt) || 0);
        }
      }
      return out;
    }

    /**
     * 8H 视口 × 24H 横向可滚动细粒度（10m × 144 桶）堆叠柱状图绘图器：
     *   - mainCanvas：总宽 3×viewportW（严格保证 1 屏 = 8H = 48 根细柱，横向滚动看完整 24H）
     *   - axisCanvas：右侧固定 Y 轴画布（1:1 真实 58px 高分屏，横向滚动时纵轴刻度始终清晰可见）
     */
    function renderLiveStacked24hCanvas(mainCanvas, axisCanvas, opts = {}) {
      const t0 = typeof performance !== "undefined" ? performance.now() : 0;
      const buckets = Array.isArray(opts.buckets) ? opts.buckets : [];
      const metric = opts.metric === "pressure" ? "pressure" : "saved";
      const viewportW = Math.max(200, Math.floor(Number(opts.viewportW) || 460));
      const h = Math.max(140, Math.floor(Number(opts.height) || 226));
      const axisW = 58;
      const softCeil = Number(opts.pressureCeiling) || CLIENT_FALLBACKS.softCeiling;
      const hoverX = opts.hoverX != null ? Number(opts.hoverX) : null;
      const totalW = calcStacked24hWidth(viewportW, buckets.length || 144);

      const prepMain = prepHiDpiCanvas(mainCanvas, totalW, h, 200);
      const prepAxis = axisCanvas ? prepHiDpiCanvas(axisCanvas, axisW, h, 40) : null;
      if (!prepMain) return null;
      const ctx = prepMain.ctx2d;
      const th = readCanvasTheme(mainCanvas);
      const isNet = metric !== "pressure";

      const padL = 8, padR = 10, padT = 14, padB = 22;
      const plotW = Math.max(120, totalW - padL - padR);
      const plotH = Math.max(60, h - padT - padB);

      const fmtClock = (ms) => {
        const d = new Date(Number(ms) || 0), p = (x) => String(x).padStart(2, "0");
        return `${p(d.getHours())}:${p(d.getMinutes())}`;
      };

      if (!buckets.length) {
        ctx.strokeStyle = th.line;
        for (let g = 0; g <= 4; g++) {
          const y = Math.round(padT + (plotH * g) / 4) + 0.5;
          ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
        }
        if (prepAxis) {
          const ax = prepAxis.ctx2d;
          ax.strokeStyle = th.line;
          ax.beginPath(); ax.moveTo(0.5, padT); ax.lineTo(0.5, padT + plotH); ax.stroke();
        }
        ctx.fillStyle = th.ink3;
        ctx.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const msg = opts.emptyLabel || "";
        ctx.fillText(msg, Math.min(viewportW * 0.5, padL + plotW * 0.5), padT + plotH / 2);
        if (plotW > viewportW * 1.4) {
          ctx.fillText(msg, padL + plotW - viewportW * 0.5, padT + plotH / 2);
        }
        return { totalW, hoverInfo: null, drawMs: 0.1 };
      }

      // 1) 计算纵轴精细刻度（统一 24H 标尺，横向滚动时刻度恒定不跳动）
      let maxVal = 0;
      if (isNet) {
        for (const b of buckets) {
          const tot = (Number(b.pageTok) || 0) + (Number(b.pruneTok) || 0) + (Number(b.recallTok) || 0);
          if (tot > maxVal) maxVal = tot;
        }
        maxVal = Math.max(2000, maxVal);
      } else {
        for (const b of buckets) {
          const p = (Number(b.maxPressure) || 0) * 100;
          if (p > maxVal) maxVal = p;
        }
        maxVal = Math.max(softCeil * 100 + 12, Math.min(100, maxVal + 6));
      }
      const axis = computeFineYAxis(0, maxVal, { isPct: !isNet, softCeilPct: softCeil * 100 });
      const lo = 0;
      const hi = Math.max(axis.hi, isNet ? 2000 : 50);
      const step = axis.step;
      const ticks = axis.ticks.filter((v) => v >= 0);
      const yOf = (v) => padT + plotH - (clampNum(v, lo, hi) / Math.max(1e-6, hi)) * plotH;
      const fmtY = (v) => fmtFineAxisVal(v, step, !isNet);

      const slotW = plotW / buckets.length;
      const barW = Math.max(3, Math.min(11, slotW * 0.68));
      const xCenter = (i) => padL + (i + 0.5) * slotW;

      // 2) 垂直整点时间网格（每 1H 实/虚网格 + 半小时微刻度，覆盖完整 24H）
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        const d = new Date(Number(b.startMs) || 0);
        const mins = d.getMinutes();
        const xLeft = Math.round(padL + i * slotW) + 0.5;
        if (mins === 0) {
          ctx.save();
          ctx.strokeStyle = th.line;
          ctx.globalAlpha = 0.62;
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(xLeft, padT);
          ctx.lineTo(xLeft, padT + plotH);
          ctx.stroke();
          ctx.restore();
          // 底部整点小时刻度（每 1H 标注，24H 全部精确可见）
          ctx.fillStyle = th.ink3;
          ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.textAlign = i === 0 ? "left" : "center";
          ctx.textBaseline = "top";
          ctx.fillText(fmtClock(b.startMs), xLeft, padT + plotH + 5);
        } else if (mins === 30) {
          ctx.strokeStyle = th.line;
          ctx.globalAlpha = 0.45;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(xLeft, padT + plotH);
          ctx.lineTo(xLeft, padT + plotH + 3);
          ctx.stroke();
        }
      }
      // 最右端「实时」标记
      ctx.fillStyle = isNet ? th.ok : th.acc;
      ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "right";
      ctx.textBaseline = "top";
      ctx.fillText(opts.liveLabel || t("ui.live"), padL + plotW, padT + plotH + 5);

      // 3) 横向精细网格线（主画布）+ 固定右侧纵轴（axisCanvas）
      for (let ti = 0; ti < ticks.length; ti++) {
        const tv = ticks[ti];
        const y = Math.round(yOf(tv)) + 0.5;
        ctx.strokeStyle = th.line;
        ctx.globalAlpha = ti === 0 ? 0.95 : 0.58;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      if (prepAxis) {
        const ax = prepAxis.ctx2d;
        ax.strokeStyle = th.line;
        ax.lineWidth = 1;
        ax.beginPath();
        ax.moveTo(0.5, padT);
        ax.lineTo(0.5, padT + plotH);
        ax.stroke();
        ax.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
        ax.textAlign = "left";
        ax.textBaseline = "middle";
        for (const tv of ticks) {
          const y = Math.round(yOf(tv)) + 0.5;
          ax.strokeStyle = th.line;
          ax.beginPath();
          ax.moveTo(0.5, y);
          ax.lineTo(4, y);
          ax.stroke();
          ax.fillStyle = th.ink3;
          ax.fillText(fmtY(tv), 6, y);
        }
      }

      // 4) 压力模式：42% 软阈值参考虚线
      if (!isNet && softCeil * 100 <= hi) {
        const yCeil = yOf(softCeil * 100);
        ctx.save();
        ctx.strokeStyle = th.warn;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(padL, yCeil);
        ctx.lineTo(padL + plotW, yCeil);
        ctx.stroke();
        ctx.restore();
        if (prepAxis) {
          const ax = prepAxis.ctx2d;
          const tagY = clampNum(yCeil - 9, padT, padT + plotH - 18);
          ax.fillStyle = th.warn;
          drawRoundRect(ax, 3, tagY, axisW - 6, 17, 4);
          ax.fill();
          ax.fillStyle = "#ffffff";
          ax.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
          ax.textAlign = "center";
          ax.textBaseline = "middle";
          ax.fillText(`${Math.round(softCeil * 100)}%`, 3 + (axisW - 6) / 2, tagY + 9);
        }
      }

      // 5) 细粒度堆叠柱绘制
      const colPage = th.ok;
      const colPrune = "#06b6d4";
      const colRecall = "#8b5cf6";

      if (isNet) {
        for (let i = 0; i < buckets.length; i++) {
          const b = buckets[i];
          const cx = xCenter(i);
          const x = cx - barW / 2;
          const pTok = Math.max(0, Number(b.pageTok) || 0);
          const prTok = Math.max(0, Number(b.pruneTok) || 0);
          const rcTok = Math.max(0, Number(b.recallTok) || 0);
          const turns = Math.max(0, Number(b.gateChecks) || 0);
          const tot = pTok + prTok + rcTok;

          if (tot > 0) {
            let curBase = 0;
            const segs = [
              { v: pTok, col: colPage },
              { v: prTok, col: colPrune },
              { v: rcTok, col: colRecall },
            ].filter((s) => s.v > 0);
            for (let si = 0; si < segs.length; si++) {
              const s = segs[si];
              const yBottom = yOf(curBase);
              const yTop = yOf(curBase + s.v);
              const segH = Math.max(2, yBottom - yTop);
              ctx.fillStyle = s.col;
              if (si === segs.length - 1) {
                drawRoundRect(ctx, x, yBottom - segH, barW, segH, [2, 2, 0, 0]);
                ctx.fill();
              } else {
                ctx.fillRect(x, yBottom - segH, barW, segH);
              }
              curBase += s.v;
            }
          } else if (turns > 0) {
            // 有活跃对话轮次但暂无换页时，画低矮活跃基点区分「有对话」与「空闲」
            const pipH = clampNum(3 + Math.log2(turns + 1) * 2.2, 3, 12);
            ctx.fillStyle = th.ink3;
            ctx.globalAlpha = 0.36;
            drawRoundRect(ctx, x, padT + plotH - pipH, barW, pipH, [2, 2, 0, 0]);
            ctx.fill();
            ctx.globalAlpha = 1;
          }
        }
      } else {
        // 压力模式：细粒度压力分时柱（健康绿 / 近阈橙 / 超50%红）+ 峰值平滑连接线
        const linePts = [];
        for (let i = 0; i < buckets.length; i++) {
          const b = buckets[i];
          const pPct = (Number(b.maxPressure) || 0) * 100;
          const cx = xCenter(i);
          const x = cx - barW / 2;
          if (pPct > 0) {
            const yTop = yOf(pPct);
            const bh = Math.max(3, padT + plotH - yTop);
            const col = pPct >= 50 ? th.crit : (pPct >= softCeil * 100 ? th.warn : th.ok);
            ctx.fillStyle = col;
            ctx.globalAlpha = 0.72;
            drawRoundRect(ctx, x, padT + plotH - bh, barW, bh, [2, 2, 0, 0]);
            ctx.fill();
            ctx.globalAlpha = 1;
            linePts.push({ x: cx, y: yTop });
          }
        }
        if (linePts.length >= 2) {
          ctx.beginPath();
          for (let k = 0; k < linePts.length; k++) {
            if (k === 0) ctx.moveTo(linePts[k].x, linePts[k].y);
            else ctx.lineTo(linePts[k].x, linePts[k].y);
          }
          ctx.strokeStyle = th.acc;
          ctx.lineWidth = 1.6;
          ctx.lineJoin = "round";
          ctx.stroke();
        }
      }

      // 6) 悬浮高亮柱带 + 读数框
      let hoverInfo = null;
      if (hoverX != null && hoverX >= padL && hoverX <= padL + plotW) {
        const idx = clampNum(Math.floor((hoverX - padL) / slotW), 0, buckets.length - 1);
        const b = buckets[idx];
        const cx = xCenter(idx);
        ctx.fillStyle = th.acc;
        ctx.globalAlpha = 0.1;
        ctx.fillRect(padL + idx * slotW, padT, slotW, plotH);
        ctx.globalAlpha = 1;

        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = th.ink3;
        ctx.beginPath();
        ctx.moveTo(cx, padT);
        ctx.lineTo(cx, padT + plotH);
        ctx.stroke();
        ctx.restore();

        const spanLbl = `${fmtClock(b.startMs)}–${fmtClock(b.endMs)}`;
        let readout = "";
        if (isNet) {
          const parts = [];
          if (b.pageTok > 0) parts.push(`${t("ui.page")} ${fmtTok(b.pageTok)}`);
          if (b.pruneTok > 0) parts.push(`${t("ui.prune")} ${fmtTok(b.pruneTok)}`);
          if (b.recallTok > 0) parts.push(`${t("ui.recall")} ${fmtTok(b.recallTok)}`);
          if (b.gateChecks > 0) parts.push(t("ui.turnsSp", { n: b.gateChecks }));
          readout = `${spanLbl} | ${parts.length ? parts.join(" · ") : t("ui.idle")}`;
        } else {
          readout = b.maxPressure > 0
            ? `${spanLbl} | ${t("ui.peakAvg", { max: (b.maxPressure * 100).toFixed(1), avg: (b.avgPressure * 100).toFixed(1) })}${b.gateChecks ? ` · ${t("ui.turnsSp", { n: b.gateChecks })}` : ""}`
            : `${spanLbl} | ${t("ui.noPressure")}`;
        }
        drawCanvasReadout(ctx, readout, cx, padT + 2, padL, plotW, th);
        hoverInfo = { idx, bucket: b, x: cx };
      }

      const drawMs = typeof performance !== "undefined" ? Math.max(0.1, Number((performance.now() - t0).toFixed(2))) : 0.2;
      return { totalW, hoverInfo, drawMs };
    }

    /** 7天 / 30天 / 全部 历史分桶圆角柱状 + 演进折线绘图器（1:1 对齐 v5 原型）。 */
    function renderTrendBarsCanvas(canvas, opts = {}) {
      const t0 = typeof performance !== "undefined" ? performance.now() : 0;
      const buckets = Array.isArray(opts.buckets) ? opts.buckets : [];
      const range = opts.range || "7d";
      const hoverX = opts.hoverX != null ? Number(opts.hoverX) : null;
      const prep = prepHiDpiCanvas(canvas, opts.width, opts.height || 240);
      if (!prep) return null;
      const { ctx2d, w, h } = prep;
      const th = readCanvasTheme(canvas);
      const lineCol = th.ok;

      const padL = 8, padR = 54, padT = 14, padB = 24;
      const plotW = Math.max(40, w - padL - padR);
      const plotH = Math.max(40, h - padT - padB);

      if (!buckets.length) {
        ctx2d.fillStyle = th.ink3;
        ctx2d.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx2d.textAlign = "center";
        ctx2d.textBaseline = "middle";
        ctx2d.fillText(opts.emptyLabel || "", padL + plotW / 2, padT + plotH / 2);
        return { hoverInfo: null, drawMs: 0.1 };
      }

      const totals = buckets.map((b) => (Number(b.pageTok) || 0) + (Number(b.pruneTok) || 0));
      const maxTok = Math.max(1000, ...totals) * 1.15;
      const stepW = plotW / buckets.length;
      const xOf = (i) => padL + (i + 0.5) * stepW;
      const yOf = (v) => padT + plotH - (v / maxTok) * plotH;

      ctx2d.font = "11.5px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textAlign = "left";
      ctx2d.textBaseline = "middle";
      for (let g = 0; g <= 3; g++) {
        const f = g / 3, y = padT + f * plotH, v = maxTok * (1 - f);
        ctx2d.strokeStyle = th.line;
        ctx2d.beginPath(); ctx2d.moveTo(padL, Math.round(y) + 0.5); ctx2d.lineTo(padL + plotW, Math.round(y) + 0.5); ctx2d.stroke();
        ctx2d.fillStyle = th.ink3;
        ctx2d.fillText(fmtTok(v), padL + plotW + 7, y);
      }

      let hoverIdx = -1;
      if (hoverX != null && hoverX >= padL && hoverX <= padL + plotW) {
        hoverIdx = clampNum(Math.floor((hoverX - padL) / stepW), 0, buckets.length - 1);
      }

      const barW = Math.max(4, Math.min(26, stepW * 0.48));
      for (let i = 0; i < buckets.length; i++) {
        const tot = totals[i];
        const cx = xOf(i), topY = yOf(tot), bh = Math.max(0, padT + plotH - topY);
        if (bh > 0) {
          ctx2d.fillStyle = lineCol;
          ctx2d.globalAlpha = hoverIdx === i ? 0.52 : 0.28;
          drawRoundRect(ctx2d, cx - barW / 2, topY, barW, Math.max(2, bh), [4, 4, 0, 0]);
          ctx2d.fill();
          ctx2d.globalAlpha = 1;
        }
      }

      // 趋势主折线与圆点
      ctx2d.beginPath();
      for (let i = 0; i < buckets.length; i++) {
        const x = xOf(i), y = yOf(totals[i]);
        if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
      }
      ctx2d.strokeStyle = lineCol;
      ctx2d.lineWidth = 2;
      ctx2d.stroke();
      for (let i = 0; i < buckets.length; i++) {
        if (buckets.length <= 24 || totals[i] > 0 || hoverIdx === i) {
          ctx2d.beginPath();
          ctx2d.arc(xOf(i), yOf(totals[i]), hoverIdx === i ? 4.8 : 2.8, 0, Math.PI * 2);
          ctx2d.fillStyle = lineCol;
          ctx2d.fill();
        }
      }

      // X 轴标签
      ctx2d.fillStyle = th.ink3;
      ctx2d.textBaseline = "top";
      const labelIdxs = buckets.length <= 6
        ? buckets.map((_, i) => i)
        : [0, Math.floor(buckets.length * 0.33), Math.floor(buckets.length * 0.66), buckets.length - 1];
      labelIdxs.forEach((idx, k) => {
        const b = buckets[idx];
        if (!b) return;
        ctx2d.textAlign = k === 0 ? "left" : k === labelIdxs.length - 1 ? "right" : "center";
        ctx2d.fillText(fmtBucketShortLabel(b.startMs, range, opts.granularity), xOf(idx), h - 17);
      });

      let hoverInfo = null;
      if (hoverIdx >= 0) {
        const b = buckets[hoverIdx], cx = xOf(hoverIdx);
        drawCanvasReadout(ctx2d, `${fmtBucketLabel(b.startMs, range, opts.granularity)} | ${t("ui.released", { v: fmtTok(totals[hoverIdx]) })} · ${t("ui.page")} ${fmtTok(b.pageTok || 0)}`, cx, padT + 2, padL, plotW, th);
        hoverInfo = { idx: hoverIdx, bucket: b, x: cx };
      }
      const drawMs = typeof performance !== "undefined" ? Math.max(0.1, Number((performance.now() - t0).toFixed(2))) : 0.2;
      return { hoverInfo, drawMs };
    }

    /** 单会话实时上下文主副分轨脉搏柱绘图器：
     *  - 支持可选固定滚动时间窗 opts.windowMs（10m / 30m / 8h），按真实时间等分分桶、忠实保留空闲槽位与削峰锚点；
     *  - 主轨（上部 ~68%）：圆角堆叠柱（底蓝=有效信号 + 顶橙=可折叠噪声），削峰步仅在柱顶落翠绿空心环锚点；
     *  - 副轨（下部 ~32%，共享时间 X 轴）：独立 SNR 0–100% 翠绿实线 + 随设置联动的 snrThreshold 预警底带；
     *  - 全部精确读数（含削峰释放量）仅在悬浮贯通列时于顶部单条呈现，画布零糊字。 */
    function renderSawtoothCanvas(canvas, opts = {}) {
      const rawPts = Array.isArray(opts.points) ? opts.points : [];
      const softCeil = Number(opts.softCeiling) || CLIENT_FALLBACKS.softCeiling;
      const hardCeil = Number(opts.hardCeiling) || CLIENT_FALLBACKS.hardCeiling;
      const snrFloor = clampNum(Number(opts.snrThreshold) || CLIENT_FALLBACKS.snrThreshold, 0.05, 0.95);
      const showSnr = opts.showSnr !== false;
      const hoverX = opts.hoverX != null ? Number(opts.hoverX) : null;
      const defaultCw = Math.max(1000, Number(opts.contextWindow) || CLIENT_FALLBACKS.contextWindow);
      const windowMs = Number(opts.windowMs) > 0 ? Number(opts.windowMs) : 0;
      const fbNoiseFrac = opts.fallbackNoiseFrac != null && Number.isFinite(Number(opts.fallbackNoiseFrac))
        ? clampNum(Number(opts.fallbackNoiseFrac), 0, 0.95)
        : null;
      const prep = prepHiDpiCanvas(canvas, opts.width, opts.height || 204);
      if (!prep) return null;
      const { ctx2d, w, h } = prep;
      const th = readCanvasTheme(canvas);

      const padL = 38, padR = 12, padT = 14, padB = 20;
      const plotW = Math.max(40, w - padL - padR);
      const innerH = Math.max(60, h - padT - padB);
      const gap = showSnr ? 12 : 0;
      const topH = showSnr ? Math.round((innerH - gap) * 0.68) : innerH;
      const subTop = padT + topH + gap;
      const subH = showSnr ? Math.max(34, h - padB - subTop) : 0;

      const decomposePt = (p) => {
        const totPct = clampNum((Number(p.pressure) || 0) * 100, 0, 100);
        const cw = Math.max(1000, Number(p.maxTokens) || defaultCw);
        let noisePct = 0;
        if (p.noiseTokens != null && Number.isFinite(Number(p.noiseTokens))) {
          noisePct = clampNum((Number(p.noiseTokens) / cw) * 100, 0, totPct);
        } else if (p.snr != null && Number.isFinite(Number(p.snr))) {
          noisePct = clampNum(totPct * (1 - clampNum(Number(p.snr), 0, 1)), 0, totPct);
        } else if (fbNoiseFrac != null) {
          noisePct = clampNum(totPct * fbNoiseFrac, 0, totPct);
        }
        const sigPct = Math.max(0, totPct - noisePct);
        return { totPct, sigPct, noisePct };
      };
      const isShaveEvent = (ev) => ev === "page" || ev === "page_after" || ev === "prune" || ev === "prune_after";

      let series = [];
      let hasAnyData = false;
      let winStart = 0;
      let winEnd = 0;
      if (windowMs > 0) {
        const sortedPts = rawPts
          .filter((p) => p && Number(p.ts) > 0)
          .slice()
          .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
        const nowRef = Number(opts.nowMs) || Date.now();
        const lastRawTs = sortedPts.length ? (Number(sortedPts[sortedPts.length - 1].ts) || 0) : 0;
        winEnd = opts.isLive ? Math.max(nowRef, lastRawTs) : (lastRawTs || nowRef);
        winStart = winEnd - windowMs;
        const slotCount = clampNum(Math.floor(plotW / 14), 12, 48);
        const bucketMs = windowMs / slotCount;
        series = Array.from({ length: slotCount }, (_, i) => ({
          hasData: false,
          sampled: false,
          carried: false,
          startMs: winStart + i * bucketMs,
          endMs: winStart + (i + 1) * bucketMs,
          p: null,
          totPct: 0,
          sigPct: 0,
          noisePct: 0,
          snr: null,
          endState: null,
          isShave: false,
          deltaTokens: 0,
          latestTs: 0,
        }));

        // 窗口起点之前的最近一次采样，用于前向保持（LOCF）衔接窗口左端
        let priorState = null;
        let priorSnr = null;
        let lastSampledIdx = -1;
        for (const p of sortedPts) {
          const ts = Number(p.ts) || 0;
          if (!ts || ts > winEnd + 1500) continue;
          const dec = decomposePt(p);
          const pSnr = p.snr != null && Number.isFinite(Number(p.snr)) ? Number(p.snr) : null;
          if (ts < winStart) {
            if (pSnr != null) priorSnr = pSnr;
            priorState = { totPct: dec.totPct, sigPct: dec.sigPct, noisePct: dec.noisePct, snr: pSnr != null ? pSnr : priorSnr, p };
            continue;
          }
          const bi = clampNum(Math.floor((ts - winStart) / bucketMs), 0, slotCount - 1);
          const slot = series[bi];
          const shv = isShaveEvent(p.event);
          if (shv) {
            slot.isShave = true;
            if (Number(p.deltaTokens) > 0) slot.deltaTokens += Number(p.deltaTokens);
          }
          if (!slot.sampled || dec.totPct >= slot.totPct) {
            slot.totPct = dec.totPct;
            slot.sigPct = dec.sigPct;
            slot.noisePct = dec.noisePct;
            slot.p = p;
          }
          if (ts >= slot.latestTs) {
            slot.latestTs = ts;
            if (pSnr != null) slot.snr = pSnr;
            slot.endState = {
              totPct: dec.totPct,
              sigPct: dec.sigPct,
              noisePct: dec.noisePct,
              snr: pSnr != null ? pSnr : slot.snr,
              p,
            };
          } else if (slot.snr == null && pSnr != null) {
            slot.snr = pSnr;
            if (slot.endState && slot.endState.snr == null) slot.endState.snr = pSnr;
          }
          slot.sampled = true;
          slot.hasData = true;
          hasAnyData = true;
          if (bi > lastSampledIdx) lastSampledIdx = bi;
        }

        // 前向阶梯拟合（LOCF）：采样点之间遵循前一次采样终态（含换页削峰后的回落态），确保拉大时间区间后图表连续不稀疏
        const fillEndIdx = opts.isLive ? (slotCount - 1) : (lastSampledIdx >= 0 ? lastSampledIdx : (priorState ? slotCount - 1 : -1));
        let carry = priorState;
        for (let i = 0; i <= fillEndIdx; i++) {
          const slot = series[i];
          if (slot.sampled) {
            const es = slot.endState || { totPct: slot.totPct, sigPct: slot.sigPct, noisePct: slot.noisePct, snr: slot.snr, p: slot.p };
            const effSnr = es.snr != null ? es.snr : (slot.snr != null ? slot.snr : (carry ? carry.snr : null));
            if (slot.snr == null && effSnr != null) slot.snr = effSnr;
            carry = { totPct: es.totPct, sigPct: es.sigPct, noisePct: es.noisePct, snr: effSnr, p: es.p };
          } else if (carry) {
            slot.hasData = true;
            slot.carried = true;
            slot.totPct = carry.totPct;
            slot.sigPct = carry.sigPct;
            slot.noisePct = carry.noisePct;
            slot.snr = carry.snr;
            slot.p = carry.p;
            hasAnyData = true;
          }
        }
      } else {
        // 兼容无 windowMs 的旧调用：按画布宽度自适应最近可见步数
        const maxBars = Math.max(10, Math.min(40, Math.floor(plotW / 12)));
        const pts = rawPts.length > maxBars ? rawPts.slice(-maxBars) : rawPts;
        series = pts.map((p) => {
          const dec = decomposePt(p);
          return {
            hasData: true,
            sampled: true,
            carried: false,
            startMs: Number(p.ts) || 0,
            endMs: Number(p.ts) || 0,
            p,
            totPct: dec.totPct,
            sigPct: dec.sigPct,
            noisePct: dec.noisePct,
            snr: p.snr != null && Number.isFinite(Number(p.snr)) ? Number(p.snr) : null,
            endState: null,
            isShave: isShaveEvent(p.event),
            deltaTokens: Number(p.deltaTokens) || 0,
            latestTs: Number(p.ts) || 0,
          };
        });
        hasAnyData = series.length > 0;
      }

      // 自适应纵轴（Auto-Zoom）：低压力大窗口自动放大，峰值逼近兜底/红线时自然拉入参考线
      const peakPct = series.reduce((m, s) => (s.hasData ? Math.max(m, s.totPct) : m), 0);
      const softPct = Math.round(softCeil * 100);
      const hardPct = Math.round(hardCeil * 100);
      const snrThPct = Math.round(snrFloor * 100);
      const lowRef = Math.min(softPct, hardPct);
      const hiRef = Math.max(softPct, hardPct);
      let maxPct = 60;
      let yTicks = [0, 30, 60];
      if (peakPct >= lowRef - 4) {
        maxPct = Math.min(100, Math.max(60, Math.ceil((Math.max(peakPct, hiRef) + 8) / 10) * 10));
        yTicks = [0, Math.round(maxPct / 2), maxPct];
      } else if (peakPct >= 26) {
        maxPct = Math.min(100, Math.ceil(Math.max(lowRef + 6, peakPct * 1.2) / 10) * 10);
        yTicks = [0, Math.round(maxPct / 2), maxPct];
      } else {
        const roughHi = Math.max(peakPct * 1.3, 6);
        const niceCeils = [6, 8, 10, 12, 15, 20, 25, 30, 36];
        maxPct = niceCeils.find((c) => c >= roughHi) || 40;
        const step = maxPct <= 8 ? 2 : maxPct <= 12 ? 3 : maxPct <= 15 ? 5 : maxPct <= 25 ? 5 : 10;
        yTicks = [];
        for (let v = 0; v <= maxPct + 0.001; v += step) yTicks.push(v);
        if (yTicks[yTicks.length - 1] !== maxPct) yTicks.push(maxPct);
      }

      const yPct = (pct) => padT + topH - (clampNum(pct, 0, maxPct) / Math.max(1, maxPct)) * topH;
      const ySnr = (snr) => subTop + subH - clampNum(snr, 0, 1) * subH;
      const fmtClock = (ms) => {
        const d = new Date(Number(ms) || 0), p = (x) => String(x).padStart(2, "0");
        return `${p(d.getHours())}:${p(d.getMinutes())}`;
      };

      // 1) 主轨极简水平网格与左 Y 轴刻度（%）
      ctx2d.font = "10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textBaseline = "middle";
      yTicks.forEach((v) => {
        const y = yPct(v);
        ctx2d.strokeStyle = th.line;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath(); ctx2d.moveTo(padL, Math.round(y) + 0.5); ctx2d.lineTo(padL + plotW, Math.round(y) + 0.5); ctx2d.stroke();
        ctx2d.fillStyle = th.ink3; ctx2d.textAlign = "right";
        ctx2d.fillText(Math.round(v) + "%", padL - 6, y);
      });

      // 时间窗模式下绘制柔和垂直网格线，直观体现 10m / 30m / 8h 时间跨度
      const colBottom = showSnr ? (subTop + subH) : (padT + topH);
      const tickFracs = windowMs > 0
        ? (plotW >= 360 ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.5, 1])
        : [];
      if (tickFracs.length > 0) {
        ctx2d.save();
        ctx2d.strokeStyle = th.line;
        ctx2d.globalAlpha = 0.45;
        ctx2d.lineWidth = 1;
        ctx2d.setLineDash([2, 3]);
        for (let ti = 1; ti < tickFracs.length - 1; ti++) {
          const tx = Math.round(padL + plotW * tickFracs[ti]) + 0.5;
          ctx2d.beginPath();
          ctx2d.moveTo(tx, padT);
          ctx2d.lineTo(tx, colBottom);
          ctx2d.stroke();
        }
        ctx2d.restore();
      }

      // 仅当兜底/50% 墙落入当前纵轴范围时绘极细参考线（兼容 softPct >= hardPct 防重叠）
      const nearOverlap = Math.abs(softPct - hardPct) <= 4;
      if (hardPct <= maxPct) {
        const y50 = yPct(hardPct);
        ctx2d.save(); ctx2d.globalAlpha = 0.6; ctx2d.setLineDash([4, 3]); ctx2d.strokeStyle = th.crit; ctx2d.lineWidth = 1;
        ctx2d.beginPath(); ctx2d.moveTo(padL, y50); ctx2d.lineTo(padL + plotW, y50); ctx2d.stroke(); ctx2d.restore();
        ctx2d.fillStyle = th.crit; ctx2d.textAlign = "right"; ctx2d.fillText(t("ui.wallPct", { pct: hardPct }), padL + plotW - 2, y50 - 7);
      }
      if (softPct <= maxPct && (!nearOverlap || softPct !== hardPct)) {
        const ySoft = yPct(softPct);
        ctx2d.save(); ctx2d.globalAlpha = 0.6; ctx2d.setLineDash([4, 3]); ctx2d.strokeStyle = th.warn; ctx2d.lineWidth = 1;
        ctx2d.beginPath(); ctx2d.moveTo(padL, ySoft); ctx2d.lineTo(padL + plotW, ySoft); ctx2d.stroke(); ctx2d.restore();
        ctx2d.fillStyle = th.warn; ctx2d.textAlign = "left";
        ctx2d.fillText(t("ui.ceilPct", { pct: softPct }), padL + 2, nearOverlap && softPct > hardPct ? ySoft - 8 : ySoft - 7);
      }

      if (!hasAnyData) {
        if (windowMs > 0) {
          ctx2d.fillStyle = th.ink3;
          ctx2d.font = "10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx2d.textBaseline = "top";
          tickFracs.forEach((f, idx) => {
            const x = padL + plotW * f;
            ctx2d.textAlign = idx === 0 ? "left" : idx === tickFracs.length - 1 ? "right" : "center";
            const lbl = (idx === tickFracs.length - 1 && opts.isLive) ? (opts.liveAxisLabel || t("ui.live")) : fmtClock(winStart + windowMs * f);
            ctx2d.fillText(lbl, x, h - 15);
          });
        }
        ctx2d.fillStyle = th.ink3;
        ctx2d.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx2d.textAlign = "center";
        ctx2d.textBaseline = "middle";
        ctx2d.fillText(opts.emptyLabel || "", padL + plotW / 2, padT + innerH / 2);
        return null;
      }

      const slotW = plotW / Math.max(1, series.length);
      const xCenter = (i) => padL + (i + 0.5) * slotW;
      const barW = Math.max(5, Math.min(20, slotW * 0.64));
      const hoverIdx = (hoverX != null && hoverX >= padL && hoverX <= padL + plotW)
        ? clampNum(Math.floor((hoverX - padL) / Math.max(1, slotW)), 0, series.length - 1)
        : -1;
      let lastDataIdx = -1;
      for (let i = series.length - 1; i >= 0; i--) {
        if (series[i].hasData) { lastDataIdx = i; break; }
      }

      // 2) 主轨：每步圆角双段堆叠脉搏柱 + 悬浮贯通列高亮 + 削峰空心环锚点
      for (let i = 0; i < series.length; i++) {
        const s = series[i];
        const cx = xCenter(i), bx = cx - barW / 2;
        const isHover = i === hoverIdx;
        const isLast = i === lastDataIdx;

        if (isHover) {
          ctx2d.save();
          ctx2d.fillStyle = th.acc;
          ctx2d.globalAlpha = 0.08;
          ctx2d.fillRect(cx - slotW * 0.48, padT, slotW * 0.96, colBottom - padT);
          ctx2d.restore();
        }
        if (!s.hasData) continue;

        const yBase = padT + topH, ySig = yPct(s.sigPct), yTot = yPct(s.totPct);
        const sigH = Math.max(s.totPct > 0.05 ? 1.5 : 0, yBase - ySig);
        const noiseH = Math.max(0, ySig - yTot);

        // 下段：有效信号（沉稳蓝；延续前值槽柔和衔接以保持视觉连续）
        if (sigH > 0) {
          ctx2d.save();
          ctx2d.fillStyle = th.acc;
          ctx2d.globalAlpha = isHover || isLast ? 0.92 : (s.carried ? 0.56 : 0.76);
          drawRoundRect(ctx2d, bx, ySig, barW, sigH, noiseH > 1 ? [0, 0, 2, 2] : [3, 3, 2, 2]);
          ctx2d.fill();
          ctx2d.restore();
        }

        // 上段：可折叠噪声（琥珀橙）
        if (noiseH > 0.5) {
          ctx2d.save();
          ctx2d.fillStyle = th.warn;
          ctx2d.globalAlpha = isHover || isLast ? 0.95 : (s.carried ? 0.62 : 0.82);
          drawRoundRect(ctx2d, bx, yTot, barW, noiseH, [3, 3, 0, 0]);
          ctx2d.fill();
          ctx2d.restore();
        }

        // 削峰锚点：仅在柱顶落一枚克制的翠绿空心环（零糊字）
        if (s.isShave) {
          const ay = Math.max(padT + 5, yTot - 6);
          ctx2d.save();
          ctx2d.beginPath(); ctx2d.arc(cx, ay, 3.2, 0, Math.PI * 2);
          ctx2d.fillStyle = th.card; ctx2d.fill();
          ctx2d.strokeStyle = th.ok; ctx2d.lineWidth = 1.75; ctx2d.stroke();
          ctx2d.restore();
        } else if (isLast && opts.isLive) {
          const ay = Math.max(padT + 4, yTot - 5);
          ctx2d.save();
          ctx2d.beginPath(); ctx2d.arc(cx, ay, 2.5, 0, Math.PI * 2);
          ctx2d.fillStyle = th.acc; ctx2d.fill();
          ctx2d.restore();
        }
      }

      // 3) 副轨：独立 SNR 有效比迷你轨（0–100%），彻底消除双 Y 轴交叉错觉
      if (showSnr && subH >= 24) {
        const yTh = ySnr(snrFloor);
        // 低 SNR 浅琥珀预警底带（0 ~ snrFloor，随设置实时联动）
        ctx2d.save();
        ctx2d.fillStyle = th.warn; ctx2d.globalAlpha = 0.08;
        ctx2d.fillRect(padL, yTh, plotW, subTop + subH - yTh);
        ctx2d.globalAlpha = 0.52; ctx2d.setLineDash([3, 3]); ctx2d.strokeStyle = th.warn; ctx2d.lineWidth = 1;
        ctx2d.beginPath(); ctx2d.moveTo(padL, yTh); ctx2d.lineTo(padL + plotW, yTh); ctx2d.stroke();
        ctx2d.restore();

        // 副轨上下发丝框与左侧标注
        ctx2d.strokeStyle = th.line; ctx2d.lineWidth = 1;
        ctx2d.beginPath(); ctx2d.moveTo(padL, Math.round(subTop) + 0.5); ctx2d.lineTo(padL + plotW, Math.round(subTop) + 0.5); ctx2d.stroke();
        ctx2d.beginPath(); ctx2d.moveTo(padL, Math.round(subTop + subH) + 0.5); ctx2d.lineTo(padL + plotW, Math.round(subTop + subH) + 0.5); ctx2d.stroke();
        ctx2d.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx2d.textAlign = "right"; ctx2d.textBaseline = "middle";
        ctx2d.fillStyle = th.ok; ctx2d.fillText("SNR", padL - 6, subTop + 6);
        ctx2d.fillStyle = th.warn; ctx2d.fillText(snrThPct + "%", padL - 6, clampNum(yTh, subTop + 16, subTop + subH - 4));

        // 收集有效 SNR 坐标点（与上方柱心精确对齐）
        const snrCoords = [];
        for (let i = 0; i < series.length; i++) {
          const sv = series[i].hasData ? series[i].snr : null;
          if (sv != null && Number.isFinite(Number(sv))) {
            snrCoords.push({ i, x: xCenter(i), y: ySnr(sv), v: Number(sv) });
          }
        }
        if (snrCoords.length >= 2) {
          const sg = ctx2d.createLinearGradient(0, subTop, 0, subTop + subH);
          sg.addColorStop(0, th.ok); sg.addColorStop(1, "transparent");
          ctx2d.beginPath();
          for (let k = 0; k < snrCoords.length; k++) {
            if (k === 0) ctx2d.moveTo(snrCoords[k].x, snrCoords[k].y);
            else ctx2d.lineTo(snrCoords[k].x, snrCoords[k].y);
          }
          ctx2d.lineTo(snrCoords[snrCoords.length - 1].x, subTop + subH);
          ctx2d.lineTo(snrCoords[0].x, subTop + subH);
          ctx2d.closePath();
          ctx2d.save(); ctx2d.globalAlpha = 0.14; ctx2d.fillStyle = sg; ctx2d.fill(); ctx2d.restore();

          ctx2d.save();
          ctx2d.strokeStyle = th.ok; ctx2d.lineWidth = 1.75; ctx2d.lineJoin = "round"; ctx2d.lineCap = "round";
          ctx2d.beginPath();
          for (let k = 0; k < snrCoords.length; k++) {
            if (k === 0) ctx2d.moveTo(snrCoords[k].x, snrCoords[k].y);
            else ctx2d.lineTo(snrCoords[k].x, snrCoords[k].y);
          }
          ctx2d.stroke();
          ctx2d.restore();
        }
        for (let k = 0; k < snrCoords.length; k++) {
          const c = snrCoords[k];
          const isLastS = k === snrCoords.length - 1;
          const isSampledSlot = !series[c.i].carried;
          if (c.i === hoverIdx || isLastS || (isSampledSlot && c.v < snrFloor) || snrCoords.length === 1) {
            ctx2d.beginPath(); ctx2d.arc(c.x, c.y, c.i === hoverIdx ? 3.6 : 2.5, 0, Math.PI * 2);
            ctx2d.fillStyle = c.v < snrFloor ? th.warn : th.ok; ctx2d.fill();
          }
        }
      }

      // 4) 共享 X 轴时间刻度
      ctx2d.fillStyle = th.ink3;
      ctx2d.font = "10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textBaseline = "top";
      if (windowMs > 0) {
        tickFracs.forEach((f, idx) => {
          const x = padL + plotW * f;
          ctx2d.textAlign = idx === 0 ? "left" : idx === tickFracs.length - 1 ? "right" : "center";
          const lbl = (idx === tickFracs.length - 1 && opts.isLive) ? (opts.liveAxisLabel || t("ui.live")) : fmtClock(winStart + windowMs * f);
          ctx2d.fillText(lbl, x, h - 15);
        });
      } else {
        ctx2d.textAlign = "left";
        ctx2d.fillText(fmtClock(series[0].latestTs), padL, h - 15);
        if (series.length >= 2) {
          const lastS = series[series.length - 1];
          ctx2d.textAlign = "right";
          ctx2d.fillText(opts.isLive ? (opts.liveAxisLabel || t("ui.live")) : fmtClock(lastS.latestTs), padL + plotW, h - 15);
        }
      }

      // 5) 悬浮单条精确读数（削峰释放量仅在此按需呈现）
      if (hoverIdx >= 0 && hoverIdx < series.length) {
        const s = series[hoverIdx], hx = xCenter(hoverIdx);
        const spanLbl = windowMs > 0 ? `${fmtClock(s.startMs)}–${fmtClock(s.endMs)}` : fmtClock(s.latestTs);
        if (!s.hasData) {
          drawCanvasReadout(ctx2d, `${spanLbl} | —`, hx, padT + 2, padL, plotW, th);
        } else {
          const fmtP1 = (v) => (v >= 10 ? Math.round(v) + "%" : v.toFixed(1) + "%");
          const parts = [`${spanLbl} | ${t("ui.usagePct", { v: fmtP1(s.totPct) })}`];
          if (s.noisePct > 0.05) parts.push(t("ui.sigNoise", { sig: fmtP1(s.sigPct), noise: fmtP1(s.noisePct) }));
          if (s.snr != null) parts.push(`SNR ${Math.round(s.snr * 100)}%`);
          if (s.deltaTokens > 0 && s.isShave) {
            parts.push(t("ui.shavePeak", { v: fmtTok(s.deltaTokens) }));
          } else if (s.carried) {
            parts.push(t("ui.carryPrev"));
          }
          drawCanvasReadout(ctx2d, parts.join(" · "), hx, padT + 2, padL, plotW, th);
        }
      }
      return null;
    }

