    // ==================== 单会话驾驶舱（1:1 对齐 v5 原型：顶部统一大卡 + 4 横排状态卡 + 7:5 锯齿/追踪 + 下划线 Tab 容器） ====================
    const SC_LIVE_WIN_STORAGE_KEY = "resido-sc-live-win";
    const SC_LIVE_WINDOW_MS = {
      "10m": 10 * 60 * 1000,
      "30m": 30 * 60 * 1000,
      "8h": 8 * 3600 * 1000,
    };
    function readSavedLiveWin() {
      try {
        if (typeof localStorage !== "undefined") {
          const v = localStorage.getItem(SC_LIVE_WIN_STORAGE_KEY);
          if (v && Object.prototype.hasOwnProperty.call(SC_LIVE_WINDOW_MS, v)) return v;
        }
      } catch { /* ignore */ }
      return "30m";
    }

    function SessionSawtoothCard(props) {
      const {
        sessionId, range, sessionRow, sessionDetail, timeline,
        softCeiling = CLIENT_FALLBACKS.softCeiling, hardCeiling = CLIENT_FALLBACKS.hardCeiling, snrThreshold = CLIENT_FALLBACKS.snrThreshold, refreshNonce = 0, compactHeight = false, onGatePulse = null,
        liveWin: liveWinProp = null, onLiveWinChange = null,
      } = props;
      const plotRef = useRef(null);
      const canvasRef = useRef(null);
      const plotW = useContainerWidth(plotRef, 480);
      const docVisible = useDocumentVisible();
      const [paused, setPaused] = useState(false);
      const [showSnr, setShowSnr] = useState(true);
      const [localLiveWin, setLocalLiveWinState] = useState(readSavedLiveWin);
      const liveWin = liveWinProp && Object.prototype.hasOwnProperty.call(SC_LIVE_WINDOW_MS, liveWinProp) ? liveWinProp : localLiveWin;
      const hoverXRef = useRef(null);
      const ptsRef = useRef([]);
      const latestTsRef = useRef(0);
      const onGatePulseRef = useRef(onGatePulse);
      onGatePulseRef.current = onGatePulse;
      const isLive = range === "live";
      const chartH = compactHeight ? 182 : 204;

      const setLiveWin = useCallback((w) => {
        const next = Object.prototype.hasOwnProperty.call(SC_LIVE_WINDOW_MS, w) ? w : "30m";
        if (typeof onLiveWinChange === "function") onLiveWinChange(next);
        else {
          setLocalLiveWinState(next);
          try { if (typeof localStorage !== "undefined") localStorage.setItem(SC_LIVE_WIN_STORAGE_KEY, next); } catch {}
        }
      }, [onLiveWinChange]);

      // 当前窗口构成解剖条（含 42% 兜底与 50% 墙虚线刻度）
      const nb = (sessionRow && sessionRow.noiseBreakdown) || null;
      const cw = Math.max(1000, Number((sessionRow && sessionRow.contextWindow) || CLIENT_FALLBACKS.contextWindow));
      const totTok = Math.max(0, Number((sessionRow && sessionRow.pressureTokens) || 0));
      const toolTok = nb ? (Number(nb.tool) || 0) : 0;
      const hostTok = nb ? (Number(nb.host) || 0) : 0;
      const dupTok = nb ? ((Number(nb.dup) || 0) + (Number(nb.media) || 0)) : 0;
      const noiseTokNow = toolTok + hostTok + dupTok;
      const sigTok = Math.max(0, totTok - noiseTokNow);
      const fallbackNoiseFrac = totTok > 0 && nb ? clampNum(noiseTokNow / totTok, 0, 0.95) : null;
      const wOf = (v) => Math.min(100, (v / cw) * 100).toFixed(2) + "%";

      const redraw = useCallback(() => {
        const cv = canvasRef.current;
        if (!cv) return;
        if (isLive) {
          const histPts = ((sessionDetail && sessionDetail.sawtoothHistory) || []).map((p) => ({
            ts: Number(p.ts) || 0,
            pressure: p.pressureRatio != null ? Number(p.pressureRatio) : 0,
            snr: p.snr != null ? Number(p.snr) : null,
            noiseTokens: p.noiseTokens != null ? Number(p.noiseTokens) : null,
            tokens: p.tokens != null ? Number(p.tokens) : 0,
            maxTokens: cw,
            event: p.event || null,
            deltaTokens: Number(p.deltaTokens) || 0,
          }));
          const livePts = (ptsRef.current || []).map((p) => ({
            ts: Number(p.ts) || 0,
            pressure: p.pressure != null ? Number(p.pressure) : 0,
            snr: p.snr != null ? Number(p.snr) : null,
            noiseTokens: p.noiseTokens != null ? Number(p.noiseTokens) : null,
            tokens: Number(p.tokens) || 0,
            maxTokens: Number(p.maxTokens) || cw,
            event: p.event || null,
            deltaTokens: Number(p.deltaTokens) || 0,
          }));
          // 合并历史换页锯齿与实时采样点（保留全部 *_before/*_after 削峰转折，按 1.5s 时间桶 O(N) 去重同秒快照）
          const combined = [];
          const byBucket = new Map();
          const addPt = (pt) => {
            combined.push(pt);
            const b = Math.floor((Number(pt.ts) || 0) / 1500);
            let arr = byBucket.get(b);
            if (!arr) { arr = []; byBucket.set(b, arr); }
            arr.push(pt);
          };
          for (const hp of histPts) addPt(hp);
          for (const lp of livePts) {
            const b = Math.floor((Number(lp.ts) || 0) / 1500);
            let dup = false;
            for (let k = b - 1; k <= b + 1 && !dup; k++) {
              const bucket = byBucket.get(k);
              if (!bucket) continue;
              for (const x of bucket) {
                if (Math.abs(x.ts - lp.ts) <= 1500
                    && ((x.event && lp.event && x.event === lp.event) || (!lp.event && x.event === "snapshot"))) {
                  dup = true;
                  break;
                }
              }
            }
            if (!dup) addPt(lp);
          }
          combined.sort((a, b) => a.ts - b.ts);
          // 用当前 sessionRow 的最新实测压力 / SNR / 噪声构成补强尾点（避免首次加载或热更新后缺 SNR/噪声层）
          if (sessionRow && sessionRow.pressureRatio != null) {
            const rowPr = Number(sessionRow.pressureRatio) || 0;
            const rowSnr = sessionRow.snr != null ? Number(sessionRow.snr) : null;
            const rowTs = Number(sessionRow.sampledAt || sessionRow.lastActivityAt) || Date.now();
            const tail = combined.length ? combined[combined.length - 1] : null;
            if (!tail) {
              combined.push({
                ts: rowTs,
                pressure: rowPr,
                snr: rowSnr,
                noiseTokens: nb ? noiseTokNow : null,
                tokens: totTok,
                maxTokens: cw,
                event: "snapshot",
                deltaTokens: 0,
              });
            } else {
              if (tail.snr == null && rowSnr != null) tail.snr = rowSnr;
              if (tail.noiseTokens == null && nb) tail.noiseTokens = noiseTokNow;
              if (sessionRow.stateKind === "live" && (rowTs - tail.ts >= 5000 || Math.abs(rowPr - tail.pressure) >= 0.004)) {
                combined.push({
                  ts: Math.max(rowTs, tail.ts + 1000),
                  pressure: rowPr,
                  snr: rowSnr,
                  noiseTokens: nb ? noiseTokNow : null,
                  tokens: totTok,
                  maxTokens: cw,
                  event: null,
                  deltaTokens: 0,
                });
              }
            }
          }
          const merged = combined.slice(-480);
          renderSawtoothCanvas(cv, {
            points: merged,
            windowMs: SC_LIVE_WINDOW_MS[liveWin] || SC_LIVE_WINDOW_MS["30m"],
            nowMs: Date.now(),
            liveAxisLabel: t("sc.rangeLive"),
            softCeiling,
            hardCeiling,
            snrThreshold,
            contextWindow: cw,
            fallbackNoiseFrac,
            showSnr,
            isLive: !!(sessionRow && sessionRow.stateKind === "live"),
            hoverX: hoverXRef.current,
            width: plotW,
            height: chartH,
            emptyLabel: t("ck2.trendNoData"),
          });
        } else {
          renderTrendBarsCanvas(cv, {
            buckets: (timeline && timeline.buckets) || [],
            range,
            granularity: timeline && timeline.granularity,
            hoverX: hoverXRef.current,
            width: plotW,
            height: chartH,
            emptyLabel: t("ck2.trendNoData"),
          });
        }
      }, [isLive, liveWin, plotW, chartH, softCeiling, hardCeiling, snrThreshold, showSnr, sessionRow, sessionDetail, timeline, range, cw, nb, noiseTokNow, totTok, fallbackNoiseFrac]);

      const redrawRef = useRef(redraw);
      redrawRef.current = redraw;

      useEffect(() => {
        ptsRef.current = [];
        latestTsRef.current = 0;
      }, [sessionId]);

      useEffect(() => {
        if (!isLive || !sessionId || paused || !docVisible) return;
        let cancelled = false;
        let ac = null;
        const pull = async (initial) => {
          if (cancelled) return;
          if (!initial && (paused || !docVisible)) return;
          if (ac) { try { ac.abort(); } catch {} }
          ac = typeof AbortController === "function" ? new AbortController() : null;
          const since = initial ? 0 : latestTsRef.current;
          try {
            const j = await apiJson(
              `/api/resido/v2/live-pulse?windowHours=8&sessionId=${encodeURIComponent(sessionId)}&sinceTs=${encodeURIComponent(String(since))}`,
              ac ? { signal: ac.signal } : undefined
            );
            if (cancelled || !j || j.ok === false) return;
            const inc = Array.isArray(j.sessionPoints) ? j.sessionPoints : [];
            if (initial) ptsRef.current = inc.slice(-480);
            else if (inc.length) ptsRef.current = [...ptsRef.current, ...inc].slice(-480);
            if (Number(j.latestTs) > latestTsRef.current) latestTsRef.current = Number(j.latestTs);
            if (j.sessionGate && typeof onGatePulseRef.current === "function") {
              onGatePulseRef.current(j.sessionGate);
            }
            redrawRef.current();
          } catch { /* fail-soft */ }
        };
        pull(true);
        const iv = setInterval(() => pull(false), 3000);
        return () => {
          cancelled = true;
          clearInterval(iv);
          if (ac) { try { ac.abort(); } catch {} }
        };
      }, [isLive, sessionId, paused, docVisible, refreshNonce]);

      useEffect(() => { redraw(); }, [redraw]);

      const liveStreaming = isLive && !paused && docVisible && sessionRow && sessionRow.stateKind === "live";

      return h("div", { className: "sc-subcard" },
        h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 } },
            isLive ? h("span", {
              className: liveStreaming ? "ck2-pdot" : "clv2-dot",
              style: { background: liveStreaming ? "var(--cl-acc)" : "var(--cl-ink3)", color: liveStreaming ? "var(--cl-acc)" : "var(--cl-ink3)" },
            }) : null,
            h("span", { className: "ck2-chart-t" }, isLive ? t("sc.sawtoothTitleLive") : t("sc.sawtoothTitleHist", { range: rangeLabelText(range) }))),
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            isLive ? h("div", { className: "ck2-seg sm", role: "tablist", "aria-label": t("sc.liveWinAria") },
              [["10m", t("sc.liveWin10m")], ["30m", t("sc.liveWin30m")], ["8h", t("sc.liveWin8h")]].map(([wk, wlbl]) =>
                h("button", {
                  key: wk,
                  type: "button",
                  role: "tab",
                  "aria-selected": liveWin === wk ? "true" : "false",
                  className: "ck2-seg-btn" + (liveWin === wk ? " on" : ""),
                  onClick: () => setLiveWin(wk),
                }, wlbl))) : null,
            isLive ? h("span", { className: "sc-saw-legend" },
              h("span", { className: "sc-saw-leg-it" }, h("i", { className: "box", style: { background: "var(--cl-acc)" } }), t("sc.sawLegSignal")),
              h("span", { className: "sc-saw-leg-it" }, h("i", { className: "box", style: { background: "var(--cl-warn)" } }), t("sc.sawLegNoise")),
              h("span", { className: "sc-saw-leg-it" }, h("i", { className: "ring" }), t("sc.sawLegShave"))) : null,
            isLive ? h("label", { style: { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10.5, color: "var(--cl-ok)", cursor: "pointer", fontWeight: 500 } },
              h("input", { type: "checkbox", checked: showSnr, onChange: (e) => setShowSnr(!!e.target.checked) }),
              h("i", { className: "sc-saw-leg-line", style: { background: "var(--cl-ok)" } }),
              "SNR") : h("span", { className: "clv2-pill ok", style: { padding: "0 6px", fontSize: 10.5 } }, t("sc3.legendBarLine")),
            isLive ? h(IconBtn, {
              icon: paused ? "play" : "pause",
              sm: true,
              title: paused ? t("ck2.trendResumeTip") : t("ck2.trendPauseTip"),
              active: paused,
              onClick: () => setPaused((v) => !v),
            }) : null)),
        h("div", {
          style: { width: "100%", height: chartH, position: "relative" },
          ref: plotRef,
          onMouseMove: (e) => { try { hoverXRef.current = e.clientX - e.currentTarget.getBoundingClientRect().left; redraw(); } catch {} },
          onMouseLeave: () => { hoverXRef.current = null; redraw(); },
        },
          h("canvas", { ref: canvasRef, style: { width: "100%", height: chartH + "px", display: "block", cursor: "crosshair" } })),
        h("div", { className: "sc-anatomy" },
          h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 11.5 } },
            h("span", { style: { fontWeight: 500, color: "var(--cl-ink)" } }, t("sc.anatomyLabel")),
            h("div", { className: "ck-mono clv2-muted", style: { display: "inline-flex", gap: 10, flexWrap: "wrap", fontSize: 11 } },
              h("span", null, h("i", { className: "clv2-dot", style: { background: "var(--cl-ok)", marginRight: 4, width: 6, height: 6 } }), `${t("sc.anatomySignal")} ${fmtTok(sigTok)}`),
              h("span", null, h("i", { className: "clv2-dot", style: { background: "var(--cl-warn)", marginRight: 4, width: 6, height: 6 } }), `${t("sc.anatomyTool")} ${fmtTok(toolTok)}`),
              h("span", null, h("i", { className: "clv2-dot", style: { background: "var(--cl-acc)", marginRight: 4, width: 6, height: 6 } }), `${t("sc.anatomyHost")} ${fmtTok(hostTok)}`),
              h("span", null, h("i", { className: "clv2-dot", style: { background: "var(--cl-crit)", marginRight: 4, width: 6, height: 6 } }), `${t("sc.anatomyDup")} ${fmtTok(dupTok)}`))),
          h("div", { className: "sc-anatomy-bar" },
            h("div", { style: { width: wOf(sigTok), background: "var(--cl-ok)" } }),
            h("div", { style: { width: wOf(toolTok), background: "var(--cl-warn)" } }),
            h("div", { style: { width: wOf(hostTok), background: "var(--cl-acc)", opacity: 0.85 } }),
            h("div", { style: { width: wOf(dupTok), background: "var(--cl-crit)", opacity: 0.85 } }),
            h("div", { className: "sc-anatomy-mark", style: { left: `${Math.round(softCeiling * 100)}%`, borderColor: "var(--cl-warn)" } }),
            h("div", { className: "sc-anatomy-mark", style: { left: "50%", borderColor: "var(--cl-crit)" } }))));
    }

    /** 单会话全周期多轮节约账单（按 2 倍可视高度游标分批加载，不展示总条数与页码，滚动或点击「显示更多」继续加载）。 */
    function SessionSavingsBillTable(props) {
      const { sessionId, roiMode = "prompt", refreshNonce = 0, onNotify } = props;
      const wrapRef = useRef(null);
      const reqGenRef = useRef(0);
      const inFlightRef = useRef(false);
      const [rows, setRows] = useState([]);
      const [loading, setLoading] = useState(true);
      const [loadingMore, setLoadingMore] = useState(false);
      const [hasMore, setHasMore] = useState(false);
      const [nextCursor, setNextCursor] = useState(null); // { ts, id }

      const getBatchSize = useCallback(() => (
        calcViewportBatchSize(wrapRef.current, 38, 20, 50)
      ), []);

      const rowUid = (ev) => `${ev.id || ""}:${ev.ts || 0}`;

      const resetAndLoad = useCallback(async () => {
        const gen = ++reqGenRef.current;
        if (!sessionId) {
          inFlightRef.current = false;
          setRows([]);
          setHasMore(false);
          setNextCursor(null);
          setLoading(false);
          setLoadingMore(false);
          return;
        }
        inFlightRef.current = true;
        setLoading(true);
        setLoadingMore(false);
        setHasMore(false);
        setNextCursor(null);
        try {
          const lim = getBatchSize();
          const j = await apiJson(
            `/api/resido/v2/savings?sessionId=${encodeURIComponent(sessionId)}&limit=${encodeURIComponent(String(lim))}`
          );
          if (gen !== reqGenRef.current) return;
          const list = Array.isArray(j.events) ? j.events : [];
          setRows(list);
          const nextHasMore = !!j.hasMore && !!(j.nextBeforeTs) && list.length > 0;
          setHasMore(nextHasMore);
          setNextCursor(nextHasMore ? { ts: j.nextBeforeTs, id: j.nextBeforeId || "" } : null);
        } catch (e) {
          if (gen === reqGenRef.current && onNotify) onNotify("err", String((e && e.message) || e));
        } finally {
          if (gen === reqGenRef.current) {
            inFlightRef.current = false;
            setLoading(false);
          }
        }
      }, [sessionId, getBatchSize, onNotify]);

      const loadMore = useCallback(async () => {
        if (inFlightRef.current || loading || loadingMore || !hasMore || !nextCursor || !sessionId) return;
        const gen = reqGenRef.current;
        const cur = nextCursor;
        inFlightRef.current = true;
        setLoadingMore(true);
        try {
          const lim = getBatchSize();
          const qs = [
            `sessionId=${encodeURIComponent(sessionId)}`,
            `limit=${encodeURIComponent(String(lim))}`,
            `beforeTs=${encodeURIComponent(String(cur.ts))}`,
          ];
          if (cur.id) qs.push(`beforeId=${encodeURIComponent(String(cur.id))}`);
          const j = await apiJson(`/api/resido/v2/savings?${qs.join("&")}`);
          if (gen !== reqGenRef.current) return;
          const list = Array.isArray(j.events) ? j.events : [];
          setRows((prev) => {
            if (!list.length) return prev;
            const seen = new Set(prev.map(rowUid));
            const next = prev.slice();
            for (const ev of list) {
              const k = rowUid(ev);
              if (!seen.has(k)) { seen.add(k); next.push(ev); }
            }
            return next;
          });
          const nextHasMore = !!j.hasMore && !!(j.nextBeforeTs) && list.length > 0;
          setHasMore(nextHasMore);
          setNextCursor(nextHasMore ? { ts: j.nextBeforeTs, id: j.nextBeforeId || "" } : null);
        } catch (e) {
          if (gen === reqGenRef.current && onNotify) onNotify("err", String((e && e.message) || e));
        } finally {
          if (gen === reqGenRef.current) {
            inFlightRef.current = false;
            setLoadingMore(false);
          }
        }
      }, [sessionId, getBatchSize, onNotify, loading, loadingMore, hasMore, nextCursor]);

      useEffect(() => {
        setRows([]);
        setHasMore(false);
        setNextCursor(null);
      }, [sessionId]);

      useEffect(() => { resetAndLoad(); }, [sessionId, refreshNonce]);

      return h("div", { className: "sc-deck-bd", ref: wrapRef },
        loading && rows.length === 0
          ? h("div", { className: "clv2-muted", style: { textAlign: "center", padding: 24 } }, t("ws.loading"))
          : rows.length === 0
            ? h("div", { className: "clv2-muted", style: { textAlign: "center", padding: 24 } }, t("sc.billEmpty"))
            : h("div", { style: { overflowX: "auto" } },
                h("table", { className: "ck2-tbl" },
                  h("thead", null,
                    h("tr", null,
                      h("th", null, t("sc.billColTime")),
                      h("th", null, t("sc.billColAction")),
                      h("th", null, t("sc.billColRelease")),
                      h("th", null, t("sc.billColSteps")),
                      h("th", null, t("sc.billColCost")),
                      h("th", null, t("sc.billColNet")),
                      h("th", null, t("sc.billColStatus")))),
                  h("tbody", null,
                    rows.map((ev, idx) => {
                      const netV = roiMode === "kv" ? ev.realKvNetSaved : ev.realPromptNetSaved;
                      const paid = roiMode === "kv" ? ev.paidBackKv : ev.paidBackPrompt;
                      return h("tr", { key: `${ev.id || ev.ts}-${idx}` },
                        h("td", { className: "ck-mono", style: { fontSize: 11.5 } }, fmtTime(ev.ts)),
                        h("td", null, h("span", { className: "clv2-pill " + (ev.isPrune ? "" : "acc") }, ev.isPrune ? t("sc.billActPrune") : t("sc.billActPage"))),
                        h("td", { className: "ck-mono" }, fmtTok(ev.savedTokens)),
                        h("td", { className: "ck-mono" },
                          t("ui.stepsUnit", { n: ev.effectiveSteps }),
                          ev.wasCapped ? h("span", { className: "clv2-muted", style: { marginLeft: 4, fontSize: 10.5 } }, `(${t("sc.billCapped", { raw: ev.observedSteps })})`) : null),
                        h("td", { className: "ck-mono clv2-muted" }, `${fmtTok(ev.distillRawTokens)} / ${fmtTok(ev.kvPenalty)}`),
                        h("td", { className: "ck-mono", style: { fontWeight: 700, color: netV < 0 ? "var(--cl-crit)" : "var(--cl-ok)" } }, fmtSignedTok(netV)),
                        h("td", null,
                          ev.stepsSource === "aged_fallback"
                            ? h("span", { className: "clv2-pill" }, t("sc.billAged"))
                            : ev.tailUnpaid
                              ? h("span", { className: "clv2-pill warn" }, t("sc.billUnpaid"))
                              : h("span", { className: "clv2-pill " + (paid ? "ok" : "warn") }, paid ? t("sc.billPaid") : t("sc.billUnpaid"))));
                    }))),
                h(LoadMoreFooter, {
                  hasMore,
                  loading: loading || loadingMore,
                  itemCount: rows.length,
                  onLoadMore: loadMore,
                })));
    }

    function SessionCockpitView(props) {
      useI18n();
      const {
        sessionId, mode = "workbench", refreshNonce = 0, onNotify,
        openSession, initialSubTab = "memory",
      } = props;

      const [range, setRange] = useState("live"); // live | 24h | 7d | all
      const [liveWin, setLiveWinState] = useState(readSavedLiveWin);
      const [roiMode, setRoiMode] = useState(readSavedRoiMode);
      const setLiveWin = useCallback((w) => {
        const next = Object.prototype.hasOwnProperty.call(SC_LIVE_WINDOW_MS, w) ? w : "30m";
        setLiveWinState(next);
        try { if (typeof localStorage !== "undefined") localStorage.setItem(SC_LIVE_WIN_STORAGE_KEY, next); } catch {}
      }, []);
      const [subTab, setSubTab] = useState("memory"); // memory | bill
      const [opsAsideOpen, setOpsAsideOpen] = useState(() => initialSubTab === "timeline" || initialSubTab === "log");
      const [billRefreshNonce, setBillRefreshNonce] = useState(0);
      const [chartsOpen, setChartsOpen] = useState(() => mode !== "sidebar");
      const [gateManualOpen, setGateManualOpen] = useState(false);
      const [gateFlashKeys, setGateFlashKeys] = useState([]);
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [distilling, setDistilling] = useState(false);
      const abortRef = useRef(null);
      const prevInitSubRef = useRef(initialSubTab);
      const lastGateIdRef = useRef(null);
      const flashTimerRef = useRef(null);

      useEffect(() => {
        lastGateIdRef.current = null;
        setGateFlashKeys([]);
        setGateManualOpen(false);
        return () => {
          if (flashTimerRef.current) { clearTimeout(flashTimerRef.current); flashTimerRef.current = null; }
        };
      }, [sessionId]);

      const onGatePulse = useCallback((g) => {
        if (!g || !g.id) return;
        const prevId = lastGateIdRef.current;
        lastGateIdRef.current = g.id;
        if (prevId === null || g.id === prevId) return;
        const failed = Array.isArray(g.failedCriteria) ? g.failedCriteria.filter(Boolean) : [];
        if (failed.length > 0) {
          if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
          setGateFlashKeys(failed);
          flashTimerRef.current = setTimeout(() => {
            setGateFlashKeys([]);
            flashTimerRef.current = null;
          }, 2800);
        } else if (g.verdict === "optimal" || g.verdict === "optimal_agg") {
          if (flashTimerRef.current) { clearTimeout(flashTimerRef.current); flashTimerRef.current = null; }
          setGateFlashKeys([]);
        }
      }, []);

      useEffect(() => {
        if (prevInitSubRef.current === initialSubTab) return;
        prevInitSubRef.current = initialSubTab;
        if (initialSubTab === "timeline" || initialSubTab === "log") {
          setSubTab("memory");
          setOpsAsideOpen(true);
        } else if (initialSubTab === "workspace" || initialSubTab === "memory") {
          setSubTab("memory");
        }
      }, [initialSubTab]);

      const apiRange = range === "live" ? "24h" : range;

      const load = useCallback(async () => {
        if (!sessionId) return;
        if (abortRef.current) { try { abortRef.current.abort(); } catch {} }
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        abortRef.current = ac;
        try {
          const j = await apiJson(
            `/api/resido/v2/cockpit?range=${encodeURIComponent(apiRange)}&sessionId=${encodeURIComponent(sessionId)}`,
            ac ? { signal: ac.signal } : undefined
          );
          setData(j);
        } catch (e) {
          if (e && e.name === "AbortError") return;
          if (onNotify) onNotify("err", String((e && e.message) || e));
        } finally {
          setLoading(false);
        }
      }, [sessionId, apiRange, onNotify]);

      useEffect(() => {
        setLoading(true);
        load();
        return () => { if (abortRef.current) { try { abortRef.current.abort(); } catch {} } };
      }, [load, refreshNonce]);

      useEffect(() => {
        if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
        const onSettingsChanged = () => { load(); };
        window.addEventListener("resido:settings-changed", onSettingsChanged);
        return () => { try { window.removeEventListener("resido:settings-changed", onSettingsChanged); } catch {} };
      }, [load]);

      const doDistillNow = async () => {
        if (!sessionId) return;
        setDistilling(true);
        try {
          const r = await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "distill-now", sessionId }),
          });
          if (onNotify) onNotify("ok", t("ws.distilledNow", { mode: r.distillMode || "?", count: fmtNum(r.shadowedCount) }));
          setBillRefreshNonce((n) => n + 1);
          await load();
        } catch (e) {
          if (onNotify) onNotify("err", String((e && e.message) || e));
        } finally {
          setDistilling(false);
        }
      };

      const sessRow = useMemo(() => {
        const list = (data && data.sessions) || [];
        return list.find((s) => s.sessionId === sessionId) || null;
      }, [data, sessionId]);

      const ck = (data && data.checkpoints) || {};
      const mt = (data && data.multiTurn) || ck.multiTurn || {};
      const eng = (data && data.engineStatus) || {};
      const softCeil = Number(eng.pressureCeiling) || CLIENT_FALLBACKS.softCeiling;
      const hardCeil = Number(eng.hardCeiling) || CLIENT_FALLBACKS.hardCeiling;
      const snrThresh = Number(eng.snrThreshold) || CLIENT_FALLBACKS.snrThreshold;
      const detail = (data && data.sessionDetail) || {};
      const stages = detail.runtimeStages || {};
      const criteriaFail = (stages.gate && stages.gate.criteriaFail) || {};

      const curP = sessRow && sessRow.pressureRatio != null ? Number(sessRow.pressureRatio) : null;
      const curSnr = sessRow && sessRow.snr != null ? Number(sessRow.snr) : null;
      const isDeferredQuiet = !!(sessRow && !sessRow.shouldTrigger && (sessRow.snrReason === "low-pressure-deadzone" || sessRow.snrReason === "kv-roi-deferred"));
      const netSaved = roiMode === "kv" ? (mt.realKvNetSaved || 0) : (mt.realPromptNetSaved || 0);
      const gateOff = eng.gateMode === "off";
      const recallOff = eng.recallEnabled === false;
      const prunerOff = eng.prunerEnabled === false;
      const trigOff = eng.triggerEnabled === false;
      const trigTurnsMode = eng.triggerMode === "turns";
      const readyPct = trigOff
        ? 0
        : (curP != null ? Math.min(100, Math.round((curP / Math.max(0.1, softCeil)) * 100)) : 0);
      const isLiveSess = !!(sessRow && sessRow.stateKind === "live");
      const pagingReady = !trigOff && (
        (curP != null && curP >= softCeil)
        || !!(sessRow && sessRow.shouldTrigger)
        || (!isLiveSess && curSnr != null && curSnr < snrThresh && !isDeferredQuiet)
      );
      const displayReadyPct = trigOff ? 0 : (pagingReady ? 100 : readyPct);
      const memActive = Number((data && data.memories && data.memories.active) || (sessRow && sessRow.activeMemories) || 0);
      const memLocked = Number((data && data.memories && data.memories.locked) || (sessRow && sessRow.lockedMemories) || 0);
      const isSidebar = mode === "sidebar";
      const pCol = curP == null ? "var(--cl-ink)" : curP >= hardCeil ? "var(--cl-crit)" : curP >= softCeil ? "var(--cl-warn)" : "var(--cl-ok)";
      const snrCol = curSnr == null ? "var(--cl-ink)"
        : isDeferredQuiet ? "var(--cl-acc)"
        : (pagingReady || (curSnr < snrThresh && !isLiveSess)) ? "var(--cl-warn)"
        : "var(--cl-ok)";

      const criteriaKeys = ["constitution", "mustKeep", "budget", "focus", "redundancy", "recent"];

      if (!sessionId) {
        return h("div", { className: "clv2-muted", style: { padding: 24, textAlign: "center" } }, t("nav.noSessionBound"));
      }

      return h("div", { className: "sc-wrap" + (isSidebar ? " sidebar" : "") + (chartsOpen ? " charts-expanded" : " charts-collapsed") },
        // 顶部统一大卡（会话头 + 可折叠 4 横排状态卡 + 非对称锯齿/4阶段运行追踪）
        h("section", { className: "sc-hero-card" },
          h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" } },
            h("div", { style: { display: "flex", flexDirection: "column", gap: 3, minWidth: 0 } },
              h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
                h("span", { className: "clv2-pill " + (isLiveSess && range === "live" ? "ok" : "acc") },
                  isLiveSess && range === "live" ? h("span", { className: "ck2-pdot", style: { background: "var(--cl-ok)", color: "var(--cl-ok)", marginRight: 5 } }) : null,
                  isLiveSess && range === "live" ? t("sc3.liveTracking") : rangeLabelText(range)),
                h("h1", { style: { margin: 0, fontSize: 15, fontWeight: 600, color: "var(--cl-ink)" } },
                  (sessRow && sessRow.title) || shortSid(sessionId))),
              h("div", { className: "ck-mono clv2-muted", style: { fontSize: 11.5 } },
                `${shortSid(sessionId)} · ${(sessRow && sessRow.model) || "—"} · ${sessRow && sessRow.turns ? t("ui.turnsSp", { n: sessRow.turns }) : "—"} · ${fmtAgo(sessRow && (sessRow.lastActivityAt || sessRow.sampledAt))}`)),
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 7, flexWrap: "wrap" } },
              chartsOpen ? h("div", { className: "ck2-seg", role: "tablist" },
                [["live", "● " + t("sc.rangeLive")], ["24h", t("sc.range24h")], ["7d", t("sc.range7d")], ["all", t("sc.rangeAll")]].map(([k, lbl]) =>
                  h("button", {
                    key: k, type: "button", role: "tab", "aria-selected": range === k ? "true" : "false",
                    className: "ck2-seg-btn" + (range === k ? " on" : ""),
                    onClick: () => setRange(k),
                  }, lbl))) : null,
              isLiveSess && range === "live" ? h("button", {
                type: "button",
                className: "clv2-btn sm pri",
                disabled: distilling,
                onClick: doDistillNow,
              }, h(Icon, { name: "zap", size: 13 }), " " + (distilling ? t("common.processing") : t("sc.distillNowBtn"))) : null,
              h("button", { type: "button", className: "clv2-btn sm", onClick: () => setChartsOpen((v) => !v) },
                chartsOpen ? t("sc.sidebarCollapse") : t("sc.sidebarExpand")))),

          chartsOpen ? [
            // 4 张极简三段式状态卡（顶行短标签+右上角边缘化微标 / 中行 20px C 位主数 / 底行精炼单行附注）
            h("div", { key: "sc-kpis", className: "sc-kpi-row" },
              // 卡 1：窗口占用（v0.5 Iter 2：绝对 Token 甜点区健康带 + 实时 KV Cache 命中率）
              (() => {
                const band = (sessRow && sessRow.healthBand) || null;
                const kvHit = (sessRow && sessRow.cacheHitRatio != null) ? Math.round(Number(sessRow.cacheHitRatio) * 100) : null;
                const basisTip = (sessRow && sessRow.pressureBasis) ? `metering: ${sessRow.pressureBasis}` : "";
                const bandTag = (curP || 0) >= hardCeil
                  ? h("span", { className: "sc-kpi-tag crit" }, t("ui.overWall", { pct: Math.round(hardCeil * 100) }))
                  : (curP || 0) >= softCeil
                    ? h("span", { className: "sc-kpi-tag warn" }, t("sc3.hitCeil"))
                  : band === "sweet-spot"
                    ? h("span", { className: "sc-kpi-tag", style: { color: "var(--cl-ok)" } },
                        h("span", { className: "clv2-dot", style: { width: 5, height: 5, background: "var(--cl-ok)" } }),
                        t("sc.bandSweet"))
                    : band === "light"
                      ? h("span", { className: "sc-kpi-tag" },
                          h("span", { className: "clv2-dot", style: { width: 5, height: 5, background: "var(--cl-ok)" } }),
                          t("sc.bandLight"))
                      : band === "elevated"
                        ? h("span", { className: "sc-kpi-tag warn" }, t("sc.bandElevated"))
                        : h("span", { className: "sc-kpi-tag" },
                            h("span", { className: "clv2-dot", style: { width: 5, height: 5, background: "var(--cl-ok)" } }),
                            t("ui.healthy"));
                return h("div", { className: "sc-mini-kpi", title: basisTip },
                  h("div", { className: "sc-kpi-hd" },
                    h("span", { className: "sc-kpi-lbl" }, t("ck3.colPress")),
                    bandTag),
                  h("div", { className: "sc-kpi-val ck-mono", style: { color: pCol } },
                    curP != null ? `${Math.round(curP * 100)}%` : "—"),
                  h("div", { className: "sc-kpi-sub ck-mono" },
                    curP != null
                      ? `${fmtTok(sessRow.pressureTokens || 0)} / ${fmtTok(sessRow.contextWindow || CLIENT_FALLBACKS.contextWindow)}${kvHit != null ? " · " + t("sc.kvHitShort", { pct: kvHit }) : ""}`
                      : t("ui.unsampled")));
              })(),

              // 卡 2：信噪比
              h("div", { className: "sc-mini-kpi" },
                h("div", { className: "sc-kpi-hd" },
                  h("span", { className: "sc-kpi-lbl" }, t("ck3.colSnr")),
                  isDeferredQuiet
                    ? h("span", { className: "sc-kpi-tag", style: { color: "var(--cl-acc)" } }, snrReasonLabel(sessRow.snrReason))
                    : ((sessRow && sessRow.shouldTrigger) || (!isLiveSess && curSnr != null && curSnr < snrThresh))
                      ? h("span", { className: "sc-kpi-tag warn" }, t("ui.pendingPage"))
                      : h("span", { className: "sc-kpi-tag" },
                          h("span", { className: "clv2-dot", style: { width: 5, height: 5, background: "var(--cl-ok)" } }),
                          t("sc3.normal"))),
                h("div", { className: "sc-kpi-val ck-mono", style: { color: snrCol } },
                  curSnr != null ? `${Math.round(curSnr * 100)}%` : "—"),
                h("div", { className: "sc-kpi-sub ck-mono" }, t("sc3.thresh", { pct: Math.round(snrThresh * 100) }))),

              // 卡 3：真实净省
              h("div", { className: "sc-mini-kpi" },
                h("div", { className: "sc-kpi-hd" },
                  h("span", { className: "sc-kpi-lbl" }, t("sc3.netSaved")),
                  h("button", {
                    type: "button",
                    className: "sc-kpi-sw",
                    title: t("sc3.toggleBasis"),
                    onClick: () => setRoiMode(roiMode === "prompt" ? "kv" : "prompt"),
                  }, (roiMode === "prompt" ? t("ck2.heroSavedPrompt") : t("ck2.heroSavedKv")) + " ⇄")),
                h("div", { className: "sc-kpi-val ck-mono", style: { color: netSaved < 0 ? "var(--cl-crit)" : "var(--cl-ok)" } },
                  fmtSignedTok(netSaved)),
                h("div", { className: "sc-kpi-sub ck-mono", style: netSaved < 0 ? { color: "var(--cl-warn)" } : undefined },
                  netSaved < 0
                    ? t("sc3.relUnpaid", { v: fmtTok(mt.rawReleasedTokens || 0) })
                    : t("sc3.relAvg", { v: fmtTok(mt.rawReleasedTokens || 0), s: mt.observedAvgSteps != null ? mt.observedAvgSteps : 0 }))),

              // 卡 4：守门放行
              h("div", { className: "sc-mini-kpi" },
                h("div", { className: "sc-kpi-hd" },
                  h("span", { className: "sc-kpi-lbl" }, t("sc3.gatePass")),
                  h("span", { className: "sc-kpi-tag ck-mono", style: { color: "var(--cl-ok)" } },
                    `${(stages.gate && stages.gate.avgMs) || 0}ms`)),
                h("div", { className: "sc-kpi-val ck-mono", style: { color: "var(--cl-ok)" } },
                  stages.gate && stages.gate.passRate != null
                    ? (stages.gate.passRate >= 1 ? "100%" : fmtPct(stages.gate.passRate, 1))
                    : "—"),
                h("div", { className: "sc-kpi-sub ck-mono" },
                  t("sc3.gateRecSub", { c: (stages.gate && stages.gate.checks) || 0, cited: (stages.recall && stages.recall.cited) || 0, inj: (stages.recall && stages.recall.injected) || 0 })))),

            // 非对称主图区：左实时锯齿削峰图 + 右紧凑 4 阶段运行追踪卡
            h("div", { key: "sc-dual", className: "sc-dual-75" },
              h(SessionSawtoothCard, {
                sessionId,
                range,
                liveWin,
                onLiveWinChange: setLiveWin,
                sessionRow: sessRow,
                sessionDetail: detail,
                timeline: data && data.timeline,
                softCeiling: softCeil,
                hardCeiling: hardCeil,
                snrThreshold: snrThresh,
                refreshNonce,
                compactHeight: isSidebar,
                onGatePulse,
              }),
              h("div", { className: "sc-subcard" },
                h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } },
                  h("div", { style: { display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 } },
                    h("span", { className: "ck2-pdot", style: { background: pagingReady ? "var(--cl-warn)" : "var(--cl-ok)", color: pagingReady ? "var(--cl-warn)" : "var(--cl-ok)" } }),
                    h("span", { className: "ck2-chart-t" }, range === "live" ? t("sc.trackerTitleLive") : t("sc.trackerTitleHist"))),
                  h("span", { className: "ck-mono clv2-muted", style: { fontSize: 11, flex: "none" } }, range === "live" ? fmtAgo(sessRow && sessRow.sampledAt) : rangeLabelText(range))),
                h("div", { className: "sc-stage-list" },
                  // ① 守门 6 判据（纯净态默认折叠单行，触发时自动弹开闪烁 2.8s 后回折；支持随时点击展开）
                  (() => {
                    const isFlashing = gateFlashKeys.length > 0;
                    const hardFails = (Number(criteriaFail.constitution) || 0) + (Number(criteriaFail.mustKeep) || 0);
                    const totalFails = criteriaKeys.reduce((acc, k) => acc + (Number(criteriaFail[k]) || 0), 0);
                    const showCriteria = !gateOff && (gateManualOpen || isFlashing);
                    return h("div", { className: "sc-stage" + (!gateOff && isFlashing ? " warn flashing" : (!gateOff && hardFails > 0 ? " warn" : "")) },
                      h("div", {
                        className: "sc-stage-top sc-stage-gate-hd",
                        title: gateOff ? t("common.disabled") : (showCriteria ? t("common.collapse") : t("common.expandView")),
                        onClick: () => { if (!gateOff) setGateManualOpen((v) => !v); },
                      },
                        h("span", { className: "sc-stage-lhs" },
                          h("span", { className: "sc-stage-title" }, t("sc.stageGate")),
                          gateOff
                            ? h("span", { className: "clv2-pill sc-stage-pill", style: { opacity: 0.72 } }, t("common.disabled"))
                            : isFlashing
                              ? h("span", {
                                  className: "clv2-pill sc-stage-pill warn clv2-gate-flash",
                                  title: gateFlashKeys.map(criteriaHumanName).join("·"),
                                }, `⚡ ${gateFlashKeys.map(criteriaHumanName).join("·")}`)
                              : hardFails > 0
                                ? h("span", { className: "clv2-pill sc-stage-pill crit" }, t("sc3.redlineAlert", { n: hardFails }))
                                : h("span", { className: "clv2-pill sc-stage-pill ok" },
                                    totalFails > 0 ? t("sc3.pureHints", { n: totalFails }) : t("sc3.pureAll"))),
                        h("span", { className: "ck-mono sc-stage-rhs", style: { fontSize: 11, color: gateOff ? "var(--cl-ink3)" : ((stages.gate && stages.gate.suboptimal) > 0 ? "var(--cl-warn)" : "var(--cl-ok)") } },
                          gateOff ? t("common.disabled") : t("sc3.gateToggle", { c: (stages.gate && stages.gate.checks) || 0, ms: (stages.gate && stages.gate.avgMs) || 0, arr: showCriteria ? "▴" : "▾" }))),
                      showCriteria ? h("div", { style: { display: "flex", flexWrap: "wrap", gap: 4, marginTop: 3 } },
                        criteriaKeys.map((k) => {
                          const hitLive = gateFlashKeys.includes(k);
                          const bad = hitLive || (Number(criteriaFail[k]) || 0) > 0;
                          const isHard = k === "constitution" || k === "mustKeep";
                          const cls = hitLive ? (isHard ? "crit clv2-gate-flash" : "warn clv2-gate-flash") : (bad ? (isHard ? "crit" : "warn") : "ok");
                          return h("span", { key: k, className: "clv2-pill sc-stage-pill " + cls, style: { fontSize: 10.5 } },
                            `${hitLive ? "⚡" : (bad ? "⚠" : "✓")} ${criteriaHumanName(k)}`);
                        })) : null);
                  })(),
                  // ② Push 自动召回
                  h("div", { className: "sc-stage" },
                    h("div", { className: "sc-stage-top" },
                      h("span", { className: "sc-stage-lhs" },
                        h("span", { className: "sc-stage-title" }, t("sc.stageRecall")),
                        recallOff ? h("span", { className: "clv2-pill sc-stage-pill", style: { opacity: 0.72 } }, t("common.disabled")) : null),
                      h("span", { className: "ck-mono sc-stage-rhs", style: { fontSize: 11.5, color: recallOff ? "var(--cl-ink3)" : "var(--cl-acc)" } },
                        recallOff ? t("common.disabled") : t("sc3.recToggle", { cited: (stages.recall && stages.recall.cited) || 0, inj: (stages.recall && stages.recall.injected) || 0, tok: (stages.recall && stages.recall.avgInjectedTokens) || 0 }))),
                    h("div", { className: "sc-stage-sub" },
                      h("span", null, t("ck2.diagRecallSub", { inj: (stages.recall && stages.recall.injected) || 0, cited: (stages.recall && stages.recall.cited) || 0 })))),
                  // ③ 轮内工具瘦身（含 Schema v12 3 步滑窗回读误杀闭环观测）
                  (() => {
                    const prStage = stages.prune || {};
                    const rrMiss = Number(prStage.reReadMisses) || 0;
                    const rrPct = prStage.reReadMissRate != null ? `${Math.round(Number(prStage.reReadMissRate) * 100)}%` : "—";
                    const rrSuffix = !prunerOff && (Number(prStage.passes) || 0) > 0
                      ? (rrMiss > 0 ? ` · ${t("sc.reReadMissSub", { n: rrMiss, pct: rrPct })}` : ` · ${t("sc.reReadZero")}`)
                      : "";
                    return h("div", { className: "sc-stage" + (!prunerOff && rrMiss > 0 ? " warn" : "") },
                      h("div", { className: "sc-stage-top" },
                        h("span", { className: "sc-stage-lhs" },
                          h("span", { className: "sc-stage-title" }, t("sc.stagePrune")),
                          prunerOff
                            ? h("span", { className: "clv2-pill sc-stage-pill", style: { opacity: 0.72 } }, t("common.disabled"))
                            : (rrMiss > 0 ? h("span", { className: "clv2-pill sc-stage-pill warn" }, `⚠ ${t("sc.reReadMissPill", { n: rrMiss })}`) : null)),
                        h("span", { className: "ck-mono sc-stage-rhs", style: { fontSize: 11.5, color: prunerOff ? "var(--cl-ink3)" : "var(--cl-cyan)" } },
                          prunerOff ? t("common.disabled") : t("sc3.prunerTotal", { n: prStage.passes || 0 }))),
                      h("div", { className: "sc-stage-sub" },
                        h("span", null, t("sc3.prunerSaved", { tok: fmtTok(prStage.savedTokens || 0), ms: prStage.avgMs || 0, rr: rrSuffix }))));
                  })(),
                  // ④ 主动换页就绪度（真实反映关闭态 / 轮次模式 / SNR 触发原因 / 容量余量，杜绝自相矛盾）
                  (() => {
                    const pageSub = trigOff
                      ? t("snr.trigger-disabled")
                      : pagingReady
                        ? (curP != null && curP >= softCeil
                            ? t("sc.stagePageReady")
                            : (sessRow && sessRow.snrReason
                                ? snrReasonLabel(sessRow.snrReason)
                                : `SNR ${curSnr != null ? Math.round(curSnr * 100) : 0}% < ${Math.round(snrThresh * 100)}%`))
                        : trigTurnsMode
                          ? t("cockpit.pagingTurns")
                          : (isDeferredQuiet && sessRow && sessRow.snrReason
                              ? `${snrReasonLabel(sessRow.snrReason)} · ${t("sc.stagePageCool", { left: fmtPct(Math.max(0, softCeil - (curP || 0)), 1) })}`
                              : t("sc.stagePageCool", { left: fmtPct(Math.max(0, softCeil - (curP || 0)), 1) }));
                    return h("div", { className: "sc-stage" + (pagingReady ? " warn" : "") },
                      h("div", { className: "sc-stage-top" },
                        h("span", { className: "sc-stage-title" }, t("sc.stagePage")),
                        h("span", { className: "ck-mono sc-stage-rhs", style: { fontSize: 11.5, color: trigOff ? "var(--cl-ink3)" : (pagingReady ? "var(--cl-warn)" : "var(--cl-ok)") } },
                          trigOff ? t("common.disabled") : (pagingReady ? t("sc3.nextDelta") : (trigTurnsMode ? t("cockpit.pagingTurns") : t("sc3.readyPct", { pct: displayReadyPct }))))),
                      h("div", { className: "ck2-bar lg", style: { marginTop: 2 } },
                        h("div", { className: "ck2-bar-fill", style: { width: displayReadyPct + "%", background: pagingReady ? "var(--cl-warn)" : "var(--cl-acc)" } })),
                      h("div", { className: "sc-stage-sub" },
                        h("span", null, pageSub)));
                  })())))] : null),

        // 下层容器：左侧「工作记忆 / 多轮节约账单」Tab，右上角「运作记录」侧边栏触发按钮（默认收起）
        h("section", { className: "sc-deck" },
          h("div", { className: "sc-tabs" },
            h("div", { className: "sc-tab-list", role: "tablist" },
              h("button", { type: "button", role: "tab", "aria-selected": subTab === "memory" ? "true" : "false", className: "sc-tab" + (subTab === "memory" ? " on" : ""), onClick: () => setSubTab("memory") },
                h("span", null, t("sc.tabMemory")),
                h("span", { className: "clv2-pill ck-mono", style: { padding: "0 6px", fontSize: 11 } }, `${memActive} · 🔒${memLocked}`)),
              h("button", { type: "button", role: "tab", "aria-selected": subTab === "bill" ? "true" : "false", className: "sc-tab" + (subTab === "bill" ? " on" : ""), onClick: () => setSubTab("bill") },
                h("span", null, t("sc.tabBill")))),
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 8 } },
              loading ? h("span", { className: "clv2-muted", style: { fontSize: 11.5 } }, t("ws.loading")) : null,
              h("button", {
                type: "button",
                className: "sc-ops-trigger" + (subTab === "memory" && opsAsideOpen ? " on" : ""),
                "aria-pressed": subTab === "memory" && opsAsideOpen ? "true" : "false",
                title: t("wb2.sidebarToggleTip"),
                onClick: () => {
                  if (subTab !== "memory") {
                    setSubTab("memory");
                    setOpsAsideOpen(true);
                  } else {
                    setOpsAsideOpen((v) => !v);
                  }
                },
              },
                h(Icon, { name: "list", size: 13 }),
                h("span", null, t("sc.tabLog"))))),

          subTab === "memory"
            ? h("div", { className: "sc-mem-shell" },
                h("div", { className: "sc-mem-main" },
                  h(WorkspaceView, { sessionId, embedded: true, scrollable: true, onNotify, openSession: mode === "workbench" ? openSession : null })),
                opsAsideOpen ? h("aside", { className: "sc-ops-aside" },
                  h("div", { className: "sc-ops-aside-inner" },
                    h("div", { className: "sc-ops-aside-hd" },
                      h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, color: "var(--cl-ink)", minWidth: 0 } },
                        h(Icon, { name: "list", size: 13 }),
                        h("span", { style: { whiteSpace: "nowrap" } }, t("sc.tabLog")),
                        h("span", { className: "clv2-pill acc", style: { padding: "0 6px", fontSize: 10 } }, t("tl.onlyCurrent"))),
                      h(IconBtn, { icon: "close", sm: true, title: t("common.close"), onClick: () => setOpsAsideOpen(false) })),
                    h("div", { className: "sc-ops-aside-bd" },
                      h(TimelineView, {
                        key: sessionId,
                        compact: true,
                        sessionId,
                        lockSession: true,
                        externalRange: "all",
                        onNotify,
                        onOpenWorkspace: () => setOpsAsideOpen(false),
                      })))) : null)
            : h(SessionSavingsBillTable, {
                key: sessionId,
                sessionId,
                roiMode,
                refreshNonce: refreshNonce + billRefreshNonce,
                onNotify,
              })));
    }
