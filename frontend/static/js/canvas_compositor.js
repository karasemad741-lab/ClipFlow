/* ClipFlow — Shared 1:1 Video + Subtitle + Title Canvas Compositor
   Used identically by live preview (studio_flow.js) and WebCodecs MP4 export (browser_renderer.js). */
(() => {
  "use strict";

  // Strips full subtitle punctuation (. , ; : ! ? ؟ ، ؛ … " “ ” « » ( ) [ ]) while keeping Italian apostrophes (l'amore, c'è).
  const STRIP_PUNCT_RE = /[.,;:!?؟،؛…"“”«»()[\]]/g;
  const ALNUM_RE = /[\p{L}\p{N}]/u;
  const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

  const TITLE_PRESET_SPECS = {
    top_banner: { hasBox: true, boxColor: "#FFFFFF", boxOpacity: 100, boxRadius: 18, padX: 28, padY: 14, textColor: "#111111", outlineColor: "#111111", outlineWidth: 0, shadowOpacity: 0, shadowDistance: 0, sizeRatio: 0.056 },
    reels_pill: { hasBox: true, boxColor: "#B061FF", boxOpacity: 100, boxRadius: 22, padX: 30, padY: 14, textColor: "#FFFFFF", outlineColor: "#101010", outlineWidth: 0, shadowOpacity: 0, shadowDistance: 0, sizeRatio: 0.056 },
    yellow_impact: { hasBox: false, textColor: "#FFE600", outlineColor: "#101010", outlineWidth: 4.0, shadowOpacity: 78, shadowDistance: 3.0, sizeRatio: 0.066 },
    dark_glass: { hasBox: true, boxColor: "#0E1015", boxOpacity: 78, boxRadius: 18, padX: 28, padY: 14, textColor: "#FFFFFF", outlineColor: "#000000", outlineWidth: 0, shadowOpacity: 0, shadowDistance: 0, sizeRatio: 0.056 },
    minimal_bold: { hasBox: false, textColor: "#FFFFFF", outlineColor: "#101010", outlineWidth: 2.2, shadowOpacity: 65, shadowDistance: 2.5, sizeRatio: 0.058 },
  };

  function finiteNum(val, fallback) {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function clampNum(val, min, max, fallback) {
    const n = finiteNum(val, fallback);
    return Math.min(max, Math.max(min, n));
  }

  function stripPunctuationWord(word, enabled) {
    if (!enabled) return word;
    const cleaned = String(word || "")
      .replace(STRIP_PUNCT_RE, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned && !ALNUM_RE.test(cleaned)) return "";
    return cleaned;
  }

  function buildCanvasCues(segments, styleOptions) {
    const cues = [];
    const opts = styleOptions || {};
    const maxWords = opts.max_words_per_cue ? Math.max(1, Math.round(finiteNum(opts.max_words_per_cue, 3))) : null;
    const strip = Boolean(opts.strip_punctuation);
    for (const seg of (segments || [])) {
      if (!seg) continue;
      const segStart = finiteNum(seg.start, 0);
      const segEnd = Math.max(segStart + 0.05, finiteNum(seg.end, segStart + 0.5));
      const rawAr = String(seg.ar || "")
        .trim()
        .split(/\s+/)
        .map((w) => stripPunctuationWord(w, strip))
        .filter(Boolean);
      const rawIt = String(seg.it || "")
        .trim()
        .split(/\s+/)
        .map((w) => stripPunctuationWord(w, strip))
        .filter(Boolean);

      // Extract real word-level timestamps when present and aligned with seg.ar (e.g. Cohere Transcribe 2.0)
      let segWordTimings = null;
      if (Array.isArray(seg.words) && seg.words.length && rawAr.length) {
        const cleaned = [];
        for (const w of seg.words) {
          if (!w || typeof w !== "object") continue;
          const wt = stripPunctuationWord(w.word ?? w.text ?? "", strip);
          if (!wt) continue;
          const ws = finiteNum(w.start, -1);
          const we = finiteNum(w.end, -1);
          if (ws < 0 || we < 0) continue;
          cleaned.push({ word: wt, start: ws, end: Math.max(ws + 0.01, we) });
        }
        if (cleaned.length === rawAr.length) {
          segWordTimings = cleaned;
        }
      }

      const arList = rawAr;
      const baseCount = Math.max(1, arList.length || rawIt.length);
      const limit = maxWords || baseCount;
      const chunks = [];
      for (let i = 0; i < baseCount; i += limit) {
        chunks.push([i, Math.min(i + limit, baseCount)]);
      }
      const segDur = Math.max(0.05, segEnd - segStart);
      for (let ci = 0; ci < chunks.length; ci += 1) {
        const [a0, a1] = chunks[ci];
        const chunkWordTimings = segWordTimings ? segWordTimings.slice(a0, a1) : null;
        let cueStart;
        let cueEnd;
        if (chunkWordTimings && chunkWordTimings.length) {
          cueStart = ci === 0 ? Math.min(segStart, chunkWordTimings[0].start) : chunkWordTimings[0].start;
          const nextFirstStart = (ci + 1 < chunks.length && segWordTimings[a1]) ? segWordTimings[a1].start : null;
          const lastWordEnd = chunkWordTimings[chunkWordTimings.length - 1].end;
          if (nextFirstStart !== null && nextFirstStart > lastWordEnd && (nextFirstStart - lastWordEnd) <= 0.45) {
            cueEnd = nextFirstStart;
          } else if (ci === chunks.length - 1) {
            cueEnd = Math.max(lastWordEnd, segEnd);
          } else {
            cueEnd = lastWordEnd;
          }
        } else {
          cueStart = maxWords ? segStart + segDur * (a0 / baseCount) : segStart;
          cueEnd = maxWords ? segStart + segDur * (a1 / baseCount) : segEnd;
        }
        const i0 = Math.round((ci * rawIt.length) / chunks.length);
        const i1 = Math.round(((ci + 1) * rawIt.length) / chunks.length);
        const arWords = arList.length ? arList.slice(a0, a1) : [];
        const itWords = rawIt.slice(i0, i1);
        if (!arWords.length && !itWords.length) continue;
        cues.push({
          segId: seg.id,
          start: cueStart,
          end: Math.max(cueStart + 0.05, cueEnd),
          arWords,
          itWords,
          ...(chunkWordTimings ? { arWordTimings: chunkWordTimings } : {}),
        });
      }
    }
    return cues;
  }

  function hexToRgba(hex, opacityPct) {
    const raw = String(hex || "#000000").replace("#", "").trim();
    const clean = raw.length === 6 ? raw : "000000";
    const r = parseInt(clean.slice(0, 2), 16) || 0;
    const g = parseInt(clean.slice(2, 4), 16) || 0;
    const b = parseInt(clean.slice(4, 6), 16) || 0;
    const a = clampNum(opacityPct ?? 100, 0, 100, 100) / 100;
    return `rgba(${r},${g},${b},${a.toFixed(3)})`;
  }

  function drawRoundedRect(ctx, x0, y0, x1, y1, radius) {
    const w = x1 - x0;
    const h = y1 - y0;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
    const r = Math.max(0, Math.min(finiteNum(radius, 0), w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x0 + r, y0);
    ctx.lineTo(x1 - r, y0);
    ctx.quadraticCurveTo(x1, y0, x1, y0 + r);
    ctx.lineTo(x1, y1 - r);
    ctx.quadraticCurveTo(x1, y1, x1 - r, y1);
    ctx.lineTo(x0 + r, y1);
    ctx.quadraticCurveTo(x0, y1, x0, y1 - r);
    ctx.lineTo(x0, y0 + r);
    ctx.quadraticCurveTo(x0, y0, x0 + r, y0);
    ctx.closePath();
    ctx.fill();
  }

  /* ---------- Video Source Dimensions, Rotation & Crop Geometry ---------- */
  function getVideoSourceDimensions(videoSource) {
    if (!videoSource) return { srcW: 0, srcH: 0 };
    const srcW = Number(
      videoSource.displayWidth
      || videoSource.videoWidth
      || videoSource.codedWidth
      || videoSource.width
      || 0,
    );
    const srcH = Number(
      videoSource.displayHeight
      || videoSource.videoHeight
      || videoSource.codedHeight
      || videoSource.height
      || 0,
    );
    return {
      srcW: Number.isFinite(srcW) && srcW > 0 ? srcW : 0,
      srcH: Number.isFinite(srcH) && srcH > 0 ? srcH : 0,
    };
  }

  function normalizeRotation(rotation) {
    const deg = finiteNum(rotation, 0);
    const snapped = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
    return snapped === 90 || snapped === 180 || snapped === 270 ? snapped : 0;
  }

  function resolveCropOffsetPercent(cropPosition, cropOffsetPercent = null) {
    if (cropOffsetPercent !== null && cropOffsetPercent !== undefined && cropOffsetPercent !== "") {
      const n = Number(cropOffsetPercent);
      if (Number.isFinite(n)) return Math.min(100, Math.max(0, n));
    }
    if (cropPosition === "left") return 0;
    if (cropPosition === "right") return 100;
    return 50;
  }

  function isNarrowFor16x9(srcW, srcH, rotation = 0) {
    const rot = normalizeRotation(rotation);
    const effW = (rot === 90 || rot === 270) ? finiteNum(srcH, 0) : finiteNum(srcW, 0);
    const effH = (rot === 90 || rot === 270) ? finiteNum(srcW, 0) : finiteNum(srcH, 0);
    if (effW <= 0 || effH <= 0) return false;
    return (effW / effH) < (16 / 9) - 0.005;
  }

  /**
   * Computes exact source & destination rectangles matching FFmpeg render_service.py:
   * - 9:16 with wider source: continuous horizontal crop (cropOffsetPercent 0..100, fallback left|center|right) filling dstW x dstH
   * - 9:16 with already vertical/taller source or 16:9: aspect-preserving fit centered in dstW x dstH
   */
  function computeVideoDrawRect(srcW, srcH, dstW, dstH, aspectRatio, cropPosition, cropOffsetPercent = null) {
    const sw = Math.max(1, finiteNum(srcW, dstW));
    const sh = Math.max(1, finiteNum(srcH, dstH));
    const dw = Math.max(1, finiteNum(dstW, 1080));
    const dh = Math.max(1, finiteNum(dstH, 1920));
    const srcRatio = sw / sh;
    const dstRatio = dw / dh;

    if (aspectRatio === "9:16" && srcRatio > dstRatio + 0.005) {
      const cropW = Math.min(sw, sh * dstRatio);
      const pct = resolveCropOffsetPercent(cropPosition, cropOffsetPercent);
      const sx = Math.max(0, Math.min(sw - cropW, (sw - cropW) * (pct / 100)));
      return { sx, sy: 0, sw: cropW, sh, dx: 0, dy: 0, dw, dh };
    }

    // Aspect-preserving contain centered
    const scale = Math.min(dw / sw, dh / sh);
    const outW = sw * scale;
    const outH = sh * scale;
    return {
      sx: 0,
      sy: 0,
      sw,
      sh,
      dx: (dw - outW) / 2,
      dy: (dh - outH) / 2,
      dw: outW,
      dh: outH,
    };
  }

  /**
   * Computes cover-crop rect filling dstW x dstH completely (for blurred background fill).
   */
  function computeCoverDrawRect(srcW, srcH, dstW, dstH) {
    const sw = Math.max(1, finiteNum(srcW, dstW));
    const sh = Math.max(1, finiteNum(srcH, dstH));
    const dw = Math.max(1, finiteNum(dstW, 1920));
    const dh = Math.max(1, finiteNum(dstH, 1080));
    const srcRatio = sw / sh;
    const dstRatio = dw / dh;
    if (srcRatio > dstRatio) {
      const cropW = Math.min(sw, sh * dstRatio);
      return { sx: (sw - cropW) / 2, sy: 0, sw: cropW, sh, dx: 0, dy: 0, dw, dh };
    }
    const cropH = Math.min(sh, sw / dstRatio);
    return { sx: 0, sy: (sh - cropH) / 2, sw, sh: cropH, dx: 0, dy: 0, dw, dh };
  }

  // Reusable small scratch canvas (240x135) for ~15x faster WebCodecs blurred background fill
  let blurScratchCanvas = null;
  let blurScratchCtx = null;

  function getBlurScratch() {
    if (blurScratchCtx) return { canvas: blurScratchCanvas, ctx: blurScratchCtx, w: 240, h: 135 };
    try {
      if (typeof document !== "undefined" && typeof document.createElement === "function") {
        blurScratchCanvas = document.createElement("canvas");
        blurScratchCanvas.width = 240;
        blurScratchCanvas.height = 135;
        blurScratchCtx = blurScratchCanvas.getContext("2d");
      } else if (typeof window !== "undefined" && typeof window.OffscreenCanvas === "function") {
        blurScratchCanvas = new window.OffscreenCanvas(240, 135);
        blurScratchCtx = blurScratchCanvas.getContext("2d");
      }
    } catch {
      blurScratchCanvas = null;
      blurScratchCtx = null;
    }
    return blurScratchCtx ? { canvas: blurScratchCanvas, ctx: blurScratchCtx, w: 240, h: 135 } : null;
  }

  function drawSourceWithRect(ctx, videoSource, srcW, srcH, effW, effH, r, rot) {
    if (rot === 0) {
      ctx.drawImage(videoSource, r.sx, r.sy, r.sw, r.sh, r.dx, r.dy, r.dw, r.dh);
      return;
    }
    const scaleX = r.dw / r.sw;
    const scaleY = r.dh / r.sh;
    const cx = r.dx + (effW / 2 - r.sx) * scaleX;
    const cy = r.dy + (effH / 2 - r.sy) * scaleY;
    const drawW = srcW * scaleX;
    const drawH = srcH * scaleY;
    ctx.save();
    if (typeof ctx.rect === "function" && typeof ctx.clip === "function") {
      ctx.beginPath();
      ctx.rect(r.dx, r.dy, r.dw, r.dh);
      ctx.clip();
    }
    if (typeof ctx.translate === "function") ctx.translate(cx, cy);
    if (typeof ctx.rotate === "function") ctx.rotate((rot * Math.PI) / 180);
    ctx.drawImage(videoSource, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
  }

  function drawVideoFrame(
    ctx,
    videoSource,
    dstW,
    dstH,
    { aspectRatio = "9:16", cropPosition = "center", cropOffsetPercent = null, backgroundFillMode = "blur", rotation = 0 } = {},
  ) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, dstW, dstH);
    const { srcW, srcH } = getVideoSourceDimensions(videoSource);
    if (!videoSource || srcW <= 0 || srcH <= 0) {
      const msg = `Impossibile disegnare il fotogramma video: dimensioni sorgente non valide (${srcW}x${srcH}).`;
      if (typeof console !== "undefined" && typeof console.error === "function") {
        console.error("[ClipFlowCompositor]", msg, videoSource);
      }
      throw new Error(msg);
    }

    const rot = normalizeRotation(rotation);
    const effW = (rot === 90 || rot === 270) ? srcH : srcW;
    const effH = (rot === 90 || rot === 270) ? srcW : srcH;
    const r = computeVideoDrawRect(effW, effH, dstW, dstH, aspectRatio, cropPosition, cropOffsetPercent);
    const useBlurFill = (
      aspectRatio === "16:9"
      && backgroundFillMode !== "black"
      && isNarrowFor16x9(srcW, srcH, rot)
    );

    if (useBlurFill) {
      // 1) Fast blurred cover background via reusable 240x135 scratch canvas
      const scratch = getBlurScratch();
      if (scratch) {
        const cover = computeCoverDrawRect(effW, effH, scratch.w, scratch.h);
        scratch.ctx.save();
        scratch.ctx.fillStyle = "#000000";
        scratch.ctx.fillRect(0, 0, scratch.w, scratch.h);
        scratch.ctx.filter = "blur(7px)";
        drawSourceWithRect(scratch.ctx, videoSource, srcW, srcH, effW, effH, cover, rot);
        scratch.ctx.restore();
        ctx.drawImage(scratch.canvas, 0, 0, scratch.w, scratch.h, 0, 0, dstW, dstH);
      } else {
        const cover = computeCoverDrawRect(effW, effH, dstW, dstH);
        ctx.save();
        ctx.filter = "blur(24px)";
        drawSourceWithRect(ctx, videoSource, srcW, srcH, effW, effH, cover, rot);
        ctx.restore();
      }

      // 2) Subtle dark veil to separate the sharp foreground subject
      ctx.save();
      ctx.fillStyle = "rgba(0,0,0,0.28)";
      ctx.fillRect(0, 0, dstW, dstH);
      ctx.restore();

      // 3) Soft drop shadow behind centered foreground video
      ctx.save();
      ctx.shadowColor = "rgba(0,0,0,0.45)";
      ctx.shadowBlur = Math.max(8, 28 * (dstH / 1080));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = "#000000";
      ctx.fillRect(r.dx, r.dy, r.dw, r.dh);
      ctx.restore();
    }

    // 4) Sharp centered foreground (or full 9:16 crop)
    drawSourceWithRect(ctx, videoSource, srcW, srcH, effW, effH, r, rot);
  }

  /* ---------- Explicit Canvas Font Preloader (document.fonts.load) ---------- */
  const canvasFontLoadPromises = new Map();

  function cleanFontFamilyName(family) {
    return String(family || "Cairo").replace(/["\\\r\n]/g, "").trim() || "Cairo";
  }

  /**
   * Explicitly preloads the selected font via `document.fonts.load(...)` before Canvas draw / MP4 export
   * so neither live preview nor WebCodecs export ever falls back silently to a system font.
   */
  async function ensureCanvasFontReady(family, { bold = false, sizePx = 64, sampleText = "" } = {}) {
    const fam = cleanFontFamilyName(family);
    const docFonts = typeof document !== "undefined" ? document.fonts : null;
    if (!docFonts || typeof docFonts.load !== "function") return false;
    const weight = bold ? "700" : "400";
    const px = Math.max(16, Math.round(finiteNum(sizePx, 64)));
    const key = `${fam}|${weight}`;
    if (canvasFontLoadPromises.has(key)) {
      return canvasFontLoadPromises.get(key);
    }
    const sample = String(sampleText || "سلام Aa 123");
    const task = (async () => {
      try {
        const loads = [
          docFonts.load(`${weight} ${px}px "${fam}"`, sample),
          docFonts.load(`400 ${px}px "${fam}"`, sample),
        ];
        if (weight !== "700") {
          loads.push(docFonts.load(`700 ${px}px "${fam}"`, sample));
        }
        const results = await Promise.allSettled(loads);
        return results.some((r) => r.status === "fulfilled" && Array.isArray(r.value) && r.value.length > 0);
      } catch {
        return false;
      }
    })();
    canvasFontLoadPromises.set(key, task);
    const ok = await task;
    if (!ok) canvasFontLoadPromises.delete(key);
    return ok;
  }

  async function preloadFontsForStyle(styleOptions) {
    const st = styleOptions || {};
    const fam = cleanFontFamilyName(st.font_family || "Cairo");
    const bold = Boolean(st.bold);
    const tasks = [ensureCanvasFontReady(fam, { bold, sizePx: st.arabic_font_size || 80 })];
    if (fam.toLowerCase() !== "cairo") {
      tasks.push(ensureCanvasFontReady("Cairo", { bold, sizePx: st.arabic_font_size || 80 }));
    }
    const results = await Promise.allSettled(tasks);
    return results.some((r) => r.status === "fulfilled" && r.value);
  }

  /* ---------- Font Metrics & Balanced Word-Wrapping (ASS WrapStyle: 0) ---------- */
  function calibratedFontSize(ctx, family, bold, assSize, scaleRatio = 1) {
    const scaledAss = Math.max(10, finiteNum(assSize, 100) * scaleRatio);
    const weight = bold ? "700" : "400";
    const fam = cleanFontFamilyName(family);
    if (typeof document !== "undefined" && document.fonts && typeof document.fonts.load === "function") {
      const cacheKey = `${fam}|${weight}`;
      if (!canvasFontLoadPromises.has(cacheKey)) {
        ensureCanvasFontReady(fam, { bold, sizePx: Math.max(24, Math.round(scaledAss)) }).catch(() => { });
      }
    }
    ctx.font = `${weight} ${scaledAss.toFixed(1)}px "${fam}", "Cairo", sans-serif`;
    const m = ctx.measureText("أبجM");
    const boxH = (m.fontBoundingBoxAscent || scaledAss * 0.8) + (m.fontBoundingBoxDescent || scaledAss * 0.25);
    const ratio = boxH > 0 ? Math.min(1.05, Math.max(0.58, scaledAss / boxH)) : 0.78;
    const cssPx = Math.max(10, scaledAss * ratio);
    ctx.font = `${weight} ${cssPx.toFixed(1)}px "${fam}", "Cairo", sans-serif`;
    const m2 = ctx.measureText("أبجM");
    return {
      cssPx,
      lineHeight: scaledAss,
      ascent: m2.actualBoundingBoxAscent || cssPx * 0.72,
      descent: m2.actualBoundingBoxDescent || cssPx * 0.24,
      descenderPx: m2.fontBoundingBoxDescent || scaledAss * 0.22,
    };
  }

  function layoutWrappedCanvasLines(ctx, words, maxLineWidth, isRtl) {
    if (!words || !words.length) return [];
    const n = words.length;
    const limitW = Math.max(20, finiteNum(maxLineWidth, 950));
    const widthCache = new Map();
    const measureSlice = (i, j) => {
      const key = `${i}:${j}`;
      if (widthCache.has(key)) return widthCache.get(key);
      const w = ctx.measureText(words.slice(i, j).join(" ")).width;
      widthCache.set(key, w);
      return w;
    };

    const fullW = measureSlice(0, n);
    let groups;

    if (n === 1 || fullW <= limitW) {
      groups = [Array.from({ length: n }, (_, idx) => idx)];
    } else {
      // 1. Find minimum line count with greedy pass
      const greedy = [];
      let curStart = 0;
      for (let i = 1; i < n; i += 1) {
        if (measureSlice(curStart, i + 1) > limitW) {
          greedy.push([curStart, i]);
          curStart = i;
        }
      }
      greedy.push([curStart, n]);
      const minLines = greedy.length;

      if (minLines === 2) {
        // Smart WrapStyle: 0 balanced 2-line split (minimizes width imbalance, prefers top >= bottom)
        let bestSplit = -1;
        let bestScore = Infinity;
        for (let split = 1; split < n; split += 1) {
          const topW = measureSlice(0, split);
          const botW = measureSlice(split, n);
          if (topW > limitW || botW > limitW) continue;
          const score = Math.abs(topW - botW) + (botW > topW ? 1.5 : 0);
          if (score < bestScore) {
            bestScore = score;
            bestSplit = split;
          }
        }
        if (bestSplit !== -1) {
          groups = [
            Array.from({ length: bestSplit }, (_, idx) => idx),
            Array.from({ length: n - bestSplit }, (_, idx) => bestSplit + idx),
          ];
        } else {
          groups = greedy.map(([a, b]) => Array.from({ length: b - a }, (_, idx) => a + idx));
        }
      } else {
        // Balanced multi-line DP (minimizes line count first, then squared deviation from target width)
        const targetW = fullW / minLines;
        const dpCount = new Array(n + 1).fill(Infinity);
        const dpCost = new Array(n + 1).fill(Infinity);
        const dpNext = new Array(n + 1).fill(n);
        dpCount[n] = 0;
        dpCost[n] = 0;

        for (let i = n - 1; i >= 0; i -= 1) {
          for (let j = i + 1; j <= n; j += 1) {
            const w = measureSlice(i, j);
            if (j > i + 1 && w > limitW) break;
            const lines = 1 + dpCount[j];
            const diff = w - targetW;
            const cost = diff * diff + dpCost[j];
            if (lines < dpCount[i] || (lines === dpCount[i] && cost < dpCost[i])) {
              dpCount[i] = lines;
              dpCost[i] = cost;
              dpNext[i] = j;
            }
          }
        }

        if (Number.isFinite(dpCount[0])) {
          groups = [];
          for (let i = 0; i < n; i = dpNext[i]) {
            const j = dpNext[i];
            groups.push(Array.from({ length: j - i }, (_, idx) => i + idx));
          }
        } else {
          groups = greedy.map(([a, b]) => Array.from({ length: b - a }, (_, idx) => a + idx));
        }
      }
    }

    const spaceW = ctx.measureText(" ").width;
    return groups.map((indices) => {
      const lineWords = indices.map((i) => words[i]);
      const fullText = lineWords.join(" ");
      const totalWidth = ctx.measureText(fullText).width;
      const rawWidths = lineWords.map((w) => ctx.measureText(w).width);
      const sumW = rawWidths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, lineWords.length - 1);
      const scale = sumW > 0 ? totalWidth / sumW : 1;
      const spans = new Array(lineWords.length);
      if (isRtl) {
        let cursor = totalWidth;
        for (let k = 0; k < lineWords.length; k += 1) {
          const w = rawWidths[k] * scale;
          spans[k] = [cursor - w, cursor];
          cursor -= w + spaceW * scale;
        }
      } else {
        let cursor = 0;
        for (let k = 0; k < lineWords.length; k += 1) {
          const w = rawWidths[k] * scale;
          spans[k] = [cursor, cursor + w];
          cursor += w + spaceW * scale;
        }
      }
      return { indices, words: lineWords, fullText, totalWidth, spans };
    });
  }

  /**
   * Scales down font size temporarily for a single cue/block ONLY if an individual word
   * exceeds maxTextWidth, guaranteeing zero horizontal overflow off the canvas edges.
   */
  function fitBlockFontAndWrap(ctx, family, bold, baseSize, unitScale, words, maxTextWidth, isRtl) {
    const safeMaxW = Math.max(40, finiteNum(maxTextWidth, 950));
    let effSize = baseSize;
    let fm = calibratedFontSize(ctx, family, bold, effSize, unitScale);
    let maxWordW = 0;
    for (const w of words) {
      const ww = ctx.measureText(w).width;
      if (ww > maxWordW) maxWordW = ww;
    }
    if (maxWordW > safeMaxW) {
      const ratio = Math.max(0.22, (safeMaxW / maxWordW) * 0.96);
      effSize = Math.max(12, baseSize * ratio);
      fm = calibratedFontSize(ctx, family, bold, effSize, unitScale);
      // One tight verification pass for non-linear font hinting
      let recheckW = 0;
      for (const w of words) {
        const ww = ctx.measureText(w).width;
        if (ww > recheckW) recheckW = ww;
      }
      if (recheckW > safeMaxW) {
        effSize = Math.max(10, effSize * (safeMaxW / recheckW) * 0.97);
        fm = calibratedFontSize(ctx, family, bold, effSize, unitScale);
      }
    }
    const lines = layoutWrappedCanvasLines(ctx, words, safeMaxW, isRtl);
    return { fm, lines };
  }

  /* ---------- Overlay Renderer (Subtitles + Word Box Pill + 5 Top Hook Titles) ---------- */
  function renderOverlayFrame(ctx, currentTime, options = {}) {
    if (!ctx) return;
    const width = Math.max(16, finiteNum(options.width, 1080));
    const height = Math.max(16, finiteNum(options.height, 1920));
    const clear = options.clear !== false;
    if (clear) ctx.clearRect(0, 0, width, height);

    const style = options.style || {};
    const titleOverlay = options.titleOverlay || null;
    const cues = options.cues || [];
    const curTime = finiteNum(currentTime, 0);
    const t0 = options.trimStart != null ? finiteNum(options.trimStart, 0) : 0;
    const t1 = options.trimEnd != null ? finiteNum(options.trimEnd, 1e9) : finiteNum(options.videoDuration, 1e9);
    const clipTime = curTime - t0;
    const clipDuration = Math.max(0.5, t1 - t0);
    // Scale ASS metrics cleanly if rendering at 720p preview vs 1080p full HD
    const refBase = Math.min(width, height);
    const unitScale = refBase / 1080;

    // 1. Subtitles (within trim window)
    if (curTime >= t0 - 0.05 && curTime <= t1 + 0.05 && cues.length) {
      const activeCue = cues.find((c) => curTime >= c.start && curTime <= c.end);
      if (activeCue) {
        const vertPos = clampNum(style.vertical_position ?? 10, 0, 80, 10);
        const marginV = Math.min(height - 1, Math.round((height * vertPos) / 100));
        const boxMode = style.box_mode || "none";
        const padX = clampNum(style.box_padding_x, 0, 40, 10) * unitScale;
        const padY = clampNum(style.box_padding_y, 0, 30, 4) * unitScale;
        const outlineW = clampNum(style.outline_width, 0, 12, 0) * unitScale;
        const outlinePad = Math.min(outlineW, 3 * unitScale);
        const radius = clampNum(style.box_radius, 0, 30, 10) * unitScale;

        // Safe horizontal width (88% of canvas width, minus box/outline padding so nothing clips)
        const maxLineWidth = Math.floor(width * 0.88);
        const boxExtraX = boxMode !== "none"
          ? 2 * (padX + outlinePad)
          : (style.background_enabled ? 28 * unitScale : 2 * outlineW);
        const maxTextWidth = Math.max(40, maxLineWidth - boxExtraX);
        const centerX = width / 2;

        const mode = style.language_mode || "both_it_top";
        const cueDur = Math.max(0.05, activeCue.end - activeCue.start);
        const frac = Math.min(0.9999, Math.max(0, (curTime - activeCue.start) / cueDur));
        let arIdx = -1;
        if (activeCue.arWords.length) {
          const wt = activeCue.arWordTimings;
          if (Array.isArray(wt) && wt.length === activeCue.arWords.length) {
            arIdx = 0;
            for (let wi = 0; wi < wt.length; wi += 1) {
              if (curTime >= wt[wi].start - 0.015) arIdx = wi;
              else break;
            }
          } else {
            arIdx = Math.min(activeCue.arWords.length - 1, Math.floor(frac * activeCue.arWords.length));
          }
        }
        const itIdx = activeCue.itWords.length ? Math.min(activeCue.itWords.length - 1, Math.floor(frac * activeCue.itWords.length)) : -1;

        const hlMode = style.highlight_mode || "none";
        const hlTarget = style.highlight_target || "ar";
        const isTypewriter = hlMode === "reels_type_highlight" || hlMode === "reels_type_active";

        const visAr = isTypewriter && (hlTarget === "ar" || hlTarget === "both") && arIdx >= 0
          ? activeCue.arWords.slice(0, arIdx + 1)
          : activeCue.arWords;
        const visIt = isTypewriter && hlTarget === "both" && itIdx >= 0
          ? activeCue.itWords.slice(0, itIdx + 1)
          : activeCue.itWords;

        const arSize = clampNum(style.arabic_font_size, 20, 180, 100);
        const itSize = clampNum(style.italian_font_size, 16, 180, 100);
        const blocks = [];
        if (mode === "ar_only") {
          if (visAr.length) blocks.push({ lang: "ar", words: visAr, size: arSize, rtl: true, activeWord: arIdx });
        } else if (mode === "it_only") {
          if (visIt.length) blocks.push({ lang: "it", words: visIt, size: itSize, rtl: false, activeWord: itIdx });
        } else if (mode === "both_ar_top") {
          if (visAr.length) blocks.push({ lang: "ar", words: visAr, size: arSize, rtl: true, activeWord: arIdx });
          if (visIt.length) blocks.push({ lang: "it", words: visIt, size: itSize, rtl: false, activeWord: itIdx });
        } else {
          if (visIt.length) blocks.push({ lang: "it", words: visIt, size: itSize, rtl: false, activeWord: itIdx });
          if (visAr.length) blocks.push({ lang: "ar", words: visAr, size: arSize, rtl: true, activeWord: arIdx });
        }

        const rows = [];
        for (const blk of blocks) {
          ctx.save();
          const { fm, lines: wrapped } = fitBlockFontAndWrap(
            ctx,
            style.font_family || "Cairo",
            Boolean(style.bold),
            blk.size,
            unitScale,
            blk.words,
            maxTextWidth,
            blk.rtl,
          );
          ctx.restore();
          for (const line of wrapped) rows.push({ blk, fm, line });
        }

        // Stack rows bottom-up with guaranteed non-overlapping vertical spacing (intra-block + inter-block)
        const boxPadV = boxMode !== "none"
          ? (padY + outlinePad)
          : (style.background_enabled ? 6 * unitScale : outlineW);
        if (rows.length) {
          for (let r = rows.length - 1; r >= 0; r -= 1) {
            const row = rows[r];
            const botExt = Math.max(row.fm.descenderPx, row.fm.descent + boxPadV);
            if (r === rows.length - 1) {
              row.baselineY = height - marginV - botExt;
            } else {
              const lower = rows[r + 1];
              const lowerTopExt = lower.fm.ascent + boxPadV;
              const lowerTop = lower.baselineY - lowerTopExt;
              const sameBlock = row.blk.lang === lower.blk.lang;
              const minGap = sameBlock
                ? Math.max(6 * unitScale, row.fm.lineHeight * 0.1)
                : Math.max(14 * unitScale, Math.min(row.fm.lineHeight, lower.fm.lineHeight) * 0.22);
              const nominalY = lower.baselineY - Math.max(row.fm.lineHeight, lower.fm.lineHeight) * (sameBlock ? 1.06 : 1.18);
              const safeY = lowerTop - minGap - botExt;
              row.baselineY = Math.min(nominalY, safeY);
            }
          }
          // Prevent tall multi-line blocks from rising above top edge
          const topRow = rows[0];
          const topEdge = topRow.baselineY - topRow.fm.ascent - boxPadV;
          const minTopSafe = Math.max(16 * unitScale, height * 0.03);
          if (topEdge < minTopSafe) {
            const shift = minTopSafe - topEdge;
            for (const row of rows) row.baselineY += shift;
          }
        }

        if (boxMode === "full_line" || boxMode === "full_plus_word") {
          const color = boxMode === "full_plus_word" ? (style.box_line_color || "#14141A") : (style.box_color || "#B061FF");
          const op = boxMode === "full_plus_word" ? Math.min(clampNum(style.box_opacity, 0, 100, 100), 85) : clampNum(style.box_opacity, 0, 100, 100);
          ctx.save();
          ctx.fillStyle = hexToRgba(color, op);
          for (const row of rows) {
            const left = centerX - row.line.totalWidth / 2;
            const y0 = row.baselineY - row.fm.ascent - padY - outlinePad;
            const y1 = row.baselineY + row.fm.descent + padY + outlinePad;
            drawRoundedRect(ctx, left - padX, y0, left + row.line.totalWidth + padX, y1, radius);
          }
          ctx.restore();
        } else if (boxMode === "none" && style.background_enabled) {
          ctx.save();
          ctx.fillStyle = hexToRgba(style.background_color || "#000000", clampNum(style.background_opacity, 0, 100, 55));
          for (const row of rows) {
            const left = centerX - row.line.totalWidth / 2;
            const y0 = row.baselineY - row.fm.ascent - 6 * unitScale;
            const y1 = row.baselineY + row.fm.descent + 6 * unitScale;
            drawRoundedRect(ctx, left - 14 * unitScale, y0, left + row.line.totalWidth + 14 * unitScale, y1, 4 * unitScale);
          }
          ctx.restore();
        }

        if (boxMode === "per_word" || boxMode === "full_plus_word") {
          const activeLangs = mode === "ar_only" ? ["ar"] : mode === "it_only" ? ["it"] : hlTarget === "both" ? ["ar", "it"] : ["ar"];
          ctx.save();
          ctx.fillStyle = hexToRgba(style.box_color || "#B061FF", clampNum(style.box_opacity, 0, 100, 100));
          for (const row of rows) {
            if (!activeLangs.includes(row.blk.lang)) continue;
            const localIdx = row.line.indices.indexOf(row.blk.activeWord);
            if (localIdx === -1) continue;
            const left = centerX - row.line.totalWidth / 2;
            const [ix0, ix1] = row.line.spans[localIdx];
            const ordered = row.line.spans.map((sp, i) => ({ sp, i })).sort((a, b) => a.sp[0] - b.sp[0]);
            const pos = ordered.findIndex((o) => o.i === localIdx);
            let limL = padX;
            let limR = padX;
            if (pos > 0) limL = Math.min(padX, Math.max(2 * unitScale, ix0 - ordered[pos - 1].sp[1] - outlinePad - 1.5 * unitScale));
            if (pos + 1 < ordered.length) limR = Math.min(padX, Math.max(2 * unitScale, ordered[pos + 1].sp[0] - ix1 - outlinePad - 1.5 * unitScale));
            const effPad = Math.min(limL, limR);
            const y0 = row.baselineY - row.fm.ascent - padY - outlinePad;
            const y1 = row.baselineY + row.fm.descent + padY + outlinePad;
            drawRoundedRect(ctx, left + ix0 - effPad, y0, left + ix1 + effPad, y1, radius);
          }
          ctx.restore();
        }

        const fam = String(style.font_family || "Cairo").replace(/["\\\r\n]/g, "") || "Cairo";
        for (const row of rows) {
          ctx.save();
          const weight = style.bold ? "700" : "400";
          ctx.font = `${weight} ${row.fm.cssPx.toFixed(1)}px "${fam}", "Cairo", sans-serif`;
          ctx.textBaseline = "alphabetic";
          ctx.lineJoin = "round";
          const lineLeft = centerX - row.line.totalWidth / 2;
          const canHl = hlMode !== "none" && (
            (row.blk.lang === "ar" && (hlTarget === "ar" || hlTarget === "both"))
            || (row.blk.lang === "it" && (hlTarget === "both" || mode === "it_only"))
          );
          const shadDist = clampNum(style.shadow_distance, 0, 12, 2) * unitScale;
          const shadOp = clampNum(style.shadow_opacity, 0, 100, 65);
          if (shadDist > 0 && shadOp > 0) {
            ctx.shadowColor = hexToRgba("#000000", shadOp);
            ctx.shadowOffsetX = shadDist;
            ctx.shadowOffsetY = shadDist;
            ctx.shadowBlur = 2 * unitScale;
          }

          if (!canHl) {
            ctx.direction = row.blk.rtl ? "rtl" : "ltr";
            ctx.textAlign = "center";
            if (outlineW > 0) {
              ctx.strokeStyle = style.outline_color || "#000000";
              ctx.lineWidth = outlineW * 2;
              ctx.strokeText(row.line.fullText, centerX, row.baselineY);
            }
            ctx.fillStyle = style.text_color || "#FFFFFF";
            ctx.fillText(row.line.fullText, centerX, row.baselineY);
          } else {
            ctx.direction = row.blk.rtl ? "rtl" : "ltr";
            ctx.textAlign = "center";
            for (let k = 0; k < row.line.words.length; k += 1) {
              const origI = row.line.indices[k];
              const isLit = (hlMode === "active_word" || hlMode === "reels_type_active")
                ? origI === row.blk.activeWord
                : origI <= row.blk.activeWord;
              const [wx0, wx1] = row.line.spans[k];
              const wxMid = lineLeft + (wx0 + wx1) / 2;
              const word = row.line.words[k];
              if (outlineW > 0) {
                ctx.strokeStyle = style.outline_color || "#000000";
                ctx.lineWidth = outlineW * 2;
                ctx.strokeText(word, wxMid, row.baselineY);
              }
              ctx.fillStyle = isLit ? (style.highlight_color || "#FFE600") : (style.text_color || "#FFFFFF");
              ctx.fillText(word, wxMid, row.baselineY);
            }
          }
          ctx.restore();
        }
      }
    }

    // 2. Top Hook Title Overlay (Layers 2 & 3)
    if (titleOverlay && titleOverlay.enabled && String(titleOverlay.text || "").trim()) {
      const rawText = String(titleOverlay.text).trim();
      const rawDur = titleOverlay.duration_seconds;
      const dur = rawDur == null || rawDur === "" ? clipDuration : Math.min(clampNum(rawDur, 0.5, 600, 4), clipDuration);
      if (clipTime >= 0 && clipTime <= dur) {
        let alpha = 1;
        if (clipTime < 0.15) alpha = clipTime / 0.15;
        else if (dur - clipTime < 0.25) alpha = Math.max(0, (dur - clipTime) / 0.25);

        const cfg = TITLE_PRESET_SPECS[titleOverlay.preset] || TITLE_PRESET_SPECS.top_banner;
        const baseDim = Math.min(width, height);
        const scale = baseDim / 1080;
        const customTitleSize = titleOverlay.title_font_size ?? style.title_font_size;
        const fontSize = (customTitleSize != null && customTitleSize !== "" && Number.isFinite(Number(customTitleSize)))
          ? Math.max(24, Math.round(clampNum(customTitleSize, 28, 130, 62) * scale))
          : Math.max(24, Math.round(baseDim * cfg.sizeRatio));
        const marginSide = Math.max(32, Math.round(width * 0.06));
        const topPct = clampNum(titleOverlay.top_margin_percent, 5, 35, 12);
        const marginTop = Math.min(height - 1, Math.max(10, Math.round((height * topPct) / 100)));
        const padX = cfg.hasBox ? Math.max(10, (cfg.padX || 0) * scale) : 0;
        const padY = cfg.hasBox ? Math.max(5, (cfg.padY || 0) * scale) : 0;
        const radius = cfg.hasBox ? Math.max(4, (cfg.boxRadius || 0) * scale) : 0;
        const usableW = Math.max(80, Math.min(Math.floor(width * 0.88), width - 2 * marginSide) - (cfg.hasBox ? 2 * padX : 0));
        const isRtl = ARABIC_CHAR_RE.test(rawText);

        ctx.save();
        ctx.globalAlpha = alpha;
        const words = rawText.split(/\s+/).filter(Boolean);
        const { fm, lines } = fitBlockFontAndWrap(ctx, style.font_family || "Cairo", true, fontSize, 1, words, usableW, isRtl);

        if (lines.length) {
          const maxW = Math.max(...lines.map((l) => l.totalWidth));
          const titleStep = fm.lineHeight * 1.08;
          const firstBase = marginTop + (fm.lineHeight - fm.descenderPx);
          const lastBase = marginTop + (lines.length - 1) * titleStep + (fm.lineHeight - fm.descenderPx);

          if (cfg.hasBox && maxW > 0) {
            ctx.fillStyle = hexToRgba(cfg.boxColor, cfg.boxOpacity);
            const x0 = Math.max(12, width / 2 - maxW / 2 - padX);
            const x1 = Math.min(width - 12, width / 2 + maxW / 2 + padX);
            const y0 = Math.max(4, firstBase - fm.ascent - padY);
            const y1 = Math.min(height - 4, lastBase + fm.descent + padY);
            drawRoundedRect(ctx, x0, y0, x1, y1, radius);
          }

          ctx.direction = isRtl ? "rtl" : "ltr";
          ctx.textAlign = "center";
          ctx.textBaseline = "alphabetic";
          ctx.lineJoin = "round";
          if (cfg.shadowDistance > 0 && cfg.shadowOpacity > 0) {
            ctx.shadowColor = hexToRgba("#000000", cfg.shadowOpacity);
            ctx.shadowOffsetX = cfg.shadowDistance * scale;
            ctx.shadowOffsetY = cfg.shadowDistance * scale;
            ctx.shadowBlur = 2 * scale;
          }
          for (let i = 0; i < lines.length; i += 1) {
            const by = marginTop + i * titleStep + (fm.lineHeight - fm.descenderPx);
            if (cfg.outlineWidth > 0) {
              ctx.strokeStyle = cfg.outlineColor;
              ctx.lineWidth = cfg.outlineWidth * 2 * scale;
              ctx.strokeText(lines[i].fullText, width / 2, by);
            }
            ctx.fillStyle = cfg.textColor;
            ctx.fillText(lines[i].fullText, width / 2, by);
          }
        }
        ctx.restore();
      }
    }
    // 3. Persistent Logo / Watermark Overlay (Layer 4 — selection frame ONLY in Step 6 live preview, NEVER in export)
    if (options.logoOverlay && options.logoOverlay.enabled && options.logoImage) {
      drawLogoWatermark(ctx, options.logoImage, width, height, options.logoOverlay, {
        showSelectionFrame: Boolean(options.showLogoSelectionFrame),
        isDragging: Boolean(options.isDraggingLogo),
      });
    }
  }

  function cornerToLogoCoords(position = "top_right") {
    switch (String(position || "top_right")) {
      case "top_left":
        return { xPct: 0.05, yPct: 0.04 };
      case "bottom_left":
        return { xPct: 0.05, yPct: 0.96 };
      case "bottom_right":
        return { xPct: 0.95, yPct: 0.96 };
      case "top_right":
      default:
        return { xPct: 0.95, yPct: 0.04 };
    }
  }

  function resolveLogoNormalizedPos(logoOverlay = {}) {
    const rawX = logoOverlay.x_pct ?? logoOverlay.xPct;
    const rawY = logoOverlay.y_pct ?? logoOverlay.yPct;
    const hasX = rawX !== null && rawX !== undefined && rawX !== "" && Number.isFinite(Number(rawX));
    const hasY = rawY !== null && rawY !== undefined && rawY !== "" && Number.isFinite(Number(rawY));
    if (hasX && hasY) {
      return {
        hasExplicit: true,
        xPct: Math.min(1, Math.max(0, Number(rawX))),
        yPct: Math.min(1, Math.max(0, Number(rawY))),
      };
    }
    const fallback = cornerToLogoCoords(logoOverlay.position || "top_right");
    return {
      hasExplicit: false,
      xPct: fallback.xPct,
      yPct: fallback.yPct,
    };
  }

  function computeLogoDrawRect(canvasW, canvasH, imgW, imgH, logoOverlay = {}) {
    const cw = Math.max(16, finiteNum(canvasW, 1080));
    const ch = Math.max(16, finiteNum(canvasH, 1920));
    const iw = Math.max(1, finiteNum(imgW, 1));
    const ih = Math.max(1, finiteNum(imgH, 1));
    const sizePct = clampNum(logoOverlay.size_percent ?? logoOverlay.sizePercent ?? 14, 5, 40, 14);
    const marginPct = clampNum(logoOverlay.margin_percent ?? logoOverlay.marginPercent ?? 4, 1, 15, 4);
    const opacityPct = clampNum(logoOverlay.opacity ?? 90, 10, 100, 90);
    const pos = String(logoOverlay.position || "top_right");

    let w = cw * (sizePct / 100);
    let h = w * (ih / iw);
    const maxH = ch * 0.30;
    if (h > maxH) {
      const k = maxH / h;
      h = maxH;
      w *= k;
    }

    const availX = Math.max(0, cw - w);
    const availY = Math.max(0, ch - h);
    const norm = resolveLogoNormalizedPos(logoOverlay);
    let x;
    let y;

    if (norm.hasExplicit) {
      x = availX * norm.xPct;
      y = availY * norm.yPct;
    } else {
      const minDim = Math.min(cw, ch);
      const margin = Math.round(minDim * (marginPct / 100));
      x = cw - margin - w;
      y = margin;
      if (pos === "top_left") {
        x = margin;
        y = margin;
      } else if (pos === "bottom_left") {
        x = margin;
        y = ch - margin - h;
      } else if (pos === "bottom_right") {
        x = cw - margin - w;
        y = ch - margin - h;
      }
    }

    x = Math.max(0, Math.min(availX, x));
    y = Math.max(0, Math.min(availY, y));
    const xPct = availX > 0 ? Math.min(1, Math.max(0, x / availX)) : 0;
    const yPct = availY > 0 ? Math.min(1, Math.max(0, y / availY)) : 0;
    return {
      x: Math.round(x),
      y: Math.round(y),
      w: Math.max(1, Math.round(w)),
      h: Math.max(1, Math.round(h)),
      alpha: opacityPct / 100,
      xPct: Math.round(xPct * 10000) / 10000,
      yPct: Math.round(yPct * 10000) / 10000,
    };
  }

  function drawLogoWatermark(ctx, logoImage, width, height, logoOverlay = {}, previewOpts = {}) {
    if (!ctx || !logoImage || !logoOverlay || !logoOverlay.enabled) return null;
    const iw = Number(logoImage.naturalWidth || logoImage.videoWidth || logoImage.width || 0);
    const ih = Number(logoImage.naturalHeight || logoImage.videoHeight || logoImage.height || 0);
    if (!Number.isFinite(iw) || !Number.isFinite(ih) || iw <= 0 || ih <= 0) return null;
    const rect = computeLogoDrawRect(width, height, iw, ih, logoOverlay);
    ctx.save();
    ctx.globalAlpha = rect.alpha;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(logoImage, rect.x, rect.y, rect.w, rect.h);
    ctx.restore();

    // Discreet interactive selection guide — ONLY drawn in Step 6 live preview, NEVER during export
    if (previewOpts && previewOpts.showSelectionFrame) {
      const scale = Math.max(0.5, Math.min(width, height) / 1080);
      const pad = Math.max(4, Math.round(6 * scale));
      const bx = Math.max(2, rect.x - pad);
      const by = Math.max(2, rect.y - pad);
      const bw = Math.min(width - bx - 2, rect.w + pad * 2);
      const bh = Math.min(height - by - 2, rect.h + pad * 2);
      const handleSize = Math.max(8, Math.round(11 * scale));

      ctx.save();
      ctx.globalAlpha = 1;
      ctx.lineWidth = Math.max(2, Math.round(3 * scale));
      ctx.strokeStyle = "rgba(255,255,255,0.88)";
      ctx.strokeRect(bx, by, bw, bh);

      ctx.strokeStyle = previewOpts.isDragging ? "#60CDFF" : "#0078D4";
      ctx.lineWidth = Math.max(2, Math.round(2.5 * scale));
      if (typeof ctx.setLineDash === "function") {
        ctx.setLineDash([Math.round(10 * scale), Math.round(6 * scale)]);
      }
      ctx.strokeRect(bx, by, bw, bh);
      if (typeof ctx.setLineDash === "function") {
        ctx.setLineDash([]);
      }

      // Corner handles
      const corners = [
        [bx, by],
        [bx + bw, by],
        [bx, by + bh],
        [bx + bw, by + bh],
      ];
      ctx.fillStyle = "#FFFFFF";
      ctx.strokeStyle = "#0078D4";
      ctx.lineWidth = Math.max(1.5, Math.round(2 * scale));
      for (const [cx, cy] of corners) {
        const half = handleSize / 2;
        ctx.fillRect(cx - half, cy - half, handleSize, handleSize);
        ctx.strokeRect(cx - half, cy - half, handleSize, handleSize);
      }
      ctx.restore();
    }
    return rect;
  }

  function composeVideoAndOverlay(ctx, videoSource, currentTime, options = {}) {
    if (!ctx) return;
    const width = Math.max(16, finiteNum(options.width, 1080));
    const height = Math.max(16, finiteNum(options.height, 1920));
    drawVideoFrame(ctx, videoSource, width, height, {
      aspectRatio: options.aspectRatio || "9:16",
      cropPosition: options.cropPosition || "center",
      cropOffsetPercent: options.cropOffsetPercent ?? null,
      backgroundFillMode: options.backgroundFillMode || "blur",
      rotation: options.rotation || 0,
    });
    renderOverlayFrame(ctx, currentTime, { ...options, width, height, clear: false });
  }

  const exported = {
    ARABIC_CHAR_RE,
    TITLE_PRESET_SPECS,
    stripPunctuationWord,
    buildCanvasCues,
    ensureCanvasFontReady,
    preloadFontsForStyle,
    getVideoSourceDimensions,
    normalizeRotation,
    resolveCropOffsetPercent,
    isNarrowFor16x9,
    computeVideoDrawRect,
    computeCoverDrawRect,
    drawVideoFrame,
    layoutWrappedCanvasLines,
    cornerToLogoCoords,
    resolveLogoNormalizedPos,
    computeLogoDrawRect,
    drawLogoWatermark,
    renderOverlayFrame,
    composeVideoAndOverlay,
  };

  window.ClipFlowCompositor = exported;
  window.ClipFlowCanvas = exported;
})();
