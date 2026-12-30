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

