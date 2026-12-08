    // ==================== 视图 0：全局可视化驾驶舱 ====================
    function RadarChartSvg({
      sessions, widthPx, scopeSid, inspectSid, snrThreshold, pressureCeiling,
      scaleMode, labelMode, onHover, onHoverCluster, onMove, onLeave, onPick, onPickCluster,
    }) {
      const W = Math.max(300, Math.round(widthPx || 520));
      const H = 196;
      const ml = 40, mr = 14, mt = 14, mb = 28;
      const pw = W - ml - mr, ph = H - mt - mb;
      const ceil = Number(pressureCeiling) || 0.42;
      const snrThr = Number(snrThreshold) || 0.35;

      // 仅绘制有坐标（实时或持久化快照）的主会话；未采样冷会话绝不造假坐标
      const plotted = (sessions || []).filter((s) => s && s.pressureRatio != null && s.snr != null);
      const maxRatio = plotted.reduce((m, s) => Math.max(m, Number(s.pressureRatio) || 0), 0);
      // 1) 自适应 X 轴焦距：把 0%~42%(CL兜底)~50%(官方墙) 铺满主视区
      const xMax = scaleMode === "full"
        ? 1.0
        : (maxRatio < 0.54 ? 0.60 : maxRatio < 0.74 ? 0.80 : 1.0);
      const xOf = (r) => ml + Math.max(0, Math.min(1, (Number(r) || 0) / xMax)) * pw;
      const yOf = (s) => mt + (1 - Math.max(0, Math.min(1, Number(s)))) * ph;
      const xCeil = xOf(ceil), x50 = xOf(0.50), ySnr = yOf(snrThr);
      const xTicks = xMax === 0.60
        ? (W < 420 ? [0, 0.2, 0.4, 0.6] : [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6])
        : xMax === 0.80
          ? [0, 0.2, 0.4, 0.6, 0.8]
          : (W < 420 ? [0, 0.25, 0.5, 0.75, 1.0] : [0, 0.2, 0.4, 0.6, 0.8, 1.0]);

      // 2) 构建原始点并聚合安全区高密度重叠簇（预警/高危永不折叠）
      const rawNodes = plotted.map((s) => {
        const ratio = Number(s.pressureRatio) || 0;
        const snrVal = Number(s.snr);
        const isCrit = ratio >= 0.50 || (ratio >= ceil && snrVal < 0.25);
        const isWarn = !isCrit && (ratio >= ceil || snrVal < snrThr || !!s.shouldTrigger);
        const isRisk = isCrit || isWarn;
        const col = isCrit ? "var(--cl-crit)" : isWarn ? "var(--cl-warn)" : "var(--cl-ok)";
        const r = Math.max(6.2, Math.min(13.5, 5.5 + Math.sqrt((Number(s.pressureTokens) || 4000) / 1900)));
        const ox = xOf(ratio), oy = yOf(snrVal);
        return { kind: "single", s, ratio, snrVal, isCrit, isWarn, isRisk, col, r, origX: ox, origY: oy, x: ox, y: oy };
      });

      const safeIdx = [];
      rawNodes.forEach((n, i) => { if (!n.isRisk) safeIdx.push(i); });
      const visited = new Set();
      const clustered = new Set();
      const clusterNodes = [];
      for (const i of safeIdx) {
        if (visited.has(i)) continue;
        const comp = [i];
        visited.add(i);
        for (let q = 0; q < comp.length; q++) {
          const cur = rawNodes[comp[q]];
          for (const j of safeIdx) {
            if (visited.has(j)) continue;
            const oth = rawNodes[j];
            if (Math.hypot(cur.origX - oth.origX, cur.origY - oth.origY) < 26) {
              visited.add(j);
              comp.push(j);
            }
          }
        }
        if (comp.length >= 3) {
          comp.forEach((k) => clustered.add(k));
          const members = comp.map((k) => rawNodes[k].s);
          const avgX = comp.reduce((a, k) => a + rawNodes[k].origX, 0) / comp.length;
          const avgY = comp.reduce((a, k) => a + rawNodes[k].origY, 0) / comp.length;
          clusterNodes.push({
            kind: "cluster",
            cid: "cl-" + clusterNodes.length,
            members,
            hasLive: members.some((m) => m.live || m.stateKind === "live"),
            isRisk: false,
            col: "var(--cl-ok)",
            r: Math.min(16, 10 + Math.sqrt(members.length) * 1.8),
            origX: avgX, origY: avgY, x: avgX, y: avgY,
          });
        }
      }

      const nodes = [...rawNodes.filter((_, i) => !clustered.has(i)), ...clusterNodes];

      // 3) 18 步有界碰撞松弛（最大偏移 ≤ 14px，绝不跨越阈值线）
      const MAX_DISP = 14;
      for (let iter = 0; iter < 18; iter++) {
        let moved = false;
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            const a = nodes[i], b = nodes[j];
            let dx = b.x - a.x, dy = b.y - a.y;
            let dist = Math.hypot(dx, dy);
            const minD = a.r + b.r + 3.5;
            if (dist < minD) {
              if (dist < 0.01) {
                const ang = ((i * 1.9 + j * 2.7) % (Math.PI * 2));
                dx = Math.cos(ang); dy = Math.sin(ang); dist = 1;
              }
              const push = (minD - dist) * 0.52;
              const ux = dx / dist, uy = dy / dist;
              a.x -= ux * push; a.y -= uy * push;
              b.x += ux * push; b.y += uy * push;
              moved = true;
            }
          }
        }
        for (const n of nodes) {
          const ddx = n.x - n.origX, ddy = n.y - n.origY;
          const dd = Math.hypot(ddx, ddy);
          if (dd > MAX_DISP) {
            n.x = n.origX + (ddx / dd) * MAX_DISP;
            n.y = n.origY + (ddy / dd) * MAX_DISP;
          }
          const minX = n.origX >= x50 ? x50 + n.r + 1 : n.origX >= xCeil ? xCeil + n.r + 1 : ml + n.r + 2;
          const maxX = n.origX < xCeil ? xCeil - n.r - 1 : n.origX < x50 ? x50 - n.r - 1 : W - mr - n.r - 2;
          const minY = n.origY >= ySnr ? ySnr + n.r + 1 : mt + n.r + 2;
          const maxY = n.origY < ySnr ? ySnr - n.r - 1 : H - mb - n.r - 2;
          if (minX <= maxX) n.x = Math.max(minX, Math.min(maxX, n.x));
          else n.x = Math.max(ml + n.r + 2, Math.min(W - mr - n.r - 2, n.x));
          if (minY <= maxY) n.y = Math.max(minY, Math.min(maxY, n.y));
          else n.y = Math.max(mt + n.r + 2, Math.min(H - mb - n.r - 2, n.y));
        }
        if (!moved) break;
      }

      // 4) 风险优先 8 方向防碰撞标签布局
      const maxChars = W >= 620 ? 12 : W >= 460 ? 9 : 7;
      const estWidth = (str) => Array.from(String(str || "")).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 10.5 : 6.2), 4);
      const labelBoxes = [];
      const obstacles = nodes.map((n) => ({ x: n.x, y: n.y, r: n.r + 2 }));
      const hitsAny = (b) => {
        if (b.x1 < ml + 2 || b.x2 > W - mr - 2 || b.y1 < mt + 14 || b.y2 > H - mb - 4) return true;
        for (const o of labelBoxes) {
          if (!(b.x2 < o.x1 - 3 || b.x1 > o.x2 + 3 || b.y2 < o.y1 - 2 || b.y1 > o.y2 + 2)) return true;
        }
        for (const c of obstacles) {
          const cx = Math.max(b.x1, Math.min(c.x, b.x2));
          const cy = Math.max(b.y1, Math.min(c.y, b.y2));
          if (Math.hypot(c.x - cx, c.y - cy) < c.r) return true;
        }
        return false;
      };
      const placeLabel = (n, txt, force) => {
        const tw = estWidth(txt), th = 13;
        const cands = [
          { ax: n.x, ay: n.y - n.r - 5, anchor: "middle", x1: n.x - tw / 2, y1: n.y - n.r - 5 - th, x2: n.x + tw / 2, y2: n.y - n.r - 3 },
          { ax: n.x, ay: n.y + n.r + 13, anchor: "middle", x1: n.x - tw / 2, y1: n.y + n.r + 2, x2: n.x + tw / 2, y2: n.y + n.r + 15 },
          { ax: n.x + n.r + 5, ay: n.y + 3.5, anchor: "start", x1: n.x + n.r + 4, y1: n.y - 7, x2: n.x + n.r + 5 + tw, y2: n.y + 6 },
          { ax: n.x - n.r - 5, ay: n.y + 3.5, anchor: "end", x1: n.x - n.r - 5 - tw, y1: n.y - 7, x2: n.x - n.r - 4, y2: n.y + 6 },
          { ax: n.x + n.r + 4, ay: n.y - n.r - 2, anchor: "start", x1: n.x + n.r + 3, y1: n.y - n.r - 14, x2: n.x + n.r + 4 + tw, y2: n.y - n.r },
          { ax: n.x - n.r - 4, ay: n.y - n.r - 2, anchor: "end", x1: n.x - n.r - 4 - tw, y1: n.y - n.r - 14, x2: n.x - n.r - 3, y2: n.y - n.r },
          { ax: n.x + n.r + 4, ay: n.y + n.r + 11, anchor: "start", x1: n.x + n.r + 3, y1: n.y + n.r, x2: n.x + n.r + 4 + tw, y2: n.y + n.r + 13 },
          { ax: n.x - n.r - 4, ay: n.y + n.r + 11, anchor: "end", x1: n.x - n.r - 4 - tw, y1: n.y + n.r, x2: n.x - n.r - 3, y2: n.y + n.r + 13 },
        ];
        for (const c of cands) {
          if (!hitsAny(c)) {
            labelBoxes.push({ x1: c.x1, y1: c.y1, x2: c.x2, y2: c.y2 });
            return c;
          }
        }
        if (!force) return null;
        const fx = Math.max(ml + tw / 2 + 2, Math.min(W - mr - tw / 2 - 2, n.x));
        const fy = n.y - n.r - 5 > mt + 16 ? n.y - n.r - 5 : n.y + n.r + 13;
        labelBoxes.push({ x1: fx - tw / 2, y1: fy - th, x2: fx + tw / 2, y2: fy + 2 });
        return { ax: fx, ay: fy, anchor: "middle" };
      };

      const healthyTop = new Set(
        nodes.filter((n) => n.kind === "single" && !n.isRisk)
          .sort((a, b) => b.ratio - a.ratio)
          .slice(0, nodes.length <= 5 ? 99 : 2)
          .map((n) => n.s.sessionId)
      );
      const labelMap = new Map();
      const labelOrder = [...nodes].sort((a, b) => {
        const sc = (n) => {
          if (n.kind === "cluster") return 2.5;
          if (n.s.sessionId === inspectSid || n.s.sessionId === scopeSid) return 6;
          if (n.isCrit) return 5;
          if (n.isWarn) return 4;
          return n.ratio;
        };
        return sc(b) - sc(a);
      });
      for (const n of labelOrder) {
        if (n.kind === "cluster") {
          const clTxt = t("cockpit.radarClusterLabel", { n: n.members.length });
          const pos = placeLabel(n, clTxt, false);
          if (pos) labelMap.set(n.cid, { ...pos, text: clTxt });
          continue;
        }
        const mustShow = n.isRisk || n.s.sessionId === inspectSid || n.s.sessionId === scopeSid;
        const wantShow = labelMode === "all" || mustShow || healthyTop.has(n.s.sessionId);
        if (!wantShow) continue;
        const txt = shortTitle(n.s, maxChars);
        const pos = placeLabel(n, txt, mustShow);
        if (pos) labelMap.set(n.s.sessionId, { ...pos, text: txt });
      }

      const drawOrder = [...nodes].sort((a, b) => {
        const p = (n) => n.kind === "cluster" ? 0 : n.isCrit ? 4 : n.isWarn ? 3 : (n.s.live ? 2 : 1);
        return p(a) - p(b);
      });

      return h("svg", { className: "ck-svg main", width: W, height: H, viewBox: `0 0 ${W} ${H}` },
        [0, 0.25, 0.5, 0.75, 1].map((v) => {
          const y = yOf(v);
          return h("g", { key: "gy-" + v },
            h("line", { x1: ml, y1: y, x2: W - mr, y2: y, stroke: "var(--cl-grid)" }),
            h("text", { x: ml - 7, y: y + 3.5, textAnchor: "end", fill: "var(--cl-ink3)", fontSize: 10.5, className: "ck-mono" }, Math.round(v * 100) + "%"));
        }),
        xTicks.map((v) => {
          const x = xOf(v);
          return h("g", { key: "gx-" + v },
            h("line", { x1: x, y1: mt, x2: x, y2: H - mb, stroke: "var(--cl-grid)" }),
            h("text", { x, y: H - mb + 14, textAnchor: "middle", fill: "var(--cl-ink3)", fontSize: 10.5, className: "ck-mono" }, Math.round(v * 100) + "%"));
        }),
        h("rect", { x: ml, y: mt, width: Math.max(0, xCeil - ml), height: Math.max(0, ySnr - mt), fill: "var(--cl-ok)", fillOpacity: 0.035 }),
        h("rect", { x: x50, y: mt, width: Math.max(0, W - mr - x50), height: ph, fill: "var(--cl-crit)", fillOpacity: 0.065 }),
        h("rect", { x: ml, y: ySnr, width: Math.max(0, x50 - ml), height: Math.max(0, H - mb - ySnr), fill: "var(--cl-warn)", fillOpacity: 0.045 }),
        h("line", { x1: xCeil, y1: mt, x2: xCeil, y2: H - mb, stroke: "var(--cl-warn)", strokeWidth: 1.2, strokeDasharray: "4 3" }),
        h("text", { x: xCeil - 4, y: mt + 12, textAnchor: "end", fill: "var(--cl-warn)", fontSize: 10 }, t("cockpit.radarCeil", { pct: Math.round(ceil * 100) })),
        h("line", { x1: x50, y1: mt, x2: x50, y2: H - mb, stroke: "var(--cl-crit)", strokeWidth: 1.3, strokeDasharray: "4 3" }),
        h("text", { x: Math.min(W - mr - 4, x50 + 4), y: mt + 12, textAnchor: x50 > W - mr - 56 ? "end" : "start", fill: "var(--cl-crit)", fontSize: 10 }, t("cockpit.radarOfficialWall")),
        h("line", { x1: ml, y1: ySnr, x2: W - mr, y2: ySnr, stroke: "var(--cl-warn)", strokeWidth: 1.2, strokeDasharray: "4 3" }),
        h("text", { x: W - mr - 4, y: ySnr - 5, textAnchor: "end", fill: "var(--cl-warn)", fontSize: 10 }, t("cockpit.radarSnrLine", { pct: Math.round(snrThr * 100) })),
        h("text", { x: ml + 6, y: mt + 12, fill: "var(--cl-ok)", fillOpacity: 0.72, fontSize: 10 }, t("cockpit.radarZoneSafe")),
        h("text", { x: ml + 6, y: H - mb - 6, fill: "var(--cl-warn)", fillOpacity: 0.78, fontSize: 10 }, t("cockpit.radarZoneLowSnr")),
        h("text", { x: W - mr - 4, y: H - mb - 6, textAnchor: "end", fill: "var(--cl-crit)", fillOpacity: 0.85, fontSize: 10 }, t("cockpit.radarZoneDanger")),
        drawOrder.length === 0
          ? h("text", { x: ml + pw / 2, y: mt + ph / 2, textAnchor: "middle", fill: "var(--cl-ink3)", fontSize: 11.5 }, t("cockpit.radarEmpty"))
          : drawOrder.map((n) => {
              const disp = Math.hypot(n.x - n.origX, n.y - n.origY);
              const tether = disp > 3.5 ? [
                h("line", { key: "tl", x1: n.origX, y1: n.origY, x2: n.x, y2: n.y, stroke: "var(--cl-ink3)", strokeWidth: 1, strokeDasharray: "2 2", opacity: 0.55, style: { pointerEvents: "none" } }),
                h("circle", { key: "td", cx: n.origX, cy: n.origY, r: 1.8, fill: "var(--cl-ink3)", opacity: 0.6, style: { pointerEvents: "none" } }),
              ] : null;
              if (n.kind === "cluster") {
                const lbl = labelMap.get(n.cid);
                return h("g", {
                  key: n.cid, style: { cursor: "pointer" },
                  onMouseEnter: (e) => onHoverCluster && onHoverCluster(e, n.members),
                  onMouseMove: onMove,
                  onMouseLeave: onLeave,
                  onClick: () => onPickCluster && onPickCluster(n.members),
                },
                  tether,
                  h("circle", { cx: n.x, cy: n.y, r: n.r + 3.5, fill: "var(--cl-ok)", fillOpacity: 0.10, stroke: "var(--cl-ok)", strokeWidth: 1, strokeDasharray: "3 2" }),
                  h("circle", {
                    cx: n.x, cy: n.y, r: n.r,
                    fill: n.hasLive ? "var(--cl-ok)" : "var(--cl-surface)",
                    fillOpacity: n.hasLive ? 0.24 : 0.9,
                    stroke: "var(--cl-ok)", strokeWidth: 1.8,
                    strokeDasharray: n.hasLive ? undefined : "3 2",
                  }),
                  h("text", { x: n.x, y: n.y + 3.5, textAnchor: "middle", fill: "var(--cl-ink)", fontSize: 11, fontWeight: 700, className: "ck-mono" }, n.members.length),
                  lbl ? h("text", { x: lbl.ax, y: lbl.ay, textAnchor: lbl.anchor, fill: "var(--cl-ink2)", className: "ck-radar-lbl" }, lbl.text) : null);
              }
              const s = n.s;
              const isLive = s.live || s.stateKind === "live";
              const hl = inspectSid === s.sessionId || scopeSid === s.sessionId;
              const lbl = labelMap.get(s.sessionId);
              return h("g", {
                key: s.sessionId, style: { cursor: "pointer" },
                onMouseEnter: (e) => onHover && onHover(e, s),
                onMouseMove: onMove,
                onMouseLeave: onLeave,
                onClick: () => onPick && onPick(s),
              },
                tether,
                hl ? h("circle", { cx: n.x, cy: n.y, r: n.r + 5.5, fill: "none", stroke: "var(--cl-acc)", strokeWidth: 2 }) : null,
                h("circle", {
                  cx: n.x, cy: n.y, r: n.r,
                  fill: isLive ? n.col : "var(--cl-surface)",
                  fillOpacity: isLive ? 0.28 : 0.92,
                  stroke: n.col,
                  strokeWidth: isLive ? 2 : 1.8,
                  strokeDasharray: isLive ? undefined : "3 2",
                  opacity: isLive ? 1 : 0.86,
                }),
                lbl ? h("text", { x: lbl.ax, y: lbl.ay, textAnchor: lbl.anchor, fill: isLive ? "var(--cl-ink)" : "var(--cl-ink2)", className: "ck-radar-lbl" }, lbl.text) : null);
            }),
        h("text", { x: ml + pw / 2, y: H - 4, textAnchor: "middle", fill: "var(--cl-ink3)", fontSize: 10.5 },
          t("cockpit.radarAxisX", { pct: Math.round(xMax * 100), auto: xMax < 1 ? t("cockpit.radarAxisXAuto") : "" })),
        h("text", { x: 11, y: mt + ph / 2, textAnchor: "middle", fill: "var(--cl-ink3)", fontSize: 10.5, transform: `rotate(-90 11 ${mt + ph / 2})` }, t("cockpit.radarAxisY")));
    }

    const TL_MIN_STEP_PX = { "15m": 12, "30m": 14, "1h": 18, "2h": 13, "6h": 14, "1d": 13, "1w": 22 };
    const TL_DEFAULT_GRAN = { "24h": "30m", "7d": "2h", "30d": "6h", "all": "1d" };

    function TimelineChartSvg({ timeline, range, widthPx, cardRef, barRef, thumbRef, onHover, onMove, onLeave, onClickBucket }) {
      const scrollRef = useRef(null);
      const wrapRef = useRef(null);
      const stickRightRef = useRef(true);
      const dragMovedRef = useRef(false);

      const viewW = Math.max(300, Math.round(widthPx || 600));
      const H = 182;
      const yLeftW = 46, yRightW = 38;
      const mt = 14, mb = 22;
      const ph = H - mt - mb;
      const buckets = (timeline && timeline.buckets) || [];
      const gran = (timeline && timeline.granularity) || TL_DEFAULT_GRAN[range] || "30m";
      const bucketMs = (timeline && timeline.bucketMs) || 1800000;
      const n = buckets.length;
      const maxTok = Math.max(10000, ...buckets.map((b) => (b.pageTok || 0) + (b.pruneTok || 0)));
      const maxOps = Math.max(4, ...buckets.map((b) => b.ops || 0));

      const availW = Math.max(200, viewW - yLeftW - yRightW);
      const minStep = TL_MIN_STEP_PX[gran] || 13;
      const needW = n * minStep + 12;
      const scrollable = needW > availW + 4;
      const plotW = scrollable ? needW : availW;
      const padX = 6;
      const innerW = Math.max(1, plotW - padX * 2);
      const stepW = innerW / Math.max(1, n);
      // 严格锁定柱宽上限 ≤ 10px，消除宽屏“积木柱”，与 3A–3D 视觉精细度统一
      const barW = Math.max(5, Math.min(10, Math.round(stepW * 0.58)));
      const labelEvery = Math.max(1, Math.ceil(56 / Math.max(1, stepW)));
      const linePts = buckets.map((b, i) => [padX + (i + 0.5) * stepW, mt + ph - ((b.ops || 0) / maxOps) * ph]);
      const lineD = linePts.map((p, i) => (i === 0 ? "M" : "L") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");

      // 切换范围或粒度时重置为锚定最右侧最新时刻
      useEffect(() => {
        stickRightRef.current = true;
      }, [range, gran]);

      // 管理边缘渐隐、卡片下边沿按需浮现滑块、默认贴右、鼠标拖动平移与滚轮横移（零 React 重绘）
      useEffect(() => {
        const el = scrollRef.current;
        const wrap = wrapRef.current;
        const card = cardRef && cardRef.current;
        const bar = barRef && barRef.current;
        const thumb = thumbRef && thumbRef.current;
        if (!el || !wrap) return;
        let hideTimer = null;

        const updateVisual = () => {
          const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
          const canScroll = scrollable && maxScroll > 2;
          wrap.classList.toggle("has-left", canScroll && el.scrollLeft > 4);
          wrap.classList.toggle("has-right", canScroll && el.scrollLeft < maxScroll - 4);
          if (card) card.classList.toggle("is-scrollable", canScroll);
          if (thumb && canScroll) {
            const ratio = Math.min(1, el.clientWidth / Math.max(1, el.scrollWidth));
            const thumbPct = Math.max(14, ratio * 100);
            const leftPct = maxScroll > 0 ? (el.scrollLeft / maxScroll) * (100 - thumbPct) : 0;
            thumb.style.width = thumbPct.toFixed(2) + "%";
            thumb.style.left = leftPct.toFixed(2) + "%";
          }
        };
        const flashScrolling = () => {
          if (!card) return;
          card.classList.add("is-scrolling");
          clearTimeout(hideTimer);
          hideTimer = setTimeout(() => { card.classList.remove("is-scrolling"); }, 900);
        };

        if (scrollable && stickRightRef.current) {
          el.scrollLeft = el.scrollWidth;
        }
        updateVisual();
        if (!scrollable) return () => { clearTimeout(hideTimer); };

        const onScroll = () => {
          const maxScroll = el.scrollWidth - el.clientWidth;
          stickRightRef.current = el.scrollLeft >= maxScroll - 8;
          updateVisual();
          flashScrolling();
        };
        const onWheel = (e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            const maxScroll = el.scrollWidth - el.clientWidth;
            if (maxScroll > 2) {
              e.preventDefault();
              el.scrollLeft += e.deltaY;
              updateVisual();
              flashScrolling();
            }
          }
        };
        let dragDown = false, startX = 0, startLeft = 0;
        let thumbDrag = false, thumbStartX = 0, thumbStartLeft = 0;
        const onDown = (e) => {
          if (e.button !== 0) return;
          dragDown = true;
          dragMovedRef.current = false;
          startX = e.clientX;
          startLeft = el.scrollLeft;
          el.classList.add("dragging");
          flashScrolling();
        };
        const onBarDown = (e) => {
          if (e.button !== 0 || !bar) return;
          e.preventDefault();
          const rect = bar.getBoundingClientRect();
          const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
          if (maxScroll <= 0 || rect.width <= 0) return;
          if (e.target === thumb) {
            thumbDrag = true;
            thumbStartX = e.clientX;
            thumbStartLeft = el.scrollLeft;
          } else {
            const clickFrac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            el.scrollLeft = clickFrac * maxScroll;
            thumbDrag = true;
            thumbStartX = e.clientX;
            thumbStartLeft = el.scrollLeft;
          }
          flashScrolling();
          updateVisual();
        };
        const onWinMove = (e) => {
          if (dragDown) {
            const dx = e.clientX - startX;
            if (Math.abs(dx) > 4) dragMovedRef.current = true;
            el.scrollLeft = startLeft - dx;
            updateVisual();
            flashScrolling();
          } else if (thumbDrag && bar) {
            const rect = bar.getBoundingClientRect();
            const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
            const thumbW = thumb ? thumb.getBoundingClientRect().width : rect.width * 0.2;
            const travel = Math.max(1, rect.width - thumbW);
            const dx = e.clientX - thumbStartX;
            el.scrollLeft = Math.max(0, Math.min(maxScroll, thumbStartLeft + (dx / travel) * maxScroll));
            updateVisual();
            flashScrolling();
          }
        };
        const onWinUp = () => {
          if (dragDown) {
            dragDown = false;
            el.classList.remove("dragging");
            setTimeout(() => { dragMovedRef.current = false; }, 0);
          }
          if (thumbDrag) thumbDrag = false;
        };
        el.addEventListener("scroll", onScroll, { passive: true });
        el.addEventListener("wheel", onWheel, { passive: false });
        el.addEventListener("mousedown", onDown);
        if (bar) bar.addEventListener("mousedown", onBarDown);
        if (typeof window !== "undefined") {
          window.addEventListener("mousemove", onWinMove);
          window.addEventListener("mouseup", onWinUp);
        }
        return () => {
          clearTimeout(hideTimer);
          if (card) card.classList.remove("is-scrolling");
          el.removeEventListener("scroll", onScroll);
          el.removeEventListener("wheel", onWheel);
          el.removeEventListener("mousedown", onDown);
          if (bar) bar.removeEventListener("mousedown", onBarDown);
          if (typeof window !== "undefined") {
            window.removeEventListener("mousemove", onWinMove);
            window.removeEventListener("mouseup", onWinUp);
          }
        };
      }, [scrollable, plotW, range, gran, n, cardRef, barRef, thumbRef]);

      return h("div", null,
        h("div", { className: "ck-tl-shell" },
          // 固定左 Y 轴（释放 Token）
          h("svg", { className: "ck-tl-yaxis ck-svg", width: yLeftW, height: H, viewBox: `0 0 ${yLeftW} ${H}`, style: { width: yLeftW, height: H } },
            h("line", { x1: yLeftW - 0.5, y1: mt, x2: yLeftW - 0.5, y2: mt + ph, stroke: "var(--cl-line)" }),
            [0, 0.25, 0.5, 0.75, 1].map((f) => {
              const y = mt + (1 - f) * ph;
              return h("text", { key: "yl-" + f, x: yLeftW - 6, y: y + 3.5, textAnchor: "end", fill: "var(--cl-ink3)", fontSize: 10, className: "ck-mono" }, fmtTok(maxTok * f));
            })),
          // 中间可横向滚动绘图区
          h("div", { className: "ck-tl-scroll-wrap", ref: wrapRef },
            h("div", { className: "ck-tl-fade-l" }),
            h("div", { className: "ck-tl-fade-r" }),
            h("div", { className: "ck-tl-scroll" + (scrollable ? "" : " no-scroll"), ref: scrollRef },
              h("svg", { className: "ck-svg", width: plotW, height: H, viewBox: `0 0 ${plotW} ${H}`, style: { width: plotW, height: H, display: "block" } },
                [0, 0.25, 0.5, 0.75, 1].map((f) => {
                  const y = mt + (1 - f) * ph;
                  return h("line", { key: "tg-" + f, x1: 0, y1: y, x2: plotW, y2: y, stroke: "var(--cl-grid)" });
                }),
                buckets.map((b, i) => {
                  const x0 = padX + i * stepW;
                  const cx = x0 + stepW / 2;
                  const hPage = ((b.pageTok || 0) / maxTok) * ph;
                  const hPrune = ((b.pruneTok || 0) / maxTok) * ph;
                  const yPage = mt + ph - hPage;
                  const yPrune = yPage - hPrune;
                  const lbl = fmtBucketLabel(b.startMs, range, gran);
                  const shortLbl = fmtBucketShortLabel(b.startMs, range, gran);
                  const dayTag = i > 0 ? detectBucketDayBoundary(buckets[i - 1].startMs, b.startMs, bucketMs) : "";
                  const isLast = i === n - 1;
                  const showLbl = (i % labelEvery === 0 && (n - 1 - i) * stepW >= 36) || isLast;
                  const anchor = i === 0 ? "start" : isLast ? "end" : "middle";
                  const lx = i === 0 ? Math.max(2, cx - stepW / 2) : isLast ? Math.min(plotW - 2, cx + stepW / 2) : cx;
                  return h("g", { key: "tb-" + i },
                    dayTag ? h("line", { x1: x0, y1: mt, x2: x0, y2: mt + ph, stroke: "var(--cl-line2)", strokeDasharray: "2.5 3", strokeOpacity: 0.7 }) : null,
                    dayTag ? h("text", { x: x0 + 3, y: mt + 9, fill: "var(--cl-ink2)", fontSize: 9, fontWeight: 600, className: "ck-mono" }, dayTag) : null,
                    h("rect", {
                      x: x0, y: mt, width: stepW, height: ph, fill: "transparent", style: { cursor: "pointer" },
                      onMouseEnter: (e) => { if (!dragMovedRef.current && onHover) onHover(e, b, lbl); },
                      onMouseMove: onMove,
                      onMouseLeave: onLeave,
                      onClick: () => { if (!dragMovedRef.current && onClickBucket) onClickBucket(b, lbl); },
                    }),
                    hPage > 0.5 ? h("rect", { x: cx - barW / 2, y: yPage, width: barW, height: hPage, rx: 1.5, fill: "var(--cl-acc)", fillOpacity: 0.86, style: { pointerEvents: "none" } }) : null,
                    hPrune > 0.5 ? h("rect", { x: cx - barW / 2, y: yPrune, width: barW, height: hPrune, rx: 1.5, fill: "var(--cl-cyan)", fillOpacity: 0.86, style: { pointerEvents: "none" } }) : null,
                    b.rollbacks > 0 ? h("polygon", {
                      points: `${cx},${Math.max(mt + 3, yPrune - 10)} ${cx - 4.5},${Math.max(mt + 10, yPrune - 3)} ${cx + 4.5},${Math.max(mt + 10, yPrune - 3)}`,
                      fill: "var(--cl-crit)", style: { pointerEvents: "none" },
                    }) : null,
                    showLbl
                      ? h("text", { x: lx, y: H - 7, textAnchor: anchor, fill: isLast ? "var(--cl-ink2)" : "var(--cl-ink3)", fontSize: 10, className: "ck-mono" }, shortLbl)
                      : null);
                }),
                lineD ? h("path", { d: lineD, fill: "none", stroke: "var(--cl-warn)", strokeWidth: 1.45, strokeLinejoin: "round", strokeOpacity: 0.92, style: { pointerEvents: "none" } }) : null,
                linePts.map((p, i) => (buckets[i] && buckets[i].ops > 0)
                  ? h("circle", { key: "td-" + i, cx: p[0], cy: p[1], r: n > 60 ? 1.7 : 2.1, fill: "var(--cl-warn)", style: { pointerEvents: "none" } })
                  : null)))),
          // 固定右 Y 轴（执行次数）
          h("svg", { className: "ck-tl-yaxis ck-svg", width: yRightW, height: H, viewBox: `0 0 ${yRightW} ${H}`, style: { width: yRightW, height: H } },
            h("line", { x1: 0.5, y1: mt, x2: 0.5, y2: mt + ph, stroke: "var(--cl-line)" }),
            [0, 0.25, 0.5, 0.75, 1].map((f) => {
              const y = mt + (1 - f) * ph;
              return h("text", { key: "yr-" + f, x: 6, y: y + 3.5, textAnchor: "start", fill: "var(--cl-ink3)", fontSize: 10, className: "ck-mono" }, t("common.unitTimesCompact", { n: Math.round(maxOps * f) }));
            }))),
        h("div", { className: "ck-tl-foot" },
          h("span", null, t("cockpit.tlFoot", { unit: localizeBucketUnit(timeline && timeline.granularity, timeline && timeline.unit), n })),
          scrollable
            ? h("span", { className: "ck-tl-cue" }, t("cockpit.tlCueScroll"))
            : h("span", null, t("cockpit.tlCueFit", { w: barW }))));
    }

    /** 独立两级钻取侧边抽屉：隔离搜索/翻页/槽位筛选状态，避免重绘主驾驶舱 SVG 图表。 */
    function CockpitDrawer({
      drawer, sortedSessions, es, scopeSid, onClose, onPickSession, onBackToList,
      onNavigate, onSelectSid, onNotify, openSession, openSessionLedger, openSessionSidebar,
    }) {
      const [listQ, setListQ] = useState("");
      const [listPage, setListPage] = useState(1);
      const [memSlotFilter, setMemSlotFilter] = useState("all");
      const [memPage, setMemPage] = useState(1);
      const [inspectWs, setInspectWs] = useState({ sid: "", loading: false, data: null });

      const drawerKey = drawer ? `${drawer.kind}:${drawer.title || ""}:${drawer.session ? drawer.session.sessionId : ""}:${drawer.focusSlot || ""}` : "";
      useEffect(() => {
        setListQ("");
        setListPage(1);
        setMemSlotFilter((drawer && drawer.focusSlot) || "all");
        setMemPage(1);
      }, [drawerKey]);

      useEffect(() => {
        if (!drawer || typeof window === "undefined") return;
        const onKey = (e) => { if (e.key === "Escape") onClose(); };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [!!drawer, onClose]);

      const activeInspectSid = (drawer && drawer.kind === "session" && drawer.session) ? drawer.session.sessionId : "";
      useEffect(() => {
        if (!activeInspectSid) {
          setInspectWs({ sid: "", loading: false, data: null });
          return;
        }
        let cancelled = false;
        setInspectWs({ sid: activeInspectSid, loading: true, data: null });
        apiJson("/api/resido/v2/workspace?sessionId=" + encodeURIComponent(activeInspectSid))
          .then((j) => { if (!cancelled) setInspectWs({ sid: activeInspectSid, loading: false, data: j }); })
          .catch(() => { if (!cancelled) setInspectWs({ sid: activeInspectSid, loading: false, data: null }); });
        return () => { cancelled = true; };
      }, [activeInspectSid]);

      if (!drawer) return null;

      let hdTitle = drawer.title;
      let hdSub = drawer.sub || "";
      let bodyNodes = null;
      let footNode = null;

      if (drawer.kind === "session" && drawer.session) {
        const s = sortedSessions.find((x) => x.sessionId === drawer.session.sessionId) || drawer.session;
        const isLive = !!(s.live || s.stateKind === "live");
        const isSnap = !isLive && s.stateKind === "snapshot";
        const ratio = s.pressureRatio != null ? Number(s.pressureRatio) : null;
        const pCol = ratio == null ? "var(--cl-ink3)" : ratio >= 0.50 ? "var(--cl-crit)" : ratio >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)";
        const isScoped = scopeSid === s.sessionId;
        const wsHit = inspectWs.sid === s.sessionId ? inspectWs.data : null;
        const wsLoading = inspectWs.sid === s.sessionId && inspectWs.loading;
        const rawMems = wsHit && Array.isArray(wsHit.memories) ? wsHit.memories : [];
        const sortedMems = [...rawMems].sort((a, b) =>
          ((b.userLocked ? 2 : b.autoProtected ? 1 : 0) - (a.userLocked ? 2 : a.autoProtected ? 1 : 0))
          || ((b.updatedAt || 0) - (a.updatedAt || 0)));
        const slotCntMap = {};
        sortedMems.forEach((m) => { slotCntMap[m.slot] = (slotCntMap[m.slot] || 0) + 1; });
        const effSlot = (memSlotFilter !== "all" && slotCntMap[memSlotFilter]) ? memSlotFilter : "all";
        const shownAll = effSlot === "all" ? sortedMems : sortedMems.filter((m) => m.slot === effSlot);
        const mPageSize = 8;
        const mTotalPages = Math.max(1, Math.ceil(shownAll.length / mPageSize));
        const mCur = Math.max(1, Math.min(memPage, mTotalPages));
        const mSlice = shownAll.slice((mCur - 1) * mPageSize, mCur * mPageSize);
        const lastCk = wsHit && wsHit.latestCheckpoint ? wsHit.latestCheckpoint : null;
        const presentSlots = SLOT_KEYS.map((x) => x.key).filter((k) => slotCntMap[k] > 0);
        const eventHintNode = typeof drawer.eventHint === "function" ? drawer.eventHint(s) : drawer.eventHint;

        hdTitle = h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
          s.title || shortSid(s.sessionId),
          h("span", { className: "clv2-pill " + (isLive ? "ok" : isSnap ? "warn" : "") },
            isLive ? t("cockpit.drawerLiveBadge") : isSnap ? t("cockpit.drawerSnapBadge", { ago: fmtAgo(s.sampledAt) }) : t("cockpit.drawerColdBadge")));
        hdSub = `${shortSid(s.sessionId)}${s.model ? " · " + s.model : ""}${s.turns != null ? " · " + t("common.unitTurns", { n: s.turns }) : ""}`;

        bodyNodes = [
          drawer.backSpec ? h("button", {
            key: "back", className: "ck-drawer-back",
            onClick: () => onBackToList(drawer.backSpec),
          }, t("cockpit.drawerBackList", { title: drawer.backSpec.shortTitle || drawer.backSpec.title, n: (drawer.backSpec.sessions || []).length })) : null,
          drawer.singleAutoHint ? h("div", { key: "auto-hint", className: "ck-drill-summary" }, h("span", null, drawer.singleAutoHint)) : null,

          // 4 格紧凑会话脉搏（不遮挡核心记忆卡片）
          h("div", { key: "s-strip", className: "ck-ins-strip" },
            h("div", { className: "ck-ins-mini" },
              h("span", null, t("cockpit.drawerPressureSnr")),
              h("b", { className: "ck-mono", style: { color: pCol } }, ratio != null ? `${fmtPct(ratio, 0)} · ${fmtPct(s.snr, 0)}` : t("common.notSampled"))),
            h("div", { className: "ck-ins-mini" },
              h("span", null, t("cockpit.drawerNetSaved")),
              h("b", { className: "ck-mono", style: { color: "var(--cl-acc)" } }, fmtTok(s.totalSavedTokens))),
            h("div", { className: "ck-ins-mini" },
              h("span", null, t("cockpit.drawerGatePass")),
              h("b", { className: "ck-mono", style: { color: s.gatePassRate != null && s.gatePassRate < 0.94 ? "var(--cl-crit)" : "var(--cl-ok)" } }, fmtPct(s.gatePassRate, 1))),
            h("div", { className: "ck-ins-mini" },
              h("span", null, t("cockpit.drawerRecallCite")),
              h("b", { className: "ck-mono", style: { color: "var(--cl-cyan)" } }, fmtPct(s.recallCiteRate, 0)))),

          eventHintNode ? h("div", { key: "s-ev", className: "ck-ev", style: { borderColor: "color-mix(in srgb, var(--cl-acc) 35%, var(--cl-line))" } },
            h("div", { style: { fontSize: 10.5, fontWeight: 600, color: "var(--cl-acc)" } }, t("cockpit.drawerEventCtx")),
            eventHintNode) : null,

          // 核心区域：该会话结构化记忆卡片（实测 SQLite 数据）
          h("div", { key: "s-mem-hd", className: "ck-mem-sec-hd" },
            h("span", { className: "ck-mem-sec-t" },
              t("cockpit.drawerMemTitle"),
              h("span", { className: "clv2-pill ck-mono", style: { fontWeight: 600 } }, t("cockpit.drawerMemCount", { n: rawMems.length || s.activeMemories || 0 })),
              h("span", { className: "clv2-pill warn ck-mono", style: { fontWeight: 600 } }, `🔒 ${s.lockedMemories || 0}`)),
            wsHit && wsHit.renderedWorkingSet
              ? h("span", { className: "clv2-muted ck-mono", style: { fontSize: 10 } }, t("cockpit.drawerWsTok", { tok: fmtNum(wsHit.renderedWorkingSet.tokens) }))
              : null),

          wsLoading
            ? h("div", { key: "s-mem-ld", className: "ck-ev clv2-muted", style: { textAlign: "center", padding: 14 } }, t("cockpit.drawerMemLoading"))
            : sortedMems.length === 0
              ? h("div", { key: "s-mem-empty", className: "ck-ev clv2-muted", style: { textAlign: "center", padding: 14 } }, t("cockpit.drawerMemEmpty"))
              : [
                  h("div", { key: "s-chips", className: "ck-slot-chips" },
                    h("button", { className: "ck-slot-chip" + (effSlot === "all" ? " on" : ""), onClick: () => { setMemSlotFilter("all"); setMemPage(1); } }, t("ws.chipAll", { n: sortedMems.length })),
                    presentSlots.map((k) => h("button", {
                      key: k,
                      className: "ck-slot-chip" + (effSlot === k ? " on" : ""),
                      onClick: () => { setMemSlotFilter(k); setMemPage(1); },
                    },
                      h("i", { className: "ck-dot", style: { background: SLOT_COLOR[k] || "var(--cl-acc)", width: 6, height: 6 } }),
                      `${slotLabel(k)} (${slotCntMap[k]})`))),
                  ...mSlice.map((m) => h("div", {
                    key: m.id,
                    className: "ck-mem-card" + (m.userLocked ? " locked" : m.autoProtected ? " auto-prot" : ""),
                  },
                    h("div", { className: "ck-mem-hd" },
                      h("span", { className: "ck-mem-slot" },
                        h("i", { className: "ck-dot", style: { background: SLOT_COLOR[m.slot] || "var(--cl-acc)" } }),
                        slotLabel(m.slot),
                        m.userLocked ? h("span", { className: "clv2-pill warn", style: { padding: "0 5px", fontSize: 9.5 } }, t("cockpit.drawerLockedPill")) : null,
                        !m.userLocked && m.autoProtected ? h("span", { className: "clv2-pill acc", style: { padding: "0 5px", fontSize: 9.5 } }, t("cockpit.drawerAutoProtPill")) : null),
                      h("span", { className: "clv2-muted ck-mono", style: { fontSize: 10 } }, `${scopeLabel(m.scope)} · ${fmtAgo(m.updatedAt)}`)),
                    h("div", { className: "ck-mem-txt" }, String(m.content || "")),
                    h("div", { className: "ck-mem-ft" },
                      h("span", null, t("cockpit.drawerSource", { origin: m.origin === "user" ? t("origin.userFull") : m.origin === "llm" ? t("origin.llm") : (originLabel(m.origin) || t("origin.auto")) })),
                      h("span", { className: "ck-mono" }, String(m.id || "").slice(0, 14))))),
                  h(PaginationBar, {
                    key: "s-mem-pg", compact: true, page: mCur, total: shownAll.length,
                    pageSize: mPageSize, unitLabel: t("common.unitItems"), onPageChange: setMemPage,
                  }),
                ],

          lastCk ? h("div", { key: "s-lastck", className: "ck-ev" },
            h("div", { style: { display: "flex", justifyContent: "space-between", fontSize: 11 } },
              h("span", { style: { fontWeight: 600 } }, t("cockpit.drawerLastCk")),
              h("span", { className: "clv2-muted ck-mono" }, fmtTime(lastCk.createdAt))),
            h("div", { className: "clv2-mbar" },
              h("span", { className: "clv2-pill acc" }, triggerLabel(lastCk.triggerSource) + " · " + lastCk.distillMode),
              h("span", { className: "clv2-pill ok ck-mono" }, `${fmtNum(lastCk.beforeTokens)} → ${fmtNum(lastCk.afterTokens)} tok`))) : null,
        ];

        footNode = h("div", { className: "ck-drawer-ft" },
          h("div", { className: "ck-drawer-acts", style: { gridTemplateColumns: openSessionSidebar ? "repeat(3, minmax(0, 1fr))" : "repeat(2, minmax(0, 1fr))" } },
            openSessionLedger ? h("button", { className: "clv2-btn pri", onClick: () => { onClose(); openSessionLedger(s.sessionId, "workspace"); } }, t("nav.openLedger")) : null,
            openSessionSidebar ? h("button", { className: "clv2-btn", onClick: () => { onClose(); openSessionSidebar(s.sessionId); }, title: t("cockpit.drawerSidebarTip") }, t("cockpit.drawerSidebarBtn")) : null,
            openSession ? h("button", { className: "clv2-btn", onClick: () => { onClose(); openSession(s.sessionId); } }, t("nav.openChat")) : null),
          h("div", { style: { display: "flex", gap: 6 } },
            h("button", {
              className: "clv2-btn sm", style: { flex: 1, justifyContent: "center" },
              onClick: () => { onClose(); onNavigate("timeline", { sessionId: s.sessionId, filter: "all", onlyCurrent: true, fromCockpit: true }); },
            }, t("cockpit.drawerViewTimeline")),
            h("button", {
              className: "clv2-btn sm", style: { flex: 1, justifyContent: "center" },
              onClick: () => {
                const next = isScoped ? "" : s.sessionId;
                onSelectSid(next);
                onClose();
                if (next) onNotify("ok", t("cockpit.drawerScopeApplied", { title: shortTitle(s, 14) }));
              },
            }, isScoped ? t("cockpit.drawerClearScope") : t("cockpit.drawerOnlySession"))));
      } else if (drawer.kind === "metricList") {
        const entries = drawer.sessions || [];
        const q = listQ.trim().toLowerCase();
        const filtered = q
          ? entries.filter((it) => String(it.session.title || "").toLowerCase().includes(q) || String(it.session.sessionId || "").toLowerCase().includes(q))
          : entries;
        const pageSize = 8;
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        const curPage = Math.max(1, Math.min(listPage, totalPages));
        const slice = filtered.slice((curPage - 1) * pageSize, curPage * pageSize);

        hdSub = drawer.sub || t("cockpit.drawerMetricSub", { n: entries.length });
        bodyNodes = [
          drawer.summaryNode ? h("div", { key: "m-sum", className: "ck-drill-summary" }, drawer.summaryNode) : null,
          entries.length > 5 ? h("div", { key: "m-q", style: { display: "flex", alignItems: "center", gap: 6 } },
            h("input", {
              className: "clv2-input", style: { flex: 1, fontSize: 11.5 },
              placeholder: t("cockpit.drawerSearchSession"), value: listQ,
              onChange: (e) => { setListQ(e.target.value); setListPage(1); },
            }),
            h("span", { className: "clv2-muted ck-mono" }, `${filtered.length}/${entries.length}`)) : null,
          ...(slice.length === 0
            ? [h("div", { key: "m-empty", className: "ck-ev clv2-muted", style: { textAlign: "center", padding: 18 } }, drawer.emptyText || t("cockpit.drawerMetricEmpty"))]
            : slice.map((it) => {
                const s = it.session;
                const isLive = !!(s.live || s.stateKind === "live");
                const isSnap = !isLive && s.stateKind === "snapshot";
                return h("div", {
                  key: s.sessionId, className: "ck-drill-card",
                  onClick: () => onPickSession(s, drawer),
                },
                  h("div", { className: "ck-drill-top" },
                    h("div", { style: { minWidth: 0, flex: 1 } },
                      h("div", { className: "ck-drill-title" }, s.title || shortSid(s.sessionId)),
                      h("div", { className: "ck-drill-meta", style: { marginTop: 3 } },
                        h("span", { className: "ck-mono" }, shortSid(s.sessionId)),
                        h("span", { className: "clv2-pill " + (isLive ? "ok" : isSnap ? "warn" : ""), style: { padding: "0 5px", fontSize: 9.5 } },
                          isLive ? t("cockpit.drawerLiveBadge") : isSnap ? t("cockpit.drawerSnapShort") : t("cockpit.drawerColdBadge")),
                        h("span", null, t("cockpit.drawerMemBrief", { n: s.activeMemories || 0, locked: s.lockedMemories ? " · 🔒" + s.lockedMemories : "" })))),
                    h("div", { style: { flex: "none" } },
                      h("div", { className: "ck-drill-val ck-mono", style: { color: it.primaryCol || "var(--cl-ink)" } }, it.primaryVal),
                      it.primarySub ? h("div", { className: "ck-drill-sub ck-mono" }, it.primarySub) : null)),
                  h("div", { className: "ck-drill-meta", style: { paddingTop: 4, borderTop: "1px solid var(--cl-line)" } },
                    h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 295 } }, it.matchHint || ""),
                    h("span", { className: "ck-drill-cta" }, t("cockpit.drawerViewMemCards"))));
              })),
          h(PaginationBar, {
            key: "m-pg", compact: true, page: curPage, total: filtered.length,
            pageSize, unitLabel: t("common.unitCount"), onPageChange: setListPage,
          }),
        ];
        if (drawer.timelineNav) {
          footNode = h("div", { className: "ck-drawer-ft" },
            h("button", {
              className: "clv2-btn sm", style: { justifyContent: "center" },
              onClick: () => { onClose(); onNavigate("timeline", drawer.timelineNav); },
            }, t("cockpit.drawerOpenTimeline")));
        }
      }

      return h("div", { className: "ck-drawer-mask", onClick: (e) => { if (e.target === e.currentTarget) onClose(); } },
        h("div", { className: "ck-drawer" },
          h("div", { className: "ck-drawer-hd" },
            h("div", { style: { minWidth: 0 } },
              h("div", { style: { fontWeight: 600, fontSize: 13 } }, hdTitle),
              hdSub ? h("div", { className: "clv2-muted", style: { marginTop: 2 } }, hdSub) : null),
            h("button", { className: "clv2-btn sm", onClick: onClose }, t("common.close"))),
          h("div", { className: "ck-drawer-bd" }, bodyNodes),
          footNode));
    }

    function readSavedRange() {
      try {
        const v = typeof localStorage !== "undefined"
          ? (localStorage.getItem("resido-cockpit-range") || localStorage.getItem("cl-v2-cockpit-range"))
          : "";
        if (v === "24h" || v === "7d" || v === "30d" || v === "all") return v;
      } catch { /* ignore */ }
      return "24h";
    }

    function CockpitView(props) {
      useI18n();
      const { scopeSid, onSelectSid, onNavigate, onNotify, openSession, openSessionLedger, openSessionSidebar } = props;
      const [range, setRangeState] = useState(readSavedRange);
      const setRange = useCallback((next) => {
        setRangeState(next);
        try { if (typeof localStorage !== "undefined") localStorage.setItem("resido-cockpit-range", next); } catch { /* ignore */ }
      }, []);
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [err, setErr] = useState(null);
      const [trigMetric, setTrigMetric] = useState("saved"); // saved | count
      const [radarScaleMode, setRadarScaleMode] = useState("auto"); // auto | full
      const [radarLabelMode, setRadarLabelMode] = useState("smart"); // smart | all
      const [sortKey, setSortKey] = useState("default");
      const [sortDir, setSortDir] = useState("desc");
      const [sessFilter, setSessFilter] = useState("all"); // all | live | warn | snapshot | unsampled
      const [sessQuery, setSessQuery] = useState("");
      const [sessPage, setSessPage] = useState(1);
      const [sessPageSize, setSessPageSizeState] = useState(() => readSavedPageSize("resido-ps-cockpit-sess", 10, [10, 20, 50]));
      const setSessPageSize = useCallback((sz) => {
        setSessPageSizeState(sz);
        setSessPage(1);
        savePageSize("resido-ps-cockpit-sess", sz);
      }, []);
      const [granByRange, setGranByRange] = useState(TL_DEFAULT_GRAN);
      const activeGran = granByRange[range] || TL_DEFAULT_GRAN[range] || "30m";
      const setActiveGran = useCallback((g) => {
        setGranByRange((prev) => ({ ...prev, [range]: g }));
      }, [range]);
      const [tip, setTip] = useState(null);
      const [drawer, setDrawer] = useState(null);
      const [radarW, setRadarW] = useState(520);
      const [tlW, setTlW] = useState(600);
      const [pruning, setPruning] = useState(false);

      const radarRef = useRef(null);
      const tlRef = useRef(null);
      const tlCardRef = useRef(null);
      const tlBarRef = useRef(null);
      const tlThumbRef = useRef(null);
      const sessCardRef = useRef(null);

      const cockpitReqSeqRef = useRef(0);
      const cockpitAbortRef = useRef(null);

      const load = useCallback(async (fresh = false) => {
        const seq = ++cockpitReqSeqRef.current;
        try { if (cockpitAbortRef.current) cockpitAbortRef.current.abort(); } catch {}
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        cockpitAbortRef.current = ac;
        try {
          const qs = ["range=" + encodeURIComponent(range), "granularity=" + encodeURIComponent(activeGran)];
          if (scopeSid) qs.push("sessionId=" + encodeURIComponent(scopeSid));
          if (fresh) qs.push("fresh=1");
          const j = await apiJson("/api/resido/v2/cockpit?" + qs.join("&"), ac ? { signal: ac.signal } : undefined);
          if (seq !== cockpitReqSeqRef.current) return;
          setData(j);
          setErr(null);
        } catch (e) {
          if (e && e.name === "AbortError") return;
          if (seq === cockpitReqSeqRef.current) setErr(String((e && e.message) || e));
        } finally {
          if (seq === cockpitReqSeqRef.current) setLoading(false);
        }
      }, [range, activeGran, scopeSid]);

      useEffect(() => () => {
        try { if (cockpitAbortRef.current) cockpitAbortRef.current.abort(); } catch {}
      }, []);

      useEffect(() => {
        setLoading(true);
        load(false);
      }, [load]);

      useEffect(() => {
        const iv = setInterval(() => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          load(false);
        }, 10000);
        return () => clearInterval(iv);
      }, [load]);

      // ResizeObserver 驱动双主图 1:1 铺满卡片真实宽度（消除左右留白与字体缩放失真）
      const hasData = !!data;
      useEffect(() => {
        if (!hasData) return;
        const measure = () => {
          const rw = radarRef.current ? Math.round(radarRef.current.clientWidth) : 0;
          const tw = tlRef.current ? Math.round(tlRef.current.clientWidth) : 0;
          if (rw > 120) setRadarW((p) => (Math.abs(p - rw) > 3 ? rw : p));
          if (tw > 120) setTlW((p) => (Math.abs(p - tw) > 3 ? tw : p));
        };
        measure();
        const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(measure) : null;
        if (typeof ResizeObserver === "function") {
          const ro = new ResizeObserver(measure);
          if (radarRef.current) ro.observe(radarRef.current);
          if (tlRef.current) ro.observe(tlRef.current);
          return () => {
            if (raf != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
            ro.disconnect();
          };
        }
        if (typeof window !== "undefined") {
          window.addEventListener("resize", measure);
          return () => {
            if (raf != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
            window.removeEventListener("resize", measure);
          };
        }
        return () => { if (raf != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf); };
      }, [hasData]);

      const moveTip = useCallback((e) => {
        if (!e) return;
        const x = Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 295, e.clientX + 14);
        const y = Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 180, e.clientY + 14);
        setTip((prev) => (prev ? { ...prev, x: Math.max(8, x), y: Math.max(8, y) } : null));
      }, []);

      const exportSnapshot = () => {
        if (!data) return;
        try {
          const d = new Date();
          const pad = (x) => String(x).padStart(2, "0");
          const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
          const filename = `resido-cockpit-${range}-${stamp}.json`;
          const jsonText = JSON.stringify({ exportedAt: d.toISOString(), ...data }, null, 2);
          const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 1000);
          onNotify("ok", t("cockpit.exportOk", { filename, kb: (jsonText.length / 1024).toFixed(1) }));
        } catch (e) {
          onNotify("err", t("cockpit.exportFail", { err: String((e && e.message) || e) }));
        }
      };

      const pruneDb = async () => {
        setPruning(true);
        try {
          await apiJson("/api/resido/v2/actions", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "prune" }),
          });
          onNotify("ok", t("cockpit.pruneOk"));
          await load(true);
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setPruning(false);
        }
      };

      const sortedSessions = useMemo(() => {
        const list = (data && data.sessions) || [];
        const dir = sortDir === "asc" ? 1 : -1;
        const rankOf = (s) => ((s.live || s.stateKind === "live") ? 2 : s.stateKind === "snapshot" ? 1 : 0);
        return [...list].sort((a, b) => {
          if (sortKey === "default") {
            const aRisk = ((Number(a.pressureRatio) || 0) >= 0.42 || (a.snr != null && a.snr < 0.35) || a.shouldTrigger) ? 1 : 0;
            const bRisk = ((Number(b.pressureRatio) || 0) >= 0.42 || (b.snr != null && b.snr < 0.35) || b.shouldTrigger) ? 1 : 0;
            if (aRisk !== bRisk) return bRisk - aRisk;
            if (rankOf(a) !== rankOf(b)) return rankOf(b) - rankOf(a);
            return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
          }
          const get = (s) => ({
            pressure: s.pressureRatio != null ? Number(s.pressureRatio) : -1,
            snr: s.snr != null ? Number(s.snr) : -1,
            saved: Number(s.totalSavedTokens) || 0,
            gate: s.gatePassRate != null ? Number(s.gatePassRate) : -1,
            recall: s.recallCiteRate != null ? Number(s.recallCiteRate) : -1,
          }[sortKey] ?? -1);
          return (get(a) - get(b)) * dir;
        });
      }, [data, sortKey, sortDir]);

      if (loading && !data) return h("div", { className: "clv2-muted", style: { padding: 24 } }, t("cockpit.loading"));
      if (err && !data) return h("div", { className: "clv2-toast err" }, t("cockpit.loadFailed", { err }));
      if (!data) return null;

      const es = data.engineStatus || {};
      const ls = data.liveSummary || {};
      const ck = data.checkpoints || {};
      const gt = data.gate || {};
      const gs = gt.summary || {};
      const gl = gt.latency || { p50: 0, p95: 0, max: 0, budget: 50, timeouts: 0 };
      const cf = gt.criteriaFail || {};
      const rc = data.recall || {};
      const rf = rc.funnel || {};
      const mem = data.memories || {};
      const obs = data.selfObs || {};
      const tl = data.timeline || { unit: "", buckets: [] };
      const tlUnitLbl = localizeBucketUnit(tl.granularity, tl.unit);
      const buckets = tl.buckets || [];
      const base = data.evalBaseline || null;

      const totalSaved = Number(ck.totalSavedTokens) || 0;

      const triggers = data.triggerDist || [];
      const totTrigCnt = Math.max(1, triggers.reduce((a, x) => a + (x.count || 0), 0));
      const totTrigSav = Math.max(1, triggers.reduce((a, x) => a + (x.savedTokens || 0), 0));
      const dModes = data.distillModes || [];
      const totDModes = Math.max(1, dModes.reduce((a, m) => a + (m.count || 0), 0));
      const skipReasons = data.skipReasons || [];
      const totSkip = Math.max(1, skipReasons.reduce((a, r) => a + (r.count || 0), 0));

      const criteriaMeta = getCriteriaMeta();
      const maxCritFail = Math.max(1, ...criteriaMeta.map(([k]) => Number(cf[k]) || 0));
      const latPct = (ms) => Math.min(100, ((Number(ms) || 0) / 70) * 100);

      const funnelStages = [
        { key: "checks",     label: t("cockpit.diag3cStage1"), hint: t("cockpit.diag3cStage1Hint"), val: rf.checks || 0, color: "var(--cl-ink3)" },
        { key: "candidates", label: t("cockpit.diag3cStage2"), hint: t("cockpit.diag3cStage2Hint"), val: rf.candidates || 0, color: "var(--cl-acc)" },
        { key: "injected",   label: t("cockpit.diag3cStage3"), hint: t("cockpit.diag3cStage3Hint"), val: rf.injected || 0, color: "var(--cl-cyan)" },
        { key: "cited",      label: t("cockpit.diag3cStage4"), hint: t("cockpit.diag3cStage4Hint"), val: rf.cited || 0, color: "var(--cl-ok)" },
      ];
      const maxFunnel = Math.max(1, funnelStages[0].val);
      const recSkips = rc.skipReasons || [];
      const totRecSkip = Math.max(1, recSkips.reduce((a, r) => a + (r.count || 0), 0));

      const memSlots = mem.slots || [];
      const maxSlot = Math.max(1, ...memSlots.map((m) => (m.locked || 0) + (m.llm || 0) + (m.other || 0)));
      const scopeItems = [
        { key: "session", label: scopeLabel("session"), val: (mem.scopes && mem.scopes.session) || 0, color: "var(--cl-acc)" },
        { key: "project", label: scopeLabel("project"), val: (mem.scopes && mem.scopes.project) || 0, color: "var(--cl-cyan)" },
        { key: "global",  label: scopeLabel("global"),  val: (mem.scopes && mem.scopes.global) || 0,  color: "var(--cl-warn)" },
      ];
      const curOps = mem.curationOps || {};
      const radarLiveN = sortedSessions.filter((s) => s.live || s.stateKind === "live").length;
      const radarSnapN = sortedSessions.filter((s) => !s.live && s.stateKind === "snapshot").length;
      const radarColdN = sortedSessions.filter((s) => !s.live && s.stateKind !== "snapshot").length;
      const radarPlottedN = sortedSessions.filter((s) => s.pressureRatio != null && s.snr != null).length;
      const maxSessSaved = Math.max(1, ...sortedSessions.map((s) => Number(s.totalSavedTokens) || 0));
      const focusedSess = scopeSid ? sortedSessions.find((s) => s.sessionId === scopeSid) : null;
      const inspectSid = (drawer && drawer.kind === "session" && drawer.session) ? drawer.session.sessionId : "";

      const scopedPool = scopeSid ? sortedSessions.filter((s) => s.sessionId === scopeSid) : sortedSessions;

      const openInspector = (s, opts = {}) => {
        if (!s) return;
        setTip(null);
        setDrawer({
          kind: "session",
          session: s,
          title: s.title || shortSid(s.sessionId),
          backSpec: opts.backSpec || null,
          focusSlot: opts.focusSlot || "",
          eventHint: opts.eventHint || null,
          singleAutoHint: opts.singleAutoHint || "",
        });
      };
      // 汇总指标下钻统一先展示 Step 1 关联会话清单（即使仅命中 1 个会话也不强行跳过清单）
      const openMetricList = (spec) => {
        setTip(null);
        setDrawer({ kind: "metricList", ...spec });
      };
      const openCluster = (members) => {
        if (!members || !members.length) return;
        const sorted = [...members].sort((a, b) => (Number(b.pressureRatio) || 0) - (Number(a.pressureRatio) || 0));
        openMetricList({
          title: t("cockpit.drillClusterTitle", { n: sorted.length }),
          shortTitle: t("cockpit.drillClusterShort"),
          sub: t("cockpit.drillClusterSub"),
          forceList: true,
          sessions: sorted.map((m) => ({
            session: m,
            primaryVal: fmtPct(m.pressureRatio, 1),
            primaryCol: "var(--cl-ok)",
            primarySub: `SNR ${fmtPct(m.snr, 0)}`,
            matchHint: t("cockpit.drillClusterHint", { tok: fmtTok(m.totalSavedTokens), pages: m.appliedPages || 0 }),
          })),
        });
      };

      // 汇总维度 → 真实 SQLite 关联会话清单下钻（全部走侧边抽屉 Step 1 → Step 2）
      const drillKpi = (kind) => {
        if (kind === "saved") {
          const list = scopedPool
            .filter((s) => (Number(s.totalSavedTokens) || 0) > 0 || (s.appliedPages || 0) > 0 || (s.prunePasses || 0) > 0)
            .sort((a, b) => (Number(b.totalSavedTokens) || 0) - (Number(a.totalSavedTokens) || 0));
          openMetricList({
            title: t("cockpit.drillSavedTitle"),
            shortTitle: t("cockpit.drillSavedShort"),
            summaryNode: [
              h("span", { key: "l" }, t("cockpit.drillSavedSum"), h("b", { style: { color: "var(--cl-acc)" } }, fmtTok(totalSaved)),
                (ck.distillOverheadEst || 0) > 0 ? t("cockpit.drillSavedSumNet", { net: fmtTok(ck.netAfterDistillTokens) }) : ""),
              h("span", { key: "r", className: "ck-mono" }, t("cockpit.drillSavedOps", { pages: ck.appliedPages || 0, prunes: ck.prunePasses || 0 })),
            ],
            timelineNav: { filter: "checkpoint", onlyCurrent: !!scopeSid, fromCockpit: true },
            sessions: list.map((s) => ({
              session: s,
              primaryVal: fmtTok(s.totalSavedTokens),
              primaryCol: "var(--cl-acc)",
              primarySub: t("cockpit.drillSavedOps", { pages: s.appliedPages || 0, prunes: s.prunePasses || 0 }),
              matchHint: t("cockpit.drillSavedHint", {
                pageTok: fmtTok(s.savedPageTokens),
                pruneTok: fmtTok(s.savedPruneTokens),
                rb: s.rolledBack ? t("cockpit.drillSavedHintRb", { n: s.rolledBack }) : "",
              }),
            })),
            eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
              t("cockpit.drillSavedEvent", {
                pageTok: fmtTok(s.savedPageTokens),
                pruneTok: fmtTok(s.savedPruneTokens),
                rb: s.rolledBack ? t("cockpit.drillSavedEventRb", { n: s.rolledBack }) : "",
              })),
          });
        } else if (kind === "live") {
          const list = scopedPool
            .filter((s) => s.pressureRatio != null)
            .sort((a, b) => (Number(b.pressureRatio) || 0) - (Number(a.pressureRatio) || 0));
          openMetricList({
            title: t("cockpit.drillLiveTitle"),
            shortTitle: t("cockpit.drillLiveShort"),
            summaryNode: [
              h("span", { key: "l" }, t("cockpit.drillLiveSum"), h("b", { style: { color: (ls.maxPressureRatio || 0) >= 0.50 ? "var(--cl-crit)" : (ls.maxPressureRatio || 0) >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)" } }, fmtPct(ls.maxPressureRatio || 0, 0))),
              h("span", { key: "r", className: "ck-mono" }, t("cockpit.drillLiveMeta", { warn: ls.warnCount || 0, live: ls.liveCount || 0, snap: ls.snapCount || 0 })),
            ],
            sessions: list.map((s) => {
              const r = Number(s.pressureRatio) || 0;
              const col = r >= 0.50 ? "var(--cl-crit)" : r >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)";
              return {
                session: s,
                primaryVal: fmtPct(r, 1),
                primaryCol: col,
                primarySub: `SNR ${fmtPct(s.snr, 0)}`,
                matchHint: `${fmtTok(s.pressureTokens)} / ${fmtTok(s.contextWindow)} tok${s.shouldTrigger ? t("cockpit.drillLiveSuggest") : ""}`,
              };
            }),
          });
        } else if (kind === "gate") {
          const list = scopedPool
            .filter((s) => (s.gateChecks || 0) > 0)
            .sort((a, b) => ((b.gateSuboptimal || 0) + (b.gateTimeouts || 0) * 5) - ((a.gateSuboptimal || 0) + (a.gateTimeouts || 0) * 5));
          openMetricList({
            title: t("cockpit.drillGateTitle"),
            shortTitle: t("cockpit.drillGateShort"),
            summaryNode: [
              h("span", { key: "l" }, t("cockpit.drillGateSum"), h("b", { style: { color: (gs.passRate != null && gs.passRate < 0.92) || (gs.timeouts || 0) > 0 ? "var(--cl-crit)" : "var(--cl-ok)" } }, fmtPct(gs.passRate, 1))),
              h("span", { key: "r", className: "ck-mono" }, t("cockpit.drillGateMeta", { sub: fmtNum(gs.suboptimal), to: gs.timeouts || 0 })),
            ],
            timelineNav: { filter: "gate", onlyCurrent: !!scopeSid, fromCockpit: true },
            sessions: list.map((s) => ({
              session: s,
              primaryVal: fmtPct(s.gatePassRate, 1),
              primaryCol: (s.gatePassRate != null && s.gatePassRate < 0.94) || (s.gateTimeouts || 0) > 0 ? "var(--cl-crit)" : "var(--cl-ok)",
              primarySub: t("cockpit.drillGateSub", { sub: s.gateSuboptimal || 0, to: s.gateTimeouts ? t("cockpit.drillGateSubTo", { n: s.gateTimeouts }) : "" }),
              matchHint: t("cockpit.drillGateHint", { chk: fmtNum(s.gateChecks), ms: s.gateAvgMs ? Number(s.gateAvgMs).toFixed(1) + "ms" : "—" }),
            })),
            eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
              t("cockpit.drillGateEvent", { chk: fmtNum(s.gateChecks), sub: s.gateSuboptimal || 0, to: s.gateTimeouts || 0 })),
          });
        } else if (kind === "recall") {
          const list = scopedPool
            .filter((s) => (s.recallChecks || 0) > 0)
            .sort((a, b) => ((b.recallInjected || 0) - (b.recallCited || 0)) - ((a.recallInjected || 0) - (a.recallCited || 0)) || (b.recallInjected || 0) - (a.recallInjected || 0));
          openMetricList({
            title: t("cockpit.drillRecallTitle"),
            shortTitle: t("cockpit.drillRecallShort"),
            summaryNode: [
              h("span", { key: "l" }, t("cockpit.drillRecallSum"), h("b", { style: { color: rf.citationRate != null && rf.citationRate < 0.65 ? "var(--cl-warn)" : "var(--cl-cyan)" } }, fmtPct(rf.citationRate, 1))),
              h("span", { key: "r", className: "ck-mono" }, t("cockpit.drillRecallMeta", { inj: rf.injected || 0, chk: rf.checks || 0, cited: rf.cited || 0 })),
            ],
            timelineNav: { filter: "recall", onlyCurrent: !!scopeSid, fromCockpit: true },
            sessions: list.map((s) => ({
              session: s,
              primaryVal: fmtPct(s.recallCiteRate, 0),
              primaryCol: s.recallCiteRate != null && s.recallCiteRate < 0.65 ? "var(--cl-warn)" : "var(--cl-cyan)",
              primarySub: t("cockpit.drillRecallSub", { cited: s.recallCited || 0, inj: s.recallInjected || 0 }),
              matchHint: t("cockpit.drillRecallHint", { chk: s.recallChecks || 0, avg: s.recallAvgTok ? t("cockpit.drillRecallHintAvg", { tok: s.recallAvgTok }) : "" }),
            })),
            eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
              t("cockpit.drillRecallEvent", { chk: s.recallChecks || 0, inj: s.recallInjected || 0, cited: s.recallCited || 0 })),
          });
        } else if (kind === "memory") {
          const list = scopedPool
            .filter((s) => (s.activeMemories || 0) > 0)
            .sort((a, b) => ((b.lockedMemories || 0) * 3 + (b.activeMemories || 0)) - ((a.lockedMemories || 0) * 3 + (a.activeMemories || 0)));
          openMetricList({
            title: t("cockpit.drillMemTitle"),
            shortTitle: t("cockpit.drillMemShort"),
            summaryNode: [
              h("span", { key: "l" }, t("cockpit.drillMemSum"), h("b", null, fmtNum(mem.active)), " · ", h("b", { style: { color: "var(--cl-warn)" } }, `🔒${mem.locked || 0}`),
                (mem.autoProtected || 0) > 0 ? ` · 🛡️${mem.autoProtected}` : ""),
              h("span", { key: "r" }, t("cockpit.drillMemPick")),
            ],
            sessions: list.map((s) => ({
              session: s,
              primaryVal: t("cockpit.drawerMemCount", { n: s.activeMemories || 0 }),
              primaryCol: "var(--cl-ink)",
              primarySub: `🔒${s.lockedMemories || 0}${(s.autoProtectedMemories || 0) ? ` · 🛡️${s.autoProtectedMemories}` : ""}`,
              matchHint: t("cockpit.drillMemHint", { pct: fmtPct(s.activeMemories ? (s.lockedMemories || 0) / s.activeMemories : 0, 0), pages: s.appliedPages || 0 }),
            })),
          });
        }
      };

      const drillBucket = (b, lbl) => {
        const sids = Array.isArray(b.sids) ? b.sids : [];
        const sidSet = new Set(sids);
        const hitList = sidSet.size > 0
          ? scopedPool.filter((s) => sidSet.has(s.sessionId))
          : ((b.ops || 0) > 0 || (b.rollbacks || 0) > 0
              ? scopedPool.filter((s) => (s.totalSavedTokens || 0) > 0).slice(0, 6)
              : []);
        openMetricList({
          title: t("cockpit.drillBucketTitle", { lbl }),
          shortTitle: t("cockpit.drillBucketShort", { lbl }),
          sub: t("cockpit.drillBucketSub", { unit: tlUnitLbl, tok: fmtTok((b.pageTok || 0) + (b.pruneTok || 0)), ops: b.ops || 0 }),
          summaryNode: (b.ops || 0) === 0 && (b.rollbacks || 0) === 0
            ? [h("span", { key: "l" }, t("cockpit.drillBucketEmptySum")), h("b", { key: "r" }, t("common.unitTimes", { n: 0 }))]
            : [
                h("span", { key: "l" },
                  t("cockpit.drillBucketPage"), h("b", { style: { color: "var(--cl-acc)" } }, fmtTok(b.pageTok)),
                  t("cockpit.drillBucketPrune"), h("b", { style: { color: "var(--cl-cyan)" } }, fmtTok(b.pruneTok)),
                  b.rollbacks ? [" · ", h("b", { key: "rb", style: { color: "var(--cl-crit)" } }, t("cockpit.drillBucketRb", { n: b.rollbacks }))] : null),
                h("span", { key: "r" }, t("cockpit.drillBucketPick")),
              ],
          emptyText: t("cockpit.drillBucketEmpty", { lbl }),
          forceList: true,
          timelineNav: {
            filter: "checkpoint", onlyCurrent: !!scopeSid, fromCockpit: true,
            timeRange: b && b.startMs ? { startMs: b.startMs, endMs: b.endMs, label: lbl } : null,
          },
          sessions: hitList.map((s) => ({
            session: s,
            primaryVal: fmtTok(s.totalSavedTokens),
            primaryCol: "var(--cl-acc)",
            primarySub: t("cockpit.drillSavedOps", { pages: s.appliedPages || 0, prunes: s.prunePasses || 0 }),
            matchHint: t("cockpit.drillBucketHint", { pct: s.pressureRatio != null ? fmtPct(s.pressureRatio, 0) : t("common.notSampled") }),
          })),
          eventHint: () => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
            t("cockpit.drillBucketEvent", { lbl, unit: tlUnitLbl, pageTok: fmtTok(b.pageTok), pruneTok: fmtTok(b.pruneTok), rb: b.rollbacks || 0 })),
        });
      };

      const drillTrigger = (tr) => {
        const lbl = triggerLabel(tr.key);
        const col = TRIGGER_COLOR[tr.key] || "var(--cl-acc)";
        const list = scopedPool
          .filter((s) => s.byTrigger && s.byTrigger[tr.key] && s.byTrigger[tr.key].count > 0)
          .sort((a, b) => (b.byTrigger[tr.key].savedTokens || 0) - (a.byTrigger[tr.key].savedTokens || 0));
        openMetricList({
          title: t("cockpit.drillTriggerTitle", { lbl }),
          shortTitle: lbl,
          summaryNode: [
            h("span", { key: "l" }, t("cockpit.drillTriggerSum"), h("b", { style: { color: col } }, fmtTok(tr.savedTokens))),
            h("span", { key: "r", className: "ck-mono" }, t("cockpit.drillTriggerCnt", { n: tr.count })),
          ],
          timelineNav: { filter: "checkpoint", onlyCurrent: !!scopeSid, fromCockpit: true },
          sessions: list.map((s) => {
            const st = s.byTrigger[tr.key];
            return {
              session: s,
              primaryVal: fmtTok(st.savedTokens),
              primaryCol: col,
              primarySub: t("cockpit.drillTriggerCnt", { n: st.count }),
              matchHint: t("cockpit.drillTriggerHint", { pages: s.appliedPages || 0, prunes: s.prunePasses || 0, snr: fmtPct(s.snr, 0) }),
            };
          }),
          eventHint: (s) => {
            const st = (s.byTrigger && s.byTrigger[tr.key]) || { count: 0, savedTokens: 0 };
            return h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
              t("cockpit.drillTriggerEvent", { lbl, cnt: st.count, tok: fmtTok(st.savedTokens) }));
          },
        });
      };

      const drillCriterion = (k, lbl, fails, critical) => {
        const list = fails === 0 ? [] : scopedPool
          .filter((s) => s.criteriaFail && s.criteriaFail[k] > 0)
          .sort((a, b) => (b.criteriaFail[k] || 0) - (a.criteriaFail[k] || 0));
        openMetricList({
          title: t("cockpit.drillCritTitle", { lbl }),
          shortTitle: lbl,
          sub: t("cockpit.drillCritSub", { n: fails }),
          summaryNode: fails === 0
            ? [h("span", { key: "l", style: { color: "var(--cl-ok)" } }, t("cockpit.drillCritPass")), h("b", { key: "r", style: { color: "var(--cl-ok)" } }, t("common.unitTimes", { n: 0 }))]
            : [h("span", { key: "l" }, critical ? h("b", { style: { color: "var(--cl-crit)" } }, t("cockpit.drillCritRed")) : t("cockpit.drillCritSoft"), t("cockpit.drillCritMode", { mode: es.gateMode || "act" })),
               h("b", { key: "r", style: { color: critical ? "var(--cl-crit)" : "var(--cl-warn)" } }, t("common.unitTimes", { n: fails }))],
          emptyText: t("cockpit.drillCritEmpty"),
          focusSlot: k === "constitution" ? "constraint" : k === "mustKeep" ? "open_issue" : "",
          forceList: fails === 0,
          timelineNav: { filter: "gate", onlyCurrent: !!scopeSid, fromCockpit: true },
          sessions: list.map((s) => ({
            session: s,
            primaryVal: t("common.unitTimes", { n: s.criteriaFail[k] }),
            primaryCol: critical ? "var(--cl-crit)" : "var(--cl-warn)",
            primarySub: t("cockpit.drillCritSubWarn", { n: s.gateSuboptimal || 0 }),
            matchHint: t("cockpit.drillCritHint", { pct: fmtPct(s.gatePassRate, 1), ms: s.gateAvgMs ? Number(s.gateAvgMs).toFixed(1) + "ms" : "—" }),
          })),
          eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
            t("cockpit.drillCritEvent", { lbl, n: (s.criteriaFail && s.criteriaFail[k]) || 0, mode: es.gateMode || "act" })),
        });
      };

      const drillFunnel = (st) => {
        const list = scopedPool
          .filter((s) => (s.recallChecks || 0) > 0)
          .sort((a, b) => {
            if (st.key === "cited") return (b.recallCited || 0) - (a.recallCited || 0);
            if (st.key === "injected") return (b.recallInjected || 0) - (a.recallInjected || 0);
            if (st.key === "candidates") return (b.recallCandidates || 0) - (a.recallCandidates || 0);
            return (b.recallChecks || 0) - (a.recallChecks || 0);
          });
        openMetricList({
          title: t("cockpit.drillFunnelTitle", { lbl: st.label }),
          shortTitle: st.label,
          summaryNode: [
            h("span", { key: "l" }, t("cockpit.drillFunnelSum"), h("b", null, fmtNum(st.val))),
            h("span", { key: "r", className: "ck-mono" }, t("cockpit.drillFunnelGlobal", { pct: fmtPct(rf.citationRate, 1) })),
          ],
          timelineNav: { filter: "recall", onlyCurrent: !!scopeSid, fromCockpit: true },
          sessions: list.map((s) => ({
            session: s,
            primaryVal: t("common.unitTimes", { n: st.key === "cited" ? (s.recallCited || 0) : st.key === "injected" ? (s.recallInjected || 0) : st.key === "candidates" ? (s.recallCandidates || 0) : (s.recallChecks || 0) }),
            primaryCol: s.recallCiteRate != null && s.recallCiteRate < 0.65 ? "var(--cl-warn)" : "var(--cl-cyan)",
            primarySub: t("cockpit.drillFunnelSub", { pct: fmtPct(s.recallCiteRate, 0) }),
            matchHint: t("cockpit.drillFunnelHint", { chk: s.recallChecks || 0, inj: s.recallInjected || 0, cited: s.recallCited || 0 }),
          })),
          eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
            t("cockpit.drillFunnelEvent", { lbl: st.label, chk: s.recallChecks || 0, inj: s.recallInjected || 0, cited: s.recallCited || 0 })),
        });
      };

      const drillSlot = (m) => {
        const lbl = slotLabel(m.key);
        const col = SLOT_COLOR[m.key] || "var(--cl-acc)";
        const tot = (m.locked || 0) + (m.llm || 0) + (m.other || 0);
        const list = scopedPool
          .filter((s) => s.slotCounts && s.slotCounts[m.key] && s.slotCounts[m.key].total > 0)
          .sort((a, b) => ((b.slotCounts[m.key].locked || 0) * 2 + (b.slotCounts[m.key].total || 0)) - ((a.slotCounts[m.key].locked || 0) * 2 + (a.slotCounts[m.key].total || 0)));
        openMetricList({
          title: t("cockpit.drillSlotTitle", { lbl }),
          shortTitle: t("cockpit.drillSlotShort", { lbl }),
          sub: t("cockpit.drillSlotSub", { tot, locked: m.locked || 0 }),
          summaryNode: [
            h("span", { key: "l" }, h("i", { className: "ck-dot", style: { background: col, marginRight: 4 } }), t("cockpit.drillSlotTotal", { lbl }), h("b", null, tot), t("cockpit.drillSlotUnit")),
            h("span", { key: "r", className: "ck-mono" }, h("b", { style: { color: "var(--cl-warn)" } }, `🔒${m.locked || 0}`), ` · LLM ${m.llm || 0}`),
          ],
          focusSlot: m.key,
          emptyText: t("cockpit.drillSlotEmpty"),
          sessions: list.map((s) => {
            const sc = s.slotCounts[m.key];
            return {
              session: s,
              primaryVal: t("cockpit.drawerMemCount", { n: sc.total }),
              primaryCol: col,
              primarySub: `🔒${sc.locked || 0}${sc.autoProtected ? ` · 🛡️${sc.autoProtected}` : ""}`,
              matchHint: t("cockpit.drillSlotHint", { active: s.activeMemories || 0, locked: s.lockedMemories || 0 }),
            };
          }),
        });
      };

      const toggleSort = (k) => {
        if (sortKey === k) setSortDir((d) => (d === "desc" ? "asc" : "desc"));
        else { setSortKey(k); setSortDir("desc"); }
        setSessPage(1);
      };

      // 全局会话表快筛 + 搜索 + 轮询安全保页（后台 10s 刷新不重置当前页）
      const isSessWarn = (s) => {
        const ratio = s.pressureRatio != null ? Number(s.pressureRatio) : null;
        return (ratio != null && ratio >= (es.pressureCeiling || 0.42))
          || (s.snr != null && Number(s.snr) < (es.snrThreshold || 0.35))
          || !!s.shouldTrigger;
      };
      const sessCounts = {
        all: sortedSessions.length,
        live: sortedSessions.filter((s) => !!(s.live || s.stateKind === "live")).length,
        warn: sortedSessions.filter(isSessWarn).length,
        snapshot: sortedSessions.filter((s) => !(s.live || s.stateKind === "live") && s.stateKind === "snapshot").length,
        unsampled: sortedSessions.filter((s) => !(s.live || s.stateKind === "live") && s.stateKind !== "snapshot").length,
      };
      const sessQNorm = sessQuery.trim().toLowerCase();
      const filteredSessions = sortedSessions.filter((s) => {
        const isLive = !!(s.live || s.stateKind === "live");
        const isSnap = !isLive && s.stateKind === "snapshot";
        if (sessFilter === "live" && !isLive) return false;
        if (sessFilter === "warn" && !isSessWarn(s)) return false;
        if (sessFilter === "snapshot" && !isSnap) return false;
        if (sessFilter === "unsampled" && (isLive || isSnap)) return false;
        if (!sessQNorm) return true;
        return String(s.title || "").toLowerCase().includes(sessQNorm)
          || String(s.sessionId || "").toLowerCase().includes(sessQNorm)
          || String(s.model || "").toLowerCase().includes(sessQNorm);
      });
      const sessTotalPages = Math.max(1, Math.ceil(filteredSessions.length / Math.max(1, sessPageSize)));
      const safeSessPage = Math.max(1, Math.min(sessPage, sessTotalPages));
      const pagedSessions = filteredSessions.slice((safeSessPage - 1) * sessPageSize, safeSessPage * sessPageSize);

      return h("div", { className: "ck-inner" },
        // 第 0 层：控制带（单会话聚焦收敛为轻量内联胶囊）
        h("div", { className: "ck-ctrl" },
          h("div", { className: "ck-seg" },
            ["24h", "7d", "30d", "all"].map((r) =>
              h("button", { key: r, className: range === r ? "on" : "", onClick: () => setRange(r) }, r === "all" ? t("common.all") : r))),
          data.retentionNote ? h("span", { className: "clv2-pill warn" }, "ℹ " + localizeApiText(data.retentionNote)) : null,
          scopeSid ? h("span", { className: "ck-scope-chip", title: t("cockpit.scopeChipTip") },
            h("span", null, t("cockpit.scopeChipLabel"), h("b", null, focusedSess ? shortTitle(focusedSess, 14) : shortSid(scopeSid))),
            h("button", { onClick: () => onSelectSid(""), title: t("cockpit.scopeClearTip") }, "×")) : null,
          h("span", { className: "ck-sep" }),
          h("div", { className: "ck-status" },
            h("span", { className: "clv2-pill ck-pill-click " + (es.pluginGate === "on" ? "ok" : "crit"), onClick: () => onNavigate("settings") },
              h("span", { className: "clv2-dot", style: { background: es.pluginGate === "on" ? "var(--cl-ok)" : "var(--cl-crit)" } }),
              t("cockpit.gateMaster", { state: String(es.pluginGate || "off").toUpperCase() })),
            h("span", { className: "clv2-pill ck-pill-click " + (es.triggerEnabled ? "acc" : ""), onClick: () => onNavigate("settings") },
              es.triggerEnabled ? (es.triggerMode === "snr" ? t("cockpit.pagingSnr") : t("cockpit.pagingTurns")) : t("cockpit.pagingOff")),
            h("span", { className: "clv2-pill ck-pill-click", style: es.prunerEnabled ? { color: "var(--cl-cyan)", borderColor: "color-mix(in srgb, var(--cl-cyan) 40%, transparent)" } : undefined, onClick: () => onNavigate("settings") },
              t("cockpit.prunerPill", { state: es.prunerEnabled ? "ON" : "OFF" })),
            h("span", { className: "clv2-pill ck-pill-click " + (es.recallEnabled ? "ok" : ""), onClick: () => onNavigate("settings") },
              t("cockpit.recallPill", { state: es.recallEnabled ? "ON" : "OFF" })),
            h("span", { className: "clv2-pill ck-pill-click " + (gl.timeouts > 0 ? "crit" : es.gateMode === "off" ? "" : "ok"), onClick: () => onNavigate("settings") },
              t("cockpit.gateModePill", { mode: String(es.gateMode || "act").toUpperCase() }))),
          h("div", { className: "ck-ctrl-r" },
            h("span", { className: "clv2-muted ck-mono" }, t("cockpit.aggLatency", { ms: Number(data.apiLatencyMs || 0).toFixed(1) })),
            h("button", { className: "clv2-btn sm", onClick: exportSnapshot, title: t("cockpit.exportTip") }, t("cockpit.exportBtn")),
            h("button", { className: "clv2-btn sm", onClick: () => load(true) }, t("common.refresh")))),

        // 第 1 层：去重融合「顶部核心脉搏带」（Tier-1 21px 大号高对比数字 + 引擎自观测合二为一，省 ~110px 首屏）
        h("div", { className: "ck-pulse-strip" },
          h("div", { className: "ck-pulse-kpis" },
            // KPI 1：净释放 Token
            h("div", {
              className: "ck-pulse-cell",
              onClick: () => drillKpi("saved"),
              title: t("cockpit.kpiSavedTipBase")
                + ((ck.distillOverheadEst || 0) > 0
                  ? t("cockpit.kpiSavedTipOverhead", {
                      kind: (ck.realUsagePages || 0) > 0 ? t("cockpit.kpiSavedKindReal") : t("cockpit.kpiSavedKindEst"),
                      overhead: fmtTok(ck.distillOverheadEst),
                      net: fmtTok(ck.netAfterDistillTokens),
                      breakEven: ck.avgBreakEvenSteps != null ? t("cockpit.kpiSavedBreakEven", { steps: ck.avgBreakEvenSteps }) : "",
                      kv: fmtTok(ck.kvCachePenaltyEst || 0),
                      net3: fmtTok(ck.netSaved3Steps || 0),
                    })
                  : ""),
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, t("cockpit.kpiSavedTitle")),
                h("span", { className: "ck-pulse-tag acc ck-mono" }, ck.avgCompressRatio != null ? t("cockpit.kpiSavedRatio", { pct: fmtPct(ck.avgCompressRatio, 0) }) : t("cockpit.kpiSavedIdle"))),
              h("div", { className: "ck-pulse-main" },
                h("span", { className: "ck-pulse-v ck-mono", style: { color: totalSaved > 0 ? "var(--cl-acc)" : "var(--cl-ink3)" } }, fmtTok(totalSaved)),
                h("span", { className: "ck-pulse-sub ck-mono", style: { color: (ck.rolledBack || 0) > 2 ? "var(--cl-crit)" : "var(--cl-ok)" } },
                  t("cockpit.kpiSavedSub", {
                    pages: ck.appliedPages || 0,
                    delta: (ck.deltaPages || 0) ? `(${ck.deltaPages}Δ)` : "",
                    prunes: ck.prunePasses || 0,
                    rb: ck.rolledBack ? t("cockpit.kpiSavedSubRb", { n: ck.rolledBack }) : "",
                  })))),

            // KPI 2：主会话压力峰值
            h("div", {
              className: "ck-pulse-cell" + ((ls.maxPressureRatio || 0) >= 0.50 ? " alert" : (ls.warnCount || 0) > 0 ? " warn-bd" : ""),
              onClick: () => drillKpi("live"),
              title: t("cockpit.kpiPressureTip"),
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, t("cockpit.kpiPressureTitle")),
                h("span", { className: "ck-pulse-tag " + ((ls.maxPressureRatio || 0) >= 0.50 ? "crit" : (ls.warnCount || 0) > 0 ? "warn" : "ok") },
                  (ls.warnCount || 0) > 0 ? t("cockpit.kpiPressureWarn", { n: ls.warnCount }) : t("cockpit.kpiPressureOk"))),
              h("div", { className: "ck-pulse-main" },
                h("span", {
                  className: "ck-pulse-v ck-mono",
                  style: { color: (ls.maxPressureRatio || 0) >= 0.50 ? "var(--cl-crit)" : (ls.maxPressureRatio || 0) >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)" },
                }, fmtPct(ls.maxPressureRatio || 0, 0)),
                h("span", { className: "ck-pulse-sub ck-mono" }, t("cockpit.kpiPressureSub", { live: ls.liveCount || 0, snap: ls.snapCount || 0, total: ls.totalSessions || 0 })))),

            // KPI 3：守门通过率
            h("div", {
              className: "ck-pulse-cell" + (((gs.passRate != null && gs.passRate < 0.92) || (gs.timeouts || 0) > 0) ? " alert" : ""),
              onClick: () => drillKpi("gate"),
              title: t("cockpit.kpiGateTip"),
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, t("cockpit.kpiGateTitle")),
                h("span", { className: "ck-pulse-tag ck-mono " + ((gs.timeouts || 0) > 0 ? "crit" : "ok") }, t("cockpit.kpiGateAvg", { ms: Number(gs.avgMs || 0).toFixed(1) }))),
              h("div", { className: "ck-pulse-main" },
                h("span", {
                  className: "ck-pulse-v ck-mono",
                  style: { color: ((gs.passRate != null && gs.passRate < 0.92) || (gs.timeouts || 0) > 0) ? "var(--cl-crit)" : gs.passRate != null ? "var(--cl-ok)" : "var(--cl-ink3)" },
                }, fmtPct(gs.passRate, 1)),
                h("span", { className: "ck-pulse-sub ck-mono" }, t("cockpit.kpiGateSub", { sub: fmtNum(gs.suboptimal), to: gs.timeouts || 0 })))),

            // KPI 4：Push 召回引用
            h("div", {
              className: "ck-pulse-cell" + (rf.citationRate != null && rf.citationRate < 0.65 ? " warn-bd" : ""),
              onClick: () => drillKpi("recall"),
              title: t("cockpit.kpiRecallTip"),
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, t("cockpit.kpiRecallTitle")),
                h("span", { className: "ck-pulse-tag ck-mono" }, t("cockpit.kpiRecallAvg", { tok: rf.avgInjectedTokens || 0 }))),
              h("div", { className: "ck-pulse-main" },
                h("span", {
                  className: "ck-pulse-v ck-mono",
                  style: { color: rf.citationRate == null ? "var(--cl-ink3)" : rf.citationRate < 0.65 ? "var(--cl-warn)" : "var(--cl-cyan)" },
                }, fmtPct(rf.citationRate, 1)),
                h("span", { className: "ck-pulse-sub ck-mono" }, t("cockpit.kpiRecallSub", { inj: rf.injected || 0, chk: rf.checks || 0, cited: rf.cited || 0 })))),

            // KPI 5：结构化记忆资产
            h("div", {
              className: "ck-pulse-cell",
              onClick: () => drillKpi("memory"),
              title: t("cockpit.kpiMemTip", { locked: mem.locked || 0, auto: mem.autoProtected || 0 }),
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, t("cockpit.kpiMemTitle")),
                h("span", { className: "ck-pulse-tag " + ((mem.protectedTotal || 0) > 0 ? "acc" : "warn") + " ck-mono" },
                  "🛡️ " + fmtPct(mem.protectedRatio != null ? mem.protectedRatio : (mem.lockRatio || 0), 0))),
              h("div", { className: "ck-pulse-main" },
                h("span", { className: "ck-pulse-v ck-mono", style: { color: "var(--cl-ink)" } },
                  fmtNum(mem.active), h("small", null, `🔒${mem.locked || 0}`)),
                h("span", { className: "ck-pulse-sub ck-mono" }, t("cockpit.kpiMemSub", { shared: mem.shared || 0, cur: mem.curationTotal || 0 }))))),

          // 右侧引擎自观测紧凑组（同层置顶于双主图上方，不另起一行）
          h("div", { className: "ck-pulse-obs" },
            h("div", { className: "ck-pulse-obs-col", title: t("cockpit.obsDistillTip", { prune: obs.pruneAvgMs || 0, recall: obs.recallAvgMs || 0, gate: obs.gateAvgMs || 0 }) },
              h("span", { className: "ck-pulse-obs-k" }, t("cockpit.obsDistill")),
              h("span", { className: "ck-pulse-obs-v ck-mono", style: { color: (obs.llmP95 || 0) > 8000 ? "var(--cl-crit)" : "var(--cl-ink)" } },
                obs.llmP50 ? `${(obs.llmP50 / 1000).toFixed(1)}s/${(obs.llmP95 / 1000).toFixed(1)}s` : "—")),
            h("div", {
              className: "ck-pulse-obs-col",
              title: t("cockpit.obsSqliteTip", { gr: fmtNum(obs.gateRows), gc: fmtNum(obs.gateCap), rr: fmtNum(obs.recallRows), rc: fmtNum(obs.recallCap), cr: fmtNum(obs.curationRows), cc: fmtNum(obs.curationCap) }),
            },
              h("span", { className: "ck-pulse-obs-k" }, t("cockpit.obsSqlite")),
              h("span", {
                className: "ck-pulse-obs-v ck-mono",
                style: { color: ((obs.gateRows || 0) / Math.max(1, obs.gateCap || 5000)) > 0.9 ? "var(--cl-warn)" : "var(--cl-ink2)" },
              },
                `${(obs.dbBytes || 0) >= 1048576 ? ((obs.dbBytes / 1048576).toFixed(1) + "M") : (Math.round((obs.dbBytes || 0) / 1024) + "K")} · ${Math.round(((obs.gateRows || 0) / Math.max(1, obs.gateCap || 5000)) * 100)}%`)),
            base && (base.liveDrift || base.liveQa) ? h("div", {
              className: "ck-pulse-obs-col",
              title: base.liveDrift
                ? t("cockpit.obsBaselineDriftTip", { model: base.liveDrift.model || "live", pass: base.liveDrift.deltaPass, dr: base.liveDrift.deltaDriftPct, net: base.liveDrift.netSaveInclDistillPct })
                : t("cockpit.obsBaselineQaTip", { mode: base.liveQa.mode, cl: base.liveQa.clPass, off: base.liveQa.officialPass || "-", save: base.liveQa.promptSavePct }),
            },
              h("span", { className: "ck-pulse-obs-k" }, t("cockpit.obsBaseline")),
              h("span", { className: "ck-pulse-obs-v ck-mono", style: { color: "var(--cl-ok)" } },
                base.liveDrift ? t("cockpit.obsBaselineNetSave", { pct: base.liveDrift.netSaveInclDistillPct }) : t("cockpit.obsBaselineSave", { pct: base.liveQa.promptSavePct }))) : null,
            h("button", { className: "clv2-btn sm", disabled: pruning, onClick: pruneDb, title: t("cockpit.obsPruneTip") }, pruning ? t("cockpit.obsPruning") : t("cockpit.obsPruneBtn")))),

        // 第 2 层：实时风险象限 + 真实时间桶趋势（双主图动态像素宽铺满）
        h("div", { className: "ck-row-main" },
          h("div", { className: "ck-card" },
            h("div", { className: "ck-card-hd" },
              h("div", { className: "ck-card-l" },
                h("div", { className: "ck-card-t" },
                  t("cockpit.radarTitle"),
                  h("span", { className: "clv2-pill ck-mono", style: { fontWeight: 500 } },
                    t("cockpit.radarPlotted", { plotted: radarPlottedN, live: radarLiveN, snap: radarSnapN, cold: radarColdN ? t("cockpit.radarPlottedCold", { cold: radarColdN }) : "" }))),
                h("div", { className: "ck-card-d" }, t("cockpit.radarDesc"))),
              h("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
                h("div", { className: "ck-seg", title: t("cockpit.radarScaleTip") },
                  h("button", { className: radarScaleMode === "auto" ? "on" : "", onClick: () => setRadarScaleMode("auto") }, t("cockpit.radarScaleAuto")),
                  h("button", { className: radarScaleMode === "full" ? "on" : "", onClick: () => setRadarScaleMode("full") }, t("cockpit.radarScaleFull"))),
                h("div", { className: "ck-seg", title: t("cockpit.radarLabelTip") },
                  h("button", { className: radarLabelMode === "smart" ? "on" : "", onClick: () => setRadarLabelMode("smart") }, t("cockpit.radarLabelSmart")),
                  h("button", { className: radarLabelMode === "all" ? "on" : "", onClick: () => setRadarLabelMode("all") }, t("cockpit.radarLabelAll"))))),
            h("div", { className: "ck-svg-wrap", ref: radarRef },
              h(RadarChartSvg, {
                sessions: sortedSessions, widthPx: radarW, scopeSid, inspectSid,
                snrThreshold: es.snrThreshold, pressureCeiling: es.pressureCeiling,
                scaleMode: radarScaleMode, labelMode: radarLabelMode,
                onHover: (e, s) => {
                  const nb = s.noiseBreakdown || {};
                  const isLive = s.live || s.stateKind === "live";
                  setTip({
                    x: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 295, e.clientX + 14)),
                    y: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 180, e.clientY + 14)),
                    title: s.title || shortSid(s.sessionId),
                    badge: isLive ? t("cockpit.drawerLiveBadge") : t("cockpit.drawerSnapBadge", { ago: fmtAgo(s.sampledAt) }),
                    rows: [
                      [t("cockpit.radarTipPressure"), `${fmtTok(s.pressureTokens)} / ${fmtTok(s.contextWindow)} (${fmtPct(s.pressureRatio, 1)})`],
                      [t("cockpit.radarTipSnr"), s.snr != null ? `${fmtPct(s.snr, 1)} (${snrReasonLabel(s.snrReason)})` : "—"],
                      [t("cockpit.radarTipNoise"), s.noiseBreakdown ? t("cockpit.radarTipNoiseVal", { tool: fmtTok(nb.tool), host: fmtTok(nb.host), dup: fmtTok(nb.dup) }) : "—"],
                      [t("cockpit.radarTipSaved"), fmtTok(s.totalSavedTokens)],
                    ],
                    hint: t("cockpit.radarTipHint"),
                  });
                },
                onHoverCluster: (e, members) => {
                  setTip({
                    x: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 295, e.clientX + 14)),
                    y: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 180, e.clientY + 14)),
                    title: t("cockpit.radarClusterTitle"),
                    badge: t("cockpit.radarClusterLabel", { n: members.length }),
                    rows: members.slice(0, 6).map((m) => [shortTitle(m, 12), `${fmtPct(m.pressureRatio, 0)} · SNR ${fmtPct(m.snr, 0)}`]),
                    hint: t("cockpit.radarClusterHint"),
                  });
                },
                onMove: moveTip,
                onLeave: () => setTip(null),
                onPick: openInspector,
                onPickCluster: openCluster,
              }))),

          h("div", { className: "ck-card ck-tl-card", ref: tlCardRef },
            h("div", { className: "ck-card-hd" },
              h("div", { className: "ck-card-l" },
                h("div", { className: "ck-card-t" }, t("cockpit.tlTitle")),
                h("div", { className: "ck-card-d" }, t("cockpit.tlDesc"))),
              h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
                h("div", { className: "ck-leg" },
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-acc)" } }), t("cockpit.tlLegPage")),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-cyan)" } }), t("cockpit.tlLegPrune")),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-warn)", height: 3 } }), t("cockpit.tlLegOps")),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-crit)" } }), t("cockpit.tlLegRb"))),
                Array.isArray(tl.options) && tl.options.length > 1
                  ? h("div", { className: "ck-seg", title: t("cockpit.tlGranTip") },
                      tl.options.map((opt) => h("button", {
                        key: opt.id,
                        className: (tl.granularity || activeGran) === opt.id ? "on" : "",
                        onClick: () => setActiveGran(opt.id),
                      }, localizeGranLabel(opt.id, opt.label))))
                  : null)),
            h("div", { className: "ck-svg-wrap", ref: tlRef },
              h(TimelineChartSvg, {
                timeline: tl, range, widthPx: tlW, cardRef: tlCardRef, barRef: tlBarRef, thumbRef: tlThumbRef,
                onHover: (e, b, lbl) => {
                  setTip({
                    x: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 295, e.clientX + 14)),
                    y: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 180, e.clientY + 14)),
                    title: t("cockpit.tlTipTitle", { lbl }),
                    badge: t("common.unitTimes", { n: b.ops || 0 }),
                    rows: [
                      [t("cockpit.tlTipPage"), fmtTok(b.pageTok)],
                      [t("cockpit.tlTipPrune"), fmtTok(b.pruneTok)],
                      [t("cockpit.tlTipGate"), b.gateRate == null ? t("cockpit.tlTipNoAct") : fmtPct(b.gateRate, 1)],
                      [t("cockpit.tlTipRb"), String(b.rollbacks || 0)],
                    ],
                    hint: t("cockpit.tlTipHint"),
                  });
                },
                onMove: moveTip,
                onLeave: () => setTip(null),
                onClickBucket: drillBucket,
              })),
            h("div", { className: "ck-tl-bar", ref: tlBarRef, title: t("cockpit.tlBarTip") },
              h("div", { className: "ck-tl-thumb", ref: tlThumbRef })))),

        // 第 3 层：纯粹归因诊断矩阵（默认 4 卡同一层铺开，屏幕变窄 <1160px 分化为 2×2 双栏）
        h("div", { className: "ck-row-diag" },
          // 3A：换页触发来源 & 压缩归因
          h("div", { className: "ck-card ck-diag-card" },
            h("div", { className: "ck-card-hd" },
              h("div", { className: "ck-card-t" },
                t("cockpit.diag3aTitle"),
                h("span", { className: "ck-diag-info", title: t("cockpit.diag3aInfo") }, "i")),
              h("div", { className: "ck-seg" },
                h("button", { className: trigMetric === "saved" ? "on" : "", onClick: () => setTrigMetric("saved") }, t("cockpit.diag3aBtnTok")),
                h("button", { className: trigMetric === "count" ? "on" : "", onClick: () => setTrigMetric("count") }, t("cockpit.diag3aBtnCnt")))),
            h("div", { className: "ck-split" },
              triggers.length === 0
                ? h("div", { className: "ck-hbar-list", style: { justifyContent: "center", alignItems: "center", color: "var(--cl-ink3)", fontSize: 11, padding: "8px 4px", textAlign: "center" } },
                    t("cockpit.diag3aEmpty"))
                : h("div", { className: "ck-hbar-list" },
                    [...triggers].sort((a, b) => trigMetric === "count" ? (b.count - a.count) : (b.savedTokens - a.savedTokens)).map((tr) => {
                      const pct = trigMetric === "count" ? (tr.count / totTrigCnt) : (tr.savedTokens / totTrigSav);
                      const col = TRIGGER_COLOR[tr.key] || "var(--cl-acc)";
                      const lbl = triggerLabel(tr.key);
                      const cntCompact = t("common.unitTimesCompact", { n: tr.count });
                      return h("div", {
                        key: tr.key, className: "ck-hbar-row",
                        title: t("cockpit.diag3aRowTip", { label: lbl, tok: fmtTok(tr.savedTokens), cnt: tr.count }),
                        onClick: () => drillTrigger(tr),
                      },
                        h("span", { className: "ck-hbar-lbl" }, h("i", { className: "ck-sw", style: { background: col } }), lbl),
                        h("div", { className: "ck-hbar-trk" }, h("div", { className: "ck-hbar-fill", style: { width: (pct * 100).toFixed(1) + "%", background: col } })),
                        h("span", { className: "ck-hbar-val ck-mono" },
                          trigMetric === "count"
                            ? [h("b", { key: "v" }, cntCompact), ` · ${fmtTok(tr.savedTokens)}`]
                            : [h("b", { key: "v" }, fmtTok(tr.savedTokens)), ` · ${cntCompact}`]));
                    })),
              h("div", { className: "ck-mini" },
                    h("div", null,
                      h("div", { className: "ck-mini-t" }, h("span", null, t("cockpit.diag3aModes")), h("span", { className: "ck-mono" }, t("common.unitTimes", { n: dModes.reduce((a, b) => a + b.count, 0) }))),
                      h("div", { className: "ck-segbar", style: { margin: "4px 0" } },
                        dModes.map((m) => {
                          const meta = distillModeMeta(m.key);
                          return h("span", { key: m.key, title: `${meta.label}: ${m.count}`, style: { width: ((m.count / totDModes) * 100).toFixed(1) + "%", background: meta.color } });
                        })),
                      h("div", { className: "ck-stack-leg" },
                        dModes.map((m) => {
                          const meta = distillModeMeta(m.key);
                          return h("span", { key: m.key }, h("i", { className: "ck-sw", style: { background: meta.color, marginRight: 3 } }), meta.label + " ", h("b", { className: "ck-mono" }, m.count));
                        }))),
                    h("div", null,
                      h("div", { className: "ck-mini-t" }, h("span", null, t("cockpit.diag3aSkips")), h("span", { className: "ck-mono" }, t("common.unitTimes", { n: ck.skipped || 0 }))),
                      h("div", { className: "ck-reason-list" },
                        skipReasons.length === 0
                          ? h("span", { className: "clv2-muted", style: { fontSize: 10.5 } }, t("cockpit.diag3aNoSkip"))
                          : skipReasons.slice(0, 4).map((r) => {
                              const pct = r.count / totSkip;
                              const rLbl = skipReasonLabel(r.key);
                              return h("div", { key: r.key, className: "ck-reason-row" },
                                h("span", { className: "ck-reason-lbl", title: rLbl }, rLbl),
                                h("div", { className: "ck-reason-trk" }, h("i", { style: { width: (pct * 100).toFixed(0) + "%" } })),
                                h("span", { className: "ck-reason-num ck-mono" }, h("b", null, r.count), ` (${fmtPct(pct, 0)})`));
                            }))),
                    h("div", { className: "ck-mini-ft" },
                      (() => {
                        const sb = data.snrBeforeStats;
                        const sbCnt = (sb && sb.count) || 0;
                        return h("div", { className: "ck-kv" },
                          h("span", null, t("cockpit.diag3aSnrCheck")),
                          sbCnt > 0
                            ? h("span", { className: "ck-mono" }, t("cockpit.diag3aSnrAvg"), h("b", null, fmtPct(sb.avg, 0)), t("cockpit.diag3aHighSnr"),
                                h("b", { style: { color: (sb.highSnrFolds || 0) > 2 ? "var(--cl-warn)" : "var(--cl-ok)" } }, sb.highSnrFolds || 0))
                            : h("b", { className: "ck-mono" }, t("cockpit.diag3aAppliedRb", { applied: (ck.appliedPages || 0) + (ck.prunePasses || 0), rb: ck.rolledBack || 0 })));
                      })())))),

          // 3B：守门 6 判据归因 & 50ms 红线
          (() => {
            const redCrit = criteriaMeta.filter(([k]) => k === "constitution" || k === "mustKeep");
            const softCrit = criteriaMeta.filter(([k]) => k !== "constitution" && k !== "mustKeep");
            const redFails = redCrit.reduce((acc, [k]) => acc + (Number(cf[k]) || 0), 0);
            const maxSoft = Math.max(1, ...softCrit.map(([k]) => Number(cf[k]) || 0));
            return h("div", { className: "ck-card ck-diag-card" },
              h("div", { className: "ck-card-hd" },
                h("div", { className: "ck-card-t" },
                  t("cockpit.diag3bTitle"),
                  h("span", { className: "ck-diag-info", title: t("cockpit.diag3bInfo") }, "i")),
                h("span", { className: "clv2-pill ck-mono " + (redFails > 0 || gl.timeouts > 0 ? "crit" : "ok"), style: { padding: "1px 6px", fontSize: 10 } },
                  redFails > 0 ? t("cockpit.diag3bBadgeRed", { n: redFails }) : gl.timeouts > 0 ? t("cockpit.diag3bBadgeTo", { n: gl.timeouts }) : t("cockpit.diag3bBadgeOk"))),
              h("div", { className: "ck-split" },
                h("div", { className: "ck-crit-groups" },
                  h("div", { className: "ck-crit-tag red" }, t("cockpit.diag3bRedSec")),
                  redCrit.map(([k, lbl]) => {
                    const fails = Number(cf[k]) || 0;
                    const hit = fails > 0;
                    const w = hit ? Math.max(12, (fails / maxCritFail) * 100) : 0;
                    return h("div", {
                      key: k, className: "ck-crit-row" + (hit ? " red-hit" : ""),
                      title: t("cockpit.diag3bRowTip", { label: lbl }),
                      onClick: () => drillCriterion(k, lbl, fails, true),
                    },
                      h("span", { className: "ck-hbar-lbl", style: hit ? { color: "var(--cl-crit)", fontWeight: 600 } : undefined }, lbl),
                      h("div", { className: "ck-hbar-trk" }, h("div", { className: "ck-hbar-fill", style: { width: w.toFixed(0) + "%", background: "var(--cl-crit)" } })),
                      h("span", { className: "ck-crit-num ck-mono", style: { color: hit ? "var(--cl-crit)" : "var(--cl-ok)" } }, hit ? t("common.unitTimes", { n: fails }) : "✓ 0"));
                  }),
                  h("div", { className: "ck-crit-tag" }, t("cockpit.diag3bSoftSec")),
                  softCrit.map(([k, lbl]) => {
                    const fails = Number(cf[k]) || 0;
                    const w = fails ? Math.max(6, (fails / maxSoft) * 100) : 0;
                    return h("div", {
                      key: k, className: "ck-crit-row",
                      title: t("cockpit.diag3bRowTip", { label: lbl }),
                      onClick: () => drillCriterion(k, lbl, fails, false),
                    },
                      h("span", { className: "ck-hbar-lbl" }, lbl),
                      h("div", { className: "ck-hbar-trk" }, h("div", { className: "ck-hbar-fill", style: { width: w.toFixed(0) + "%", background: "var(--cl-warn)" } })),
                      h("span", { className: "ck-crit-num ck-mono", style: { color: fails > 0 ? "var(--cl-warn)" : "var(--cl-ok)" } }, fails > 0 ? t("common.unitTimes", { n: fails }) : "✓ 0"));
                  })),
                h("div", { className: "ck-mini" },
                  h("div", null,
                    h("div", { className: "ck-mini-t" }, h("span", null, t("cockpit.diag3bLatTitle")), h("span", { className: "ck-mono", style: { color: "var(--cl-crit)" } }, t("cockpit.diag3bLatCap"))),
                    h("div", { className: "ck-lat-hero" },
                      h("span", { className: "ck-lat-hi" }, h("span", { className: "ck-lat-hk" }, "P50"), h("b", { className: "ck-lat-hv ck-mono", style: { color: "var(--cl-ok)" } }, `${gl.p50}ms`)),
                      h("span", { className: "ck-lat-hi" }, h("span", { className: "ck-lat-hk" }, "P95"), h("b", { className: "ck-lat-hv ck-mono", style: { color: gl.p95 > 40 ? "var(--cl-warn)" : "var(--cl-ink)" } }, `${gl.p95}ms`)),
                      h("span", { className: "ck-lat-hi" }, h("span", { className: "ck-lat-hk" }, "Max"), h("b", { className: "ck-lat-hv ck-mono", style: { color: gl.max > 50 ? "var(--cl-crit)" : "var(--cl-ink2)" } }, `${gl.max}ms`))),
                    h("div", { className: "ck-lat-gauge", title: t("cockpit.diag3bLatTip", { p50: gl.p50, p95: gl.p95, max: gl.max }) },
                      h("div", { className: "ck-lat-zones" },
                        h("span", { className: "ck-lat-z-ok", style: { width: latPct(25) + "%" } }),
                        h("span", { className: "ck-lat-z-warn", style: { width: (latPct(40) - latPct(25)) + "%" } }),
                        h("span", { className: "ck-lat-z-crit", style: { width: (latPct(50) - latPct(40)) + "%" } }),
                        h("span", { className: "ck-lat-z-over" })),
                      h("div", { className: "ck-lat-fill", style: { width: latPct(gl.p95) + "%", background: gl.p95 > 40 ? "var(--cl-warn)" : "var(--cl-acc)" } }),
                      h("div", { className: "ck-lat-p50", style: { left: latPct(gl.p50) + "%", background: "var(--cl-ok)" } }),
                      h("div", { className: "ck-lat-p95", style: { left: latPct(gl.p95) + "%", background: "var(--cl-warn)" } }),
                      h("div", { className: "ck-lat-max", style: { left: latPct(gl.max) + "%", background: gl.max > 50 ? "var(--cl-crit)" : "var(--cl-ink2)" } }),
                      h("div", { className: "ck-lat-cap", style: { left: latPct(50) + "%" } }))),
                  h("div", { className: "ck-mini-ft" },
                    h("div", { className: "ck-kv" }, h("span", null, t("cockpit.diag3bFailOpen")), h("b", { className: "ck-mono", style: { color: gl.timeouts > 0 ? "var(--cl-crit)" : "var(--cl-ok)" } }, t("common.unitTimes", { n: gl.timeouts }))),
                    h("div", { className: "ck-kv" }, h("span", null, t("cockpit.diag3bGateMode")), h("b", { className: "ck-mono" }, es.gateMode || "act")),
                    base && base.csrPct != null ? h("div", { className: "ck-kv" }, h("span", null, t("cockpit.diag3bCsr")), h("b", { className: "ck-mono", style: { color: "var(--cl-ok)" } }, base.csrPct + "%")) : null))));
          })(),

          // 3C：Push 召回转化漏斗 & 未注入归因
          (() => {
            const injRate = funnelStages[0].val ? (funnelStages[2].val / funnelStages[0].val) : 0;
            const totalRecSkip = recSkips.reduce((a, b) => a + b.count, 0);
            let minStepRate = 2, botIdx = -1;
            for (let i = 1; i < funnelStages.length; i++) {
              const r = funnelStages[i - 1].val ? funnelStages[i].val / funnelStages[i - 1].val : 1;
              if (r < minStepRate) { minStepRate = r; botIdx = i; }
            }
            return h("div", { className: "ck-card ck-diag-card" },
              h("div", { className: "ck-card-hd" },
                h("div", { className: "ck-card-t" },
                  t("cockpit.diag3cTitle"),
                  h("span", { className: "ck-diag-info", title: t("cockpit.diag3cInfo") }, "i")),
                h("span", { className: "clv2-pill ck-mono " + (rf.citationRate != null && rf.citationRate < 0.65 ? "warn" : "ok"), style: { padding: "1px 6px", fontSize: 10 } },
                  t("cockpit.diag3cBadge", { pct: fmtPct(injRate, 0), skip: totalRecSkip }))),
              h("div", { className: "ck-split" },
                h("div", { className: "ck-funnel-h" },
                  funnelStages.map((st, i) => {
                    const pct = Math.max(6, Math.min(100, (st.val / maxFunnel) * 100));
                    const prevRate = i === 0 ? 1 : (funnelStages[i - 1].val ? st.val / funnelStages[i - 1].val : 0);
                    const isBot = i === botIdx && funnelStages[i - 1].val > 0 && prevRate < 0.72;
                    return h("div", {
                      key: st.key, className: "ck-fnh-row",
                      title: t("cockpit.diag3cRowTip", { label: st.label, hint: st.hint }),
                      onClick: () => drillFunnel(st),
                    },
                      h("span", { className: "ck-fnh-lbl" }, st.label),
                      h("div", { className: "ck-fnh-wrap" },
                        h("div", {
                          className: "ck-fnh-fill ck-mono",
                          style: { width: pct.toFixed(1) + "%", background: `color-mix(in srgb, ${st.color} 30%, transparent)`, borderLeft: `2.5px solid ${st.color}` },
                        }, pct >= 28 && maxFunnel > 0 ? fmtPct(st.val / maxFunnel, 0) : "")),
                      h("div", { className: "ck-fnh-r ck-mono" },
                        h("span", { className: "ck-fnh-val" }, fmtNum(st.val)),
                        h("span", { className: "ck-fnh-rate" + (isBot ? " bot" : "") }, i === 0 ? t("cockpit.diag3cBaseline") : `↓${fmtPct(prevRate, 0)}${isBot ? "!" : ""}`)));
                  })),
                h("div", { className: "ck-mini" },
                  h("div", null,
                    h("div", { className: "ck-mini-t" }, h("span", null, t("cockpit.diag3cSkips")), h("span", { className: "ck-mono" }, t("common.unitTimes", { n: totalRecSkip }))),
                    h("div", { className: "ck-reason-list" },
                      recSkips.length === 0
                        ? h("span", { className: "clv2-muted", style: { fontSize: 10.5 } }, t("cockpit.diag3cNoSkip"))
                        : recSkips.slice(0, 4).map((r) => {
                            const pct = r.count / totRecSkip;
                            const rLbl = recallSkipLabel(r.key);
                            return h("div", { key: r.key, className: "ck-reason-row" },
                              h("span", { className: "ck-reason-lbl", title: rLbl }, rLbl),
                              h("div", { className: "ck-reason-trk" }, h("i", { style: { width: (pct * 100).toFixed(0) + "%" } })),
                              h("span", { className: "ck-reason-num ck-mono" }, h("b", null, r.count), ` (${fmtPct(pct, 0)})`));
                          }))),
                  h("div", { className: "ck-mini-ft" },
                    h("div", { className: "ck-kv" }, h("span", null, t("cockpit.diag3cAvgInj")), h("b", { className: "ck-mono" }, `${rf.avgInjectedTokens || 0} / ${es.recallMaxTokens || 500} tok`)),
                    base && base.recallAt4Pct != null
                      ? h("div", { className: "ck-kv" }, h("span", null, t("cockpit.diag3cOffline")), h("b", { className: "ck-mono", style: { color: "var(--cl-ok)" } }, `${base.recallAt4Pct}% / ${base.fprPct ?? 0}%`))
                      : h("div", { className: "ck-kv" }, h("span", null, t("cockpit.diag3cAvgMs")), h("b", { className: "ck-mono" }, `${Number(rf.avgMs || 0).toFixed(1)}ms`))))));
          })(),

          // 3D：记忆 6 槽位构成 & 人机协作度
          (() => {
            const scopeTot = Math.max(1, scopeItems.reduce((a, b) => a + (b.val || 0), 0));
            return h("div", { className: "ck-card ck-diag-card" },
              h("div", { className: "ck-card-hd" },
                h("div", { className: "ck-card-t" },
                  t("cockpit.diag3dTitle"),
                  h("span", { className: "ck-diag-info", title: t("cockpit.diag3dInfo") }, "i")),
                h("div", { className: "ck-leg", style: { gap: 5, fontSize: 9.5 } },
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-warn)" } }), "🔒"),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-acc)" } }), "LLM"),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-ink3)" } }), t("cockpit.diag3dOther")))),
              h("div", { className: "ck-split" },
                memSlots.length === 0
                  ? h("div", { className: "ck-mini clv2-muted", style: { justifyContent: "center", textAlign: "center" } }, t("cockpit.diag3dEmpty"))
                  : h("div", { className: "ck-hbar-list" },
                      memSlots.map((m) => {
                        const tot = (m.locked || 0) + (m.llm || 0) + (m.other || 0);
                        const lbl = slotLabel(m.key);
                        return h("div", {
                          key: m.key, className: "ck-hbar-row",
                          title: t("cockpit.diag3dRowTip", { label: lbl, tot, locked: m.locked || 0, llm: m.llm || 0, other: m.other || 0 }),
                          onClick: () => drillSlot(m),
                        },
                          h("span", { className: "ck-hbar-lbl" }, h("i", { className: "ck-dot", style: { background: SLOT_COLOR[m.key] || "var(--cl-acc)" } }), lbl),
                          h("div", { className: "ck-hbar-trk" },
                            m.locked ? h("div", { style: { width: ((m.locked / maxSlot) * 100).toFixed(1) + "%", background: "var(--cl-warn)" } }) : null,
                            m.llm ? h("div", { style: { width: ((m.llm / maxSlot) * 100).toFixed(1) + "%", background: "var(--cl-acc)" } }) : null,
                            m.other ? h("div", { style: { width: ((m.other / maxSlot) * 100).toFixed(1) + "%", background: "var(--cl-ink3)" } }) : null),
                          h("span", { className: "ck-hbar-val ck-mono" }, h("b", null, tot), " · ", h("span", { style: { color: "var(--cl-warn)", fontWeight: 600 } }, "🔒" + (m.locked || 0))));
                      })),
                h("div", { className: "ck-mini" },
                  h("div", null,
                    h("div", { className: "ck-mini-t" }, h("span", null, t("cockpit.diag3dScopes")), h("span", { className: "ck-mono" }, t("cockpit.diag3dShared", { pct: fmtPct((mem.shared || 0) / Math.max(1, mem.active || 0), 0) }))),
                    h("div", { className: "ck-segbar", style: { margin: "4px 0" } },
                      scopeItems.map((it) => it.val > 0
                        ? h("span", { key: it.key, title: `${it.label}: ${it.val} (${fmtPct(it.val / scopeTot, 1)})`, style: { width: ((it.val / scopeTot) * 100).toFixed(1) + "%", background: it.color } })
                        : null)),
                    h("div", { className: "ck-reason-list" },
                      scopeItems.map((it) => {
                        const pct = (it.val || 0) / scopeTot;
                        return h("div", { key: it.key, className: "ck-reason-row" },
                          h("span", { className: "ck-reason-lbl" }, h("i", { className: "ck-dot", style: { width: 6, height: 6, background: it.color } }), it.label),
                          h("div", { className: "ck-reason-trk" }, h("i", { style: { width: (pct * 100).toFixed(0) + "%", background: it.color } })),
                          h("span", { className: "ck-reason-num ck-mono" }, h("b", null, it.val), ` (${fmtPct(pct, 0)})`));
                      }))),
                  h("div", { className: "ck-mini-ft" },
                    h("div", { className: "ck-cur-pills" },
                      h("div", { className: "ck-cur-pill" }, h("span", null, t("cockpit.diag3dCurCreate")), h("b", { className: "ck-mono" }, curOps.create || 0)),
                      h("div", { className: "ck-cur-pill" }, h("span", null, t("cockpit.diag3dCurEdit")), h("b", { className: "ck-mono" }, curOps.edit || 0)),
                      h("div", { className: "ck-cur-pill" }, h("span", null, t("cockpit.diag3dCurLock")), h("b", { className: "ck-mono", style: { color: "var(--cl-warn)" } }, curOps.lock || 0)),
                      h("div", { className: "ck-cur-pill" }, h("span", null, t("cockpit.diag3dCurResolve")), h("b", { className: "ck-mono" }, curOps.resolve || 0)),
                      h("div", { className: "ck-cur-pill" }, h("span", null, t("cockpit.diag3dCurUndo")), h("b", { className: "ck-mono" }, curOps.undo || 0)))))));
          })()),

        // 第 4 层：全局主会话对比矩阵（与 DSH 左侧主会话同源；快筛 + 搜索 + 轮询保页分页）
        h("div", { className: "ck-card", ref: sessCardRef },
          h("div", { className: "ck-card-hd" },
            h("div", { className: "ck-card-l" },
              h("div", { className: "ck-card-t" },
                t("cockpit.sessTitle", { total: data.sessionsTotal || sortedSessions.length, matched: filteredSessions.length !== sortedSessions.length ? t("cockpit.sessMatched", { n: filteredSessions.length }) : "" })),
              h("div", { className: "ck-card-d" }, t("cockpit.sessDesc"))),
            h("div", { className: "ck-seg" },
              [["default", t("cockpit.sortRisk")], ["pressure", t("cockpit.sortPressure")], ["saved", t("cockpit.sortSaved")], ["gate", t("cockpit.sortGate")]].map(([k, l]) =>
                h("button", { key: k, className: sortKey === k ? "on" : "", onClick: () => { setSortKey(k); setSortDir("desc"); setSessPage(1); } }, l)))),
          sortedSessions.length > 0 ? h("div", { className: "ck-tbl-bar" },
            h("div", { className: "ck-seg" },
              [
                ["all", t("cockpit.filterAll", { n: sessCounts.all })],
                ["live", t("cockpit.filterLive", { n: sessCounts.live })],
                ["warn", t("cockpit.filterWarn", { n: sessCounts.warn })],
                ["snapshot", t("cockpit.filterSnap", { n: sessCounts.snapshot })],
                ["unsampled", t("cockpit.filterCold", { n: sessCounts.unsampled })],
              ].map(([k, l]) =>
                h("button", {
                  key: k,
                  className: sessFilter === k ? "on" : "",
                  onClick: () => { setSessFilter(k); setSessPage(1); },
                }, l))),
            h("input", {
              className: "ck-tbl-search",
              placeholder: t("cockpit.sessSearch"),
              value: sessQuery,
              onChange: (e) => { setSessQuery(e.target.value); setSessPage(1); },
            })) : null,
          filteredSessions.length === 0
            ? h("div", { className: "clv2-muted", style: { padding: 20, textAlign: "center" } },
                sortedSessions.length === 0 ? t("cockpit.sessEmptyAll") : t("cockpit.sessEmptyFilter"))
            : [
                h("div", { key: "tbl", className: "ck-tbl-wrap" },
                  h("table", { className: "ck-tbl" },
                    h("thead", null,
                      h("tr", null,
                        h("th", null, t("cockpit.thSession")),
                        h("th", { className: "num", onClick: () => toggleSort("pressure") }, t("cockpit.thPressure")),
                        h("th", { className: "num", onClick: () => toggleSort("snr") }, "SNR ⇅"),
                        h("th", { className: "num ck-opt-xs", onClick: () => toggleSort("saved") }, t("cockpit.thSaved")),
                        h("th", { className: "num ck-opt-md" }, t("cockpit.thPages")),
                        h("th", { className: "num ck-opt-sm", onClick: () => toggleSort("gate") }, t("cockpit.thGate")),
                        h("th", { className: "num ck-opt-sm", onClick: () => toggleSort("recall") }, t("cockpit.thRecall")),
                        h("th", { className: "num ck-opt-md" }, t("cockpit.thMem")),
                        h("th", { style: { textAlign: "right" } }, t("cockpit.thGo")))),
                    h("tbody", null,
                      pagedSessions.map((s) => {
                      const ratio = s.pressureRatio != null ? Number(s.pressureRatio) : null;
                      const pCol = ratio == null ? "var(--cl-ink3)" : ratio >= 0.50 ? "var(--cl-crit)" : ratio >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)";
                      const sCol = s.snr == null ? "var(--cl-ink3)" : s.snr < (es.snrThreshold || 0.35) ? "var(--cl-warn)" : "var(--cl-ok)";
                      const isLive = !!(s.live || s.stateKind === "live");
                      const isSnap = !isLive && s.stateKind === "snapshot";
                      const sel = inspectSid === s.sessionId || scopeSid === s.sessionId;
                      const dotStyle = isLive
                        ? { background: pCol }
                        : isSnap
                          ? { background: "transparent", border: `1.8px dashed ${pCol}` }
                          : { background: "transparent", border: "1.5px solid var(--cl-ink3)", opacity: 0.55 };
                      const stateTxt = isLive ? t("cockpit.stateLive", { ago: fmtAgo(s.lastActivityAt) })
                        : isSnap ? t("cockpit.stateSnap", { ago: fmtAgo(s.sampledAt || s.lastActivityAt) })
                        : t("cockpit.stateCold");
                      return h("tr", {
                        key: s.sessionId, className: sel ? "sel" : "",
                        onClick: () => openInspector(s),
                      },
                        h("td", null,
                          h("div", { style: { display: "flex", alignItems: "center", gap: 6 } },
                            h("span", { className: "clv2-dot", style: dotStyle, title: stateTxt }),
                            h("div", { style: { minWidth: 0 } },
                              h("div", { className: "ck-stitle" }, s.title || shortSid(s.sessionId)),
                              h("div", { className: "ck-smeta ck-mono" }, `${shortSid(s.sessionId)}${s.model ? " · " + s.model : ""}${s.turns != null ? " · " + t("common.unitTurnsCompact", { n: s.turns }) : ""} · ${stateTxt}`)))),
                        h("td", { className: "num" },
                          ratio == null
                            ? h("span", { className: "clv2-muted ck-mono" }, "—")
                            : h("div", { className: "ck-prog", style: isSnap ? { opacity: 0.84 } : undefined },
                                h("div", { className: "ck-pbar" }, h("i", { style: { width: Math.min(100, ratio * 100).toFixed(0) + "%", background: pCol } })),
                                h("span", { className: "ck-mono", style: { color: pCol, fontWeight: 600 } }, fmtPct(ratio, 0)))),
                        h("td", { className: "num ck-mono", style: { color: sCol, fontWeight: 600, opacity: isSnap ? 0.84 : 1 } },
                          s.snr == null ? "—" : (fmtPct(s.snr, 0) + (s.shouldTrigger ? " ⚡" : ""))),
                        h("td", { className: "num ck-opt-xs" },
                          h("div", { className: "ck-prog" },
                            h("div", { className: "ck-pbar" }, h("i", { style: { width: Math.min(100, ((s.totalSavedTokens || 0) / maxSessSaved) * 100).toFixed(0) + "%", background: "var(--cl-acc)" } })),
                            h("span", { className: "ck-mono" }, fmtTok(s.totalSavedTokens)))),
                        h("td", { className: "num ck-mono ck-opt-md" },
                          s.appliedPages || 0, " / ", h("span", { style: { color: "var(--cl-cyan)" } }, s.prunePasses || 0),
                          s.rolledBack ? h("span", { style: { color: "var(--cl-crit)" } }, " ↩" + s.rolledBack) : null),
                        h("td", { className: "num ck-mono ck-opt-sm", style: { color: s.gatePassRate != null && s.gatePassRate < 0.94 ? "var(--cl-crit)" : "var(--cl-ok)" } },
                          fmtPct(s.gatePassRate, 1), s.gateTimeouts ? (" ⏱" + s.gateTimeouts) : ""),
                        h("td", { className: "num ck-mono ck-opt-sm", style: { color: s.recallCiteRate != null && s.recallCiteRate < 0.65 ? "var(--cl-warn)" : "var(--cl-ink)" } },
                          s.recallInjected ? `${s.recallCited}/${s.recallInjected} (${fmtPct(s.recallCiteRate, 0)})` : "—"),
                        h("td", { className: "num ck-mono ck-opt-md" },
                          s.activeMemories || 0, " ",
                          h("span", { style: { color: "var(--cl-warn)" }, title: t("cockpit.memProtTip", { locked: s.lockedMemories || 0, auto: s.autoProtectedMemories || 0 }) },
                            `(${(s.lockedMemories || 0) + (s.autoProtectedMemories || 0)})`)),
                        h("td", { style: { textAlign: "right", whiteSpace: "nowrap" }, onClick: (e) => e.stopPropagation() },
                          openSessionLedger ? h("button", { className: "clv2-btn sm pri", style: { marginRight: 4 }, onClick: () => openSessionLedger(s.sessionId, "workspace"), title: t("cockpit.btnLedgerTip") }, t("cockpit.btnLedger")) : null,
                          openSessionSidebar ? h("button", { className: "clv2-btn sm ck-opt-sm", style: { marginRight: 4 }, onClick: () => openSessionSidebar(s.sessionId), title: t("cockpit.btnSidebarTip") }, t("cockpit.btnSidebar")) : null,
                          openSession ? h("button", { className: "clv2-btn sm", onClick: () => openSession(s.sessionId), title: t("cockpit.btnChatTip") }, t("cockpit.btnChat")) : null));
                      })))),
                h(PaginationBar, {
                  key: "pg",
                  page: safeSessPage,
                  total: filteredSessions.length,
                  pageSize: sessPageSize,
                  pageSizeOptions: [10, 20, 50],
                  unitLabel: t("common.unitSessions"),
                  onPageChange: (p) => { setSessPage(p); scrollAnchor(sessCardRef); },
                  onPageSizeChange: setSessPageSize,
                }),
              ]),

        // 悬浮 Tooltip
        tip ? h("div", { className: "ck-tip", style: { left: tip.x, top: tip.y } },
          h("div", { className: "ck-tip-t" }, h("span", null, tip.title), tip.badge ? h("span", { className: "clv2-pill" }, tip.badge) : null),
          (tip.rows || []).map(([k, v], i) => h("div", { key: i, className: "ck-tip-r" }, h("span", null, k), h("b", null, v))),
          tip.hint ? h("div", { className: "clv2-muted", style: { marginTop: 4 } }, tip.hint) : null) : null,

        // 右侧两级钻取抽屉（独立子组件隔离内部状态，零重绘驾驶舱 SVG 图表）
        h(CockpitDrawer, {
          drawer,
          sortedSessions,
          es,
          scopeSid,
          onClose: () => setDrawer(null),
          onPickSession: (s, backSpec) => openInspector(s, {
            backSpec,
            focusSlot: (backSpec && backSpec.focusSlot) || "",
            eventHint: (backSpec && backSpec.eventHint) || null,
          }),
          onBackToList: (spec) => setDrawer({ kind: "metricList", ...spec }),
          onNavigate,
          onSelectSid,
          onNotify,
          openSession,
          openSessionLedger,
          openSessionSidebar,
        }));
    }

