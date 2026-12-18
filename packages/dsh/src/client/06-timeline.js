    // ==================== 视图 2：运作时间线与审计 ====================
    function fmtDayHeading(ms) {
      if (!ms) return t("common.unknownDate");
      try {
        const d = new Date(Number(ms));
        const now = new Date();
        const pad = (x) => String(x).padStart(2, "0");
        const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const todayKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        const yest = new Date(now.getTime() - 86400000);
        const yestKey = `${yest.getFullYear()}-${pad(yest.getMonth() + 1)}-${pad(yest.getDate())}`;
        const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        if (key === todayKey) return t("common.today", { md });
        if (key === yestKey) return t("common.yesterday", { md });
        return key;
      } catch { return t("common.unknownDate"); }
    }

    function fmtClock(ms) {
      if (!ms) return "—";
      try {
        const d = new Date(Number(ms));
        const pad = (x) => String(x).padStart(2, "0");
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      } catch { return "—"; }
    }

    function TimelineView(props) {
      const { locale } = useI18n();
      const {
        sessionId, lockSession = false, sessionTitle = "", onClearSession, onNotify,
        initialFilter, initialOnlyCurrent, initialTimeRange, onClearTimeRange,
        onOpenWorkspace, compact = false, externalRange = null, onSelectSession = null,
      } = props;
      const [events, setEvents] = useState([]);
      const [loading, setLoading] = useState(true);
      const [loadingMore, setLoadingMore] = useState(false);
      const [hasMore, setHasMore] = useState(false);
      const [nextCursor, setNextCursor] = useState(null); // { ts, keys }
      const [maint, setMaint] = useState(null);

      const cleanSid = typeof sessionId === "string"
        ? sessionId.trim()
        : (sessionId && typeof sessionId === "object" && typeof sessionId.id === "string" ? sessionId.id.trim() : "");
      const normRange = (r) => {
        if (!r) return (lockSession || compact) ? "all" : "24h";
        if (r === "live") return "24h";
        return r;
      };

      const [internalRange, setInternalRange] = useState(() => (lockSession || compact) ? "all" : "24h"); // 10m | 30m | 1h | 8h | 24h | 7d | 30d | all
      const range = externalRange ? normRange(externalRange) : internalRange;
      const [filterType, setFilterType] = useState(initialFilter || "all");
      const [onlyCurrent, setOnlyCurrent] = useState(lockSession ? true : (initialOnlyCurrent !== undefined ? !!initialOnlyCurrent : false));
      const [hideNoise, setHideNoise] = useState(true);
      const [onlyAnomaly, setOnlyAnomaly] = useState(false);
      const [searchQ, setSearchQ] = useState("");
      const [expanded, setExpanded] = useState({});
      const [confirmRb, setConfirmRb] = useState(null);
      const [showMaint, setShowMaint] = useState(false);
      const [confirmMaint, setConfirmMaint] = useState(null); // "prune" | "prune-noise" | null
      const [busy, setBusy] = useState(false);

      const tlTopRef = useRef(null);
      const reqGenRef = useRef(0);
      const inFlightRef = useRef(false);

      useEffect(() => { if (initialFilter) setFilterType(initialFilter); }, [initialFilter]);
      useEffect(() => {
        if (lockSession) setOnlyCurrent(true);
        else if (initialOnlyCurrent !== undefined) setOnlyCurrent(!!initialOnlyCurrent);
      }, [initialOnlyCurrent, lockSession]);

      const getBatchSize = useCallback(() => (
        calcViewportBatchSize(tlTopRef.current, compact ? 84 : 62, compact ? 12 : 20, compact ? 30 : 50)
      ), [compact]);

      const buildQs = useCallback((cursor = null, limOverride = null) => {
        const lim = limOverride || getBatchSize();
        const qs = ["type=" + encodeURIComponent(filterType), "limit=" + encodeURIComponent(String(lim))];
        if (lockSession) {
          qs.push("strictSession=1");
          if (cleanSid) qs.push("sessionId=" + encodeURIComponent(cleanSid));
        } else if (onlyCurrent && cleanSid) {
          qs.push("sessionId=" + encodeURIComponent(cleanSid));
        }
        if (hideNoise) qs.push("hideNoise=1");
        if (onlyAnomaly) qs.push("onlyAnomaly=1");
        if (searchQ.trim()) qs.push("q=" + encodeURIComponent(searchQ.trim()));
        if (initialTimeRange && initialTimeRange.startMs) {
          qs.push("sinceMs=" + encodeURIComponent(String(initialTimeRange.startMs)));
          if (initialTimeRange.endMs) qs.push("untilMs=" + encodeURIComponent(String(initialTimeRange.endMs)));
        } else if (range !== "all") {
          const spanMs = range === "10m" ? 10 * 60 * 1000
            : range === "30m" ? 30 * 60 * 1000
            : range === "1h" ? 3600 * 1000
            : range === "8h" ? 8 * 3600 * 1000
            : range === "24h" ? 24 * 3600 * 1000
            : range === "30d" ? 30 * 24 * 3600 * 1000
            : 7 * 24 * 3600 * 1000;
          qs.push("sinceMs=" + encodeURIComponent(String(Date.now() - spanMs)));
        }
        const beforeTs = cursor && typeof cursor === "object" ? cursor.ts : cursor;
        const beforeKeys = cursor && typeof cursor === "object" && Array.isArray(cursor.keys) ? cursor.keys : [];
        if (beforeTs) qs.push("beforeTs=" + encodeURIComponent(String(beforeTs)));
        if (beforeKeys.length) qs.push("beforeKeys=" + encodeURIComponent(beforeKeys.join(",")));
        return qs.join("&");
      }, [filterType, onlyCurrent, lockSession, cleanSid, getBatchSize, hideNoise, onlyAnomaly, searchQ, initialTimeRange, range]);

      const evUid = (ev) => `${ev.kind}:${(ev.data && ev.data.id) ?? ""}:${ev.ts || 0}`;

      const resetAndLoad = useCallback(async () => {
        const gen = ++reqGenRef.current;
        if (lockSession && !cleanSid) {
          inFlightRef.current = false;
          setEvents([]);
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
          const j = await apiJson("/api/resido/v2/timeline?" + buildQs(null, getBatchSize()));
          if (gen !== reqGenRef.current) return;
          const rawList = Array.isArray(j.events) ? j.events : [];
          const list = (lockSession && cleanSid)
            ? rawList.filter((ev) => ev && String(ev.sessionId || "").trim() === cleanSid)
            : rawList;
          setEvents(list);
          const nextHasMore = !!j.hasMore && !!(j.nextBeforeTs) && list.length > 0;
          setHasMore(nextHasMore);
          setNextCursor(nextHasMore ? { ts: j.nextBeforeTs, keys: j.nextBeforeKeys || [] } : null);
          setExpanded({});
          if (j.maintenance) setMaint(j.maintenance);
        } catch (e) {
          if (gen === reqGenRef.current && onNotify) onNotify("err", String((e && e.message) || e));
        } finally {
          if (gen === reqGenRef.current) {
            inFlightRef.current = false;
            setLoading(false);
          }
        }
      }, [buildQs, getBatchSize, onNotify, lockSession, cleanSid]);

      const loadMore = useCallback(async () => {
        if (inFlightRef.current || loading || loadingMore || !hasMore || !nextCursor) return;
        const gen = reqGenRef.current;
        const cursor = nextCursor;
        inFlightRef.current = true;
        setLoadingMore(true);
        try {
          const j = await apiJson("/api/resido/v2/timeline?" + buildQs(cursor, getBatchSize()));
          if (gen !== reqGenRef.current) return;
          const rawList = Array.isArray(j.events) ? j.events : [];
          const list = (lockSession && cleanSid)
            ? rawList.filter((ev) => ev && String(ev.sessionId || "").trim() === cleanSid)
            : rawList;
          setEvents((prev) => {
            if (!list.length) return prev;
            const seen = new Set(prev.map(evUid));
            const next = prev.slice();
            for (const ev of list) {
              const k = evUid(ev);
              if (!seen.has(k)) { seen.add(k); next.push(ev); }
            }
            return next;
          });
          const nextHasMore = !!j.hasMore && !!(j.nextBeforeTs) && list.length > 0;
          setHasMore(nextHasMore);
          setNextCursor(nextHasMore ? { ts: j.nextBeforeTs, keys: j.nextBeforeKeys || [] } : null);
          if (j.maintenance) setMaint(j.maintenance);
        } catch (e) {
          if (gen === reqGenRef.current && onNotify) onNotify("err", String((e && e.message) || e));
        } finally {
          if (gen === reqGenRef.current) {
            inFlightRef.current = false;
            setLoadingMore(false);
          }
        }
      }, [buildQs, getBatchSize, onNotify, lockSession, cleanSid, loading, loadingMore, hasMore, nextCursor]);

      useEffect(() => {
        setEvents([]);
        setHasMore(false);
        setNextCursor(null);
      }, [cleanSid, lockSession]);

      const firstSearchRef = useRef(true);
      useEffect(() => { resetAndLoad(); }, [filterType, onlyCurrent, cleanSid, lockSession, hideNoise, onlyAnomaly, initialTimeRange, range]);
      useEffect(() => {
        if (firstSearchRef.current) { firstSearchRef.current = false; return; }
        const t = setTimeout(() => resetAndLoad(), 240);
        return () => clearTimeout(t);
      }, [searchQ]);

      const doRollback = async (cpId) => {
        setBusy(true);
        try {
          await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "rollback", checkpointId: cpId }),
          });
          setConfirmRb(null);
          onNotify("ok", t("tl.rollbackOk"));
          await resetAndLoad();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const doMaint = async (action) => {
        setBusy(true);
        try {
          const r = await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action }),
          });
          setConfirmMaint(null);
          if (r.maintenance) setMaint(r.maintenance);
          onNotify("ok", action === "prune-noise"
            ? t("tl.pruneNoiseOk", { total: fmtNum(r.totalDeleted), gate: fmtNum(r.deletedGate), ck: fmtNum(r.deletedSkippedCk) })
            : t("tl.pruneExpiredOk"));
          await resetAndLoad();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const toggleExpand = (k) => setExpanded((p) => ({ ...p, [k]: !p[k] }));

      const grouped = useMemo(() => {
        const out = [];
        const map = new Map();
        for (const ev of events) {
          const day = fmtDayHeading(ev.ts);
          let g = map.get(day);
          if (!g) { g = { day, items: [] }; map.set(day, g); out.push(g); }
          g.items.push(ev);
        }
        return out;
      }, [events, locale]);

      const noiseTotal = (maint && maint.noiseTotal) || 0;
      const expiredTotal = (maint && maint.expiredTotal) || 0;

      return h("div", { className: "tl-inner" + (compact ? " compact" : ""), ref: tlTopRef },
        // 工具栏：紧凑侧栏模式自动隐藏冗余时间段与维护栏，聚焦类型 + 仅异常 + 搜索
        h("div", { className: "tl-toolbar", style: compact ? { gap: 6, padding: "6px 0", flexWrap: "wrap" } : undefined },
          !compact && !externalRange ? h("div", { className: "ck-seg" },
            [["1h", "1h"], ["24h", "24h"], ["7d", "7d"], ["all", t("common.all")]].map(([k, l]) =>
              h("button", {
                key: k,
                className: (!initialTimeRange && range === k) ? "on" : "",
                onClick: () => { if (onClearTimeRange) onClearTimeRange(); setInternalRange(k); },
              }, l))) : null,
          h("div", { className: "ck-seg" },
            [["all", t("tl.typeAll")], ["checkpoint", t("tl.typeCheckpoint")], ["recall", t("tl.typeRecall")], ["gate", t("tl.typeGate")], ["curation", t("tl.typeCuration")]].map(([tp, l]) =>
              h("button", { key: tp, className: filterType === tp ? "on" : "", onClick: () => setFilterType(tp) }, l))),
          !compact ? h("label", { className: "tl-chk", title: t("tl.hideNoiseTip") },
            h("input", { type: "checkbox", checked: hideNoise, onChange: (e) => setHideNoise(!!e.target.checked) }),
            t("tl.hideNoise")) : null,
          h("label", { className: "tl-chk", title: t("tl.onlyAnomalyTip") },
            h("input", { type: "checkbox", checked: onlyAnomaly, onChange: (e) => setOnlyAnomaly(!!e.target.checked) }),
            t("tl.onlyAnomaly")),
          !compact && !lockSession && sessionId ? h("label", { className: "tl-chk" },
            h("input", { type: "checkbox", checked: onlyCurrent, onChange: (e) => setOnlyCurrent(!!e.target.checked) }),
            t("tl.onlyCurrent")) : null,
          h("input", {
            className: "tl-search",
            style: compact ? { flex: "1 1 130px", minWidth: 110 } : undefined,
            placeholder: lockSession ? t("tl.searchLocal") : t("tl.searchGlobal"),
            value: searchQ,
            onChange: (e) => setSearchQ(e.target.value),
            onKeyDown: (e) => { if (e.key === "Enter") resetAndLoad(); },
          }),
          h("div", { style: { marginLeft: "auto", display: "inline-flex", gap: 6, alignItems: "center" } },
            !compact && !lockSession ? h("button", {
              className: "clv2-btn sm" + (showMaint ? " warn" : ""),
              onClick: () => { setShowMaint(!showMaint); setConfirmMaint(null); },
              title: t("tl.maintTip"),
            }, t("tl.maintBtn", { cnt: (noiseTotal + expiredTotal) > 0 ? ` (${fmtNum(noiseTotal + expiredTotal)})` : "" })) : null,
            compact
              ? h(IconBtn, { icon: "refresh", title: t("common.refresh"), onClick: () => resetAndLoad() })
              : h("button", { className: "clv2-btn sm", onClick: () => resetAndLoad() }, t("common.refresh")))),

        // 全局时间线按单会话筛选胶囊（不依赖全局顶栏下拉框）
        !lockSession && onlyCurrent && sessionId ? h("div", { className: "ck-scope-bar" },
          h("div", null,
            h("strong", null, t("tl.scopeSession")),
            sessionTitle || shortSid(sessionId)),
          h("div", { style: { display: "inline-flex", gap: 6 } },
            onOpenWorkspace ? h("button", { className: "clv2-btn sm pri", onClick: () => onOpenWorkspace(sessionId) }, t("tl.enterSessionLedger")) : null,
            h("button", {
              className: "clv2-btn sm",
              onClick: () => { setOnlyCurrent(false); if (onClearSession) onClearSession(); },
            }, t("tl.clearSessionFilter")))) : null,

        // 驾驶舱时间桶下钻精准时段胶囊
        initialTimeRange && initialTimeRange.startMs ? h("div", { className: "ck-scope-bar" },
          h("div", null,
            h("strong", null, t("tl.lockedTimeRange")),
            initialTimeRange.label || fmtTime(initialTimeRange.startMs),
            h("span", { className: "clv2-muted ck-mono", style: { marginLeft: 8 } },
              `${fmtTime(initialTimeRange.startMs)} ~ ${fmtTime(initialTimeRange.endMs)}`)),
          h("button", { className: "clv2-btn sm", onClick: () => { if (onClearTimeRange) onClearTimeRange(); } }, t("tl.clearTimeRange"))) : null,

        // 安全清理维护内联条（带实时条数预览与二次内联确认）
        showMaint ? h("div", { className: "tl-maint-bar" },
          h("div", { style: { display: "flex", flexDirection: "column", gap: 2 } },
            h("strong", null, t("tl.maintTitle")),
            h("span", { className: "clv2-muted" },
              t("tl.maintDesc", { expired: fmtNum(expiredTotal), gate: fmtNum(maint && maint.noiseGate), ck: fmtNum(maint && maint.noiseSkippedCheckpoints), noise: fmtNum(noiseTotal) }))),
          h("div", { style: { display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" } },
            confirmMaint === "prune"
              ? [
                  h("button", { key: "cp1", className: "clv2-btn sm warn", disabled: busy, onClick: () => doMaint("prune") }, t("tl.confirmPrune7d", { n: fmtNum(expiredTotal) })),
                  h("button", { key: "cp2", className: "clv2-btn sm", onClick: () => setConfirmMaint(null) }, t("common.cancel")),
                ]
              : h("button", { className: "clv2-btn sm", disabled: busy || expiredTotal === 0, onClick: () => setConfirmMaint("prune") }, t("tl.btnPrune7d", { n: fmtNum(expiredTotal) })),
            confirmMaint === "prune-noise"
              ? [
                  h("button", { key: "cn1", className: "clv2-btn sm crit", disabled: busy, onClick: () => doMaint("prune-noise") }, t("tl.confirmPruneNoise", { n: fmtNum(noiseTotal) })),
                  h("button", { key: "cn2", className: "clv2-btn sm", onClick: () => setConfirmMaint(null) }, t("common.cancel")),
                ]
              : h("button", { className: "clv2-btn sm warn", disabled: busy || noiseTotal === 0, onClick: () => setConfirmMaint("prune-noise") }, t("tl.btnPruneNoise", { n: fmtNum(noiseTotal) })))) : null,

        // 时间线主体（按日分组 + 左侧时间轴导轨 + 单行摘要/点击展开详情）
        loading && events.length === 0
          ? h("div", { className: "clv2-muted", style: { padding: 28, textAlign: "center" } }, t("tl.loading"))
          : grouped.length === 0
            ? h("div", { className: "clv2-muted", style: { padding: 32, textAlign: "center" } },
                hideNoise || onlyAnomaly || searchQ ? t("tl.emptyFiltered") : t("tl.empty"))
            : grouped.map((grp) => h("div", { key: grp.day },
                h("div", { className: "tl-day-hd" }, t("tl.dayHeader", { day: grp.day, n: grp.items.length })),
                h("div", { className: "tl-list" },
                  grp.items.map((ev, idx) => {
                    const d = ev.data || {};
                    const key = `${ev.kind}-${d.id || idx}-${ev.ts}`;
                    const isOpen = !!expanded[key];
                    const sessName = ev.sessionTitle || shortSid(ev.sessionId);

                    let nodeCol = "var(--cl-acc)";
                    let cardCls = "";
                    let badge = null;
                    let summary = "";
                    let metricBadge = null;
                    let durTxt = "";
                    let rightAction = null;
                    let detailNode = null;

                    if (ev.kind === "checkpoint") {
                      const isPrune = d.triggerSource === "intra-turn-prune" || d.distillMode === "tool-prune";
                      const isImgOffload = d.triggerSource === "image-offload" || d.distillMode === "image-offload";
                      const isNonPage = isPrune || isImgOffload || d.distillMode === "adopt-readonly";
                      const isRb = d.status === "rolled_back";
                      const isSkip = d.status === "skipped";
                      const saved = Math.max(0, (Number(d.beforeTokens) || 0) - (Number(d.afterTokens) || 0));
                      const ratio = (Number(d.beforeTokens) || 0) > 0 ? saved / Number(d.beforeTokens) : null;
                      nodeCol = isRb ? "var(--cl-crit)" : isSkip ? "var(--cl-ink3)" : (isPrune || isImgOffload) ? "var(--cl-cyan)" : "var(--cl-acc)";
                      cardCls = isRb ? "crit" : "";
                      const typeLbl = isRb ? t("tl.ckRolledBack") : isSkip ? t("tl.ckSkipped", { reason: skipReasonLabel(d.skipReason) || t("tl.ckSkippedWord") })
                        : isImgOffload ? t("tl.ckImageOffload") : isPrune ? t("tl.ckPrune") : t("tl.ckPage");
                      badge = h("span", {
                        className: "clv2-pill " + (isRb ? "crit" : isSkip ? "" : (isPrune || isImgOffload) ? "" : "acc"),
                        style: (isPrune || isImgOffload) && !isRb ? { color: "var(--cl-cyan)", borderColor: "color-mix(in srgb, var(--cl-cyan) 45%, transparent)" } : undefined,
                      }, typeLbl);
                      if (d.status === "applied") {
                        metricBadge = h("span", { className: "clv2-pill ok ck-mono" },
                          `${fmtTok(d.beforeTokens)} → ${fmtTok(d.afterTokens)}${ratio != null ? ` (-${(ratio * 100).toFixed(0)}%)` : ""}`);
                      }
                      const trigLbl = triggerLabel(d.triggerSource) || "";
                      const modeLbl = d.distillMode ? distillModeMeta(d.distillMode).label : "";
                      summary = [
                        trigLbl && !isPrune && !isImgOffload ? trigLbl : null,
                        modeLbl && !isPrune && !isImgOffload ? modeLbl : null,
                        d.snrBefore != null ? t("tl.ckSnrBefore", { pct: fmtPct(d.snrBefore, 0) }) : null,
                        d.shadowedCount ? t("tl.ckShadowed", { n: d.shadowedCount }) : null,
                        d.diff ? `+${(d.diff.added || []).length}/-${(d.diff.removed || []).length}/🔒${(d.diff.lockedKept || []).length}` : null,
                      ].filter(Boolean).join(" · ");
                      durTxt = d.durationMs != null ? `${d.durationMs}ms` : "";
                      const canRollback = d.status === "applied" && !isNonPage
                        && (!!d.snapshotPath || d.rollbackKind === "zstd-tail");
                      if (canRollback) {
                        const rbTitle = d.rollbackKind === "zstd-tail" && !d.snapshotPath ? t("tl.rollbackZeroCopyTip") : "";
                        rightAction = confirmRb === d.id
                          ? h("span", { style: { display: "inline-flex", gap: 4 }, onClick: (e) => e.stopPropagation() },
                              h("button", { className: "clv2-btn sm crit", disabled: busy, onClick: () => doRollback(d.id) }, t("tl.confirmRollback")),
                              h("button", { className: "clv2-btn sm", onClick: () => setConfirmRb(null) }, t("common.cancel")))
                          : h("button", { className: "clv2-btn sm warn", title: rbTitle, onClick: (e) => { e.stopPropagation(); setConfirmRb(d.id); } }, t("tl.rollback"));
                      }
                      if (isOpen) {
                        detailNode = h("div", { className: "tl-detail" },
                          h("div", { className: "clv2-muted ck-mono" },
                            t("tl.ckMeta", {
                              id: d.id,
                              sid: shortSid(d.sessionId),
                              model: d.model ? t("tl.ckMetaModel", { model: d.model }) : "",
                              span: d.shadowStartSeq != null ? t("tl.ckMetaSpan", { start: d.shadowStartSeq, end: d.shadowEndSeq }) : "",
                            })),
                          d.triggerBasis ? h("div", { className: "clv2-muted" }, t("ws.triggerBasis", { basis: d.triggerBasis })) : null,
                          d.diff ? h("div", { className: "clv2-diff-box" },
                            (d.diff.lockedKept || []).slice(0, 6).map((x, i) => h("div", { key: "lk" + i, className: "clv2-diff-row lock" }, `🔒 [${slotLabel(x.slot)}] ${x.content}`)),
                            (d.diff.added || []).slice(0, 8).map((x, i) => h("div", { key: "ad" + i, className: "clv2-diff-row add" }, `+ [${slotLabel(x.slot)}] ${x.content}`)),
                            (d.diff.removed || []).slice(0, 6).map((x, i) => h("div", { key: "rm" + i, className: "clv2-diff-row rem" }, `- [${slotLabel(x.slot)}] ${x.content}`))) : null,
                          onOpenWorkspace ? h("div", null,
                            h("button", { className: "clv2-btn sm pri", onClick: () => onOpenWorkspace(ev.sessionId) }, t("tl.openWorkspace"))) : null);
                      }
                    } else if (ev.kind === "recall") {
                      nodeCol = d.cited ? "var(--cl-ok)" : "var(--cl-cyan)";
                      badge = h("span", { className: "clv2-pill " + (d.cited ? "ok" : "acc") },
                        d.cited ? t("tl.recallCited", { n: d.citedCount || 1 }) : t("tl.recallHit", { n: d.hitCount || 0 }));
                      metricBadge = h("span", { className: "clv2-pill ck-mono" }, `+${fmtNum(d.injectedTokens)} tok`);
                      summary = d.cue ? t("tl.recallCue", { cue: d.cue }) : t("tl.recallInjectedDefault");
                      durTxt = `${Number(d.checkMs || 0).toFixed(1)}ms`;
                      if (isOpen) {
                        detailNode = h("div", { className: "tl-detail" },
                          d.cue ? h("div", { className: "clv2-muted" }, t("tl.recallFullCue", { cue: d.cue })) : null,
                          Array.isArray(d.items) && d.items.length
                            ? d.items.map((it, j) => h("div", { key: j, className: "clv2-diff-row add" },
                                `[${slotLabel(it.slot)} · ${scopeLabel(it.scope)}] ${it.content}`))
                            : h("div", { className: "clv2-muted" }, t("tl.recallNoItems")));
                      }
                    } else if (ev.kind === "gate") {
                      const okGate = d.verdict === "optimal" || d.verdict === "optimal_agg";
                      const isTo = d.verdict === "timeout";
                      const explained = explainGateEvent(d);
                      nodeCol = okGate ? "var(--cl-ok)" : isTo ? "var(--cl-crit)" : "var(--cl-warn)";
                      cardCls = okGate ? "" : isTo ? "crit" : "anom";
                      badge = h("span", { className: "clv2-pill " + (okGate ? "ok" : isTo ? "crit" : "warn") },
                        okGate ? t("tl.gateOk", { n: d.count }) : isTo ? t("tl.gateTimeout") : t("tl.gateWarn", { n: d.count }));
                      summary = explained.headline;
                      durTxt = `${Number(d.checkMs || 0).toFixed(1)}ms`;
                      if (isOpen) {
                        const critObj = d.criteria || {};
                        detailNode = h("div", { className: "tl-detail" },
                          h("div", { className: "clv2-mbar" },
                            getCriteriaMeta().map(([k, lbl]) => {
                              const pass = critObj[k] !== false;
                              return h("span", { key: k, className: "clv2-pill " + (pass ? "ok" : "crit") }, (pass ? "✓ " : "✗ ") + lbl);
                            })),
                          explained.items.length
                            ? explained.items.map((it, j) =>
                                h("div", {
                                  key: j,
                                  style: {
                                    padding: "6px 8px", borderRadius: 6, background: "var(--cl-bg2)",
                                    borderLeft: "3px solid " + (isTo ? "var(--cl-crit)" : "var(--cl-warn)"),
                                    marginTop: 6, fontSize: 12,
                                  },
                                },
                                  h("div", { style: { fontWeight: 600, color: "var(--cl-ink)" } }, it.title),
                                  it.desc ? h("div", { style: { color: "var(--cl-ink2)", marginTop: 2 } }, t("tl.gateReason", { desc: it.desc })) : null,
                                  it.advice ? h("div", { style: { color: "var(--cl-acc)", marginTop: 2 } }, t("tl.gateAdvice", { advice: it.advice })) : null,
                                  it.raw ? h("div", { className: "clv2-muted ck-mono", style: { fontSize: 10.5, marginTop: 3 } }, t("tl.gateRawCode", { raw: it.raw })) : null))
                            : null);
                      }
                    } else {
                      nodeCol = "var(--cl-warn)";
                      const opLbl = curationOpLabel(d.op);
                      badge = h("span", { className: "clv2-pill warn" }, opLbl);
                      const txt = (d.after && d.after.content) || (d.before && d.before.content) || "—";
                      summary = txt;
                      if (isOpen) {
                        detailNode = h("div", { className: "tl-detail" },
                          d.before && d.before.content ? h("div", { className: "clv2-diff-row rem" }, t("tl.curBefore", { text: d.before.content })) : null,
                          d.after && d.after.content ? h("div", { className: "clv2-diff-row add" }, t("tl.curAfter", { text: d.after.content })) : null);
                      }
                    }

                    if (compact) {
                      const isAnomCard = cardCls === "crit" || (ev.kind === "gate" && d.verdict !== "optimal" && d.verdict !== "optimal_agg");
                      return h("div", {
                        key,
                        className: "ck2-op-card" + (cardCls === "crit" ? " crit" : isAnomCard ? " anom" : ""),
                        onClick: () => toggleExpand(key),
                      },
                        h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 } },
                          badge,
                          h("span", { className: "ck-mono clv2-muted", style: { fontSize: 11 } }, fmtClock(ev.ts))),
                        h("div", { style: { fontWeight: 500, lineHeight: 1.4, color: "var(--cl-ink)", wordBreak: "break-word" } }, summary || sessName),
                        h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } },
                          onSelectSession && ev.sessionId
                            ? h("button", {
                                type: "button",
                                className: "ck2-op-sess",
                                title: sessName,
                                onClick: (e) => { e.stopPropagation(); onSelectSession(ev.sessionId); },
                              }, sessName)
                            : h("span", { className: "clv2-muted", style: { fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, sessName),
                          h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6, flex: "none" } },
                            metricBadge || (durTxt ? h("span", { className: "ck-mono", style: { fontSize: 11, fontWeight: 600, color: "var(--cl-ink)" } }, durTxt) : null),
                            rightAction)),
                        detailNode);
                    }

                    return h("div", { key, className: "tl-item" },
                      h("div", { className: "tl-ts", title: fmtTime(ev.ts) }, fmtClock(ev.ts)),
                      h("div", { className: "tl-rail" }, h("span", { className: "tl-node", style: { background: nodeCol } })),
                      h("div", { className: "tl-card " + cardCls },
                        h("div", { className: "tl-row-hd", onClick: () => toggleExpand(key) },
                          badge,
                          onSelectSession && ev.sessionId
                            ? h("button", {
                                type: "button",
                                className: "tl-sess",
                                style: { background: "transparent", border: 0, padding: 0, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 2 },
                                title: sessName,
                                onClick: (e) => { e.stopPropagation(); onSelectSession(ev.sessionId); },
                              }, sessName)
                            : h("span", { className: "tl-sess", title: sessName }, sessName),
                          metricBadge,
                          h("span", { className: "tl-summary", title: summary }, summary),
                          h("span", { className: "tl-meta ck-mono" },
                            durTxt ? h("span", null, durTxt) : null,
                            rightAction,
                            h("span", { style: { opacity: 0.7 } }, isOpen ? "▾" : "▸"))),
                        detailNode));
                  })))),

        // 游标增量加载底部条（不展示总条数与页码：滚近底部自动加载 + 点击「显示更多」兜底）
        h(LoadMoreFooter, {
          compact,
          hasMore,
          loading: loading || loadingMore,
          itemCount: events.length,
          onLoadMore: loadMore,
        }));
    }

