"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const HTML_PATH = path.join(ROOT, "frontend", "templates", "index.html");
const LOCAL_STORE_JS_PATH = path.join(ROOT, "frontend", "static", "js", "local_renders_store.js");
const COMPOSITOR_JS_PATH = path.join(ROOT, "frontend", "static", "js", "canvas_compositor.js");
const RENDERER_JS_PATH = path.join(ROOT, "frontend", "static", "js", "browser_renderer.js");
const STUDIO_JS_PATH = path.join(ROOT, "frontend", "static", "js", "studio_flow.js");
const MP4BOX_PATH = path.join(ROOT, "frontend", "static", "js", "vendor", "mp4box.all.min.js");
const MP4MUXER_PATH = path.join(ROOT, "frontend", "static", "js", "vendor", "mp4-muxer.js");
const LEGACY_JS_PATH = path.join(ROOT, "frontend", "static", "js", "project.js");

const htmlSource = fs.readFileSync(HTML_PATH, "utf8");
const localStoreSource = fs.readFileSync(LOCAL_STORE_JS_PATH, "utf8");
const compositorSource = fs.readFileSync(COMPOSITOR_JS_PATH, "utf8");
const rendererSource = fs.readFileSync(RENDERER_JS_PATH, "utf8");
const jsSource = fs.readFileSync(STUDIO_JS_PATH, "utf8");

