    const SLOT_DEFS = [
      { key: "constraint", label: "生效约束", color: "var(--cl-warn)" },
      { key: "decision",   label: "关键决策", color: "var(--cl-ok)" },
      { key: "goal",       label: "当前目标", color: "var(--cl-acc)" },
      { key: "progress",   label: "已完成进展", color: "var(--cl-cyan)" },
      { key: "open_issue", label: "未决问题", color: "var(--cl-crit)" },
      { key: "next_step",  label: "下一步",   color: "var(--cl-purple)" },
      { key: "note",       label: "补充备忘", color: "var(--cl-ink3)" },
    ];
    const SLOT_LABEL = Object.fromEntries(SLOT_DEFS.map((s) => [s.key, s.label]));
    const SLOT_COLOR = Object.fromEntries(SLOT_DEFS.map((s) => [s.key, s.color]));
    const SCOPE_LABEL = { session: "当前会话", project: "项目共享", global: "全局共享" };
    const ORIGIN_LABEL = { user: "人工", llm: "LLM 蒸馏", adopted: "既有接管", subagent: "子代理", official: "官方摘要", migrated: "迁移" };
    const TRIGGER_LABEL = {
      "snr-degraded": "信噪比劣化",
      "snr-coldstart": "冷启引导",
      "capacity-ceiling": "容量兜底(42%)",
      "intra-turn-prune": "轮内工具瘦身",
      cadence: "固定轮次",
      gate: "守门修复",
      panel: "手动换页",
      manual: "手动压缩",
      auto: "官方换页",
    };
    const TRIGGER_COLOR = {
      "snr-degraded": "var(--cl-acc)",
      "intra-turn-prune": "var(--cl-cyan)",
      "snr-coldstart": "var(--cl-purple)",
      "capacity-ceiling": "var(--cl-warn)",
      panel: "var(--cl-ok)",
      gate: "var(--cl-crit)",
      cadence: "var(--cl-ink2)",
      auto: "var(--cl-ink3)",
    };
    const DISTILL_MODE_META = {
      llm: { label: "LLM 蒸馏", color: "var(--cl-acc)" },
      "llm-delta": { label: "⚡ Delta 蒸馏", color: "var(--cl-ok)" },
      "llm-predistill": { label: "⚡ 后台预蒸馏", color: "var(--cl-purple)" },
      "tool-prune": { label: "轮内瘦身", color: "var(--cl-cyan)" },
      rules: { label: "规则回退", color: "var(--cl-warn)" },
      "manual-apply": { label: "手动应用", color: "var(--cl-ok)" },
    };
    const SKIP_REASON_LABEL = {
      "below-delta-floor": "新增噪声未达防抖线",
      "min-interval": "冷却期内跳过",
      "no-foldable-span": "无安全可折叠区间",
      "cold-start-too-short": "冷启保护（<3轮）",
      "cold-start-first-turn": "首轮保护中",
      "post-checkpoint-in-turn": "本轮换页后保护中",
      "recent-turns-protected": "近期保底轮保护中",
      "below-coldstart-floor": "冷启未达底线",
      "llm-timeout-fallback": "LLM 蒸馏超时降级",
      "preserve-crosses-shadow": "宪法段横跨折叠区",
    };
    const RECALL_SKIP_LABEL = {
      "trivial-cue": "短确认语免打扰",
      "all-on-surface": "已在当前屏去重",
      "below-threshold": "相关性低于门槛",
      "empty-pool": "候选池为空",
      "budget-exhausted": "预算帽耗尽",
      "recall-disabled": "召回已关闭",
    };
    const CURATION_OP_LABEL = {
      create: "新增记忆",
      edit: "编辑记忆",
      update: "更新记忆",
      lock: "锁定保护",
      unlock: "解除锁定",
      resolve: "标记已解决",
      delete: "删除记忆",
      restore: "恢复记忆",
      supersede: "演化替代",
      rollback_restore: "换页回滚还原",
      undo: "原子撤销",
    };
    const SNR_REASON_LABEL = {
      "cold-start-first-turn": "首轮保护中",
      "cold-start-too-short": "冷启保护（<3轮）",
      "post-checkpoint-in-turn": "本轮换页后保护中",
      "recent-turns-protected": "近期保底轮保护中",
      "below-coldstart-floor": "冷启未达底线",
      "cold-start-bootstrap": "冷启就绪（下轮触发）",
      "cold-start-early-turn-storm": "早轮风暴就绪（保底缩至1轮）",
      "below-delta-floor": "新增噪声未达防抖线",
      "min-interval": "冷却期",
      "snr-degraded": "SNR 劣化就绪（下轮触发）",
      "snr-degraded-early-storm": "早轮风暴就绪",
      "fold-volume-ceiling": "体量触顶就绪",
      "pressure-ratio-ceiling": "窗口占比触顶就绪",
      "healthy-snr": "信噪比健康",
      "trigger-disabled": "自动换页已关",
    };
    const CRITERIA_META = [
      ["constitution", "① 锁定约束"],
      ["mustKeep",     "⑥ 未结必保留"],
      ["budget",       "② 工作集预算"],
      ["focus",        "③ 焦点一致"],
      ["redundancy",   "④ 无冗余"],
      ["recent",       "⑤ 近期原文"],
    ];

    /** Iter 15：将守门英文告警码翻译为人话中文标题、原因说明与处置建议（原始码仅留底供排查）。 */
    function explainGateReason(raw) {
      const s = String(raw || "").trim();
      if (!s) return { title: "未知守门提示", desc: "", advice: "", raw: s };
      if (s.startsWith("mustkeep-missing:")) {
        const rest = s.slice("mustkeep-missing:".length);
        if (rest.startsWith("section:")) {
          return {
            title: "工作集缺少「未结事项·必保留」区块",
            desc: "本会话存在未结工单/关注项，但当前换页摘要正文中未包含必保留区块头。",
            advice: "下次换页或在工作台点「重新同步」即可自动补齐。",
            raw: s,
          };
        }
        const m = rest.match(/^\[([^|\]]+)\|([^\]]+)\]/);
        const target = m ? `${m[1]}（${m[2]}）` : rest;
        return {
          title: `未结事项未同步进工作集：${target}`,
          desc: `检测到未结工单/关注项 ${target} 未出现在当前换页摘要区（Iter 13 前的跨项目旧记录或本轮刚新建的工单也可能触发）。`,
          advice: "新版本已按项目严格隔离并豁免本轮刚新建工单；历史旧记录无需处理。",
          raw: s,
        };
      }
      if (s.startsWith("constitution-missing:")) {
        const snippet = s.slice("constitution-missing:".length).trim();
        return {
          title: `受保护约束未同步到工作集：「${snippet}」`,
          desc: "一条人工锁定（🔒）或自动保护（🛡️）的硬约束未逐字出现在当前会话表面，常见于同项目其他会话刚晋升共享约束、或旧版本编辑后未立即同步。",
          advice: "新版本会在下一推理步自动通过原生通道静默补发；如仍存在，可在工作台点击「重新同步」。",
          raw: s,
        };
      }
      if (s.startsWith("focus-mismatch:")) {
        const rest = s.slice("focus-mismatch:".length);
        const m = rest.match(/^([0-9.]+)<([0-9.]+)$/);
        const pct = m ? Math.round(Number(m[1]) * 100) : null;
        const thPct = m ? Math.round(Number(m[2]) * 100) : null;
        return {
          title: pct !== null ? `当前提问与历史工作集词汇重合度偏低（${pct}% < ${thPct}%）` : "当前提问与历史工作集词汇重合度偏低",
          desc: "用户本轮提问引入了较多新词汇，与旧工作集正文词面重叠偏低。",
          advice: "切换子话题或口语追问时属正常现象，无需人工干预（新版已降低误报敏感度）。",
          raw: s,
        };
      }
      if (s.startsWith("budget-high:")) {
        const rest = s.slice("budget-high:".length);
        const m = rest.match(/^(\d+)>(\d+)$/);
        return {
          title: m ? `工作集正文偏长（${fmtNum(m[1])} > ${fmtNum(m[2])} tok）` : `工作集超出体积上限（${rest}）`,
          desc: "单份换页工作集体积超过推荐上限，可能占用过多注意力预算。",
          advice: "建议在工作台清理过期记忆或点一次「立即蒸馏换页」压缩体积。",
          raw: s,
        };
      }
      if (s.startsWith("budget-low:")) {
        const rest = s.slice("budget-low:".length);
        return {
          title: `工作集正文偏空（${rest} tok）`,
          desc: "当前工作集内容极少，多见于刚开启的短会话。",
          advice: "属观察性提示，系统不会因此强行换页，无需处理。",
          raw: s,
        };
      }
      if (s.startsWith("duplicate:")) {
        return {
          title: "检测到相邻消息存在大段重复内容",
          desc: "当前会话窗口内出现高度重叠的旧输出或重复粘贴内容。",
          advice: "等待下次 SNR 自动换页或轮内瘦身折叠即可，无需手动干预。",
          raw: s,
        };
      }
      if (s.startsWith("recent-stale:") || s.startsWith("recent-")) {
        return {
          title: "距上次换页已隔较多轮次",
          desc: "当前工作集摘要时间窗口偏旧，近期对话增量尚未归并。",
          advice: "待 SNR 达到阈值自动换页，或手动点一次「立即蒸馏换页」。",
          raw: s,
        };
      }
      return { title: s, desc: "守门检测到一项上下文偏离，已记录留痕。", advice: "可展开上方 6 判据状态排查，必要时在工作台手动蒸馏刷新。", raw: s };
    }

    function explainGateEvent(d) {
      if (!d) return { headline: "守门记录", items: [] };
      if (d.verdict === "optimal" || d.verdict === "optimal_agg") {
        return { headline: "6 判据全部通过（上下文健康）", items: [] };
      }
      if (d.verdict === "timeout") {
        return {
          headline: "守门单步检查超时（已自动放行，未影响对话）",
          items: [{
            title: "守门单步检查超时（fail-open 已放行）",
            desc: "单次检查超过 20ms 硬顶，守门器主动放弃本次校验以保障对话流畅（多为早期未优化版本遗留记录，当前新版稳态 0~2ms）。",
            advice: "无需处理；可点右上角「清理维护」安全清理 3 天前的历史超时记录。",
            raw: "verdict=timeout",
          }],
        };
      }
      const rawReasons = Array.isArray(d.reasons) ? d.reasons.filter(Boolean) : [];
      if (!rawReasons.length) {
        return { headline: "守门提示（" + (d.verdict || "suboptimal") + "）", items: [] };
      }
      const items = rawReasons.map(explainGateReason);
      return {
        headline: items.map((x) => x.title).join("；"),
        items,
      };
    }

