    // ==================== Legacy Config Deprecation Banner (Phase 2) ====================
    function LegacyConfigBanner(props) {
      const { files, onMigrated, onNotify } = props;
      const [migrating, setMigrating] = useState(false);
      if (!Array.isArray(files) || files.length === 0) return null;

      const handleMigrate = async () => {
        if (migrating) return;
        setMigrating(true);
        try {
          const res = await apiJson("/api/resido/v2/settings", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "migrate-legacy-configs" }),
          });
          const archivedCount = Array.isArray(res && res.archived) ? res.archived.length : 0;
          if (typeof onNotify === "function") {
            onNotify("ok", t("st.legacy.done", { n: archivedCount }));
          }
          try {
            window.dispatchEvent(new CustomEvent("resido:settings-changed"));
          } catch (_err) {
            void _err;
          }
          if (typeof onMigrated === "function") await onMigrated();
        } catch (e) {
          if (typeof onNotify === "function") {
            onNotify("err", String((e && e.message) || e));
          }
        } finally {
          setMigrating(false);
        }
      };

      return h("div", {
        style: {
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
          margin: "8px 0 10px",
          padding: "9px 12px",
          borderRadius: 8,
          border: "1px solid var(--cl-warn)",
          background: "var(--cl-card)",
          fontSize: 12,
        },
        role: "status",
      },
        h("div", { style: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 } },
          h("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
            h("span", { className: "clv2-pill warn" }, t("st.legacy.title", { n: files.length }))),
          h("div", { className: "ck-mono", style: { color: "var(--cl-ink2)", fontSize: 11, wordBreak: "break-all" } },
            t("st.legacy.desc", { files: files.join(", ") }))),
        h("button", {
          type: "button",
          className: "clv2-btn sm",
          disabled: migrating,
          onClick: handleMigrate,
        }, t(migrating ? "st.legacy.migrating" : "st.legacy.btn")));
    }

    function SettingsLoadState(props) {
      const { error, onRetry } = props;
      if (!error) {
        return h("div", { className: "clv2-muted", style: { padding: 20 } }, t("st.loading"));
      }
      return h("div", {
        style: {
          margin: 20,
          padding: "14px 16px",
          borderRadius: 8,
          border: "1px solid var(--cl-crit)",
          background: "var(--cl-card)",
          display: "flex",
          flexDirection: "column",
          gap: 8,
        },
        role: "alert",
      },
        h("div", { style: { fontWeight: 600, fontSize: 13, color: "var(--cl-crit)" } }, t("st.loadFail")),
        h("div", { className: "ck-mono", style: { fontSize: 11.5, color: "var(--cl-ink2)", wordBreak: "break-word" } }, String(error)),
        h("div", null,
          h("button", { type: "button", className: "clv2-btn sm", onClick: onRetry }, t("st.retryBtn"))));
    }