/* ---------- 1. Legacy Removal, Script Order & HTML/JS DOM 1:1 Parity ---------- */
function testLegacyRemovalAndDomParity() {
  assert.equal(
    fs.existsSync(LEGACY_JS_PATH),
    false,
    "Legacy frontend/static/js/project.js must be deleted.",
  );
  assert.equal(fs.existsSync(MP4BOX_PATH), true, "Vendored mp4box.all.min.js must exist.");
  assert.equal(fs.existsSync(MP4MUXER_PATH), true, "Vendored mp4-muxer.js must exist.");
  assert.equal(fs.existsSync(LOCAL_STORE_JS_PATH), true, "local_renders_store.js must exist.");
  assert.match(htmlSource, /<html\s+lang="ar"\s+dir="rtl">/u, "HTML must default to Arabic RTL.");
  assert.match(htmlSource, /\/static\/js\/vendor\/mp4box\.all\.min\.js/u, "HTML must load vendored mp4box.");
  assert.match(htmlSource, /\/static\/js\/vendor\/mp4-muxer\.js/u, "HTML must load vendored mp4-muxer.");
  assert.match(htmlSource, /\/static\/js\/local_renders_store\.js/u, "HTML must load local_renders_store.js.");
  assert.match(htmlSource, /\/static\/js\/canvas_compositor\.js/u, "HTML must load canvas_compositor.js.");
  assert.match(htmlSource, /\/static\/js\/browser_renderer\.js/u, "HTML must load browser_renderer.js.");
  assert.match(htmlSource, /\/static\/js\/studio_flow\.js/u, "HTML must load studio_flow.js.");
  assert.doesNotMatch(htmlSource, /project\.js/u, "HTML must not reference legacy project.js.");
  assert.doesNotMatch(htmlSource, /simple-workspace/u, "HTML must not contain legacy simple-workspace.");

  // Script load order check: vendor -> local_renders_store -> compositor -> browser_renderer -> studio_flow
  const idxMp4Box = htmlSource.indexOf("vendor/mp4box.all.min.js");
  const idxMp4Mux = htmlSource.indexOf("vendor/mp4-muxer.js");
  const idxStore = htmlSource.indexOf("local_renders_store.js");
  const idxComp = htmlSource.indexOf("canvas_compositor.js");
  const idxRend = htmlSource.indexOf("browser_renderer.js");
  const idxStudio = htmlSource.indexOf("studio_flow.js");
  assert.ok(
    idxMp4Box < idxStore && idxMp4Mux < idxStore && idxStore < idxComp && idxComp < idxRend && idxRend < idxStudio,
    "Frontend scripts must load in dependency order: vendor -> local_renders_store -> compositor -> browser_renderer -> studio_flow.",
  );

  // Boot loader + review audio element + home hidden by default to prevent F5 flash
  assert.match(htmlSource, /id="flow-boot-loader"/u, "HTML must contain #flow-boot-loader.");
  assert.match(htmlSource, /<audio\s+id="flow-review-audio"/u, "HTML must contain dedicated #flow-review-audio.");
  assert.match(htmlSource, /<section\s+id="flow-home-view"[^>]*\bhidden\b/u, "#flow-home-view must start hidden until boot resolves.");

  const htmlIds = [...htmlSource.matchAll(/\bid="([^"]+)"/gu)].map((m) => m[1]);
  const counts = new Map();
  for (const id of htmlIds) counts.set(id, (counts.get(id) || 0) + 1);
  const duplicates = [...counts.entries()].filter(([, c]) => c > 1).map(([id]) => id);
  assert.deepEqual(duplicates, [], `Duplicate HTML IDs found: ${duplicates.join(", ")}`);

  const htmlIdSet = new Set(htmlIds);
  const jsIds = new Set();
  for (const src of [localStoreSource, compositorSource, rendererSource, jsSource]) {
    for (const m of src.matchAll(/\$\("([^"]+)"\)/gu)) jsIds.add(m[1]);
    for (const m of src.matchAll(/getElementById\("([^"]+)"\)/gu)) jsIds.add(m[1]);
  }
  const missing = [...jsIds].filter((id) => !htmlIdSet.has(id));
  assert.deepEqual(missing, [], `IDs referenced in JS missing from index.html: ${missing.join(", ")}`);
  assert.ok(htmlIds.length >= 40, `Expected at least 40 flow-* IDs in index.html, got ${htmlIds.length}.`);
}

/* ---------- 2. Bilingual i18n Parity (AR default RTL + IT LTR) ---------- */
function testBilingualI18nParity() {
  const start = jsSource.indexOf("const I18N = {");
  const end = jsSource.indexOf("\n  function getSavedLang(", start);
  assert.notEqual(start, -1, "I18N block not found.");
  assert.notEqual(end, -1, "getSavedLang boundary not found.");
  const sandbox = {};
  vm.runInNewContext(`${jsSource.slice(start, end)}\nthis.I18N = I18N;`, sandbox);
  const { ar, it } = sandbox.I18N;
  assert.equal(ar.dir, "rtl", "Arabic must be RTL.");
  assert.equal(it.dir, "ltr", "Italian must be LTR.");

  const arKeys = Object.keys(ar).sort();
  const itKeys = Object.keys(it).sort();
  const missingInIt = arKeys.filter((k) => !(k in it));
  const missingInAr = itKeys.filter((k) => !(k in ar));
  assert.deepEqual(missingInIt, [], `Keys missing in I18N.it: ${missingInIt.join(", ")}`);
  assert.deepEqual(missingInAr, [], `Keys missing in I18N.ar: ${missingInAr.join(", ")}`);

  for (const key of arKeys) {
    assert.equal(
      typeof ar[key],
      typeof it[key],
      `Type mismatch for i18n key '${key}': ar=${typeof ar[key]} vs it=${typeof it[key]}`,
    );
  }
  assert.doesNotMatch(jsSource, /Prepara i testi del video/u, "Step 3 must not contain manual prepare-texts button.");
}

/* ---------- 3. Shared Canvas Compositor 1:1 Engine Tests ---------- */
function createMockCanvasContext() {
  const calls = [];
  const ctx = {
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineJoin: "miter",
    direction: "ltr",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    shadowColor: "",
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    shadowBlur: 0,
    save() { calls.push(["save"]); },
    restore() { calls.push(["restore"]); },
    clearRect(x, y, w, h) { calls.push(["clearRect", x, y, w, h]); },
    fillRect(x, y, w, h) { calls.push(["fillRect", x, y, w, h, this.fillStyle]); },
    rect(x, y, w, h) { calls.push(["rect", Math.round(x), Math.round(y), Math.round(w), Math.round(h)]); },
    clip() { calls.push(["clip"]); },
    translate(x, y) { calls.push(["translate", Math.round(x), Math.round(y)]); },
    rotate(rad) { calls.push(["rotate", Math.round((rad * 180) / Math.PI)]); },
    drawImage(src, ...args) {
      calls.push(["drawImage", ...args.map((n) => Math.round(n))]);
    },
    beginPath() { calls.push(["beginPath"]); },
    moveTo(x, y) { calls.push(["moveTo", x, y]); },
    lineTo(x, y) { calls.push(["lineTo", x, y]); },
    quadraticCurveTo(cpx, cpy, x, y) { calls.push(["quadraticCurveTo", cpx, cpy, x, y]); },
    closePath() { calls.push(["closePath"]); },
    fill() { calls.push(["fill", this.fillStyle]); },
    fillText(text, x, y) { calls.push(["fillText", text, Math.round(x), Math.round(y), this.fillStyle, this.direction]); },
    strokeText(text, x, y) { calls.push(["strokeText", text, Math.round(x), Math.round(y)]); },
    measureText(text) {
      const m = /(\d+(?:\.\d+)?)px/.exec(this.font);
      const px = m ? Number(m[1]) : 40;
      return {
        width: String(text || "").length * px * 0.52,
        actualBoundingBoxAscent: px * 0.72,
        actualBoundingBoxDescent: px * 0.24,
        fontBoundingBoxAscent: px * 0.86,
        fontBoundingBoxDescent: px * 0.28,
      };
    },
  };
  return { ctx, calls };
}

function loadCanvasCompositor() {
  const sandbox = { window: {} };
  vm.runInNewContext(compositorSource, sandbox);
  assert.ok(sandbox.window.ClipFlowCompositor, "window.ClipFlowCompositor must be exported.");
  assert.equal(sandbox.window.ClipFlowCanvas, sandbox.window.ClipFlowCompositor, "window.ClipFlowCanvas alias must point to ClipFlowCompositor.");
  return sandbox.window.ClipFlowCompositor;
}

function testCanvasCompositorParity() {
  const {
    stripPunctuationWord,
    buildCanvasCues,
    getVideoSourceDimensions,
    computeVideoDrawRect,
    drawVideoFrame,
    layoutWrappedCanvasLines,
    renderOverlayFrame,
    composeVideoAndOverlay,
  } = loadCanvasCompositor();

  // Fix 3: Full punctuation stripping (. , ; : ! ? ؟ ، ؛ … " « » ( ) [ ]) + Italian apostrophes preserved
  assert.equal(stripPunctuationWord("ciao,", true), "ciao");
  assert.equal(stripPunctuationWord("النهاردة،", true), "النهاردة");
  assert.equal(stripPunctuationWord("أهلاً...", true), "أهلاً");
  assert.equal(stripPunctuationWord("إزاي؟", true), "إزاي");
  assert.equal(stripPunctuationWord("نعم؛", true), "نعم");
  assert.equal(stripPunctuationWord("davvero?!", true), "davvero");
  assert.equal(stripPunctuationWord("come stai?", true), "come stai");
  assert.equal(stripPunctuationWord("\"«(prova)»\" [test]!", true), "prova test");
  assert.equal(stripPunctuationWord("l'amore!", true), "l'amore");
  assert.equal(stripPunctuationWord("un'altra?", true), "un'altra");
  assert.equal(stripPunctuationWord("c'è...", true), "c'è");
  assert.equal(stripPunctuationWord("Ciao ,   come   stai ?", true), "Ciao come stai");
  assert.equal(stripPunctuationWord("...", true), "");
  assert.equal(stripPunctuationWord("؟!", true), "");
  assert.equal(stripPunctuationWord("ciao,", false), "ciao,");
  assert.equal(stripPunctuationWord("إزاي؟", false), "إزاي؟");

  // Fix 1: VideoFrame source dimensions (displayWidth/displayHeight & codedWidth/codedHeight without videoWidth/videoHeight)
  assert.deepEqual(
    { ...getVideoSourceDimensions({ displayWidth: 1920, displayHeight: 1080 }) },
    { srcW: 1920, srcH: 1080 },
  );
  assert.deepEqual(
    { ...getVideoSourceDimensions({ codedWidth: 1280, codedHeight: 720 }) },
    { srcW: 1280, srcH: 720 },
  );
  assert.deepEqual(
    { ...getVideoSourceDimensions({ videoWidth: 640, videoHeight: 360 }) },
    { srcW: 640, srcH: 360 },
  );
  const vfDraw = createMockCanvasContext();
  drawVideoFrame(vfDraw.ctx, { displayWidth: 1920, displayHeight: 1080 }, 1080, 1920, { aspectRatio: "9:16", cropPosition: "center" });
  const vfDrawCall = vfDraw.calls.find((c) => c[0] === "drawImage");
  assert.ok(vfDrawCall, "drawVideoFrame must draw VideoFrame using displayWidth/displayHeight.");
  assert.equal(vfDrawCall[3], 608, "9:16 center crop from 1920x1080 VideoFrame must crop 608px wide.");
  assert.equal(vfDrawCall[4], 1080);

  // Invalid 0x0 video source must throw explicitly instead of silently rendering black
  const silentErrCtx = createMockCanvasContext();
  const origConsoleError = console.error;
  console.error = () => {};
  try {
    assert.throws(
      () => drawVideoFrame(silentErrCtx.ctx, { displayWidth: 0, displayHeight: 0 }, 1080, 1920),
      /dimensioni sorgente non valide/u,
      "drawVideoFrame must throw explicit error when source dimensions are 0x0.",
    );
  } finally {
    console.error = origConsoleError;
  }

  // Rotated smartphone VideoFrame (90 deg CW: 1920x1080 sensor -> 1080x1920 portrait)
  const rotDraw = createMockCanvasContext();
  drawVideoFrame(rotDraw.ctx, { displayWidth: 1920, displayHeight: 1080 }, 1080, 1920, { aspectRatio: "9:16", cropPosition: "center", rotation: 90 });
  assert.ok(rotDraw.calls.some((c) => c[0] === "rotate" && c[1] === 90), "90-degree rotated video must apply canvas rotation.");
  assert.ok(rotDraw.calls.some((c) => c[0] === "drawImage"), "Rotated video must invoke drawImage.");

  // Video crop geometry parity with FFmpeg (16:9 source -> 9:16 crop left/center/right; 16:9 letterbox)
  const cropCenter = computeVideoDrawRect(1920, 1080, 1080, 1920, "9:16", "center");
  assert.equal(Math.round(cropCenter.sw), 608);
  assert.equal(cropCenter.sh, 1080);
  assert.equal(Math.round(cropCenter.sx), 656);
  const cropLeft = computeVideoDrawRect(1920, 1080, 1080, 1920, "9:16", "left");
  assert.equal(cropLeft.sx, 0);
  const cropRight = computeVideoDrawRect(1920, 1080, 1080, 1920, "9:16", "right");
  assert.equal(Math.round(cropRight.sx + cropRight.sw), 1920);
  const fit16x9 = computeVideoDrawRect(1080, 1920, 1920, 1080, "16:9", "center");
  assert.equal(fit16x9.dh, 1080);
  assert.ok(fit16x9.dx > 0 && fit16x9.dw < 1920, "Vertical source in 16:9 must pillarbox centered.");

  // Continuous crop_offset_percent (0%, 25%, 50%, 100%) on 1920x1080 -> 9:16
  const cropW1920 = 1080 * (1080 / 1920);
  const maxSx1920 = 1920 - cropW1920;
  for (const pct of [0, 25, 50, 100]) {
    const rPct = computeVideoDrawRect(1920, 1080, 1080, 1920, "9:16", "center", pct);
    assert.ok(
      Math.abs(rPct.sx - maxSx1920 * (pct / 100)) < 1e-4,
      `crop_offset_percent=${pct}% must yield proportional sx.`,
    );
  }

  // Blurred Fill (background_fill_mode="blur") vs Black Bars ("black") for vertical 1080x1920 -> 16:9
  const blurMock = createMockCanvasContext();
  drawVideoFrame(blurMock.ctx, { displayWidth: 1080, displayHeight: 1920 }, 1920, 1080, {
    aspectRatio: "16:9",
    cropPosition: "center",
    backgroundFillMode: "blur",
  });
  const blurDraws = blurMock.calls.filter((c) => c[0] === "drawImage");
  assert.equal(blurDraws.length, 2, "Blurred 16:9 fill on vertical source must draw blurred cover background + sharp centered foreground.");
  assert.ok(
    blurMock.calls.some((c) => c[0] === "fillRect" && c[5] === "rgba(0,0,0,0.28)"),
    "Blurred 16:9 fill must apply rgba(0,0,0,0.28) darkening veil.",
  );

  const blackMock = createMockCanvasContext();
  drawVideoFrame(blackMock.ctx, { displayWidth: 1080, displayHeight: 1920 }, 1920, 1080, {
    aspectRatio: "16:9",
    cropPosition: "center",
    backgroundFillMode: "black",
  });
  const blackDraws = blackMock.calls.filter((c) => c[0] === "drawImage");
  assert.equal(blackDraws.length, 1, "Black-bars 16:9 mode must draw only the centered foreground.");

  // Chunking & proportional distribution
  const cues = buildCanvasCues(
    [
      {
        id: "seg-1",
        start: 0.0,
        end: 6.0,
        ar: "تعالوا، النهاردة بقى نعمل وصفة حلوة.",
        it: "Oggi vi preparo una ricetta buonissima.",
      },
    ],
    { max_words_per_cue: 3, strip_punctuation: true },
  );
  assert.equal(cues.length, 2, "6 Arabic words with max_words_per_cue=3 must split into 2 cues.");
  assert.deepEqual([...cues[0].arWords], ["تعالوا", "النهاردة", "بقى"]);
  assert.deepEqual([...cues[1].arWords], ["نعمل", "وصفة", "حلوة"]);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[0].end, 3);
  assert.equal(cues[1].start, 3);
  assert.equal(cues[1].end, 6);

  const baseStyle = {
    font_family: "Cairo",
    arabic_font_size: 100,
    italian_font_size: 100,
    bold: true,
    text_color: "#FFFFFF",
    highlight_color: "#FFE600",
    outline_color: "#101010",
    outline_width: 2,
    vertical_position: 10,
    language_mode: "both_it_top",
    max_words_per_cue: 3,
    highlight_mode: "none",
    highlight_target: "ar",
    strip_punctuation: true,
    box_mode: "per_word",
    box_color: "#B061FF",
    box_line_color: "#14141A",
    box_opacity: 100,
    box_padding_x: 10,
    box_padding_y: 4,
    box_radius: 10,
    shadow_opacity: 65,
    shadow_distance: 2,
  };

  for (const boxMode of ["per_word", "full_line", "full_plus_word", "none"]) {
    const { ctx, calls } = createMockCanvasContext();
    renderOverlayFrame(ctx, 1.5, {
      width: 1080,
      height: 1920,
      cues,
      style: { ...baseStyle, box_mode: boxMode },
      titleOverlay: { enabled: true, text: "اسمع هذه الكلمات", preset: "reels_pill", duration_seconds: 4, top_margin_percent: 12 },
      trimStart: null,
      trimEnd: null,
      videoDuration: 10,
    });
    const textCalls = calls.filter((c) => c[0] === "fillText");
    assert.ok(textCalls.length >= 3, `Expected IT + AR + Title fillText calls for box_mode=${boxMode}`);
    assert.ok(textCalls.some((c) => c[1].includes("النهاردة") && c[5] === "rtl"), "Arabic cue must render RTL.");
    assert.ok(textCalls.some((c) => c[1].includes("اسمع") && c[5] === "rtl"), "Arabic title hook must render RTL.");
    const fillCalls = calls.filter((c) => c[0] === "fill");
    if (boxMode !== "none") {
      assert.ok(fillCalls.length >= 2, `Expected pill + title boxes filled for box_mode=${boxMode}`);
    }
  }

  // Title Hook disappears after duration_seconds within trimmed window
  for (const preset of ["top_banner", "reels_pill", "yellow_impact", "dark_glass", "minimal_bold"]) {
    const inside = createMockCanvasContext();
    renderOverlayFrame(inside.ctx, 11.0, {
      width: 1080,
      height: 1920,
      cues: [],
      style: baseStyle,
      titleOverlay: { enabled: true, text: "Hook Title", preset, duration_seconds: 3, top_margin_percent: 12 },
      trimStart: 10.0,
      trimEnd: 40.0,
      videoDuration: 60,
    });
    assert.ok(
      inside.calls.some((c) => c[0] === "fillText" && c[1] === "Hook Title"),
      `Preset ${preset} should draw title at clipTime=1s.`,
    );

    const outside = createMockCanvasContext();
    renderOverlayFrame(outside.ctx, 15.0, {
      width: 1080,
      height: 1920,
      cues: [],
      style: baseStyle,
      titleOverlay: { enabled: true, text: "Hook Title", preset, duration_seconds: 3, top_margin_percent: 12 },
      trimStart: 10.0,
      trimEnd: 40.0,
      videoDuration: 60,
    });
    assert.equal(
      outside.calls.some((c) => c[0] === "fillText" && c[1] === "Hook Title"),
      false,
      `Preset ${preset} must hide title after duration_seconds.`,
    );
  }

  // Defensive safety on transient NaN / empty inputs during rapid editing
  const nanRes = createMockCanvasContext();
  renderOverlayFrame(nanRes.ctx, 1.5, {
    width: 1080,
    height: 1920,
    cues,
    style: { ...baseStyle, arabic_font_size: "", box_radius: Number.NaN, outline_width: undefined },
    titleOverlay: { enabled: true, text: "Test", preset: "top_banner", duration_seconds: "", top_margin_percent: Number.NaN },
    trimStart: Number.NaN,
    trimEnd: null,
    videoDuration: 10,
  });
  assert.ok(nanRes.calls.some((c) => c[0] === "fillText"), "Compositor must recover cleanly from NaN/empty intermediate values.");

  // Fix 2: Balanced word-wrapping (WrapStyle: 0) on large font 160 in 9:16 (maxLineWidth = floor(1080 * 0.88) = 950)
  const wrapMock = createMockCanvasContext();
  wrapMock.ctx.font = "700 128px Cairo";
  const wrappedLines = layoutWrappedCanvasLines(
    wrapMock.ctx,
    ["Oggi", "vi", "preparo", "tutto"],
    900,
    false,
  );
  assert.equal(wrappedLines.length, 2, "4 wide words at 128px must wrap into 2 balanced lines within 900px.");
  assert.deepEqual([...wrappedLines[0].words], ["Oggi", "vi"]);
  assert.deepEqual([...wrappedLines[1].words], ["preparo", "tutto"]);
  for (const ln of wrappedLines) {
    assert.ok(ln.totalWidth <= 900, `Wrapped line '${ln.fullText}' (${ln.totalWidth}) must not exceed maxLineWidth.`);
  }

  // Full renderOverlayFrame with font 160 + 5 words (IT + AR) must wrap cleanly into multiple lines without vertical overlap
  const bigCues = buildCanvasCues(
    [
      {
        id: "seg-big",
        start: 0,
        end: 5,
        it: "Oggi parliamo dell'amore davvero importante?",
        ar: "النهاردة بنتكلم عن حاجة مهمة جداً؟",
      },
    ],
    { max_words_per_cue: 5, strip_punctuation: true },
  );
  assert.ok(!bigCues[0].itWords.join(" ").includes("?"), "Question mark must be stripped from Italian cue.");
  assert.ok(bigCues[0].itWords.join(" ").includes("dell'amore"), "Italian apostrophe must be preserved in cue.");
  assert.ok(!bigCues[0].arWords.join(" ").includes("؟"), "Arabic question mark must be stripped from Arabic cue.");

  const wrapRender = createMockCanvasContext();
  renderOverlayFrame(wrapRender.ctx, 2.5, {
    width: 1080,
    height: 1920,
    cues: bigCues,
    style: { ...baseStyle, arabic_font_size: 160, italian_font_size: 160, box_mode: "per_word" },
    titleOverlay: null,
    videoDuration: 5,
  });
  const wrapTexts = wrapRender.calls.filter((c) => c[0] === "fillText");
  assert.ok(wrapTexts.length >= 4, `Expected multi-line wrapped IT + AR fillText calls at font 160, got ${wrapTexts.length}.`);
  const ys = wrapTexts.map((c) => c[3]);
  for (let i = 1; i < ys.length; i += 1) {
    assert.ok(ys[i] - ys[i - 1] >= 120, `Wrapped subtitle rows must not overlap vertically (y[${i - 1}]=${ys[i - 1]}, y[${i}]=${ys[i]}).`);
  }

  // Single giant word wider than maxLineWidth must auto-scale font temporarily so it never clips
  const giantCue = [{ segId: "g1", start: 0, end: 3, itWords: ["straordinariamentevelocissimo"], arWords: [] }];
  const giantRender = createMockCanvasContext();
  renderOverlayFrame(giantRender.ctx, 1.0, {
    width: 1080,
    height: 1920,
    cues: giantCue,
    style: { ...baseStyle, language_mode: "it_only", italian_font_size: 164, box_mode: "per_word" },
    titleOverlay: null,
    videoDuration: 3,
  });
  assert.ok(giantRender.calls.some((c) => c[0] === "fillText" && c[1] === "straordinariamentevelocissimo"), "Giant single word must still render after auto-scaling.");

  // Full video+overlay composition used by WebCodecs browser renderer
  const composed = createMockCanvasContext();
  composeVideoAndOverlay(composed.ctx, { displayWidth: 1920, displayHeight: 1080 }, 1.5, {
    width: 1080,
    height: 1920,
    aspectRatio: "9:16",
    cropPosition: "center",
    cues,
    style: baseStyle,
    titleOverlay: { enabled: true, text: "Hook", preset: "top_banner", duration_seconds: 4, top_margin_percent: 12 },
    trimStart: 0,
    trimEnd: 10,
    videoDuration: 10,
  });
  assert.ok(composed.calls.some((c) => c[0] === "fillRect"), "composeVideoAndOverlay must clear canvas with black.");
  assert.ok(composed.calls.some((c) => c[0] === "drawImage"), "composeVideoAndOverlay must draw video frame.");
  assert.ok(composed.calls.some((c) => c[0] === "fillText"), "composeVideoAndOverlay must draw subtitles/title on top.");
}

/* ---------- 4. Browser Renderer (WebCodecs) Unit Tests ---------- */
async function testBrowserRendererHelpers() {
  const sandbox = { window: { setTimeout } };
  vm.runInNewContext(rendererSource, sandbox);
  const br = sandbox.window.ClipFlowBrowserRenderer;
  assert.ok(br, "window.ClipFlowBrowserRenderer must be exported.");
  assert.equal(typeof br.canRenderInBrowser, "function");
  assert.equal(typeof br.buildDuckingSchedule, "function");
  assert.equal(typeof br.renderVideoInBrowser, "function");

  // Graceful unsupported detection when WebCodecs APIs are absent
  const caps = await br.canRenderInBrowser();
  assert.equal(caps.supported, false, "canRenderInBrowser must return supported: false without WebCodecs globals.");
  assert.ok(caps.reason && caps.reason.length > 0, "Unsupported capability must include a readable reason.");

  // BrowserRenderError flags
  const errUnsup = new br.BrowserRenderError("codec", { unsupported: true });
  assert.equal(errUnsup.unsupported, true);
  assert.equal(errUnsup.aborted, false);

  // Rotation matrix extraction (ISO 14496-12 tkhd.matrix)
  assert.equal(br.extractTrackRotation({ matrix: [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824] }), 0);
  assert.equal(br.extractTrackRotation({ matrix: [0, 65536, 0, -65536, 0, 0, 0, 0, 1073741824] }), 90);
  assert.equal(br.extractTrackRotation({ matrix: [-65536, 0, 0, 0, -65536, 0, 0, 0, 1073741824] }), 180);
  assert.equal(br.extractTrackRotation({ matrix: [0, -65536, 0, 65536, 0, 0, 0, 0, 1073741824] }), 270);

  // Quality bitrate presets & estimated output size (MB)
  assert.equal(br.resolveQualityBitrate("preview"), 2_500_000);
  assert.equal(br.resolveQualityBitrate("balanced"), 4_000_000);
  assert.equal(br.resolveQualityBitrate("high"), 6_000_000);
  const est60 = br.estimateRenderSizeBytes(60, "balanced");
  assert.ok(est60 > 30_000_000 && est60 < 32_000_000, `Expected ~31MB for 60s balanced, got ${est60}`);

  // Local OPFS/IndexedDB Renders Store module exports & safe fallback when indexedDB is absent
  const storeSandbox = { window: {}, navigator: {} };
  vm.runInNewContext(localStoreSource, storeSandbox);
  const store = storeSandbox.window.ClipFlowLocalRenders;
  assert.ok(store, "window.ClipFlowLocalRenders must be exported.");
  assert.equal(store.isSupported(), false, "isSupported() must return false when indexedDB is unavailable.");
  assert.deepEqual([...await store.listRenders("p1")], []);
  assert.equal(await store.saveRender({ projectId: "p1", filename: "a.mp4", blob: { size: 100 } }), null);

  // Ducking schedule merging, strength gains, and fade clamping
  const sched = br.buildDuckingSchedule(
    [
      { start: 10.0, end: 12.0 },
      { start: 12.15, end: 14.0 }, // gap 0.15s <= 0.25s -> merges into [0, 4]
      { start: 16.0, end: 19.0 },  // separate interval [6, 9]
    ],
    10.0,
    20.0,
    { music_volume: 0.4, ducking_enabled: true, ducking_strength: "medium", fade_in_seconds: 1.5, fade_out_seconds: 8.0 },
  );
  assert.equal(sched.intervals.length, 2, "Adjacent speech segments <=0.25s must merge.");
  assert.deepEqual([...sched.intervals[0]], [0, 4]);
  assert.deepEqual([...sched.intervals[1]], [6, 9]);
  assert.ok(Math.abs(sched.baseVolume - 0.4) < 1e-6);
  assert.ok(Math.abs(sched.duckVolume - 0.4 * 0.32) < 1e-6, "Medium ducking must apply 0.32 multiplier.");
  assert.equal(sched.fadeIn, 1.5);
  assert.equal(sched.fadeOut, 5.0, "fadeOut must clamp to half clip duration.");

  const noDuck = br.buildDuckingSchedule(
    [{ start: 0, end: 5 }],
    0,
    10,
    { music_volume: 0.3, ducking_enabled: false },
  );
  assert.ok(Math.abs(noDuck.duckVolume - 0.3) < 1e-6, "Disabled ducking must keep full music volume.");
}

/* ---------- 5. Approval Gate Order & 4 Bug Fixes + WebCodecs Wiring ---------- */
async function testOrderedApprovalsAndArchitectureGuards() {
  const start = jsSource.indexOf("async function approveAllGroups(");
  const end = jsSource.indexOf("\n  function rebuildCanvasCues(", start);
  assert.notEqual(start, -1, "approveAllGroups not found.");
  assert.notEqual(end, -1, "rebuildCanvasCues not found.");

  const calls = [];
  const sandbox = {
    api: async (url, opts) => {
      calls.push({ url, method: (opts && opts.method) || "GET", body: opts && opts.body ? JSON.parse(opts.body) : null });
      return { approvals: { transcript: "ai_draft", translation: "reviewed", metadata: "approved" } };
    },
  };
  vm.runInNewContext(`${jsSource.slice(start, end)}\nthis.approveAllGroups = approveAllGroups;`, sandbox);
  await sandbox.approveAllGroups("proj-1", "med-1");

  const puts = calls.filter((c) => c.method === "PUT").map((c) => `${c.body.item}:${c.body.status}`);
  assert.deepEqual(
    puts,
    ["transcript:reviewed", "transcript:approved", "translation:approved"],
    "approveAllGroups must step ai_draft->reviewed->approved, reviewed->approved, and skip approved.",
  );

  // Core navigation, background pipeline & player invariants
  assert.match(jsSource, /if \(!S\.project && !S\.draftName\.trim\(\)\) \{ toast\(T\("toast_write_name_first"\)\); return; \}/u);
  assert.match(jsSource, /save_to_library:\s*false/u, "PC MP3 download must pass save_to_library: false.");
  assert.match(jsSource, /\/api\/downloads\/\$\{done\.id\}\/file/u, "Downloader must use /api/downloads/{id}/file.");
  assert.match(jsSource, /\/api\/projects\/\$\{S\.projectId\}\/source-media\/\$\{S\.mediaId\}\/stream/u, "Live stage must stream source video.");
  assert.match(jsSource, /\/api\/fonts\/files\//u, "Canvas FontFace loader must fetch /api/fonts/files/{filename}.");
  assert.match(jsSource, /window\.history\.replaceState/u, "Navigation must sync URL with history.replaceState.");
  assert.match(jsSource, /window\.addEventListener\("popstate"/u, "Navigation must handle popstate.");
  assert.match(jsSource, /const BG_JOBS = new Map\(\);/u, "Background jobs must be decoupled in BG_JOBS Map.");
  assert.match(jsSource, /\/skip-translation/u, "No-translation option must call /skip-translation endpoint.");
  assert.match(jsSource, /\/active-jobs/u, "Refresh/background recovery must query /active-jobs.");
  assert.match(jsSource, /<div class="flow-player-bar" dir="ltr">/u, "Player timeline must force dir='ltr'.");
  assert.match(jsSource, /data-action="stage-skip" data-delta="-5"/u, "Player must have -5s skip button.");
  assert.match(jsSource, /data-action="stage-skip" data-delta="5"/u, "Player must have +5s skip button.");
  assert.doesNotMatch(jsSource, /<details\b/u, "Step 4 must NOT hide settings inside <details> accordions.");
  assert.match(jsSource, /data-text-card=/u, "Synced text editor must render clickable segment cards.");
  assert.match(jsSource, /function syncActiveTextCard\(/u, "Player must live-highlight active text card.");

  // Fix 1: Rapid Canvas settings — single RAF loop, FontFace cache + seq, debounced AbortController settings save, control-only DOM patch
  assert.match(jsSource, /const CanvasLoop = \{/u, "Must use singleton CanvasLoop for single RAF.");
  assert.match(jsSource, /const loadedFontsCache = new Map\(\);/u, "Must cache loaded FontFace promises in loadedFontsCache.");
  assert.match(jsSource, /fontLoadSeq/u, "Font loader must guard against rapid-switch races with fontLoadSeq.");
  assert.match(jsSource, /new window\.AbortController\(\)/u, "saveSettings must cancel stale PUT requests via AbortController.");
  assert.match(jsSource, /function patchStepControls\(/u, "Must patch only step controls without recreating <video>/<canvas>.");

  // Fix 2: Instant audio preview in Text Review using /audio
  assert.match(jsSource, /\/source-media\/\$\{mediaId\}\/audio/u, "Review audio must preload from /audio endpoint.");
  assert.match(jsSource, /function playReviewSegment\(/u, "Must expose playReviewSegment for instant segment listening.");
  assert.match(jsSource, /function stopReviewAudio\(/u, "Must expose stopReviewAudio to avoid overlapping audio.");

  // Fix 3: Deterministic F5 boot (boot loader + hydrateMediaState)
  assert.match(jsSource, /function hideBootLoader\(/u, "Boot loader must stay visible until route hydration completes.");
  assert.match(jsSource, /async function hydrateMediaState\(/u, "Boot must hydrate settings/transcript/translation/jobs before rendering.");

  // Fix 4: Intuitive Visual Font Card Grid & targeted icons in Step 4
  assert.match(jsSource, /class="flow-font-grid"/u, "Step 4 must use visual Font Card Grid.");
  assert.match(jsSource, /flow-font-upload-card/u, "Font Grid must include dashed upload font card.");
  assert.match(jsSource, /class="flow-box-mini /u, "Box mode selector must render realistic visual mini-previews.");
  assert.match(jsSource, /const ICO = ICONS;/u, "Step 4 must define unified ICONS (aliased to ICO).");
  assert.match(jsSource, /data-pan-slider/u, "Step 7 must provide continuous 0-100% pan slider.");
  assert.match(jsSource, /background_fill_mode/u, "Step 7 must support 16:9 blur/black background_fill_mode.");
  assert.match(jsSource, /window\.ClipFlowLocalRenders/u, "studio_flow.js must integrate local_renders_store.js.");
  assert.match(jsSource, /function applySmartInitialStageSeek\(/u, "Player must auto-seek to first spoken cue / 1.5s to avoid black frame 0.");
  assert.match(jsSource, /class="flow-color-grid"/u, "Step 4 must align all color pickers uniformly in .flow-color-grid.");
  assert.match(jsSource, /class="flow-quality-grid"/u, "Step 7 must render quality selector with live MB estimate.");

  // Additive WebCodecs Browser Rendering + Server FFmpeg fallback
  assert.match(jsSource, /window\.ClipFlowBrowserRenderer/u, "studio_flow.js must connect to ClipFlowBrowserRenderer.");
  assert.match(jsSource, /renderVideoInBrowser\(/u, "Step 7 must invoke browser WebCodecs renderer.");
  assert.match(jsSource, /if \(err && err\.unsupported\)[\s\S]{0,240}runServerFfmpegRender\(/u, "Unsupported browser render must auto-fallback to Server FFmpeg.");
  assert.match(rendererSource, /frame\.close\(\)/u, "Browser renderer must close every decoded VideoFrame.");
  assert.match(rendererSource, /encodeQueueSize/u, "Browser renderer must apply queue backpressure.");
  assert.match(rendererSource, /isCanvasFrameAllBlack/u, "Browser renderer must run black-frame pixel sanity check.");
  assert.match(rendererSource, /createImageBitmap\(frame\)/u, "Browser renderer must fallback to createImageBitmap on black frames.");
  assert.match(rendererSource, /await frameChain;/u, "Browser renderer must await serialized async frames before encoder flush.");
  assert.match(rendererSource, /videoBuffer = null;/u, "Browser renderer must release source videoBuffer after extraction.");

  // Portable Folder UX, Disk Preferences & Browser Render Save-to-Folder
  assert.match(jsSource, /\/api\/preferences/u, "studio_flow.js must load and persist preferences on disk via /api/preferences.");
  assert.match(jsSource, /\/renders\/save-browser/u, "WebCodecs renders must upload directly to /renders/save-browser instead of duplicating in OPFS.");
  assert.match(jsSource, /\/open-folder/u, "UI must expose open-folder action wired to /api/projects/{id}/open-folder.");
  assert.match(jsSource, /folderOpen:\s*ico\(/u, "ICONS must define folderOpen icon.");
}

async function main() {
  testLegacyRemovalAndDomParity();
  testBilingualI18nParity();
  testCanvasCompositorParity();
  await testBrowserRendererHelpers();
  await testOrderedApprovalsAndArchitectureGuards();
  process.stdout.write("Unified bilingual frontend, Canvas compositor & WebCodecs renderer tests passed.\n");
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
