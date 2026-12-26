    // ==================== 会话内「记忆账本」视图（同时承载顶栏 conversation.view 与右侧分栏 sidebar.right） ====================
    const _pendingSubTabBySid = new Map();

    function SessionLedgerView(props) {
      useI18n();
      const rawSid = props && (props.clSessionId || props.sessionId);
      const sid = typeof rawSid === "string"
        ? rawSid.trim()
        : (rawSid && typeof rawSid === "object" && typeof rawSid.id === "string" ? rawSid.id.trim()
          : (rawSid && typeof rawSid === "object" && typeof rawSid.sessionId === "string" ? rawSid.sessionId.trim() : ""));
      const mode = (props && props.clMode) === "sidebar" ? "sidebar" : "conv";
      const [subTab, setSubTab] = useState(() => {
        const p = sid && _pendingSubTabBySid.get(sid);
        if (p === "timeline" || p === "workspace") { _pendingSubTabBySid.delete(sid); return p; }
        return "workspace";
      });
      const [toast, setToast] = useState(null);

      const onNotify = useCallback((kind, text) => {
        setToast({ kind, text, at: Date.now() });
      }, []);

      useEffect(() => {
        if (!sid) return;
        const p = _pendingSubTabBySid.get(sid);
        if (p === "timeline" || p === "workspace") {
          _pendingSubTabBySid.delete(sid);
          setSubTab(p);
        }
      }, [sid]);

      useEffect(() => {
        if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
        const onNav = (ev) => {
          const d = ev && ev.detail;
          if (d && d.sessionId === sid && (d.subTab === "workspace" || d.subTab === "timeline")) {
            setSubTab(d.subTab);
          }
        };
        window.addEventListener("cl:session-nav", onNav);
        return () => window.removeEventListener("cl:session-nav", onNav);
      }, [sid]);

      useEffect(() => {
        if (!toast) return;
        const t = setTimeout(() => setToast(null), 5000);
        return () => clearTimeout(t);
      }, [toast]);

      const openSidebar = props && typeof props.clOpenSidebar === "function" ? props.clOpenSidebar : null;
      const openFullView = props && typeof props.clOpenFullView === "function" ? props.clOpenFullView : null;
      const openCockpit = props && typeof props.clOpenCockpit === "function" ? props.clOpenCockpit : null;
      const openConvView = props && typeof props.openView === "function" ? props.openView : null;

      const rootProps = {
        className: "clv2 clv2-embedded " + (mode === "sidebar" ? "clv2-in-sidebar" : "clv2-in-conv"),
      };
      if (mode === "conv") {
        rootProps["data-cl-hide-composer"] = "true";
        rootProps["data-conversation-composer-overlay"] = "true";
      }

      useEffect(() => { ensureStylesMounted(); }, []);

      return h("div", rootProps,
        h("div", { className: "clv2-subtop" },
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("span", { className: "clv2-brand", style: { fontSize: 12.5 } },
              h("span", { className: "clv2-dot", style: { background: "var(--cl-acc)" } }),
              t("nav.memoryLedger"))),
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
            mode === "conv" && openSidebar ? h("button", {
              className: "clv2-btn sm",
              title: t("nav.pinSidebarTip"),
              onClick: () => {
                openSidebar(sid);
                if (openConvView) { try { openConvView("chat"); } catch (_err) { void _err; } }
              },
            }, t("nav.pinSidebar")) : null,
            mode === "sidebar" && openFullView ? h("button", {
              className: "clv2-btn sm",
              title: t("nav.expandFullTip"),
              onClick: () => openFullView(sid, subTab),
            }, t("nav.expandFull")) : null,
            openCockpit ? h("button", {
              className: "clv2-btn sm",
              title: t("nav.openCockpitTip"),
              onClick: () => openCockpit(sid),
            }, t("nav.openCockpit")) : null,
            h(LocalePicker, { compact: true, onChanged: (msg) => onNotify("ok", msg) }))),
        h("div", { className: "clv2-body", style: { padding: 0, display: "flex", flexDirection: "column", minHeight: 0 } },
          toast ? h("div", { className: "clv2-toast " + (toast.kind || ""), style: { margin: "8px 10px 0" } }, (toast.kind === "err" ? "⚠ " : "✓ ") + toast.text) : null,
          !sid
            ? h("div", { className: "clv2-muted", style: { padding: 20, textAlign: "center" } }, t("nav.noSessionBound"))
            : h(SessionCockpitView, {
                sessionId: sid,
                mode,
                initialSubTab: subTab,
                onNotify,
                openSession: null,
              })));
    }

    // ==================== 策略与模型设置居中浮窗（零重写复用 SettingsView） ====================
    function SettingsModal(props) {
      const { open, onClose, onNotify, onSessionsChanged, onSaved } = props;
      const [dirty, setDirty] = useState(false);
      const [confirmDiscard, setConfirmDiscard] = useState(false);

      const requestClose = useCallback(() => {
        if (dirty) {
          setConfirmDiscard(true);
        } else {
          setConfirmDiscard(false);
          onClose();
        }
      }, [dirty, onClose]);

      useEffect(() => {
        if (!open) {
          setConfirmDiscard(false);
          return;
        }
        if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
        const onKey = (ev) => {
          if (ev && ev.key === "Escape") requestClose();
        };
        window.addEventListener("keydown", onKey);
        return () => { try { window.removeEventListener("keydown", onKey); } catch (_err) { void _err; } };
      }, [open, requestClose]);

      if (!open) return null;

      return h("div", {
        className: "clv2-modal-bg",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": t("wb2.settingsTitle"),
        onClick: (e) => { if (e && e.target === e.currentTarget) requestClose(); },
      },
        h("div", { className: "clv2-modal" },
          h("div", { className: "clv2-modal-hd" },
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 8 } },
              h(Icon, { name: "settings", size: 15 }),
              h("strong", { style: { fontSize: 13.5 } }, t("wb2.settingsTitle"))),
            h(IconBtn, { icon: "close", title: t("common.close"), onClick: requestClose })),
          confirmDiscard ? h("div", { className: "clv2-modal-guard" },
            h("span", null, t("wb2.settingsDirtyGuard")),
            h("div", { style: { display: "inline-flex", gap: 6 } },
              h("button", { type: "button", className: "clv2-btn sm", onClick: () => setConfirmDiscard(false) }, t("wb2.settingsKeepEdit")),
              h("button", { type: "button", className: "clv2-btn sm crit", onClick: () => { setConfirmDiscard(false); setDirty(false); onClose(); } }, t("wb2.settingsDiscardClose")))) : null,
          h("div", { className: "clv2-modal-bd" },
            h(SettingsView, {
              modalMode: true,
              onNotify,
              onSessionsChanged,
              onDirtyChange: setDirty,
              onSaved: () => { if (typeof onSaved === "function") onSaved(); },
            }))));
    }

    // ==================== 顶层双态统一工作台（极简图标顶栏 + 全局/单会话 Scope 切换 + 策略浮窗） ====================
    function ContextLedgerWorkbench(props) {
      useI18n();
      const [sessions, setSessions] = useState([]);
      const [scopeSid, setScopeSid] = useState("");
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [enginePopOpen, setEnginePopOpen] = useState(false);
      const [asideOpen, setAsideOpenState] = useState(() => {
        try {
          if (typeof localStorage !== "undefined") {
            const v = localStorage.getItem(CL_ASIDE_OPEN_KEY);
            if (v === "0" || v === "false") return false;
          }
        } catch { /* ignore */ }
        return true;
      });
      const [refreshNonce, setRefreshNonce] = useState(0);
      const [warnInspectNonce, setWarnInspectNonce] = useState(0);
      const [headerMeta, setHeaderMeta] = useState({
        warnCount: 0, warnSid: "", engineOn: true, dbBytes: 0,
        gateMode: "act", snrThreshold: CLIENT_FALLBACKS.snrThreshold, pressureCeiling: CLIENT_FALLBACKS.softCeiling,
        prunerEnabled: true, recallEnabled: true, rollbackMode: "zero-copy",
        llmP50: 0, llmP95: 0,
      });
      const exportFnRef = useRef(null);
      const [toast, setToast] = useState(null);

      const setAsideOpen = useCallback((next) => {
        setAsideOpenState((prev) => {
          const val = typeof next === "function" ? next(prev) : !!next;
          try { if (typeof localStorage !== "undefined") localStorage.setItem(CL_ASIDE_OPEN_KEY, val ? "1" : "0"); } catch (_err) { void _err; }
          return val;
        });
      }, []);

      const onNotify = useCallback((kind, text) => {
        setToast({ kind, text, at: Date.now() });
      }, []);

      const back = props && typeof props.clBack === "function" ? props.clBack : null;
      const rawOpenSession = props && typeof props.clOpenSession === "function" ? props.clOpenSession : null;
      const rawOpenLedger = props && typeof props.clOpenSessionLedger === "function" ? props.clOpenSessionLedger : null;
      const rawOpenSidebar = props && typeof props.clOpenSessionSidebar === "function" ? props.clOpenSessionSidebar : null;

      const openSession = useCallback((sid) => {
        if (!sid) return false;
        if (!rawOpenSession) {
          onNotify("err", t("nav.errHostNavNotReady"));
          return false;
        }
        const ok = rawOpenSession(sid);
        if (!ok) {
          onNotify("err", t("nav.errOpenSession", { sid: shortSid(sid) }));
        }
        return ok;
      }, [rawOpenSession, onNotify]);

      const openSessionLedger = useCallback((sid, subTab = "workspace") => {
        if (!sid) return false;
        if (rawOpenLedger) {
          const ok = rawOpenLedger(sid, subTab);
          if (!ok) onNotify("err", t("nav.errOpenLedger", { sid: shortSid(sid) }));
          return ok;
        }
        return openSession(sid);
      }, [rawOpenLedger, openSession, onNotify]);

      const openSessionSidebar = useMemo(() => {
        if (!rawOpenSidebar) return null;
        return (sid) => {
          if (!sid) return false;
          const ok = rawOpenSidebar(sid);
          if (!ok) onNotify("err", t("nav.errOpenSidebar", { sid: shortSid(sid) }));
          return ok;
        };
      }, [rawOpenSidebar, onNotify]);

      const onNavigate = useCallback((nextTab, opts = {}) => {
        if (nextTab === "settings") {
          setSettingsOpen(true);
          return;
        }
        if (nextTab === "workspace") {
          const sid = (opts && opts.sessionId) || scopeSid || (sessions[0] && sessions[0].sessionId) || "";
          if (sid) setScopeSid(sid);
          else onNotify("err", t("nav.errNoSession"));
          return;
        }
        if (nextTab === "timeline") {
          if (opts && opts.sessionId) setScopeSid(opts.sessionId);
          else setAsideOpen(true);
          return;
        }
        if (nextTab === "cockpit") {
          setScopeSid((opts && opts.sessionId) || "");
        }
      }, [scopeSid, sessions, onNotify, setAsideOpen]);

      useEffect(() => {
        if (!toast) return;
        const tm = setTimeout(() => setToast(null), 5000);
        return () => clearTimeout(tm);
      }, [toast]);

      const loadSessions = useCallback(async () => {
        try {
          const j = await apiJson("/api/resido/v2/sessions");
          const list = j.sessions || [];
          setSessions(list);
        } catch { /* ignore */ }
      }, []);

      useEffect(() => { ensureStylesMounted(); }, []);
      useEffect(() => { loadSessions(); }, [loadSessions]);

      const isSingle = !!scopeSid;
      const activeScopeSess = useMemo(() => (isSingle ? sessions.find((s) => s.sessionId === scopeSid) || null : null), [isSingle, sessions, scopeSid]);

      return h("div", { className: "clv2" },
        // 极简图标顶栏（全局驾驶舱无左上角会话选择器；点击「需关注」展开右侧栏展示对应列表）
        h("div", { className: "clv2-topbar2", "data-window-drag": true },
          h("div", { className: "clv2-tb-left" },
            isSingle
              ? h(IconBtn, { icon: "back", title: t("wb2.backToGlobal"), onClick: () => setScopeSid("") })
              : (back ? h(IconBtn, { icon: "back", title: t("nav.backMain"), onClick: back }) : null),
            h("div", { className: "clv2-brand-wrap", onClick: () => setScopeSid("") },
              h("span", { className: "clv2-brand-dot" }),
              h("span", { className: "clv2-brand-name" }, t("nav.workbench"))),
            h("span", { className: "clv2-tb-sep" }, "/"),
            h("span", { className: "clv2-scope-lbl", title: isSingle ? ((activeScopeSess && activeScopeSess.title) || scopeSid) : t("wb2.scopeGlobal") },
              isSingle ? ((activeScopeSess && activeScopeSess.title) || shortSid(scopeSid)) : t("wb2.scopeGlobal")),
            !isSingle && headerMeta.warnCount > 0
              ? h("button", {
                  type: "button",
                  className: "clv2-pill warn",
                  style: { cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 4 },
                  onClick: () => {
                    setAsideOpen(true);
                    setWarnInspectNonce((n) => n + 1);
                  },
                }, h(Icon, { name: "zap", size: 12 }), t("wb2.warnSessions", { n: headerMeta.warnCount }))
              : null),

          h("div", { className: "clv2-tb-right" },
            !isSingle ? h(IconBtn, {
              icon: "export",
              title: t("wb2.exportTip"),
              onClick: () => { if (typeof exportFnRef.current === "function") exportFnRef.current(); },
            }) : null,
            !isSingle ? h(IconBtn, {
              icon: "sidebar",
              title: t("wb2.sidebarToggleTip"),
              active: asideOpen,
              onClick: () => setAsideOpen((v) => !v),
            }) : null,
            isSingle && openSessionSidebar ? h(IconBtn, {
              icon: "pin",
              title: t("wb2.pinSidebarTip"),
              onClick: () => openSessionSidebar(scopeSid),
            }) : null,
            isSingle ? h(IconBtn, {
              icon: "chat",
              title: t("wb2.openChatTip"),
              onClick: () => openSession(scopeSid),
            }) : null,
            isSingle ? h("span", { className: "clv2-tb-vbar" }) : null,
            h(IconBtn, {
              icon: "settings",
              title: t("wb2.settingsTip"),
              active: settingsOpen,
              onClick: () => { setSettingsOpen(true); setEnginePopOpen(false); },
            }),
            h(IconBtn, {
              icon: "pulse",
              title: t("wb2.engineTip"),
              ok: headerMeta.engineOn,
              active: enginePopOpen,
              dot: true,
              dotColor: headerMeta.engineOn ? "var(--cl-ok)" : "var(--cl-warn)",
              onClick: () => setEnginePopOpen((v) => !v),
            }),
            enginePopOpen ? h("div", { className: "clv2-engine-pop" },
              h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: 8, borderBottom: "1px solid var(--cl-line)" } },
                h("span", { style: { fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 6 } },
                  h("span", { className: "clv2-dot", style: { background: headerMeta.engineOn ? "var(--cl-ok)" : "var(--cl-warn)" } }),
                  headerMeta.engineOn ? t("wb2.engineOn") : t("wb2.engineOff")),
                h(IconBtn, { icon: "close", sm: true, title: t("common.close"), onClick: () => setEnginePopOpen(false) })),
              h("div", { className: "clv2-pop-grid2" },
                h("div", { className: "clv2-pop-cell" },
                  h("div", { className: "clv2-pop-k" }, t("ck2.diagGateTitle")),
                  h("div", { className: "clv2-pop-v ck-mono", style: { color: "var(--cl-ok)" } }, String(headerMeta.gateMode || "act").toUpperCase())),
                h("div", { className: "clv2-pop-cell" },
                  h("div", { className: "clv2-pop-k" }, "SNR / Ceiling"),
                  h("div", { className: "clv2-pop-v ck-mono" }, `< ${Math.round((headerMeta.snrThreshold || CLIENT_FALLBACKS.snrThreshold) * 100)}% · ${Math.round((headerMeta.pressureCeiling || CLIENT_FALLBACKS.softCeiling) * 100)}%`)),
                h("div", { className: "clv2-pop-cell" },
                  h("div", { className: "clv2-pop-k" }, `${t("sc.billActPrune")} / ${t("tl.typeRecall")}`),
                  h("div", { className: "clv2-pop-v" }, `${headerMeta.prunerEnabled ? "ON" : "OFF"} / ${headerMeta.recallEnabled ? "ON" : "OFF"}`)),
                h("div", { className: "clv2-pop-cell" },
                  h("div", { className: "clv2-pop-k" }, "Rollback"),
                  h("div", { className: "clv2-pop-v ck-mono" }, String(headerMeta.rollbackMode || "zero-copy")))),
              h("div", { style: { display: "flex", flexDirection: "column", gap: 5, paddingTop: 6, borderTop: "1px solid var(--cl-line)" } },
                (headerMeta.llmP50 > 0 || headerMeta.llmP95 > 0) ? h("div", { className: "clv2-pop-row" },
                  h("span", null, "LLM P50 / P95"),
                  h("span", { className: "ck-mono" }, `${(headerMeta.llmP50 / 1000).toFixed(1)}s / ${(headerMeta.llmP95 / 1000).toFixed(1)}s`)) : null,
                headerMeta.dbBytes > 0 ? h("div", { className: "clv2-pop-row" },
                  h("span", null, "SQLite"),
                  h("span", { className: "ck-mono" }, (headerMeta.dbBytes / 1024).toFixed(1) + " KB")) : null,
                h("div", { className: "clv2-pop-row" },
                  h("span", null, t("lang.tooltip")),
                  h(LocalePicker, { compact: true, onChanged: (msg) => onNotify("ok", msg) }))),
              h("div", { style: { display: "flex", gap: 6 } },
                h("button", {
                  type: "button",
                  className: "clv2-btn sm pri",
                  style: { flex: 1, justifyContent: "center" },
                  onClick: () => { setEnginePopOpen(false); setSettingsOpen(true); },
                }, h(Icon, { name: "settings", size: 13 }), " " + t("wb2.settingsTitle")),
                h("button", {
                  type: "button",
                  className: "clv2-btn sm",
                  onClick: () => { setRefreshNonce((n) => n + 1); loadSessions(); setEnginePopOpen(false); },
                }, t("wb2.refreshNow")))) : null)),

        h("div", { className: "clv2-body", style: { padding: 0, display: "flex", flexDirection: "column", minHeight: 0 } },
          toast ? h("div", { className: "clv2-toast " + (toast.kind || ""), style: { margin: "8px 14px 0" } }, (toast.kind === "err" ? "⚠ " : "✓ ") + toast.text) : null,
          isSingle && typeof SessionCockpitView === "function"
            ? h(SessionCockpitView, {
                sessionId: scopeSid,
                mode: "workbench",
                refreshNonce,
                onNotify,
                onBackGlobal: () => setScopeSid(""),
                openSession,
                openSessionSidebar,
              })
            : h(CockpitView, {
                scopeSid,
                asideOpen,
                onToggleAside: setAsideOpen,
                refreshNonce,
                warnInspectNonce,
                onHeaderMeta: setHeaderMeta,
                onRegisterExport: (fn) => { exportFnRef.current = fn; },
                onSelectSid: (sid) => setScopeSid(sid || ""),
                onNavigate,
                onNotify,
                openSession,
                openSessionLedger,
                openSessionSidebar,
              })),

        h(SettingsModal, {
          open: settingsOpen,
          onClose: () => setSettingsOpen(false),
          onNotify,
          onSessionsChanged: loadSessions,
          onSaved: () => { setRefreshNonce((n) => n + 1); loadSessions(); },
        }));
    }

    const CONV_VIEW_ID = "contextledger-session";
    const SIDEBAR_TAB_ID = "@resido/dsh/sidebar";
    const SIDEBAR_TAB_KIND = "contextledger";

    function ConversationHeaderAction(props) {
      useI18n();
      const fromHook = typeof (props && props.useSession) === "function"
        ? props.useSession((s) => (s && (s.id || s.sessionId)) || "")
        : "";
      const sid = String((props && (props.clSessionId || props.sessionId)) || fromHook || "").trim();
      const openSidebar = props && typeof props.clOpenSidebar === "function" ? props.clOpenSidebar : null;
      const openCockpit = props && typeof props.clOpenCockpit === "function" ? props.clOpenCockpit : null;
      const tip = t("nav.headerActionTip");
      return h("button", {
        type: "button",
        className: "clv2-btn sm",
        title: tip,
        "aria-label": tip,
        style: { display: "inline-flex", alignItems: "center", gap: 4 },
        onClick: () => {
          if (openSidebar && sid) openSidebar(sid);
          else if (openCockpit) openCockpit();
        },
      }, h(WorkbenchIcon, { size: 14 }), t("nav.headerActionLabel"));
    }

    const PLUGIN_DEF = {
      name: "resido-workbench",
      inject: ["slots", "layout", "uiWorkspace"],
      apply(ctx) {
        const cleanups = [];
        try {
          const dLoc = attachHostLocale(ctx);
          if (typeof dLoc === "function") cleanups.push(dLoc);
        } catch (_err) { void _err; }
        const getSvc = (name) => {
          try { return ctx[name] ?? (typeof ctx.get === "function" ? ctx.get(name) : null); }
          catch (_err) { void _err; return null; }
        };
        const backToConversation = (() => {
          const layout = getSvc("layout");
          if (!layout || typeof layout.selectPanel !== "function") return null;
          return () => { try { layout.selectPanel(null); } catch (_err) { void _err; } };
        })();
        const openGlobalCockpit = () => {
          try {
            const layout = getSvc("layout");
            if (layout && typeof layout.selectPanel === "function") {
              try { if (typeof localStorage !== "undefined") localStorage.setItem("resido-tab", "cockpit"); } catch (_err) { void _err; }
              layout.selectPanel("contextledger-console");
              return true;
            }
          } catch (_err) { void _err; }
          return false;
        };
        const openSessionInHost = (sid) => {
          if (!sid) return false;
          try {
            const w = getSvc("uiWorkspace");
            if (w && typeof w.openSession === "function") {
              w.openSession(sid);
              if (backToConversation) backToConversation();
              const convSvc = getSvc("uiConversation");
              if (convSvc && typeof convSvc.setView === "function") {
                try { convSvc.setView(sid, "chat"); } catch (_err) { void _err; }
              }
              return true;
            }
          } catch (_err) { void _err; }
          return false;
        };
        let sidebarRightSvc = getSvc("sidebarRight");
        let sidebarRegistered = false;
        const openSidebarInHost = (sid) => {
          if (!sid) return false;
          const sr = sidebarRightSvc || getSvc("sidebarRight");
          if (!sr) return false;
          try {
            openSessionInHost(sid);
            const runOpen = () => {
              try {
                if (typeof sr.openTabIn === "function") sr.openTabIn(sid, SIDEBAR_TAB_KIND);
                else if (typeof sr.openTab === "function") sr.openTab(SIDEBAR_TAB_KIND);
              } catch (_err) { void _err; }
            };
            if (typeof requestAnimationFrame === "function") requestAnimationFrame(runOpen);
            else runOpen();
            return true;
          } catch (_err) { void _err; return false; }
        };
        const openSessionLedgerInHost = (sid, subTab = "workspace") => {
          if (!sid) return false;
          try {
            _pendingSubTabBySid.set(sid, subTab === "timeline" ? "timeline" : "workspace");
            const w = getSvc("uiWorkspace");
            if (w && typeof w.openSession === "function") {
              w.openSession(sid);
              if (backToConversation) backToConversation();
              const convSvc = getSvc("uiConversation");
              if (convSvc && typeof convSvc.setView === "function") {
                try { convSvc.setView(sid, CONV_VIEW_ID); } catch (_err) { void _err; }
              } else if (sidebarRightSvc || getSvc("sidebarRight")) {
                openSidebarInHost(sid);
              }
              try {
                if (typeof window !== "undefined" && typeof CustomEvent === "function") {
                  window.dispatchEvent(new CustomEvent("cl:session-nav", { detail: { sessionId: sid, subTab } }));
                }
              } catch (_err) { void _err; }
              return true;
            }
          } catch (_err) { void _err; }
          return false;
        };

        const reg = (slot, spec, comp) => {
          try {
            const d = ctx.slots.inject(slot, () => {
              const d2 = ctx.slots.register(spec, comp);
              if (typeof d2 === "function") cleanups.push(d2);
            });
            if (typeof d === "function") cleanups.push(d);
          } catch (e) { try { console.error("[cl] slot register failed:", e); } catch (_err) { void _err; } }
        };

        const tryRegisterSidebarRight = (sr, srTabs) => {
          if (sidebarRegistered || !srTabs || typeof srTabs.register !== "function") return;
          sidebarRegistered = true;
          if (sr) sidebarRightSvc = sr;
          try {
            const dTab = srTabs.register({
              id: SIDEBAR_TAB_ID,
              kind: SIDEBAR_TAB_KIND,
              multiple: false,
              priority: "extension",
              title: () => t("nav.memoryLedger"),
              guide: [{
                id: "open",
                order: 61,
                title: () => t("nav.memoryLedgerFull"),
                description: () => t("nav.sidebarGuideDesc"),
                icon: WorkbenchIcon,
              }],
            });
            if (typeof dTab === "function") cleanups.push(dTab);
          } catch (e) { try { console.error("[cl] sidebarRightTabs register failed:", e); } catch (_err) { void _err; } }
          reg("sidebar.right.pane.tab", {
            name: "sidebar.right.pane.tab",
            key: SIDEBAR_TAB_ID,
            inject: (sessionId) => ({
              clSessionId: sessionId,
              clMode: "sidebar",
              clOpenFullView: (sid, subTab) => openSessionLedgerInHost(sid || sessionId, subTab || "workspace"),
              clOpenCockpit: openGlobalCockpit,
            }),
          }, SessionLedgerView);
        };

        // 可选动态挂接右侧分栏（100% fail-soft，不阻塞精简宿主或测试）
        try {
          const sr = getSvc("sidebarRight");
          const srTabs = getSvc("sidebarRightTabs");
          if (srTabs) tryRegisterSidebarRight(sr, srTabs);
          else if (typeof ctx.inject === "function") {
            ctx.inject(["sidebarRight", "sidebarRightTabs"], (scope) => {
              tryRegisterSidebarRight(scope.sidebarRight, scope.sidebarRightTabs);
            });
          }
        } catch { /* ignore */ }

        const face = () => ({
          clBack: backToConversation,
          clOpenSession: openSessionInHost,
          clOpenSessionLedger: openSessionLedgerInHost,
          clOpenSessionSidebar: (sidebarRightSvc || getSvc("sidebarRight")) ? openSidebarInHost : null,
        });

        // 1. 左侧主侧边栏单一全局入口（全局驾驶舱 / 全局时间线 / 策略与模型）
        reg("sidebar.panellist",
          { name: "sidebar.panellist", id: "contextledger-console", order: 61, label: () => t("nav.workbench") },
          WorkbenchIcon);
        reg("main", { name: "main", key: "contextledger-console", inject: face }, ContextLedgerWorkbench);

        // 2. 会话顶部视图栏入口（上下文治理：含单会话实时追踪、工作记忆与本会话运作记录）
        reg("conversation.view", {
          name: "conversation.view",
          id: CONV_VIEW_ID,
          order: 20,
          label: () => t("nav.memoryLedger"),
          inject: (sessionId) => ({
            clSessionId: sessionId,
            clMode: "conv",
            clOpenSidebar: (sidebarRightSvc || getSvc("sidebarRight")) ? openSidebarInHost : null,
            clOpenCockpit: openGlobalCockpit,
          }),
        }, SessionLedgerView);

        // 3. 会话头部操作栏快捷入口（官方 conversation.session.header.actions 槽位）
        reg("conversation.session.header.actions", {
          name: "conversation.session.header.actions",
          id: "resido-ledger-action",
          order: 85,
          inject: (sessionId) => ({
            clSessionId: sessionId,
            clOpenSidebar: (sidebarRightSvc || getSvc("sidebarRight")) ? openSidebarInHost : null,
            clOpenCockpit: openGlobalCockpit,
          }),
        }, ConversationHeaderAction);

        let disposed = false;
        const disposeAll = () => {
          if (disposed) return;
          disposed = true;
          for (const fn of cleanups) { try { fn(); } catch (_err) { void _err; } }
          cleanups.length = 0;
        };
        if (typeof ctx.effect === "function") {
          ctx.effect(() => disposeAll, "resido:workbench");
        }
        return disposeAll;
      },
      __i18n: {
        supported: CL_SUPPORTED_LOCALES,
        normalizeLocale,
        getEffectiveLocale,
        getLocalePref,
        setLocalePref,
        setHostLocaleRaw,
        t,
      },
    };
