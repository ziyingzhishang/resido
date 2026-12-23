    // ==================== 视图 1：上下文工作台 ====================
    function WorkspaceView(props) {
      const { locale } = useI18n();
      const { sessionId, onNotify, openSession, embedded = false, scrollable = false } = props;
      const [ws, setWs] = useState(null);
      const [loading, setLoading] = useState(true);
      const [err, setErr] = useState(null);
      const [busy, setBusy] = useState(false);
      const [memViewMode, setMemViewMode] = useState("grouped"); // "grouped" | "compact"
      const [tier0Open, setTier0Open] = useState(false);

      // 新增记忆内联表单
      const [adding, setAdding] = useState(false);
      const [newSlot, setNewSlot] = useState("constraint");
      const [newScope, setNewScope] = useState("session");
      const [newText, setNewText] = useState("");
      const [newLocked, setNewLocked] = useState(true);

      // 内联编辑某条记忆
      const [editId, setEditId] = useState(null);
      const [editText, setEditText] = useState("");
      const [editSlot, setEditSlot] = useState("constraint");

      // 筛选 & 分页 & 右侧面板 Tab（diff | source | raw）
      const [searchQ, setSearchQ] = useState("");
      const [slotFilter, setSlotFilter] = useState("all"); // all | locked | constraint | decision | ...
      const [memPage, setMemPage] = useState(1);
      const [memPageSize, setMemPageSizeState] = useState(() => readSavedPageSize("resido-ps-ws-mem", 12, [12, 24, 0]));
      const setMemPageSize = useCallback((sz) => {
        setMemPageSizeState(sz);
        setMemPage(1);
        savePageSize("resido-ps-ws-mem", sz);
      }, []);
      const [showResolved, setShowResolved] = useState(false);
      const [showHostInst, setShowHostInst] = useState(false);
      const [resPage, setResPage] = useState(1);
      const [rightTab, setRightTab] = useState("diff");
      const [pickCkId, setPickCkId] = useState("");
      const [srcPage, setSrcPage] = useState(1);
      const [diffExpand, setDiffExpand] = useState({});
      const memPaneRef = useRef(null);

      // 溯源原文状态
      const [selMem, setSelMem] = useState(null);
      const [srcState, setSrcState] = useState({ loading: false, live: true, items: [], note: "" });
      const wsReqSeqRef = useRef(0);
      const wsAbortRef = useRef(null);
      const srcReqSeqRef = useRef(0);

      const load = useCallback(async () => {
        const seq = ++wsReqSeqRef.current;
        try { if (wsAbortRef.current) wsAbortRef.current.abort(); } catch {}
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        wsAbortRef.current = ac;
        try {
          const q = sessionId ? ("?sessionId=" + encodeURIComponent(sessionId)) : "";
          const j = await apiJson("/api/resido/v2/workspace" + q, ac ? { signal: ac.signal } : undefined);
          if (seq !== wsReqSeqRef.current) return;
          setWs(j);
          setErr(null);
          if (j.latestCheckpoint && !pickCkId) setPickCkId(j.latestCheckpoint.id);
        } catch (e) {
          if (e && e.name === "AbortError") return;
          if (seq === wsReqSeqRef.current) setErr(String((e && e.message) || e));
        } finally {
          if (seq === wsReqSeqRef.current) setLoading(false);
        }
      }, [sessionId, pickCkId]);

      useEffect(() => () => {
        try { if (wsAbortRef.current) wsAbortRef.current.abort(); } catch {}
      }, []);

      useEffect(() => {
        setPickCkId("");
        setSelMem(null);
        setMemPage(1);
        setResPage(1);
        setSrcPage(1);
        setSlotFilter("all");
        setDiffExpand({});
        setLoading(true);
        load();
      }, [sessionId]);

      useEffect(() => {
        const iv = setInterval(() => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          load();
        }, 8000);
        return () => clearInterval(iv);
      }, [load]);

      useEffect(() => {
        if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
        const onSettingsChanged = () => { load(); };
        window.addEventListener("resido:settings-changed", onSettingsChanged);
        return () => { try { window.removeEventListener("resido:settings-changed", onSettingsChanged); } catch {} };
      }, [load]);

      const loadSource = useCallback(async (mem) => {
        const seq = ++srcReqSeqRef.current;
        setSelMem(mem);
        setRightTab("source");
        setSrcPage(1);
        const seqs = Array.isArray(mem && mem.sourceSeqs) ? mem.sourceSeqs : [];
        if (!seqs.length) {
          setSrcState({ loading: false, live: true, items: [], note: t("ws.noSourceSeq") });
          return;
        }
        setSrcState({ loading: true, live: true, items: [], note: "" });
        try {
          const j = await apiJson("/api/resido/v2/source?sessionId="
            + encodeURIComponent(mem.sessionId || sessionId || "")
            + "&seqs=" + encodeURIComponent(seqs.join(",")));
          if (seq !== srcReqSeqRef.current) return;
          setSrcState({ loading: false, live: !!j.live, items: j.items || [], note: j.note ? localizeApiText(j.note) : "" });
        } catch (e) {
          if (seq === srcReqSeqRef.current) {
            setSrcState({ loading: false, live: false, items: [], note: String((e && e.message) || e) });
          }
        }
      }, [sessionId]);

      const formatSyncHint = (sync) => {
        if (!sync || !sync.mode) return "";
        if (sync.mode === "checkpoint-updated") {
          const n = (sync.updatedSessions && sync.updatedSessions.length) || 1;
          return n > 1 ? t("ws.syncMulti", { n }) : t("ws.syncOne");
        }
        if (sync.mode === "next-step-live-inject") return t("ws.syncNextStep");
        if (sync.mode === "partial-fallback") return t("ws.syncPartial");
        if (sync.mode === "saved-offline") return t("ws.syncOffline");
        return "";
      };

      const createMem = async () => {
        if (!newText.trim()) return;
        setBusy(true);
        try {
          const r = await apiJson("/api/resido/v2/memories", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              sessionId: sessionId || (ws && ws.sessionId) || "global",
              slot: newSlot,
              scope: newScope,
              content: newText.trim(),
              userLocked: newLocked,
            }),
          });
          setNewText("");
          setAdding(false);
          onNotify("ok", t("ws.created", { locked: newLocked ? t("ws.createdLocked") : "", sync: formatSyncHint(r && r.sync) }));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const actMem = async (id, action, extra = {}) => {
        setBusy(true);
        try {
          const r = await apiJson("/api/resido/v2/memories/act", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, action, sessionId: sessionId || (ws && ws.sessionId) || "", ...extra }),
          });
          if (action === "edit") setEditId(null);
          const msgMap = {
            edit: t("ws.actEdit"),
            lock: t("ws.actLock"),
            unlock: t("ws.actUnlock"),
            unprotect: t("ws.actUnprotect"),
            resolve: t("ws.actResolve"),
            delete: t("ws.actDelete"),
            restore: t("ws.actRestore"),
            scope: t("ws.actScope"),
          };
          onNotify("ok", (msgMap[action] || t("ws.actDefault")) + formatSyncHint(r && r.sync));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const doUndo = async () => {
        setBusy(true);
        try {
          const r = await apiJson("/api/resido/v2/memories/undo", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId: sessionId || (ws && ws.sessionId) || null }),
          });
          onNotify("ok", t("ws.undone", { sync: formatSyncHint(r && r.sync) }));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const doAction = async (action) => {
        const sid = sessionId || (ws && ws.sessionId);
        if (!sid) return;
        setBusy(true);
        try {
          const r = await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action, sessionId: sid }),
          });
          onNotify("ok", action === "apply-memories"
            ? t("ws.appliedMemories", { id: r.compactionId || "ok" })
            : t("ws.distilledNow", { mode: r.distillMode || "?", count: fmtNum(r.shadowedCount) }));
          setPickCkId("");
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const SLOT_ORDER = { constraint: 0, decision: 1, goal: 2, open_issue: 3, progress: 4, next_step: 5, note: 6 };

      const searchedMems = useMemo(() => {
        const list = (ws && ws.memories) || [];
        const q = searchQ.trim().toLowerCase();
        const hit = !q ? list : list.filter((m) => String(m.content || "").toLowerCase().includes(q)
          || String(slotLabel(m.slot) || "").toLowerCase().includes(q));
        return [...hit].sort((a, b) => {
          const al = a.userLocked ? 1 : 0, bl = b.userLocked ? 1 : 0;
          if (al !== bl) return bl - al;
          const ap = a.autoProtected ? 1 : 0, bp = b.autoProtected ? 1 : 0;
          if (ap !== bp) return bp - ap;
          const as = SLOT_ORDER[a.slot] ?? 9, bs = SLOT_ORDER[b.slot] ?? 9;
          if (as !== bs) return as - bs;
          return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
        });
      }, [ws, searchQ, locale]);

      const filteredMems = useMemo(() => {
        if (slotFilter === "all") return searchedMems;
        if (slotFilter === "locked") return searchedMems.filter((m) => !!m.userLocked);
        return searchedMems.filter((m) => m.slot === slotFilter);
      }, [searchedMems, slotFilter]);

      // 注意：所有 hook 必须位于条件 early-return 之前，否则 ws 从 null 变为有值时
      // hook 数量变化会触发 React #310（Rendered more hooks than during the previous render）。
      const promoMap = useMemo(() => {
        const map = new Map();
        for (const p of ((ws && ws.promotionSuggestions) || [])) {
          if (p && p.id) map.set(p.id, p);
        }
        return map;
      }, [ws]);

      if (loading && !ws) return h("div", { className: "clv2-muted", style: { padding: 20 } }, t("ws.loading"));
      if (err && !ws) return h("div", { className: "clv2-toast err" }, t("ws.loadFailed", { err }));
      if (!ws) return null;

      const slotDefs = getSlotDefs();
      const li = ws.liveInfo;
      const snr = ws.snr;
      const snrPct = (snr && snr.metrics) ? Math.round((Number(snr.metrics.snr) || 0) * 100) : null;
      const snrDeferred = !!(snr && !snr.shouldTrigger && (snr.reason === "low-pressure-deadzone" || snr.reason === "kv-roi-deferred"));
      const snrCls = !snr ? ""
        : snr.shouldTrigger ? "warn"
        : snrDeferred ? "acc"
        : (snrPct !== null && snr.thresholds && snr.metrics.snr < snr.thresholds.snrThreshold && snr.hasFoldableSpan) ? "warn" : "ok";
      const snrTip = (snr && snr.metrics)
        ? t("ws.snrTip", {
            scope: snr.metrics.scope === "shadow" ? t("ws.snrScopeShadow") : t("ws.snrScopeSurface"),
            sig: fmtNum(snr.metrics.signalTokens),
            noi: fmtNum(snr.metrics.noiseTokens),
            tool: fmtNum(snr.metrics.toolNoiseTokens),
            host: fmtNum(snr.metrics.hostNoiseTokens),
            dup: fmtNum(snr.metrics.duplicateNoiseTokens),
            reason: snrReasonLabel(snr.reason),
          })
        : "";
      const pct = (li && li.contextWindow > 0) ? Math.min(100, Math.round((li.pressureTokens / li.contextWindow) * 100)) : 0;
      const lastGate = ws.gate && ws.gate.lastCheck;
      const ckList = ws.recentCheckpoints || [];
      const activeCk = ckList.find((c) => c.id === pickCkId) || ws.latestCheckpoint || null;
      const diff = activeCk && activeCk.diff;

      const renderMemCard = (m) => {
        const isEdit = editId === m.id;
        const isSel = selMem && selMem.id === m.id;
        const promo = promoMap.get(m.id) || null;
        const tags = Array.isArray(m.tags) ? m.tags : [];
        const borderCol = m.userLocked ? "var(--cl-warn)" : (SLOT_COLOR[m.slot] || "var(--cl-acc)");
        return h("div", {
          key: m.id,
          className: "clv2-mcard wm2-styled" + (m.userLocked ? " locked" : "") + (isSel ? " sel" : ""),
          style: { borderLeftColor: borderCol },
          onClick: () => { if (!isEdit) loadSource(m); },
        },
          isEdit
            ? h("div", { onClick: (e) => e.stopPropagation() },
                h("div", { style: { display: "flex", gap: 8, marginBottom: 6 } },
                  h("select", { className: "clv2-select", value: editSlot, onChange: (e) => setEditSlot(e.target.value) },
                    slotDefs.map((s) => h("option", { key: s.key, value: s.key }, s.label)))),
                h("textarea", {
                  className: "clv2-ta", value: editText,
                  onChange: (e) => setEditText(e.target.value),
                }),
                h("div", { className: "clv2-mbar", style: { marginTop: 6 } },
                  h("button", {
                    className: "clv2-btn pri sm", disabled: busy || !editText.trim(),
                    onClick: () => actMem(m.id, "edit", { content: editText.trim(), slot: editSlot }),
                  }, t("ws.saveApply")),
                  h("button", { className: "clv2-btn sm", onClick: () => setEditId(null) }, t("common.cancel"))))
            : h("div", { className: "wm2-card-txt" }, m.content),
          tags.length && !isEdit ? h("div", { style: { display: "flex", gap: 4, flexWrap: "wrap" } },
            tags.slice(0, 5).map((tg) => h("span", { key: tg, className: "clv2-pill", style: { fontSize: 10, opacity: 0.78 } }, "#" + tg))) : null,
          !isEdit ? h("div", { className: "wm2-card-meta" },
            h("div", { className: "wm2-card-info" },
              m.userLocked ? h("span", {
                className: "wm2-badge-ico warn",
                title: t("ws.lockedTip"),
                "aria-label": t("ws.lockedPill"),
              }, h(Icon, { name: "lock", size: 11, strokeWidth: 2 })) : null,
              !m.userLocked && m.autoProtected ? h("span", {
                className: "wm2-badge-ico acc",
                title: t("ws.autoProtTip", { n: m.survivalCount || 1 }),
                "aria-label": t("ws.autoProtPill"),
              }, h(Icon, { name: "shield", size: 11, strokeWidth: 2 })) : null,
              m.supersedesId ? h("span", {
                className: "wm2-badge-ico ok",
                title: t("ws.supersedesTip", { id: m.supersedesId, preview: m.supersededPreview ? " — " + m.supersededPreview : "" }),
                "aria-label": t("ws.supersedesPill"),
              }, h(Icon, { name: "replace", size: 11, strokeWidth: 2 })) : null,
              h("span", { style: { color: SLOT_COLOR[m.slot] || "var(--cl-ink2)", fontWeight: 600, flexShrink: 0 } }, slotLabel(m.slot)),
              h("span", { style: { flexShrink: 0 } }, "·"),
              h("span", { style: { flexShrink: 0 } }, scopeLabel(m.scope)),
              h("span", { style: { flexShrink: 0 } }, "·"),
              h("span", { className: "wm2-card-sub" }, `${originLabel(m.origin)}${m.updatedAt ? " · " + fmtAgo(m.updatedAt) : ""}`),
              promo && !m.userLocked ? h("button", {
                type: "button",
                className: "clv2-btn sm",
                style: { fontSize: 10, padding: "0 5px", height: 18, lineHeight: "16px", flexShrink: 0 },
                disabled: busy,
                title: promo.reason,
                onClick: (e) => {
                  e.stopPropagation();
                  if (promo.recommendedAction === "lock") actMem(m.id, "lock");
                  else actMem(m.id, "scope", { scope: "project" });
                },
              }, promo.recommendedAction === "lock" ? t("ws.promoLock") : t("ws.promoProject")) : null),
            h("div", { className: "wm2-card-acts", onClick: (e) => e.stopPropagation() },
              h("button", {
                type: "button", className: "wm2-act-btn", disabled: busy,
                title: t("common.edit"), "aria-label": t("common.edit"),
                onClick: () => { setEditId(m.id); setEditText(m.content); setEditSlot(m.slot); },
              }, h(Icon, { name: "edit", size: 12 })),
              h("button", {
                type: "button", className: "wm2-act-btn" + (m.userLocked ? " warn" : ""), disabled: busy,
                title: m.userLocked ? t("common.unlock") : t("common.lock"),
                "aria-label": m.userLocked ? t("common.unlock") : t("common.lock"),
                onClick: () => actMem(m.id, m.userLocked ? "unlock" : "lock"),
              }, h(Icon, { name: m.userLocked ? "unlock" : "lock", size: 12 })),
              !m.userLocked && m.autoProtected ? h("button", {
                type: "button", className: "wm2-act-btn acc", disabled: busy,
                title: t("ws.unprotect"), "aria-label": t("ws.unprotect"),
                onClick: () => actMem(m.id, "unprotect"),
              }, h(Icon, { name: "shieldOff", size: 12 })) : null,
              m.status === "active"
                ? h("button", {
                    type: "button", className: "wm2-act-btn ok", disabled: busy,
                    title: t("common.resolve"), "aria-label": t("common.resolve"),
                    onClick: () => actMem(m.id, "resolve"),
                  }, h(Icon, { name: "check", size: 12 }))
                : h("button", {
                    type: "button", className: "wm2-act-btn acc", disabled: busy,
                    title: t("common.restore"), "aria-label": t("common.restore"),
                    onClick: () => actMem(m.id, "restore"),
                  }, h(Icon, { name: "rotateCcw", size: 12 })),
              h("select", {
                className: "clv2-select wm2-scope-sel",
                value: m.scope, disabled: busy,
                "aria-label": scopeLabel(m.scope),
                onChange: (e) => actMem(m.id, "scope", { scope: e.target.value }),
              },
                h("option", { value: "session" }, t("scope.short.session")),
                h("option", { value: "project" }, t("scope.short.project")),
                h("option", { value: "global" }, t("scope.short.global"))),
              h("button", {
                type: "button", className: "wm2-act-btn" + (m.sourceSeqs && m.sourceSeqs.length ? " has-cnt" : ""),
                title: t("ws.sourceBtn", { cnt: m.sourceSeqs && m.sourceSeqs.length ? ` (${m.sourceSeqs.length})` : "" }),
                "aria-label": t("ws.sourceBtn", { cnt: m.sourceSeqs && m.sourceSeqs.length ? ` (${m.sourceSeqs.length})` : "" }),
                onClick: () => loadSource(m),
              },
                h(Icon, { name: "link", size: 12 }),
                m.sourceSeqs && m.sourceSeqs.length ? h("span", { className: "wm2-act-cnt ck-mono" }, m.sourceSeqs.length) : null),
              h("button", {
                type: "button", className: "wm2-act-btn crit", disabled: busy,
                title: t("common.delete"), "aria-label": t("common.delete"),
                onClick: () => actMem(m.id, "delete"),
              }, h(Icon, { name: "trash", size: 12 }))))
          : null);
      };

      return h("div", { className: scrollable ? "clv2-view wm2-scroll-root" : "clv2-view" },
        // 顶部健康条（内嵌单会话驾驶舱时自动隐藏重复压力条，仅保留核心写操作按钮）
        !embedded ? h("div", { className: "clv2-ribbon" },
          h("span", { className: "clv2-pill " + (ws.live ? "ok" : "") },
            h("span", { className: "clv2-dot", style: { background: ws.live ? "var(--cl-ok)" : "var(--cl-ink3)" } }),
            ws.live ? t("ws.statusLive") : t("ws.statusHistory")),
          li ? h("span", { style: { fontSize: 12, display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }, title: (snr && snr.pressureBasis) ? `metering: ${snr.pressureBasis}` : undefined },
            t("ws.contextLabel"),
            h("strong", null, fmtNum(li.pressureTokens) + (li.contextWindow ? (" / " + fmtNum(li.contextWindow)) : "") + " tok"),
            li.contextWindow ? h("span", { className: "clv2-bar" }, h("i", { style: { width: pct + "%" } })) : null,
            snr && snr.healthBand && snr.healthBand !== "unknown"
              ? h("span", {
                  className: "clv2-pill " + (snr.healthBand === "critical" ? "crit" : snr.healthBand === "elevated" ? "warn" : "ok"),
                  style: { padding: "0 6px", fontSize: 11 },
                }, snr.healthBand === "sweet-spot" ? t("sc.bandSweet")
                  : snr.healthBand === "light" ? t("sc.bandLight")
                  : snr.healthBand === "elevated" ? t("sc.bandElevated")
                  : "50%+")
              : null,
            snr && snr.cacheHitRatio != null
              ? h("span", { className: "clv2-pill acc ck-mono", style: { padding: "0 6px", fontSize: 11 } },
                  t("sc.kvHitShort", { pct: Math.round(Number(snr.cacheHitRatio) * 100) }))
              : null,
            h("span", { className: "clv2-muted" }, t("ws.surfaceMeta", { turns: li.surfaceTurns, nodes: li.surfaceNodes }))) : null,
          snr && snr.metrics
            ? h("span", { className: "clv2-pill " + snrCls, title: snrTip },
                t("ws.snrPill", {
                  pct: snrPct,
                  tok: fmtNum(snr.metrics.noiseTokens),
                  cold: snr.coldStart ? t("ws.snrCold") : "",
                  trig: snr.shouldTrigger ? t("ws.snrTrigger") : "",
                }))
            : null,
          ws.recallSummary && ws.recallSummary.injectedCount > 0
            ? h("span", {
                className: "clv2-pill ok",
                title: t("ws.recallTip", { cnt: ws.recallSummary.injectedCount, tok: fmtNum(ws.recallSummary.totalInjectedTokens), ms: ws.recallSummary.avgMs }),
              },
              t("ws.recallPill", {
                cnt: ws.recallSummary.injectedCount,
                cite: ws.recallSummary.citationRate !== null ? t("ws.recallCite", { pct: Math.round(ws.recallSummary.citationRate * 100) }) : "",
              }))
            : null,
          ws.latestCheckpoint
            ? h("span", { className: "clv2-pill acc" },
                t("ws.latestCk", {
                  trig: triggerLabel(ws.latestCheckpoint.triggerSource),
                  mode: ws.latestCheckpoint.distillMode,
                  tok: fmtNum(ws.latestCheckpoint.afterTokens),
                }))
            : h("span", { className: "clv2-muted" }, t("ws.noCkYet")),
          h("div", { style: { display: "flex", gap: 4, flexWrap: "wrap" } },
            getCriteriaMeta().map(([k, lbl]) => {
              const c = lastGate && lastGate.criteria ? lastGate.criteria[k] : null;
              const cls = c === true ? "ok" : c === false ? "crit" : "";
              const tip = lastGate && lastGate.reasons && lastGate.reasons.length
                ? lastGate.reasons.map((r) => { const ex = explainGateReason(r); return ex.title + (ex.advice ? "｜" + ex.advice : ""); }).join("\n")
                : (lastGate ? t("ws.gateOkTip", { ms: lastGate.checkMs }) : t("ws.gateNoneTip"));
              return h("span", { key: k, className: "clv2-pill " + cls, title: tip }, lbl);
            })),
          h("div", { style: { display: "flex", gap: 6, marginLeft: "auto", flexWrap: "wrap", alignItems: "center" } },
            ws.live && ws.liveSyncStatus && ws.liveSyncStatus.pendingLiveInjectCount > 0 ? h("span", {
              className: "clv2-pill ok",
              title: t("ws.pendingLiveTip"),
            }, t("ws.pendingLivePill", { n: ws.liveSyncStatus.pendingLiveInjectCount })) : null,
            ws.live && ws.hasPendingEdits ? h("button", {
              className: "clv2-btn warn", disabled: busy,
              onClick: () => doAction("apply-memories"),
            }, t("ws.resyncBtn")) : null,
            ws.live ? h("button", {
              className: "clv2-btn pri", disabled: busy,
              onClick: () => doAction("distill-now"),
            }, busy ? t("common.processing") : t("ws.distillNowBtn")) : null,
            ws.canUndo ? h("button", { className: "clv2-btn", disabled: busy, onClick: doUndo }, t("ws.undoBtn")) : null,
            ws.sessionId && openSession ? h("button", {
              className: "clv2-btn", onClick: () => openSession(ws.sessionId),
            }, t("ws.enterSessionBtn")) : null,
            h("button", { className: "clv2-btn", disabled: busy, onClick: load }, t("common.refreshPlain")))) : null,

        // 单块顶部控制面板：只读记忆注入体积标签（真实取自内核 renderedWorkingSet，零硬编码，仅逼近/触发裁剪时提示）+ 搜索 + 分组切换 + 新增
        (() => {
          const rws = (ws && ws.renderedWorkingSet) || {};
          const usedTok = Number(rws.tokens) || 0;
          const capTok = Number(rws.budgetCap || rws.maxTokens) || 0;
          const droppedN = Number(rws.droppedCount) || 0;
          const pctUsed = capTok > 0 ? Math.min(100, Math.round((usedTok / capTok) * 100)) : 0;
          const allMems = (ws && ws.memories) || [];
          const slotCntMap = {};
          for (const m of allMems) slotCntMap[m.slot] = (slotCntMap[m.slot] || 0) + 1;
          const lockedN = searchedMems.filter((m) => !!m.userLocked).length;
          const injTone = (droppedN > 0 || (capTok > 0 && pctUsed >= 95))
            ? "crit"
            : (capTok > 0 && pctUsed >= 85) ? "warn" : "norm";
          const slotDistTxt = Object.entries(slotCntMap)
            .map(([sk, cnt]) => `${slotLabel(sk)} ${cnt}`)
            .join(" · ") || "—";
          const injTip = t("wm2.injectBudgetTip", {
            used: fmtNum(usedTok),
            max: capTok > 0 ? fmtNum(capTok) : "—",
            pct: pctUsed,
            dist: slotDistTxt,
          });
          return h("div", { className: "wm2-budget" },
            h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
              h("span", { className: "wm2-inj-pill " + injTone, title: injTip },
                h("span", { className: "wm2-inj-lbl" }, t("wm2.injectBudgetLabel")),
                h("span", { className: "ck-mono wm2-inj-num" },
                  injTone === "norm"
                    ? `~${fmtTok(usedTok)} tok`
                    : `~${fmtTok(usedTok)}${capTok > 0 ? "/" + fmtTok(capTok) : ""} tok`),
                droppedN > 0
                  ? h("span", { className: "wm2-inj-warn" }, t("wm2.injectBudgetDropped", { n: droppedN }))
                  : injTone === "crit"
                    ? h("span", { className: "wm2-inj-warn" }, t("wm2.injectBudgetCrit"))
                    : injTone === "warn"
                      ? h("span", { className: "wm2-inj-warn" }, t("wm2.injectBudgetWarn"))
                      : null),
              h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
                h("input", {
                  className: "clv2-input", style: { width: 155 }, placeholder: t("ws.memSearch"),
                  value: searchQ, onChange: (e) => { setSearchQ(e.target.value); setMemPage(1); },
                }),
                h("div", { className: "ck2-seg sm" },
                  h("button", { type: "button", className: "ck2-seg-btn" + (memViewMode === "grouped" ? " on" : ""), onClick: () => setMemViewMode("grouped") }, t("wm2.viewGrouped")),
                  h("button", { type: "button", className: "ck2-seg-btn" + (memViewMode === "compact" ? " on" : ""), onClick: () => setMemViewMode("compact") }, t("wm2.viewCompact"))),
                h("button", { type: "button", className: "clv2-btn sm pri", onClick: () => setAdding(!adding) }, adding ? t("common.collapse") : t("ws.addBtn")),
                embedded && ws.canUndo ? h("button", { type: "button", className: "clv2-btn sm", disabled: busy, onClick: doUndo }, t("ws.undoBtn")) : null,
                embedded && ws.live && ws.hasPendingEdits ? h("button", { type: "button", className: "clv2-btn sm warn", disabled: busy, onClick: () => doAction("apply-memories") }, t("ws.resyncBtn")) : null)),
            searchedMems.length > 0 ? h("div", { className: "clv2-slot-bar", style: { margin: 0 } },
              h("button", {
                className: "clv2-chip" + (slotFilter === "all" ? " on" : ""),
                onClick: () => { setSlotFilter("all"); setMemPage(1); },
              }, t("ws.chipAll", { n: searchedMems.length })),
              lockedN > 0 ? h("button", {
                className: "clv2-chip" + (slotFilter === "locked" ? " on" : ""),
                onClick: () => { setSlotFilter(slotFilter === "locked" ? "all" : "locked"); setMemPage(1); },
              }, t("ws.chipLocked", { n: lockedN })) : null,
              slotDefs.map((sd) => {
                const cnt = searchedMems.filter((m) => m.slot === sd.key).length;
                if (!cnt) return null;
                return h("button", {
                  key: sd.key,
                  className: "clv2-chip" + (slotFilter === sd.key ? " on" : ""),
                  onClick: () => { setSlotFilter(slotFilter === sd.key ? "all" : sd.key); setMemPage(1); },
                },
                  h("span", { className: "clv2-dot", style: { background: sd.color, width: 6, height: 6 } }),
                  `${sd.label} (${cnt})`);
              })) : null);
        })(),

        // 主体 7:5 左右分栏（左清晰记忆流 + 右 Sticky/独立滚动检视器）
        h("div", { className: scrollable ? "wm2-layout wm2-scroll-split" : "wm2-layout" },
          // 左栏：Tier 0 折叠条 + 语义分组/紧凑清单 + 已解决区
          h("div", { ref: memPaneRef, className: scrollable ? "wm2-col-scroll" : undefined, style: { minWidth: 0, display: "flex", flexDirection: "column", gap: 10 } },

            // 内联新增表单
            adding ? h("div", { className: "clv2-mcard locked", style: { background: "var(--cl-card2)", marginBottom: 12 } },
              h("div", { className: "clv2-mbar", style: { marginBottom: 8 } },
                h("select", { className: "clv2-select", value: newSlot, onChange: (e) => setNewSlot(e.target.value) },
                  slotDefs.map((s) => h("option", { key: s.key, value: s.key }, s.label))),
                h("select", { className: "clv2-select", value: newScope, onChange: (e) => setNewScope(e.target.value) },
                  h("option", { value: "session" }, t("scope.opt.session")),
                  h("option", { value: "project" }, t("scope.opt.project")),
                  h("option", { value: "global" }, t("scope.opt.global"))),
                h("label", { style: { fontSize: 12, display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" } },
                  h("input", { type: "checkbox", checked: newLocked, onChange: (e) => setNewLocked(!!e.target.checked) }),
                  t("ws.addLockLabel"))),
              h("textarea", {
                className: "clv2-ta", value: newText,
                placeholder: t("ws.addPlaceholder"),
                onChange: (e) => setNewText(e.target.value),
              }),
              h("div", { className: "clv2-mbar", style: { marginTop: 6 } },
                h("button", { className: "clv2-btn pri", disabled: busy || !newText.trim(), onClick: createMem }, t("ws.saveApply")),
                h("button", { className: "clv2-btn", onClick: () => { setAdding(false); setNewText(""); } }, t("common.cancel")))) : null,

            // 折叠式 Tier 0/0.5 只读护栏、活跃执行计划与宿主指令摘要条（默认收起释放首屏空间，点击可展开）
            (() => {
              const hostSources = (ws.hostInstructions && Array.isArray(ws.hostInstructions.sources)) ? ws.hostInstructions.sources : [];
              const mustItems = (ws.mustKeep && ws.mustKeep.status === "ok" && Array.isArray(ws.mustKeep.items)) ? ws.mustKeep.items : [];
              const peerItems = (ws.mustKeep && Array.isArray(ws.mustKeep.peerItems)) ? ws.mustKeep.peerItems : [];
              const execSt = (ws.executionState && ws.executionState.hasPlan && !ws.executionState.staleCompleted)
                ? ws.executionState : null;
              const execItems = execSt && Array.isArray(execSt.items) ? execSt.items : [];
              const execTotal = execSt && execSt.counts ? Number(execSt.counts.total || execItems.length || 0) : 0;
              const tier0Count = hostSources.length + mustItems.length;
              if (tier0Count === 0 && peerItems.length === 0 && !execSt) return null;
              const stripLabel = execSt
                ? t("wm2.tier0StripWithPlan", { n: tier0Count, plan: execTotal })
                : t("wm2.tier0Strip", { n: tier0Count });
              const execStatusColor = (st) => (
                st === "in_progress" ? "var(--cl-pri, #3b82f6)"
                  : st === "blocked" ? "var(--cl-err, #ef4444)"
                    : st === "completed" ? "var(--cl-ok, #10b981)"
                      : "var(--cl-ink3)"
              );
              return h("div", { className: "wm2-tier0", style: { marginBottom: 10 } },
                h("div", {
                  style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, cursor: "pointer" },
                  onClick: () => setTier0Open((v) => !v),
                },
                  h("span", { style: { fontWeight: 600 } }, stripLabel),
                  h("span", { className: "clv2-muted", style: { fontSize: 11 } }, tier0Open ? t("common.collapse") : t("common.expandView"))),
                tier0Open ? h("div", { style: { marginTop: 8, display: "flex", flexDirection: "column", gap: 8 } },
                  execSt ? h("div", {
                    style: { padding: "7px 9px", borderRadius: 6, background: "var(--cl-card)", borderLeft: "3px solid var(--cl-pri, #3b82f6)" },
                  },
                    h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4, flexWrap: "wrap" } },
                      h("div", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 } },
                        h("strong", null, t("wm2.execTitle")),
                        h("span", { className: "clv2-muted" }, execSt.allCompleted
                          ? t("wm2.execAllDone", { total: execTotal })
                          : t("wm2.execProgress", {
                              done: (execSt.counts && execSt.counts.completed) || 0,
                              total: execTotal,
                              active: (execSt.counts && execSt.counts.inProgress) || 0,
                              pending: (execSt.counts && execSt.counts.pending) || 0,
                            }))),
                      h("span", { className: "clv2-pill", style: { fontSize: 10 } },
                        execSt.inTail ? t("wm2.execLocTail") : t("wm2.execLocCheckpoint"))),
                    execItems.length ? h("div", { style: { display: "flex", flexDirection: "column", gap: 3 } },
                      execItems.slice(0, 12).map((it, idx) => h("div", {
                        key: (it.id || idx) + "-" + idx,
                        style: { display: "flex", alignItems: "baseline", gap: 6, fontSize: 11.5, opacity: it.status === "completed" ? 0.65 : 1 },
                      },
                        h("span", {
                          style: {
                            fontSize: 10, fontWeight: 600, flex: "none",
                            color: execStatusColor(it.status),
                          },
                        }, `[${t("wm2.execStatus." + (it.status || "pending"))}]`),
                        h("span", { style: { textDecoration: it.status === "completed" ? "line-through" : "none" } }, it.title)))) : null) : null,
                  hostSources.length ? h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
                    hostSources.map((src) => h("div", {
                      key: src.id,
                      style: { padding: "6px 8px", borderRadius: 6, background: "var(--cl-card)", border: "1px solid var(--cl-line)" },
                    },
                      h("div", { style: { display: "flex", justifyContent: "space-between", gap: 8, fontSize: 11.5 } },
                        h("strong", null, src.label),
                        h("span", { className: "clv2-muted ck-mono" }, `~${fmtNum(src.tokens)} tok`)),
                      Array.isArray(src.summaryLines) && src.summaryLines.length
                        ? h("ul", { style: { margin: "4px 0 0 16px", padding: 0, fontSize: 11, color: "var(--cl-ink2)" } },
                            src.summaryLines.map((ln, idx) => h("li", { key: idx }, ln)))
                        : null))) : null,
                  mustItems.length ? h("div", { style: { padding: "6px 8px", borderRadius: 6, background: "var(--cl-card)", borderLeft: "3px solid var(--cl-ok)" } },
                    mustItems.map((it, idx) => h("div", { key: idx, style: { fontSize: 11.5, padding: "2px 0" } },
                      h("strong", { style: { marginRight: 6 } }, `[${it.id}|${it.state}]`), it.title))) : null,
                  peerItems.length ? h("div", { style: { padding: "6px 8px", borderRadius: 6, background: "var(--cl-card)", borderLeft: "3px solid var(--cl-warn)", opacity: 0.9 } },
                    peerItems.map((it, idx) => h("div", { key: idx, style: { fontSize: 11.5, padding: "2px 0" } },
                      h("strong", { style: { marginRight: 6 } }, `[${it.id}|${it.state}|${t("ws.peerKeepTag")}]`), it.title))) : null) : null);
            })(),

            // 客观展示已隔离的跨项目/其他会话/全局/过期未结项（零污染自证）
            (() => {
              const f = ws.mustKeep && ws.mustKeep.filtered;
              if (!f) return null;
              const blocked = (f.otherSession || 0) + (f.otherProject || 0) + (f.globalOrOrphan || 0) + (f.stalePeer || 0);
              if (blocked <= 0) return null;
              const parts = [];
              if (f.otherProject) parts.push(t("ws.isolatedOtherProject", { n: f.otherProject }));
              if (f.otherSession) parts.push(t("ws.isolatedOtherSession", { n: f.otherSession }));
              if (f.globalOrOrphan) parts.push(t("ws.isolatedGlobal", { n: f.globalOrOrphan }));
              if (f.stalePeer) parts.push(t("ws.isolatedStale", { n: f.stalePeer }));
              return h("div", {
                className: "clv2-muted",
                style: { fontSize: 11, marginBottom: 10, padding: "4px 8px", borderRadius: 6, background: "var(--cl-bg2)" },
              }, t("ws.isolatedBanner", { blocked, parts: parts.join(" · ") }));
            })(),

            // 清晰版工作记忆：语义分组（核心护栏 / 任务推进）⇄ 紧凑清单
            (() => {
              if (!filteredMems.length) {
                return h("div", { className: "clv2-muted", style: { padding: "24px 8px", textAlign: "center" } },
                  (searchQ.trim() || slotFilter !== "all") ? t("ws.memEmptyFiltered") : t("ws.memEmpty"));
              }
              const effSize = memPageSize === 0 ? filteredMems.length : Math.max(1, memPageSize);
              const memPages = Math.max(1, Math.ceil(filteredMems.length / effSize));
              const safeMemPage = Math.max(1, Math.min(memPage, memPages));
              const pageMems = memPageSize === 0
                ? filteredMems
                : filteredMems.slice((safeMemPage - 1) * effSize, safeMemPage * effSize);

              if (memViewMode === "compact") {
                return [
                  ...pageMems.map((m) => h("div", {
                    key: "cm-" + m.id,
                    className: "wm2-card" + (selMem && selMem.id === m.id ? " sel" : ""),
                    style: { padding: "6px 9px", marginBottom: 5 },
                    onClick: () => loadSource(m),
                  },
                    h("div", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12 } },
                      h("span", { className: "clv2-dot", style: { background: SLOT_COLOR[m.slot] || "var(--cl-ink3)", flex: "none" } }),
                      m.userLocked ? h("span", { title: t("common.lock") }, "🔒") : null,
                      h("span", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: m.content }, m.content),
                      h("span", { className: "clv2-pill", style: { fontSize: 10 } }, slotLabel(m.slot))))),
                  h(PaginationBar, {
                    key: "mem-pg",
                    page: safeMemPage,
                    total: filteredMems.length,
                    pageSize: memPageSize,
                    pageSizeOptions: [12, 24, 0],
                    unitLabel: t("common.unitItems"),
                    onPageChange: (p) => { setMemPage(p); scrollAnchor(memPaneRef); },
                    onPageSizeChange: setMemPageSize,
                  }),
                ];
              }

              const GUARD_SLOTS = new Set(["goal", "constraint", "decision"]);
              const guardItems = pageMems.filter((m) => GUARD_SLOTS.has(m.slot));
              const progItems = pageMems.filter((m) => !GUARD_SLOTS.has(m.slot));
              return [
                guardItems.length ? h("div", { key: "grp-guard", className: "wm2-group" },
                  h("div", { className: "wm2-group-hd" },
                    h("span", null, t("wm2.groupGuardrails")),
                    h("span", { className: "ck-mono" }, String(guardItems.length))),
                  guardItems.map(renderMemCard)) : null,
                progItems.length ? h("div", { key: "grp-prog", className: "wm2-group" },
                  h("div", { className: "wm2-group-hd" },
                    h("span", null, t("wm2.groupProgress")),
                    h("span", { className: "ck-mono" }, String(progItems.length))),
                  progItems.map(renderMemCard)) : null,
                h(PaginationBar, {
                  key: "mem-pg",
                  page: safeMemPage,
                  total: filteredMems.length,
                  pageSize: memPageSize,
                  pageSizeOptions: [12, 24, 0],
                  unitLabel: t("common.unitItems"),
                  onPageChange: (p) => { setMemPage(p); scrollAnchor(memPaneRef); },
                  onPageSizeChange: setMemPageSize,
                }),
              ];
            })(),

            // 已解决折叠区（独立分页 8 条/页，不顶飞主工作集）
            ws.resolved && ws.resolved.length
              ? (() => {
                  const resAll = ws.resolved;
                  const resPageSize = 8;
                  const resPages = Math.max(1, Math.ceil(resAll.length / resPageSize));
                  const safeResPage = Math.max(1, Math.min(resPage, resPages));
                  const resSlice = resAll.slice((safeResPage - 1) * resPageSize, safeResPage * resPageSize);
                  return h("div", { style: { marginTop: 14, paddingTop: 10, borderTop: "1px solid var(--cl-line)" } },
                    h("button", { className: "clv2-btn sm", onClick: () => setShowResolved(!showResolved) },
                      t("ws.resolvedToggle", { arrow: showResolved ? t("ws.resolvedOpen") : t("ws.resolvedClosed"), n: resAll.length })),
                    showResolved ? h("div", { style: { marginTop: 8 } },
                      resSlice.map(renderMemCard),
                      h(PaginationBar, {
                        compact: true,
                        page: safeResPage,
                        total: resAll.length,
                        pageSize: resPageSize,
                        unitLabel: t("common.unitItems"),
                        onPageChange: setResPage,
                      })) : null);
                })()
              : null),

          // 右栏：换页 Diff / 原文溯源 / 完整工作集预览（独立容器滚动或宽屏 Sticky）
          h("div", { className: scrollable ? "wm2-inspector wm2-col-scroll" : "wm2-inspector clv2-pane-sticky" },
            h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
              h("div", { className: "ck2-seg sm" },
                h("button", { type: "button", className: "ck2-seg-btn" + (rightTab === "diff" ? " on" : ""), onClick: () => setRightTab("diff") }, t("ws.tabDiff")),
                h("button", { type: "button", className: "ck2-seg-btn" + (rightTab === "source" ? " on" : ""), onClick: () => setRightTab("source") }, t("ws.tabSource")),
                h("button", { type: "button", className: "ck2-seg-btn" + (rightTab === "raw" ? " on" : ""), onClick: () => setRightTab("raw") }, t("ws.tabRaw"))),
              rightTab === "diff" && ckList.length > 1
                ? h("select", {
                    className: "clv2-select", style: { maxWidth: 180, fontSize: 11 },
                    value: activeCk ? activeCk.id : "",
                    onChange: (e) => setPickCkId(e.target.value),
                  }, ckList.map((c) => h("option", { key: c.id, value: c.id }, `${fmtTime(c.createdAt)} · ${c.distillMode}`)))
                : null),

            // Tab A: 换页 Diff
            rightTab === "diff"
              ? (activeCk
                ? h("div", null,
                    h("div", { className: "clv2-mbar", style: { marginBottom: 10 } },
                      h("span", { className: "clv2-pill acc" }, triggerLabel(activeCk.triggerSource) + " · " + activeCk.distillMode),
                      activeCk.model ? h("span", { className: "clv2-pill" }, activeCk.model + (activeCk.reasoningEffort ? ` (${activeCk.reasoningEffort})` : "")) : null,
                      h("span", { className: "clv2-pill ok" }, `${fmtNum(activeCk.beforeTokens)} → ${fmtNum(activeCk.afterTokens)} tok`),
                      h("span", { className: "clv2-muted" }, fmtTime(activeCk.createdAt))),
                    activeCk.triggerBasis
                      ? h("div", { className: "clv2-muted", style: { marginBottom: 6 } }, t("ws.triggerBasis", { basis: activeCk.triggerBasis }))
                      : null,
                    activeCk.shadowStartSeq != null
                      ? h("div", { className: "clv2-muted", style: { marginBottom: 10 } },
                          t("ws.shadowSpan", { start: activeCk.shadowStartSeq, end: activeCk.shadowEndSeq, count: activeCk.shadowedCount, ms: activeCk.durationMs }))
                      : null,
                    diff
                      ? (() => {
                          const renderDiffGroup = (gKey, cls, prefix, arr) => {
                            const list = Array.isArray(arr) ? arr : [];
                            if (!list.length) return null;
                            const CAP = 8;
                            const full = !!diffExpand[gKey];
                            const shown = full ? list : list.slice(0, CAP);
                            return [
                              ...shown.map((x, i) => h("div", { key: gKey + i, className: "clv2-diff-row " + cls }, `${prefix} [${slotLabel(x.slot)}] ${x.content}`)),
                              list.length > CAP ? h("button", {
                                key: gKey + "-more",
                                className: "clv2-btn sm",
                                style: { alignSelf: "flex-start" },
                                onClick: () => setDiffExpand((p) => ({ ...p, [gKey]: !p[gKey] })),
                              }, full ? t("common.collapse") : t("ws.expandMore", { n: list.length - CAP })) : null,
                            ];
                          };
                          return h("div", { className: "clv2-diff-box" },
                            renderDiffGroup("lk", "lock", "🔒", diff.lockedKept),
                            renderDiffGroup("rp", "add", "↪", (diff.replaced || []).map((x) => ({
                              ...x,
                              content: x.before ? t("ws.replacedBefore", { content: x.content, before: x.before }) : x.content,
                            }))),
                            renderDiffGroup("ad", "add", "+", diff.added),
                            renderDiffGroup("rm", "rem", "-", diff.removed),
                            renderDiffGroup("kp", "keep", "=", diff.kept));
                        })()
                      : h("div", { className: "clv2-muted", style: { marginBottom: 8 } }, t("ws.nonDeltaNote")),
                    activeCk.workingSet ? h("div", { style: { marginTop: 12 } },
                      h("div", { className: "clv2-sec-hd" }, t("ws.landedWorkingSet")),
                      h("pre", { className: "clv2-pre" }, activeCk.workingSet)) : null)
                : h("div", { className: "clv2-muted", style: { padding: 20, textAlign: "center" } }, t("ws.noCkRecord")))
              : null,

            // Tab B: 原文溯源（独立分页 10 条/页）
            rightTab === "source"
              ? (() => {
                  const srcAll = srcState.items || [];
                  const srcPageSize = 10;
                  const srcPages = Math.max(1, Math.ceil(srcAll.length / srcPageSize));
                  const safeSrcPage = Math.max(1, Math.min(srcPage, srcPages));
                  const srcSlice = srcAll.slice((safeSrcPage - 1) * srcPageSize, safeSrcPage * srcPageSize);
                  return h("div", null,
                    selMem ? h("div", { className: "clv2-mcard sel", style: { marginBottom: 10 } },
                      h("div", { className: "clv2-muted" }, t("ws.selectedMem")),
                      h("div", { style: { marginTop: 4, fontWeight: 500 } }, selMem.content)) : null,
                    srcState.loading ? h("div", { className: "clv2-muted" }, t("ws.sourceLoading"))
                      : srcSlice.length
                        ? [
                            ...srcSlice.map((it) =>
                              h("div", { key: it.seq, className: "clv2-src-item" },
                                h("div", { className: "clv2-mbar", style: { marginBottom: 4 } },
                                  h("span", { className: "clv2-pill " + (it.role === "user" ? "acc" : "ok") }, it.role),
                                  h("span", { className: "clv2-muted" }, `seq=${it.seq} · ~${fmtNum(it.tokens)} tok`),
                                  it.time ? h("span", { className: "clv2-muted" }, fmtTime(it.time)) : null),
                                h("div", { style: { fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word", lineHeight: 1.5 } }, it.text))),
                            h(PaginationBar, {
                              key: "src-pg",
                              compact: true,
                              page: safeSrcPage,
                              total: srcAll.length,
                              pageSize: srcPageSize,
                              unitLabel: t("common.unitSnippets"),
                              onPageChange: setSrcPage,
                            }),
                          ]
                        : h("div", { className: "clv2-muted", style: { padding: 16, textAlign: "center" } },
                            srcState.note || t("ws.sourcePlaceholder")));
                })()
              : null,

            // Tab C: 完整工作集实时预览
            rightTab === "raw"
              ? h("div", null,
                  h("div", { className: "clv2-muted", style: { marginBottom: 8 } }, t("ws.rawDesc")),
                  h("pre", { className: "clv2-pre" }, (ws.renderedWorkingSet && ws.renderedWorkingSet.text) || t("ws.rawEmpty")))
              : null)));
    }

