    function SettingsView(props) {
      const { locale } = useI18n();
      const { onNotify, onSessionsChanged, modalMode = false, onSaved, onDirtyChange } = props;
      const [cfg, setCfg] = useState(null);
      const [form, setForm] = useState(() => ({ ...SETTINGS_DEFAULTS }));
      const [savedForm, setSavedForm] = useState(() => ({ ...SETTINGS_DEFAULTS }));
      const [activePane, setActivePane] = useState("trigger");
      const [saving, setSaving] = useState(false);
      const [snrAdvOpen, setSnrAdvOpen] = useState(false);
      const [manualModelOpen, setManualModelOpen] = useState(false);
      const [engAdvOpen, setEngAdvOpen] = useState(false);
      const [diffOpen, setDiffOpen] = useState(false);
      const [advDrawerOpen, setAdvDrawerOpen] = useState(() => { try { return localStorage.getItem("resido-settings-adv-open") === "1"; } catch (_e) { void _e; return false; } });
      const [confirmPrune, setConfirmPrune] = useState(false);
      const [confirmSnapPrune, setConfirmSnapPrune] = useState(false);
      const [modelQ, setModelQ] = useState("");
      const [coldSessions, setColdSessions] = useState([]);
      const [coldQ, setColdQ] = useState("");
      const [coldPage, setColdPage] = useState(1);
      const [adoptingSid, setAdoptingSid] = useState("");
      const [embTesting, setEmbTesting] = useState(false);
      const [embTestResult, setEmbTestResult] = useState(null);
      const [loadErr, setLoadErr] = useState("");
      const pruneTimerRef = useRef(null);
      const snapPruneTimerRef = useRef(null);
      const serverBounds = (cfg && cfg.bounds && typeof cfg.bounds === "object") ? cfg.bounds : null;
      const effectiveDefaults = useMemo(() => (
        cfg && cfg.defaults ? parseSettingsForm(cfg.defaults, SETTINGS_DEFAULTS, serverBounds) : SETTINGS_DEFAULTS
      ), [cfg, serverBounds]);
      const effectivePresets = useMemo(() => buildEffectivePresets(effectiveDefaults), [effectiveDefaults]);
      const load = useCallback(async () => {
        setLoadErr("");
        try {
          const j = await apiJson("/api/resido/v2/settings");
          setCfg(j);
          const defs = j && j.defaults ? parseSettingsForm(j.defaults, SETTINGS_DEFAULTS, j.bounds || null) : SETTINGS_DEFAULTS;
          const next = parseSettingsForm(j, defs, j && j.bounds ? j.bounds : null);
          setForm(next);
          setSavedForm(next);
          try {
            const sj = await apiJson("/api/resido/v2/sessions");
            setColdSessions(Array.isArray(sj.coldSessions) ? sj.coldSessions : []);
          } catch { /* ignore */ }
        } catch (e) {
          const msg = String((e && e.message) || e);
          setLoadErr(msg);
          onNotify("err", msg);
        }
      }, [onNotify]);

      useEffect(() => { load(); }, [load]);
      useEffect(() => () => {
        if (pruneTimerRef.current) clearTimeout(pruneTimerRef.current);
        if (snapPruneTimerRef.current) clearTimeout(snapPruneTimerRef.current);
      }, []);

      const setField = useCallback((key, val) => {
        setForm((prev) => {
          if (prev[key] === val) return prev;
          // 保持前端滞回水线不变式与后端一致：高价值水线 >= BULK 水线
          if (key === "waterlineBulkPct" && Number(val) > Number(prev.waterlineHighPct)) {
            return { ...prev, waterlineBulkPct: val, waterlineHighPct: val };
          }
          if (key === "waterlineHighPct" && Number(val) < Number(prev.waterlineBulkPct)) {
            return { ...prev, waterlineHighPct: val, waterlineBulkPct: val };
          }
          return { ...prev, [key]: val };
        });
      }, []);

      const presetList = useMemo(() => getPresetList(), [locale]);
      const fieldMeta = useMemo(() => getSettingsFieldMeta(), [locale]);
      const activePreset = useMemo(() => {
        for (const p of presetList) {
          const ref = effectivePresets[p.key];
          if (ref && Object.keys(ref).every((k) => form[k] === ref[k])) return p.key;
        }
        return "custom";
      }, [form, presetList, effectivePresets]);
      const diffs = useMemo(() => {
        const out = [];
        for (const [key, meta] of Object.entries(fieldMeta)) {
          if (form[key] !== savedForm[key]) {
            out.push({ key, ...meta, oldVal: savedForm[key], newVal: form[key] });
          }
        }
        return out;
      }, [form, savedForm, fieldMeta]);

      const changedKeys = useMemo(() => new Set(diffs.map((d) => d.key)), [diffs]);
      const diffByPane = useMemo(() => {
        const m = { trigger: 0, llm: 0, pruner: 0, recall: 0, scope: 0, data: 0 };
        for (const d of diffs) m[d.pane] = (m[d.pane] || 0) + 1;
        return m;
      }, [diffs]);

      const hasCustomModel = Boolean(String(form.llmProv || "").trim() && String(form.llmModel || "").trim());
      const isCustomInvalid = form.llmEnabled && form.llmMode === "custom" && !hasCustomModel;

      useEffect(() => {
        if (typeof onDirtyChange === "function") onDirtyChange(diffs.length > 0);
      }, [diffs.length, onDirtyChange]);

      const save = async () => {
        if (isCustomInvalid) {
          onNotify("err", t("st.customModelErr"));
          setActivePane("llm");
          return;
        }
        setSaving(true);
        const cb = (key, raw, lo, hi) => clampSettingBound(serverBounds, key, raw, effectiveDefaults[key], lo, hi);
        try {
          const auditBytes = cb("auditMaxMb", form.auditMaxMb, 1, 20) * 1024 * 1024;
          await apiJson("/api/resido/v2/settings", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              gateMode: form.gateMode,
              observeMode: form.obsMode,
              trigger: {
                enabled: form.trigEnabled,
                mode: form.trigMode,
                turns: cb("cadTurns", form.cadTurns, 1, 50),
                snrThreshold: cb("snrPct", form.snrPct, 5, 90) / 100,
                minNoiseTokens: cb("minNoise", form.minNoise, 500, 100000),
                coldStartNoiseTokens: cb("coldNoise", form.coldNoise, 500, 100000),
                maxFoldTokens: cb("maxFold", form.maxFold, 2000, 200000),
                pressureRatioCeiling: cb("capPct", form.capPct, 15, 85) / 100,
                earlyTurnStormNoiseTokens: cb("stormNoise", form.stormNoise, 3000, 150000),
                minIntervalSec: cb("minGapSec", form.minGapSec, 0, 3600),
                keepRecentTurns: cb("keepRecentTurns", form.keepRecentTurns, 1, 6),
                preDistillEnabled: form.preDistillEnabled,
                subTurnEnabled: form.subTurnEnabled,
                maxShadowImages: cb("maxShadowImages", form.maxShadowImages, 1, 32),
                protectUserTurnImages: form.protectUserTurnImages,
                elasticWindowEnabled: !!form.elasticWindowEnabled,
                tailTokenBudget: cb("tailTokenBudget", form.tailTokenBudget, 0, 150000),
              },
              recall: {
                enabled: form.recEnabled,
                maxItems: cb("recMaxItems", form.recMaxItems, 1, 10),
                maxTokens: cb("recMaxTok", form.recMaxTok, 100, 2000),
                minScore: cb("recMinScore", form.recMinScore, 10, 90) / 100,
              },
              embedding: {
                enabled: !!form.embEnabled,
                baseUrl: String(form.embBaseUrl || "").trim(),
                model: String(form.embModel || "").trim(),
                apiKeyEnv: String(form.embApiKeyEnv || "").trim(),
                timeoutMs: cb("embTimeoutMs", form.embTimeoutMs, 200, 30000),
                cacheEnabled: !!form.embCacheEnabled,
              },
              pruner: {
                enabled: form.pruneEnabled,
                keepRecentToolResults: cb("pruneKeep", form.pruneKeep, 1, 16),
                triggerNoiseTokens: cb("pruneNoise", form.pruneNoise, 2000, 80000),
                thresholdTokens: cb("pruneThresh", form.pruneThresh, 400, 15000),
                executionPlanProtect: !!form.executionPlanProtect,
                kvGateEnabled: !!form.pruneKvGate,
                waterlineBulkRatio: cb("waterlineBulkPct", form.waterlineBulkPct, 15, 70) / 100,
                waterlineHighValueRatio: cb("waterlineHighPct", form.waterlineHighPct, 25, 85) / 100,
                toolClassOverrides: String(form.toolClassOverridesText || "").trim(),
                imageOffloadEnabled: form.imgOffloadEnabled,
                keepRecentToolImages: cb("imgKeepRecent", form.imgKeepRecent, 0, 16),
                imageOffloadMinTokens: cb("imgMinTokens", form.imgMinTokens, 500, 50000),
                imageOffloadMinCount: cb("imgMinCount", form.imgMinCount, 1, 32),
              },
              storage: {
                rollbackMode: form.rollbackMode === "cow-snapshot" ? "cow-snapshot" : "zero-copy",
                tailBackupMaxTotalMb: cb("tailMaxMb", form.tailMaxMb, 4, 512),
                tailBackupMaxPerSession: cb("tailMaxPerSess", form.tailMaxPerSess, 1, 20),
                auditMaxBytes: auditBytes,
                auditKeepBytes: Math.min(512 * 1024, Math.floor(auditBytes / 2)),
              },
              llmDistill: {
                enabled: form.llmEnabled,
                mode: form.llmMode,
                provider: String(form.llmProv || "").trim(),
                model: String(form.llmModel || "").trim(),
                timeoutMs: cb("llmTimeout", form.llmTimeout, 5, 120) * 1000,
                maxTokens: cb("llmMaxTok", form.llmMaxTok, 400, 4096),
              },
            }),
          });
          setDiffOpen(false);
          onNotify("ok", t("st.savedOk"));
          await load();
          if (typeof onSaved === "function") onSaved();
          try {
            if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
              window.dispatchEvent(new CustomEvent("resido:settings-changed"));
            }
          } catch { /* vm fail-soft */ }
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setSaving(false);
        }
      };

      const onPruneClick = async () => {
        if (!confirmPrune) {
          setConfirmPrune(true);
          if (pruneTimerRef.current) clearTimeout(pruneTimerRef.current);
          pruneTimerRef.current = setTimeout(() => setConfirmPrune(false), 4500);
          return;
        }
        setConfirmPrune(false);
        if (pruneTimerRef.current) clearTimeout(pruneTimerRef.current);
        setSaving(true);
        try {
          await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "prune" }),
          });
          onNotify("ok", t("st.prunedOk"));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setSaving(false);
        }
      };

      const onPruneSnapshotsClick = async () => {
        if (!confirmSnapPrune) {
          setConfirmSnapPrune(true);
          if (snapPruneTimerRef.current) clearTimeout(snapPruneTimerRef.current);
          snapPruneTimerRef.current = setTimeout(() => setConfirmSnapPrune(false), 4500);
          return;
        }
        setConfirmSnapPrune(false);
        if (snapPruneTimerRef.current) clearTimeout(snapPruneTimerRef.current);
        setSaving(true);
        try {
          const r = await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "prune-snapshots" }),
          });
          onNotify("ok", t("st.data.pruneSnapOk", {
            files: fmtNum(r.totalDeleted || 0),
            kb: ((Number(r.freedBytes) || 0) / 1024).toFixed(1),
          }));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setSaving(false);
        }
      };

      const adoptCold = async (cs) => {
        if (!cs || !cs.sessionId) return;
        setAdoptingSid(cs.sessionId);
        try {
          const r = await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: "adopt-cold",
              sessionId: cs.sessionId,
              filePath: cs.filePath,
              promoteProject: true,
            }),
          });
          onNotify("ok", t("st.adoptedOk", { title: cs.title || shortSid(cs.sessionId), imported: r.importedCount || 0, skipped: r.skippedDup || 0 }));
          await load();
          if (typeof onSessionsChanged === "function") onSessionsChanged();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setAdoptingSid("");
        }
      };

      if (!cfg) return h(SettingsLoadState, { error: loadErr, onRetry: load });
      const models = Array.isArray(cfg.models) ? cfg.models : [];
      const st = cfg.dbStats || {};
      const enabledCount = [form.trigEnabled, form.llmEnabled, form.pruneEnabled, form.recEnabled, form.gateMode !== "off"].filter(Boolean).length;
      const dirty = diffs.length > 0;

      // 左侧导航项配置
      const gateModeLabel = (m) => ({ act: t("st.val.gateAct"), check: t("st.val.gateCheck"), off: t("common.disabled") }[m] || t("st.val.gateAct"));
      const railItems = [
        {
          id: "trigger", label: t("st.rail.trigger"), stage: t("st.rail.triggerStage"),
          dot: form.trigEnabled ? "on" : "off",
          sub: !form.trigEnabled ? t("common.disabled") : (form.trigMode === "snr" ? t("st.rail.triggerSubSnr", { snr: form.snrPct, cap: form.capPct }) : t("st.rail.triggerSubTurns", { n: form.cadTurns })),
        },
        {
          id: "llm", label: t("st.rail.llm"), stage: t("st.rail.llmStage"),
          dot: form.llmEnabled ? "on" : "off",
          sub: !form.llmEnabled ? t("mode.rules") : (form.llmMode === "custom" ? (form.llmModel || t("st.val.llmPickPending")) : t("st.val.llmInherit")),
        },
        {
          id: "pruner", label: t("st.rail.pruner"), stage: t("st.rail.prunerStage"),
          dot: form.pruneEnabled ? "on" : "off",
          sub: form.pruneEnabled ? t("st.rail.prunerSub", { n: form.pruneKeep, k: settingsFmtK(form.pruneNoise) }) : t("common.disabled"),
        },
        {
          id: "recall", label: t("st.rail.recall"), stage: t("st.rail.recallStage"),
          dot: form.recEnabled ? "on" : "off",
          sub: form.recEnabled ? t("st.rail.recallSub", { n: form.recMaxItems, tok: form.recMaxTok }) : t("common.disabled"),
        },
        {
          id: "scope", label: t("st.rail.scope"), stage: t("st.rail.scopeStage"),
          dot: form.gateMode === "act" ? "on" : (form.gateMode === "check" ? "warn" : "off"),
          sub: `${gateModeLabel(form.gateMode)} · ${form.obsMode === "global" ? t("st.val.obsGlobalShort") : t("st.val.obsAllowlistShort")}`,
        },
      ];

      // 渲染右侧当前激活面板
      const renderActivePane = () => {
        if (activePane === "trigger") {
          const noisePct = 100 - form.snrPct;
          const margin = 50 - form.capPct;
          const snrBadge = form.snrPct <= 27
            ? h("span", { className: "clst-badge acc" }, t("st.trig.badgeCons"))
            : (form.snrPct <= 40 ? h("span", { className: "clst-badge ok" }, t("st.trig.badgeBal")) : h("span", { className: "clst-badge warn" }, t("st.trig.badgeAggr")));
          const snrThumb = form.snrPct <= 27 ? "" : (form.snrPct <= 40 ? "ok" : "warn");
          const capBadge = margin > 0
            ? h("span", { className: "clst-badge ok" }, t("st.trig.capAhead", { n: margin }))
            : (margin === 0 ? h("span", { className: "clst-badge warn" }, t("st.trig.capEqual")) : h("span", { className: "clst-badge crit" }, t("st.trig.capOver", { n: -margin })));
          const capThumb = margin > 0 ? "" : (margin === 0 ? "warn" : "crit");

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, t("st.trig.tag")),
                  t("st.trig.title"),
                  h("span", { className: "clv2-pill" + (form.trigEnabled ? " acc" : "") },
                    !form.trigEnabled ? t("common.disabled") : (form.trigMode === "snr" ? t("st.trig.pillSnr") : t("st.rail.triggerSubTurns", { n: form.cadTurns })))),
                h("div", { className: "clst-pane-d" }, t("st.trig.desc"))),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.trigEnabled ? t("common.enabled") : t("common.disabled")),
                h(ToggleSwitch, { checked: form.trigEnabled, onChange: (v) => setField("trigEnabled", v), title: t("st.trig.switchTip") }))),
            h("div", { className: "clst-pane-bd" + (form.trigEnabled ? "" : " is-off") },
              !form.trigEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, t("st.trig.offNotice")),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("trigEnabled", true) }, t("st.trig.enableNow"))) : null,
              h("div", { className: "clst-off-dim" },
                h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" } },
                  h("div", null,
                    h("div", { style: { fontSize: 12, fontWeight: 600 } }, t("st.trig.algoTitle")),
                    h("div", { className: "clst-hint" }, t("st.trig.algoHint"))),
                  h("div", { className: "ck-seg" },
                    h("button", { className: form.trigMode === "snr" ? "on" : "", onClick: () => setField("trigMode", "snr") }, t("st.trig.algoSnr")),
                    h("button", { className: form.trigMode === "turns" ? "on" : "", onClick: () => setField("trigMode", "turns") }, t("st.trig.algoTurns")))),

                form.trigMode === "snr"
                  ? [
                      h("div", { key: "snr2", className: "clst-grid" },
                        h(SliderCard, { bounds: serverBounds,
                          specKey: "snrPct",
                          title: t("st.trig.snrTitle"),
                          badge: snrBadge,
                          hint: h("span", null, t("st.trig.snrHintPre"), h("b", { className: "ck-mono" }, noisePct + "%"), t("st.trig.snrHintPost")),
                          unit: "%",
                          value: form.snrPct,
                          changed: changedKeys.has("snrPct"),
                          onChange: (v) => setField("snrPct", v),
                          variant: "snr",
                          thumbTone: snrThumb,
                          footer: h("div", { className: "clst-card-ft" },
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-ok)" } }), t("st.trig.legSig")),
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-warn)" } }), t("st.trig.legNoi"))),
                        }),
                        h(SliderCard, { bounds: serverBounds,
                          specKey: "capPct",
                          title: t("st.trig.capTitle"),
                          badge: capBadge,
                          hint: t("st.trig.capHint"),
                          unit: "%",
                          value: form.capPct,
                          changed: changedKeys.has("capPct"),
                          onChange: (v) => setField("capPct", v),
                          variant: "cap",
                          thumbTone: capThumb,
                          footer: h("div", { className: "clst-card-ft" },
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-acc)" } }), t("st.trig.legPagePre"), h("b", { className: "ck-mono" }, form.capPct + "%"), t("st.trig.legPagePost")),
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-crit)" } }), t("st.trig.legWall"))),
                        })),
                      h("div", { key: "rule", className: "clst-rule-bar" },
                        t("st.trig.rule1"), h("b", null, noisePct + "%"),
                        t("st.trig.rule2"), h("b", null, fmtNum(form.minNoise) + " tok"),
                        t("st.trig.rule3"), h("b", null, form.capPct + "%"),
                        t("st.trig.rule4"), h("b", null, form.minGapSec + " " + t("common.unitSec")), t("st.trig.rule5"),
                        form.elasticWindowEnabled ? h("span", { style: { marginLeft: 6, color: "var(--cl-acc)" } }, t("st.trig.ruleElastic")) : null),
                      h(SliderCard, { bounds: serverBounds,
                        key: "gap",
                        specKey: "minGapSec",
                        title: t("st.trig.gapTitle"),
                        hint: t("st.trig.gapHint"),
                        unit: t("common.unitSec"),
                        value: form.minGapSec,
                        changed: changedKeys.has("minGapSec"),
                        onChange: (v) => setField("minGapSec", v),
                        compactHeader: true,
                      }),
                      h("div", { key: "feats", className: "clst-feat-list" },
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, t("st.trig.preDistillTitle"), h("span", { className: "clv2-pill", style: { color: "var(--cl-purple)" } }, t("st.trig.preDistillPill"))),
                            h("div", { className: "clst-feat-d" }, t("st.trig.preDistillDesc"))),
                          h(ToggleSwitch, { checked: form.preDistillEnabled, onChange: (v) => setField("preDistillEnabled", v), tone: "acc" })),
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, t("st.trig.subTurnTitle"), h("span", { className: "clv2-pill", style: { color: "var(--cl-cyan)" } }, "Sub-Turn")),
                            h("div", { className: "clst-feat-d" }, t("st.trig.subTurnDesc"))),
                          h(ToggleSwitch, { checked: form.subTurnEnabled, onChange: (v) => setField("subTurnEnabled", v), tone: "acc" })),
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, t("st.trig.protectImgTitle"), h("span", { className: "clv2-pill ok" }, t("st.trig.protectImgPill"))),
                            h("div", { className: "clst-feat-d" }, t("st.trig.protectImgDesc"))),
                          h(ToggleSwitch, { checked: form.protectUserTurnImages, onChange: (v) => setField("protectUserTurnImages", v), tone: "acc" })),
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, t("st.trig.elasticTitle"), h("span", { className: "clv2-pill", style: { color: "var(--cl-acc)" } }, t("st.trig.elasticPill"))),
                            h("div", { className: "clst-feat-d" }, t("st.trig.elasticDesc"))),
                          h(ToggleSwitch, { checked: form.elasticWindowEnabled, onChange: (v) => setField("elasticWindowEnabled", v), tone: "acc" }))),
                      h("div", { key: "adv", className: "clst-adv" },
                        h("button", { type: "button", className: "clst-adv-btn", onClick: () => setSnrAdvOpen(!snrAdvOpen) },
                          h("span", null, (snrAdvOpen ? "▾ " : "▸ ") + t("st.trig.advTitle")),
                          h("span", { style: { display: "inline-flex", gap: 4, flexWrap: "wrap", fontWeight: 400 } },
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advMinNoise", { k: settingsFmtK(form.minNoise) })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advCold", { k: settingsFmtK(form.coldNoise) })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advMaxFold", { k: settingsFmtK(form.maxFold) })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advStorm", { k: settingsFmtK(form.stormNoise) })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advMaxImg", { n: form.maxShadowImages })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advTailBudget", { v: form.tailTokenBudget > 0 ? settingsFmtK(form.tailTokenBudget) : t("common.off") })))),
                        snrAdvOpen ? h("div", { className: "clst-adv-bd" },
                          h("div", { className: "clst-grid" },
                            h(SliderCard, { bounds: serverBounds, specKey: "minNoise", title: t("st.field.minNoise"), hint: t("st.trig.minNoiseHint"), unit: "tok", value: form.minNoise, changed: changedKeys.has("minNoise"), onChange: (v) => setField("minNoise", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "coldNoise", title: t("st.field.coldNoise"), hint: t("st.trig.coldNoiseHint"), unit: "tok", value: form.coldNoise, changed: changedKeys.has("coldNoise"), onChange: (v) => setField("coldNoise", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "maxFold", title: t("st.field.maxFold"), hint: t("st.trig.maxFoldHint"), unit: "tok", value: form.maxFold, changed: changedKeys.has("maxFold"), onChange: (v) => setField("maxFold", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "stormNoise", title: t("st.field.stormNoise"), hint: t("st.trig.stormNoiseHint"), unit: "tok", value: form.stormNoise, changed: changedKeys.has("stormNoise"), onChange: (v) => setField("stormNoise", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "maxShadowImages", title: t("st.field.maxShadowImages"), hint: t("st.trig.maxImgHint"), unit: t("common.unitItemShort"), value: form.maxShadowImages, changed: changedKeys.has("maxShadowImages"), onChange: (v) => setField("maxShadowImages", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "tailTokenBudget", title: t("st.field.tailTokenBudget"), hint: t("st.trig.tailBudgetHint"), unit: "tok", value: form.tailTokenBudget, changed: changedKeys.has("tailTokenBudget"), onChange: (v) => setField("tailTokenBudget", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "keepRecentTurns", title: t("st.field.keepRecentTurns"), hint: t("st.trig.keepRecentHint"), unit: t("common.unitTurnShort"), value: form.keepRecentTurns, changed: changedKeys.has("keepRecentTurns"), onChange: (v) => setField("keepRecentTurns", v) }))) : null),
                    ]
                  : [
                      h(SliderCard, { bounds: serverBounds,
                        key: "turns",
                        specKey: "cadTurns",
                        title: t("st.trig.cadTitle"),
                        badge: h("span", { className: "clst-badge" }, t("st.trig.cadBadge")),
                        hint: t("st.trig.cadHint"),
                        unit: t("common.unitTurnShort"),
                        value: form.cadTurns,
                        changed: changedKeys.has("cadTurns"),
                        onChange: (v) => setField("cadTurns", v),
                      }),
                      h("div", { key: "thint", className: "clst-rule-bar", style: { borderLeftColor: "var(--cl-warn)" } }, t("st.trig.cadWarn")),
                    ])));
        }

        if (activePane === "llm") {
          const mq = modelQ.trim().toLowerCase();
          const filteredModels = models.filter((m) =>
            !mq
            || String(m.label || "").toLowerCase().includes(mq)
            || String(m.model || "").toLowerCase().includes(mq)
            || String(m.provider || "").toLowerCase().includes(mq));

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, t("st.llm.tag")),
                  t("st.llm.title"),
                  h("span", { className: "clv2-pill" + (form.llmEnabled ? " acc" : "") },
                    !form.llmEnabled ? t("mode.rules") : (form.llmMode === "custom" ? (form.llmModel || t("st.val.llmPickPending")) : t("st.val.llmInherit")))),
                h("div", { className: "clst-pane-d" }, t("st.llm.desc"))),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.llmEnabled ? t("common.enabled") : t("common.disabled")),
                h(ToggleSwitch, { checked: form.llmEnabled, onChange: (v) => setField("llmEnabled", v), title: t("st.llm.switchTip") }))),
            h("div", { className: "clst-pane-bd" + (form.llmEnabled ? "" : " is-off") },
              !form.llmEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, t("st.llm.offNotice")),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("llmEnabled", true) }, t("st.llm.enableAgain"))) : null,
              h("div", { className: "clst-off-dim" },
                h("div", null,
                  h("div", { className: "clst-field-lbl" }, h("span", null, t("st.llm.routeLabel"))),
                  h("div", { className: "clst-rcards cols-2" },
                    h("button", { type: "button", className: "clst-rcard" + (form.llmMode === "inherit" ? " on" : ""), onClick: () => setField("llmMode", "inherit") },
                      h("span", { className: "clst-rcard-dot" }),
                      h("div", null,
                        h("div", { className: "clst-rcard-t" }, t("st.llm.inheritTitle"), h("span", { className: "clv2-pill ok" }, t("st.llm.inheritPill"))),
                        h("div", { className: "clst-rcard-d" }, t("st.llm.inheritDesc")))),
                    h("button", { type: "button", className: "clst-rcard" + (form.llmMode === "custom" ? " on" : ""), onClick: () => setField("llmMode", "custom") },
                      h("span", { className: "clst-rcard-dot" }),
                      h("div", null,
                        h("div", { className: "clst-rcard-t" }, t("st.llm.customTitle"), h("span", { className: "clv2-pill acc" }, t("st.llm.customPill"))),
                        h("div", { className: "clst-rcard-d" }, t("st.llm.customDesc")))))),

                form.llmMode === "inherit"
                  ? h("div", { className: "clst-rule-bar" },
                      t("st.llm.inheritBar1"), h("b", null, t("st.llm.inheritBarBold")), t("st.llm.inheritBar2"),
                      h("b", null, "ctx.llm.stream"), t("st.llm.inheritBar3"))
                  : h("div", { className: "clst-mpick" },
                      h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
                        h("span", { style: { fontSize: 12, fontWeight: 600 } }, t("st.llm.pickTitle")),
                        h("span", { className: "clv2-pill ck-mono " + (hasCustomModel ? "ok" : "warn") },
                          hasCustomModel ? `${form.llmProv} / ${form.llmModel}` : t("st.llm.pickNone"))),
                      models.length ? h("input", {
                        className: "clv2-input",
                        style: { width: "100%" },
                        placeholder: t("st.llm.searchPh"),
                        value: modelQ,
                        onChange: (e) => setModelQ(e.target.value),
                      }) : null,
                      models.length
                        ? (filteredModels.length
                            ? h("div", { className: "clst-mlist" },
                                filteredModels.map((m, i) => {
                                  const on = form.llmProv === m.provider && form.llmModel === m.model;
                                  return h("button", {
                                    key: m.provider + "\u0000" + m.model + "\u0000" + i,
                                    type: "button",
                                    className: "clst-mopt" + (on ? " on" : ""),
                                    onClick: () => setForm((prev) => ({ ...prev, llmProv: m.provider, llmModel: m.model })),
                                  },
                                    h("div", { style: { minWidth: 0 } },
                                      h("div", { className: "clst-mopt-n" }, m.label || m.model),
                                      h("div", { className: "clst-mopt-p" }, `${m.provider} / ${m.model}`)),
                                    on ? h("span", { className: "clv2-pill ok" }, t("st.llm.selected")) : null);
                                }))
                            : h("div", { className: "clst-hint", style: { textAlign: "center", padding: 8 } }, t("st.llm.noMatch")))
                        : h("div", { className: "clst-hint" }, t("st.llm.noModels")),
                      !hasCustomModel ? h("div", { className: "clst-val-err" }, t("st.llm.valErr")) : null,
                      h("div", { style: { borderTop: "1px solid var(--cl-line)", paddingTop: 7, display: "flex", flexDirection: "column", gap: 6 } },
                        h("button", {
                          type: "button",
                          className: "clv2-btn sm",
                          style: { alignSelf: "flex-start" },
                          onClick: () => setManualModelOpen(!manualModelOpen),
                        }, (manualModelOpen ? "▾ " + t("common.collapse") + " " : "▸ ") + t("st.llm.manualToggle")),
                        (manualModelOpen || !models.length) ? h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 } },
                          h("div", null,
                            h("div", { className: "clst-hint", style: { marginBottom: 3 } }, "Provider ID"),
                            h("input", { className: "clv2-input ck-mono", style: { width: "100%" }, placeholder: t("st.llm.provPh"), value: form.llmProv, onChange: (e) => setField("llmProv", e.target.value) })),
                          h("div", null,
                            h("div", { className: "clst-hint", style: { marginBottom: 3 } }, "Model ID"),
                            h("input", { className: "clv2-input ck-mono", style: { width: "100%" }, placeholder: t("st.llm.modelPh"), value: form.llmModel, onChange: (e) => setField("llmModel", e.target.value) }))) : null)),

                h("div", { className: "clst-grid" },
                  h(SliderCard, { bounds: serverBounds, specKey: "llmTimeout", title: t("st.llm.timeoutTitle"), hint: t("st.llm.timeoutHint"), unit: t("common.unitSec"), value: form.llmTimeout, changed: changedKeys.has("llmTimeout"), onChange: (v) => setField("llmTimeout", v) }),
                  h(SliderCard, { bounds: serverBounds, specKey: "llmMaxTok", title: t("st.llm.maxTokTitle"), hint: t("st.llm.maxTokHint"), unit: "tok", value: form.llmMaxTok, changed: changedKeys.has("llmMaxTok"), onChange: (v) => setField("llmMaxTok", v) })),

                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h("span", { className: "clv2-pill ok" }, t("st.llm.guard1")),
                  h("span", { className: "clv2-pill" }, t("st.llm.guard2")),
                  h("span", { className: "clv2-pill" }, t("st.llm.guard3"))))));
        }

        const onTestEmbedding = async () => {
          if (embTesting) return;
          setEmbTesting(true);
          setEmbTestResult(null);
          try {
            const res = await apiJson("/api/resido/v2/settings", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                action: "test-embedding",
                embedding: {
                  baseUrl: String(form.embBaseUrl || "").trim(),
                  model: String(form.embModel || "").trim(),
                  apiKeyEnv: String(form.embApiKeyEnv || "").trim(),
                  timeoutMs: Number(form.embTimeoutMs) || 2500,
                },
              }),
            });
            setEmbTestResult(res);
          } catch (e) {
            setEmbTestResult({ reachable: false, error: String((e && e.message) || e).slice(0, 120) });
          } finally {
            setEmbTesting(false);
          }
        };
        if (activePane === "pruner") return renderSettingsPrunerPane({ form, serverBounds, changedKeys, setField });
        if (activePane === "recall") return renderSettingsRecallPane({ form, serverBounds, changedKeys, setField, embTesting, embTestResult, onTestEmbedding });
        if (activePane === "scope") {
          const gateTone = form.gateMode === "act" ? "ok" : (form.gateMode === "check" ? "warn" : "crit");
          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, t("st.scope.tag")),
                  t("st.scope.title"),
                  h("span", { className: "clv2-pill " + gateTone }, gateModeLabel(form.gateMode))),
                h("div", { className: "clst-pane-d" }, t("st.scope.desc")))),
            h("div", { className: "clst-pane-bd" },
              h("div", null,
                h("div", { className: "clst-field-lbl" },
                  h("span", null, t("st.field.gateMode")),
                  h("span", { className: "clv2-pill" }, t("st.scope.gatePerf"))),
                h("div", { className: "clst-rcards cols-3" },
                  h("button", { type: "button", className: "clst-rcard" + (form.gateMode === "act" ? " on" : ""), onClick: () => setField("gateMode", "act") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.gateActTitle"), h("span", { className: "clv2-pill ok" }, t("common.recommended"))),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.gateActDesc")))),
                  h("button", { type: "button", className: "clst-rcard warn" + (form.gateMode === "check" ? " on" : ""), onClick: () => setField("gateMode", "check") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.gateCheckTitle")),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.gateCheckDesc")))),
                  h("button", { type: "button", className: "clst-rcard crit" + (form.gateMode === "off" ? " on" : ""), onClick: () => setField("gateMode", "off") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.gateOffTitle")),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.gateOffDesc")))))),

              h("div", { className: "clst-card", style: { gap: 6 } },
                h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11.5, fontWeight: 600, color: "var(--cl-ink2)" } },
                  h("span", null, t("st.scope.crit6Title")),
                  h("span", { style: { fontSize: 10.5, color: "var(--cl-ink3)", fontWeight: 400 } }, t("st.scope.crit6Sub"))),
                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h("span", { className: "clv2-pill warn" }, t("st.scope.crit1")),
                  h("span", { className: "clv2-pill warn" }, t("st.scope.crit6")),
                  h("span", { className: "clv2-pill" }, t("st.scope.crit2")),
                  h("span", { className: "clv2-pill" }, t("st.scope.crit3")),
                  h("span", { className: "clv2-pill" }, t("st.scope.crit4")),
                  h("span", { className: "clv2-pill" }, t("st.scope.crit5")))),

              h("div", null,
                h("div", { className: "clst-field-lbl" },
                  h("span", null, t("st.field.obsMode")),
                  h("span", { style: { fontSize: 10.5, color: "var(--cl-ink3)", fontWeight: 400 } }, t("st.scope.obsSub"))),
                h("div", { className: "clst-rcards cols-2" },
                  h("button", { type: "button", className: "clst-rcard" + (form.obsMode === "global" ? " on" : ""), onClick: () => setField("obsMode", "global") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.obsGlobalTitle"), h("span", { className: "clv2-pill acc" }, t("common.default"))),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.obsGlobalDesc")))),
                  h("button", { type: "button", className: "clst-rcard" + (form.obsMode === "allowlist" ? " on" : ""), onClick: () => setField("obsMode", "allowlist") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.obsAllowTitle")),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.obsAllowDesc"))))))));
        }

        return renderSettingsDataPane({ cfg, st, form, serverBounds, changedKeys, setField, saving, confirmSnapPrune, confirmPrune, onPruneSnapshotsClick, onPruneClick, coldQ, setColdQ, coldPage, setColdPage, coldSessions, adoptingSid, adoptCold, engAdvOpen, setEngAdvOpen });
      };

      return h("div", { className: "clst-app" },
        // 1. 顶部紧凑条：状态徽章 + 一键快捷预设
        h("header", { className: "clst-topbar" },
          h("div", { className: "clst-top-l" },
            h("span", { className: "clv2-pill " + (cfg.pluginGate === "on" ? "ok" : "warn") }, t("st.topGate", { state: cfg.pluginGate === "on" ? t("common.on") : t("common.off") })),
            h("span", { className: "clv2-pill acc" }, t("st.topEngine")),
            h("span", { className: "clv2-pill" }, t("st.topModules", { n: enabledCount }))),
          h("div", { className: "clst-top-r" },
            h("span", { className: "clst-top-lbl" }, t("st.topPresets")),
            h("div", { className: "ck-seg" }, presetList.map((p) => h("button", { key: p.key, type: "button", className: activePreset === p.key ? "on" : "", title: p.title, onClick: () => { setForm((prev) => ({ ...prev, ...(effectivePresets[p.key] || effectiveDefaults) })); onNotify("ok", t("st.presetApplied", { label: p.label })); } }, p.label))),
            activePreset === "custom" ? h("span", { className: "clv2-pill warn" }, t("st.topCustom")) : null)),
        h("div", { className: "clst-scroll" },
          h(LegacyConfigBanner, { files: cfg.legacyConfigFiles, onMigrated: load, onNotify }),
          h(MemoryHygieneBanner, { hygiene: cfg.hygieneSummary, onCleaned: load, onNotify }),
          h(SettingsPresetHero, { presetList, activePreset, onSelect: (p) => { setForm((prev) => ({ ...prev, ...(effectivePresets[p.key] || effectiveDefaults) })); onNotify("ok", t("st.presetApplied", { label: p.label })); } }),
          h(AdvancedSettingsDrawer, { open: advDrawerOpen, changedCount: diffs.length, onToggle: () => setAdvDrawerOpen((v) => { const n = !v; try { localStorage.setItem("resido-settings-adv-open", n ? "1" : "0"); } catch (_e) { void _e; } return n; }) },
        h("div", { className: "clst-workspace" },
          h("aside", { className: "clst-rail", role: "tablist", "aria-label": t("st.rail.aria") },
            h("div", { className: "clst-rail-hd" },
              h("span", null, t("st.rail.hdCore")),
              h("span", { style: { fontWeight: 500 } }, t("st.rail.hdClick"))),
            railItems.map((it) => {
              const on = activePane === it.id;
              const chg = diffByPane[it.id] || 0;
              return h("button", {
                key: it.id,
                type: "button",
                role: "tab",
                "aria-selected": on ? "true" : "false",
                className: "clst-rail-btn" + (on ? " on" : ""),
                onClick: () => setActivePane(it.id),
              },
                h("div", { className: "clst-rail-top" },
                  h("span", { className: "clst-rail-t" },
                    h("span", { className: "clst-dot " + it.dot }),
                    h("span", null, it.label)),
                  chg > 0 ? h("span", { className: "clst-chg" }, String(chg)) : null),
                h("div", { className: "clst-rail-sub" },
                  h("span", { className: "clst-rail-sub-txt ck-mono" }, it.sub),
                  h("span", { className: "clst-rail-stage" }, it.stage)));
            }),
            h("div", { className: "clst-rail-sep" }),
            h("div", { className: "clst-rail-hd" }, h("span", null, t("st.rail.hdData"))),
            h("button", {
              type: "button",
              role: "tab",
              "aria-selected": activePane === "data" ? "true" : "false",
              className: "clst-rail-btn" + (activePane === "data" ? " on" : ""),
              onClick: () => setActivePane("data"),
            },
              h("div", { className: "clst-rail-top" },
                h("span", { className: "clst-rail-t" },
                  h("span", { className: "clst-dot acc" }),
                  h("span", null, t("st.rail.data"))),
                diffByPane.data > 0
                  ? h("span", { className: "clst-chg" }, String(diffByPane.data))
                  : (coldSessions.length > 0 ? h("span", { className: "clv2-pill", style: { padding: "0 5px", fontSize: 9.5 } }, String(coldSessions.length)) : null)),
              h("div", { className: "clst-rail-sub" },
                h("span", { className: "clst-rail-sub-txt ck-mono" }, t("st.rail.dataSub", { kb: ((Number(st.dbBytes) || 0) / 1024).toFixed(1), mem: fmtNum(st.activeMemories) })),
                h("span", { className: "clst-rail-stage" }, t("st.rail.dataStage")))),
            h("div", { className: "clst-rail-foot" },
              h("div", null, h("b", { style: { color: "var(--cl-ink2)" } }, t("st.rail.orderTitle"))),
              h("div", { style: { marginTop: 2 } }, t("st.rail.orderDesc")))),

          h("main", { className: "clst-stage" }, renderActivePane())))),

        // 3. 底部固定变更与保存栏
        h("div", { className: "clst-foot-wrap" },
          (diffOpen && dirty) ? h("div", { className: "clst-diff-pop" },
            h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
              h("strong", { style: { fontSize: 12 } }, t("st.foot.diffTitle")),
              h("button", { type: "button", className: "clv2-btn sm", onClick: () => setDiffOpen(false) }, t("common.collapse"))),
            h("div", { style: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 190, overflow: "auto" } },
              diffs.map((d) => h("div", {
                key: d.key,
                className: "clst-diff-row",
                onClick: () => { setActivePane(d.pane); setDiffOpen(false); },
              },
                h("span", null, d.label),
                h("span", null,
                  h("span", { className: "clst-diff-old" }, d.fmt(d.oldVal)),
                  " → ",
                  h("span", { className: "clst-diff-new" }, d.fmt(d.newVal))))))) : null,
          h("footer", { className: "clst-footer" + (dirty ? " dirty" : "") },
            h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
              isCustomInvalid
                ? h("span", { className: "clv2-pill crit" }, t("st.foot.invalidCustom"))
                : dirty
                  ? h("span", { className: "clv2-pill warn" }, t("st.foot.dirty", { n: diffs.length }))
                  : h("span", { className: "clv2-pill ok" }, t("st.foot.clean")),
              dirty ? h("button", { type: "button", className: "clv2-btn sm", onClick: () => setDiffOpen(!diffOpen) }, diffOpen ? t("st.foot.hideDiff") : t("st.foot.showDiff")) : null),
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 7 } },
              h("button", {
                type: "button",
                className: "clv2-btn sm",
                disabled: saving,
                onClick: () => {
                  setForm({ ...effectiveDefaults });
                  onNotify("ok", t("st.foot.resetOk"));
                },
              }, t("st.foot.resetBtn")),
              dirty ? h("button", {
                type: "button",
                className: "clv2-btn sm",
                disabled: saving,
                onClick: () => {
                  setForm({ ...savedForm });
                  setDiffOpen(false);
                  onNotify("ok", t("st.foot.discardOk"));
                },
              }, t("st.foot.discardBtn")) : null,
              h("button", {
                type: "button",
                className: "clv2-btn clst-save-btn",
                disabled: saving || !dirty || isCustomInvalid,
                onClick: save,
              }, saving ? t("common.saving") : t("st.foot.saveBtn"))))));
    }
