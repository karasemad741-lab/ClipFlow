"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const HTML_PATH = path.join(ROOT, "frontend", "templates", "index.html");
const CSS_PATH = path.join(ROOT, "frontend", "static", "css", "style.css");
const RUNTIME_JS_PATH = path.join(ROOT, "frontend", "static", "js", "runtime_adapter.js");
const FS_STORE_JS_PATH = path.join(ROOT, "frontend", "static", "js", "fs_workspace_store.js");
const MP4_AUDIO_JS_PATH = path.join(ROOT, "frontend", "static", "js", "mp4_audio_utils.js");
const WASM_FALLBACK_JS_PATH = path.join(ROOT, "frontend", "static", "js", "wasm_media_fallback.js");
const AUDIO_EXT_JS_PATH = path.join(ROOT, "frontend", "static", "js", "browser_audio_extractor.js");
const LOCAL_STORE_JS_PATH = path.join(ROOT, "frontend", "static", "js", "local_renders_store.js");
const COMPOSITOR_JS_PATH = path.join(ROOT, "frontend", "static", "js", "canvas_compositor.js");
const RENDERER_JS_PATH = path.join(ROOT, "frontend", "static", "js", "browser_renderer.js");
const STUDIO_JS_PATH = path.join(ROOT, "frontend", "static", "js", "studio_flow.js");
const MP4BOX_PATH = path.join(ROOT, "frontend", "static", "js", "vendor", "mp4box.all.min.js");
const MP4MUXER_PATH = path.join(ROOT, "frontend", "static", "js", "vendor", "mp4-muxer.js");
const LEGACY_JS_PATH = path.join(ROOT, "frontend", "static", "js", "project.js");

const htmlSource = fs.readFileSync(HTML_PATH, "utf8");
const cssSource = fs.readFileSync(CSS_PATH, "utf8");
const runtimeSource = fs.readFileSync(RUNTIME_JS_PATH, "utf8");
const fsStoreSource = fs.readFileSync(FS_STORE_JS_PATH, "utf8");
const mp4AudioSource = fs.readFileSync(MP4_AUDIO_JS_PATH, "utf8");
const wasmFallbackSource = fs.readFileSync(WASM_FALLBACK_JS_PATH, "utf8");
const audioExtSource = fs.readFileSync(AUDIO_EXT_JS_PATH, "utf8");
const localStoreSource = fs.readFileSync(LOCAL_STORE_JS_PATH, "utf8");
const compositorSource = fs.readFileSync(COMPOSITOR_JS_PATH, "utf8");
const rendererSource = fs.readFileSync(RENDERER_JS_PATH, "utf8");
const jsSource = fs.readFileSync(STUDIO_JS_PATH, "utf8");
const mp4MuxerVendorSource = fs.readFileSync(MP4MUXER_PATH, "utf8");

/* ---------- 1. Legacy Removal, Script Order & HTML/JS DOM 1:1 Parity ---------- */
function testLegacyRemovalAndDomParity() {
  assert.equal(
    fs.existsSync(LEGACY_JS_PATH),
    false,
    "Legacy frontend/static/js/project.js must be deleted.",
  );
  assert.equal(fs.existsSync(MP4BOX_PATH), true, "Vendored mp4box.all.min.js must exist.");
  assert.equal(fs.existsSync(MP4MUXER_PATH), true, "Vendored mp4-muxer.js must exist.");
  assert.equal(fs.existsSync(RUNTIME_JS_PATH), true, "runtime_adapter.js must exist.");
  assert.equal(fs.existsSync(FS_STORE_JS_PATH), true, "fs_workspace_store.js must exist.");
  assert.equal(fs.existsSync(MP4_AUDIO_JS_PATH), true, "mp4_audio_utils.js must exist.");
  assert.equal(fs.existsSync(WASM_FALLBACK_JS_PATH), true, "wasm_media_fallback.js must exist.");
  assert.equal(fs.existsSync(AUDIO_EXT_JS_PATH), true, "browser_audio_extractor.js must exist.");
  assert.equal(fs.existsSync(LOCAL_STORE_JS_PATH), true, "local_renders_store.js must exist.");
  assert.match(htmlSource, /<html\s+lang="it"\s+dir="ltr"\s+translate="no"\s+class="notranslate">/u, "HTML must include notranslate and clean default lang/dir.");
  assert.match(htmlSource, /<meta\s+name="google"\s+content="notranslate">/u, "HTML head must disable browser Google Translate.");
  assert.match(htmlSource, /\/static\/js\/vendor\/mp4box\.all\.min\.js/u, "HTML must load vendored mp4box.");
  assert.match(htmlSource, /\/static\/js\/vendor\/mp4-muxer\.js/u, "HTML must load vendored mp4-muxer.");
  assert.match(htmlSource, /\/static\/js\/runtime_adapter\.js/u, "HTML must load runtime_adapter.js.");
  assert.match(htmlSource, /\/static\/js\/fs_workspace_store\.js/u, "HTML must load fs_workspace_store.js.");
  assert.match(htmlSource, /\/static\/js\/mp4_audio_utils\.js/u, "HTML must load mp4_audio_utils.js.");
  assert.match(htmlSource, /\/static\/js\/wasm_media_fallback\.js/u, "HTML must load wasm_media_fallback.js.");
  assert.match(htmlSource, /\/static\/js\/browser_audio_extractor\.js/u, "HTML must load browser_audio_extractor.js.");
  assert.match(htmlSource, /\/static\/js\/local_renders_store\.js/u, "HTML must load local_renders_store.js.");
  assert.match(htmlSource, /\/static\/js\/canvas_compositor\.js/u, "HTML must load canvas_compositor.js.");
  assert.match(htmlSource, /\/static\/js\/browser_renderer\.js/u, "HTML must load browser_renderer.js.");
  assert.match(htmlSource, /\/static\/js\/studio_flow\.js/u, "HTML must load studio_flow.js.");
  assert.doesNotMatch(htmlSource, /project\.js/u, "HTML must not reference legacy project.js.");
  assert.doesNotMatch(htmlSource, /simple-workspace/u, "HTML must not contain legacy simple-workspace.");

  // Script load order check: vendor -> runtime -> fs_store -> mp4_audio_utils -> wasm_media_fallback -> browser_audio_extractor -> local_renders_store -> compositor -> browser_renderer -> studio_flow
  const idxMp4Box = htmlSource.indexOf("vendor/mp4box.all.min.js");
  const idxMp4Mux = htmlSource.indexOf("vendor/mp4-muxer.js");
  const idxRuntime = htmlSource.indexOf("runtime_adapter.js");
  const idxFsStore = htmlSource.indexOf("fs_workspace_store.js");
  const idxMp4Audio = htmlSource.indexOf("mp4_audio_utils.js");
  const idxWasm = htmlSource.indexOf("wasm_media_fallback.js");
  const idxAudioExt = htmlSource.indexOf("browser_audio_extractor.js");
  const idxStore = htmlSource.indexOf("local_renders_store.js");
  const idxComp = htmlSource.indexOf("canvas_compositor.js");
  const idxRend = htmlSource.indexOf("browser_renderer.js");
  const idxStudio = htmlSource.indexOf("studio_flow.js");
  assert.ok(
    idxMp4Box < idxRuntime && idxMp4Mux < idxRuntime && idxRuntime < idxFsStore
      && idxFsStore < idxMp4Audio && idxMp4Audio < idxWasm && idxWasm < idxAudioExt
      && idxAudioExt < idxStore && idxStore < idxComp && idxComp < idxRend && idxRend < idxStudio,
    "Frontend scripts must load in dependency order: vendor -> runtime_adapter -> fs_workspace_store -> mp4_audio_utils -> wasm_media_fallback -> browser_audio_extractor -> local_renders_store -> compositor -> browser_renderer -> studio_flow.",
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
  for (const src of [runtimeSource, fsStoreSource, mp4AudioSource, wasmFallbackSource, audioExtSource, localStoreSource, compositorSource, rendererSource, jsSource]) {
    for (const m of src.matchAll(/\$\("([^"]+)"\)/gu)) jsIds.add(m[1]);
    for (const m of src.matchAll(/getElementById\("([^"]+)"\)/gu)) jsIds.add(m[1]);
  }
  const missing = [...jsIds].filter((id) => !htmlIdSet.has(id));
  assert.deepEqual(missing, [], `IDs referenced in JS missing from index.html: ${missing.join(", ")}`);
  assert.ok(htmlIds.length >= 40, `Expected at least 40 flow-* IDs in index.html, got ${htmlIds.length}.`);
}

/* ---------- 2. Trilingual i18n Parity (AR default RTL + IT LTR + EN LTR) ---------- */
function testBilingualI18nParity() {
  const start = jsSource.indexOf("const I18N = {");
  const end = jsSource.indexOf("\n  function getSavedLang(", start);
  assert.notEqual(start, -1, "I18N block not found.");
  assert.notEqual(end, -1, "getSavedLang boundary not found.");
  const sandbox = {};
  vm.runInNewContext(`${jsSource.slice(start, end)}\nthis.I18N = I18N;`, sandbox);
  const { ar, it, en } = sandbox.I18N;
  assert.ok(ar && it && en, "I18N must define ar, it, and en dictionaries.");
  assert.equal(ar.dir, "rtl", "Arabic must be RTL.");
  assert.equal(it.dir, "ltr", "Italian must be LTR.");
  assert.equal(en.dir, "ltr", "English must be LTR.");

  const arKeys = Object.keys(ar).sort();
  for (const [code, dict] of [["it", it], ["en", en]]) {
    const keys = Object.keys(dict).sort();
    const missingInTarget = arKeys.filter((k) => !(k in dict));
    const missingInAr = keys.filter((k) => !(k in ar));
    assert.deepEqual(missingInTarget, [], `Keys missing in I18N.${code}: ${missingInTarget.join(", ")}`);
    assert.deepEqual(missingInAr, [], `Keys missing in I18N.ar (present in ${code}): ${missingInAr.join(", ")}`);
    for (const key of arKeys) {
      assert.equal(
        typeof ar[key],
        typeof dict[key],
        `Type mismatch for i18n key '${key}': ar=${typeof ar[key]} vs ${code}=${typeof dict[key]}`,
      );
    }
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

  // Fixed Title Font Size (title_font_size: 28..130px) scales title & wraps cleanly without overflow
  const bigTitleCtx = createMockCanvasContext();
  renderOverlayFrame(bigTitleCtx.ctx, 1.0, {
    width: 1080,
    height: 1920,
    cues: [],
    style: baseStyle,
    titleOverlay: {
      enabled: true,
      text: "Titolo molto grande che deve andare a capo senza uscire dai bordi",
      preset: "reels_pill",
      duration_seconds: 5,
      top_margin_percent: 12,
      title_font_size: 120,
    },
    trimStart: null,
    trimEnd: null,
    videoDuration: 10,
  });
  const bigTitleTexts = bigTitleCtx.calls.filter((c) => c[0] === "fillText");
  assert.ok(bigTitleTexts.length >= 2, `Expected large 120px title to wrap into >=2 lines, got ${bigTitleTexts.length}.`);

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

  // Always High Quality bitrate presets (>=16 Mbps @ 1080p30, 24-26 Mbps @ 1080p60) & High-Quality Audio (>=192 kbps)
  assert.ok(br.resolveQualityBitrate("preview", { width: 1080, height: 1920, fps: 30 }) >= 16_000_000);
  assert.ok(br.resolveQualityBitrate("balanced", { width: 1080, height: 1920, fps: 30 }) >= 16_000_000);
  assert.ok(br.resolveQualityBitrate("high", { width: 1080, height: 1920, fps: 30 }) >= 16_000_000);
  assert.ok(br.resolveQualityBitrate("high", { width: 1080, height: 1920, fps: 60 }) >= 24_000_000);
  assert.ok(br.AUDIO_BITRATE_BPS >= 192_000, `Expected high audio bitrate >= 192 kbps, got ${br.AUDIO_BITRATE_BPS}`);
  const est60 = br.estimateRenderSizeBytes(60, "high");
  assert.ok(est60 >= 120_000_000, `Expected >=120MB for 60s 1080p high-quality export, got ${est60}`);

  // High Profile H.264 selection with graceful Main/Baseline fallback & stereo 48kHz audio config
  const testedVideoCodecs = [];
  function FakeVideoEncoder() {}
  FakeVideoEncoder.isConfigSupported = async (cfg) => {
    testedVideoCodecs.push(cfg.codec);
    return { supported: cfg.codec === "avc1.64002a" };
  };
  function FakeAudioEncoder() {}
  FakeAudioEncoder.isConfigSupported = async (cfg) => ({ supported: cfg.bitrate === 256_000 });
  sandbox.window.VideoEncoder = FakeVideoEncoder;
  sandbox.window.AudioEncoder = FakeAudioEncoder;

  const pickedVid = await br.pickVideoEncoderConfig(1080, 1920, 18_000_000, 30);
  assert.ok(pickedVid && pickedVid.codec === "avc1.64002a", "pickVideoEncoderConfig must prefer H.264 High Profile.");
  assert.equal(pickedVid.hardwareAcceleration, "prefer-hardware");
  assert.equal(testedVideoCodecs[0], "avc1.64002a", "High Profile avc1.64002a must be tried first at 1080p@30.");

  // Main/Baseline fallback when High Profile is rejected
  FakeVideoEncoder.isConfigSupported = async (cfg) => ({ supported: cfg.codec === "avc1.4d002a" });
  const fallbackVid = await br.pickVideoEncoderConfig(1080, 1920, 18_000_000, 30);
  assert.ok(fallbackVid && fallbackVid.codec === "avc1.4d002a", "pickVideoEncoderConfig must fall back to Main Profile when High Profile is unsupported.");

  const pickedAud = await br.pickAudioEncoderConfig(48000, 2);
  assert.ok(pickedAud && pickedAud.bitrate >= 192_000 && pickedAud.sampleRate === 48000 && pickedAud.numberOfChannels === 2);
  delete sandbox.window.VideoEncoder;
  delete sandbox.window.AudioEncoder;

  // Uncompressed original audio helpers: AAC passthrough check & exact clip slicing
  assert.equal(br.isAacCodec("mp4a.40.2"), true);
  assert.equal(br.isAacCodec("mp4a.40.5"), true);
  assert.equal(br.isAacCodec("opus"), false);
  sandbox.window.EncodedAudioChunk = function FakeEncAudio() {};
  assert.equal(
    br.canPassthroughAudioTrack({
      audioTrack: { codec: "mp4a.40.2", timescale: 48000, audio: { sample_rate: 48000, channel_count: 2 } },
      audioSamples: [{ cts: 0, duration: 1024, data: new Uint8Array([1, 2]) }],
      hasMusic: false,
    }),
    true,
  );
  assert.equal(
    br.canPassthroughAudioTrack({
      audioTrack: { codec: "mp4a.40.2", timescale: 48000, audio: { sample_rate: 48000, channel_count: 2 } },
      audioSamples: [{ cts: 0, duration: 1024, data: new Uint8Array([1, 2]) }],
      hasMusic: true,
    }),
    false,
  );
  assert.equal(
    br.canPassthroughAudioTrack({
      audioTrack: { codec: "opus", timescale: 48000, audio: { sample_rate: 48000, channel_count: 2 } },
      audioSamples: [{ cts: 0, duration: 1024, data: new Uint8Array([1, 2]) }],
      hasMusic: false,
    }),
    false,
  );
  delete sandbox.window.EncodedAudioChunk;
  const slicedAudio = br.sliceAudioSamplesForClip(
    [
      { cts: 0, duration: 48000, is_sync: true, data: new Uint8Array([1]) },       // 0..1s (before trim)
      { cts: 48000, duration: 48000, is_sync: true, data: new Uint8Array([2]) },   // 1..2s (inside [1,3])
      { cts: 96000, duration: 48000, is_sync: true, data: new Uint8Array([3]) },   // 2..3s (inside [1,3])
      { cts: 144000, duration: 48000, is_sync: true, data: new Uint8Array([4]) },  // 3..4s (after trim)
    ],
    48000,
    1.0,
    3.0,
  );
  assert.equal(slicedAudio.length, 2, "sliceAudioSamplesForClip must select only samples within [trimStart, trimEnd].");
  assert.equal(slicedAudio[0].cts, 48000);
  assert.equal(slicedAudio[1].cts, 96000);
  assert.doesNotMatch(rendererSource, /options\.audioBlob/u, "browser_renderer.js must NEVER consume compressed Whisper options.audioBlob.");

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

  // Fix 2: Original uncompressed moving <video> playback in Text Review (never compressed 32 kbps audio)
  assert.match(jsSource, /function playReviewSegment\(/u, "Must expose playReviewSegment for segment listening.");
  assert.match(jsSource, /function stopReviewAudio\(/u, "Must expose stopReviewAudio to avoid overlapping audio.");
  assert.match(jsSource, /await stageVideo\.play\(\)/u, "playReviewSegment must play original moving <video> directly.");
  assert.doesNotMatch(jsSource, /readPlaybackAudioFromWorkspace/u, "studio_flow.js must NEVER read compressed 32 kbps Whisper audio for playback or export.");
  assert.doesNotMatch(jsSource, /audioBlob\s*:/u, "studio_flow.js must NEVER pass compressed Whisper audioBlob to browser_renderer.js.");

  // Fix 3: Deterministic F5 boot (boot loader + hydrateMediaState)
  assert.match(jsSource, /function hideBootLoader\(/u, "Boot loader must stay visible until route hydration completes.");
  assert.match(jsSource, /async function hydrateMediaState\(/u, "Boot must hydrate settings/transcript/translation/jobs before rendering.");

  // Fix 4: Intuitive Visual Font Card Grid, Lazy FontFace loading & targeted icons in Step 4
  assert.match(jsSource, /class="flow-font-grid"/u, "Step 4 must use visual Font Card Grid.");
  assert.match(jsSource, /flow-font-upload-card/u, "Font Grid must include dashed upload font card.");
  assert.match(jsSource, /accept="\.ttf,\.otf,\.woff2"/u, "Font upload input must accept .ttf, .otf, and .woff2.");
  assert.match(jsSource, /function observeLazyFontCards\(/u, "Fonts must load lazily on-demand via IntersectionObserver.");
  assert.match(jsSource, /IntersectionObserver/u, "Lazy font loader must use IntersectionObserver.");
  assert.match(jsSource, /class="flow-box-mini /u, "Box mode selector must render realistic visual mini-previews.");
  assert.match(jsSource, /const ICO = ICONS;/u, "Step 4 must define unified ICONS (aliased to ICO).");
  assert.match(jsSource, /data-pan-slider/u, "Step 7 must provide continuous 0-100% pan slider.");
  assert.match(jsSource, /background_fill_mode/u, "Step 7 must support 16:9 blur/black background_fill_mode.");
  assert.match(jsSource, /window\.ClipFlowLocalRenders/u, "studio_flow.js must integrate local_renders_store.js.");
  assert.match(jsSource, /function applySmartInitialStageSeek\(/u, "Player must auto-seek to first spoken cue / 1.5s to avoid black frame 0.");
  assert.match(jsSource, /class="flow-color-grid"/u, "Step 4 must align all color pickers uniformly in .flow-color-grid.");

  // Item 3: Quality selector removed — always locked to fixed Max Quality badge
  assert.doesNotMatch(jsSource, /class="flow-quality-grid"/u, "Quality selector grid must be removed from Step 7.");
  assert.doesNotMatch(jsSource, /data-pick-path="quality_preset"/u, "Quality preset selector must be removed from UI.");
  assert.match(jsSource, /class="flow-hq-summary"/u, "Step 7 must render non-editable fixed High Quality info badge.");

  // Item 4: Integrated AI Short Video + Original Audio Preview Player
  assert.match(jsSource, /const ShortPreview = \{/u, "Must define integrated ShortPreview player controller.");
  assert.match(jsSource, /data-short-preview-video/u, "Short preview player must render inline <video>.");
  assert.match(jsSource, /data-sp-scrub/u, "Short preview player must include relative progress scrub bar.");
  assert.match(jsSource, /data-sp-loop-btn/u, "Short preview player must include Loop toggle.");
  assert.match(jsSource, /data-sp-vol/u, "Short preview player must include volume control.");

  // Item 6: Dark Mode Edit Text fix — Edit Text uses theme CSS variables (never hardcoded light surfaces)
  assert.match(cssSource, /\.flow-seg-card\.is-current\s*\{[^}]*background:\s*var\(--f-seg-active-bg\)/u, ".flow-seg-card.is-current must use var(--f-seg-active-bg).");
  assert.match(cssSource, /:root\[data-theme="dark"\][\s\S]*?--f-input-bg:/u, "Dark theme must override --f-input-bg.");
  assert.match(cssSource, /:root\[data-theme="dark"\][\s\S]*?--f-seg-active-bg:/u, "Dark theme must override --f-seg-active-bg.");

  // Additive WebCodecs Browser Rendering + Server FFmpeg fallback
  assert.match(jsSource, /window\.ClipFlowBrowserRenderer/u, "studio_flow.js must connect to ClipFlowBrowserRenderer.");
  assert.match(jsSource, /renderVideoInBrowser\(/u, "Step 7 must invoke browser WebCodecs renderer.");
  assert.match(jsSource, /if \(err && err\.unsupported\)[\s\S]{0,1500}runServerFfmpegRender\(/u, "Unsupported browser render must auto-fallback to Server FFmpeg.");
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

/* ---------- 6. Web/Vercel Block 1: Runtime Adapter, FS Workspace Store & Streaming Renderer ---------- */
async function testRuntimeAdapter() {
  // Default local-python mode with silent 404 fallback
  const sbLocal = { window: {} };
  vm.runInNewContext(runtimeSource, sbLocal);
  const rt = sbLocal.window.ClipFlowRuntime;
  assert.ok(rt, "window.ClipFlowRuntime must be exported.");
  assert.equal(rt.getMode(), "local-python");
  assert.equal(rt.isWeb(), false);
  assert.equal(rt.supportsDirectoryPicker(), false);
  assert.deepEqual({ ...rt.getFeatures() }, {
    youtube: true,
    server_render: true,
    open_folder: true,
    login_auth: false,
  });

  const probe404 = await rt.detect({
    force: true,
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(probe404.mode, "local-python");
  assert.equal(rt.isWeb(), false);

  // Switch to web-vercel via /api/runtime-info with feature flags & Cohere ASR config
  const probeWeb = await rt.detect({
    force: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        mode: "web-vercel",
        features: { youtube: false, server_render: false, open_folder: false, login_auth: true },
        has_cohere: true,
        has_groq: true,
        default_asr_provider: "cohere",
        cohere_model: "cohere-transcribe-2.0",
        groq_model: "whisper-large-v3",
      }),
    }),
  });
  assert.equal(probeWeb.mode, "web-vercel");
  assert.equal(rt.isWeb(), true);
  assert.deepEqual({ ...rt.getFeatures() }, {
    youtube: false,
    server_render: false,
    open_folder: false,
    login_auth: true,
  });
  assert.equal(rt.getAsrConfig().has_cohere, true);
  assert.equal(rt.getAsrConfig().default_asr_provider, "cohere");
  assert.equal(rt.getAsrConfig().cohere_model, "cohere-transcribe-2.0");

  // Switch via window.CLIPFLOW_MODE = "web-vercel" + showDirectoryPicker support
  const sbGlobal = { window: { CLIPFLOW_MODE: "web-vercel", showDirectoryPicker: async () => ({}) } };
  vm.runInNewContext(runtimeSource, sbGlobal);
  assert.equal(sbGlobal.window.ClipFlowRuntime.isWeb(), true);
  assert.equal(sbGlobal.window.ClipFlowRuntime.supportsDirectoryPicker(), true);
  assert.equal(sbGlobal.window.ClipFlowRuntime.getFeatures().login_auth, true);
  assert.equal(sbGlobal.window.ClipFlowRuntime.getFeatures().youtube, false);
}

function createMockFileSystem(rootName = "ClipFlow_PC") {
  function makeFileHandle(name, initialBytes = new Uint8Array(0)) {
    let data = initialBytes instanceof Uint8Array ? initialBytes : new TextEncoder().encode(String(initialBytes));
    let lastModified = Date.now();
    return {
      kind: "file",
      name,
      async queryPermission() { return "granted"; },
      async requestPermission() { return "granted"; },
      async getFile() {
        const snapshot = data.slice();
        return {
          name,
          size: snapshot.byteLength,
          lastModified,
          async text() { return new TextDecoder().decode(snapshot); },
          async arrayBuffer() { return snapshot.buffer.slice(0); },
          slice(start = 0, end = snapshot.byteLength) {
            const sub = snapshot.slice(start, end);
            return {
              size: sub.byteLength,
              async arrayBuffer() { return sub.buffer.slice(0); },
            };
          },
        };
      },
      async createWritable() {
        let buf = new Uint8Array(0);
        let closed = false;
        return {
          async write(chunk) {
            if (typeof chunk === "string") {
              buf = new TextEncoder().encode(chunk);
              return;
            }
            if (chunk && typeof chunk === "object" && chunk.type === "write") {
              const pos = Number(chunk.position) || 0;
              const bytes = chunk.data instanceof Uint8Array ? chunk.data : new Uint8Array(chunk.data);
              const needed = Math.max(buf.byteLength, pos + bytes.byteLength);
              if (needed > buf.byteLength) {
                const grown = new Uint8Array(needed);
                grown.set(buf);
                buf = grown;
              }
              buf.set(bytes, pos);
              return;
            }
            const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            const next = new Uint8Array(buf.byteLength + bytes.byteLength);
            next.set(buf);
            next.set(bytes, buf.byteLength);
            buf = next;
          },
          async close() {
            if (closed) return;
            closed = true;
            data = buf.slice();
            lastModified = Date.now();
          },
          async abort() { closed = true; },
        };
      },
    };
  }

  function makeDirHandle(name) {
    const children = new Map();
    let permState = "granted";
    return {
      kind: "directory",
      name,
      _children: children,
      _setPermission(p) { permState = p; },
      async queryPermission() { return permState; },
      async requestPermission() { permState = "granted"; return permState; },
      async getDirectoryHandle(childName, { create = false } = {}) {
        const existing = children.get(childName);
        if (existing) {
          if (existing.kind !== "directory") throw new Error("TypeMismatchError");
          return existing;
        }
        if (!create) throw new Error(`NotFoundError: ${childName}`);
        const dir = makeDirHandle(childName);
        children.set(childName, dir);
        return dir;
      },
      async getFileHandle(childName, { create = false } = {}) {
        const existing = children.get(childName);
        if (existing) {
          if (existing.kind !== "file") throw new Error("TypeMismatchError");
          return existing;
        }
        if (!create) throw new Error(`NotFoundError: ${childName}`);
        const fh = makeFileHandle(childName);
        children.set(childName, fh);
        return fh;
      },
      async removeEntry(childName) {
        if (!children.has(childName)) throw new Error("NotFoundError");
        children.delete(childName);
      },
      async *entries() {
        for (const pair of children.entries()) yield pair;
      },
    };
  }

  return { root: makeDirHandle(rootName), makeFileHandle };
}

async function testFsWorkspaceStore() {
  const { root, makeFileHandle } = createMockFileSystem("Cartella_Mamma");
  const sb = {
    window: {
      showDirectoryPicker: async () => root,
    },
    Blob,
    Uint8Array,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
  };
  vm.runInNewContext(fsStoreSource, sb);
  const store = sb.window.ClipFlowFSStore;
  assert.ok(store, "window.ClipFlowFSStore must be exported.");
  assert.equal(store.supportsDirectoryPicker(), true);

  // 1. Folder & filename sanitization (Windows reserved names, forbidden chars, Arabic preserved)
  assert.equal(store.sanitizeFolderName('Ricetta: <Oggi> / "Speciale"...'), "Ricetta Oggi Speciale");
  assert.equal(store.sanitizeFolderName("وصفة اليوم!"), "وصفة اليوم!");
  assert.equal(store.sanitizeFolderName(".."), "Progetto");
  assert.equal(store.sanitizeFolderName("CON"), "CON_project");
  assert.equal(store.sanitizeFileName("../../evil:video.mp4", ".mp4"), "evil_video.mp4");

  // 2. pickWorkspaceFolder creates desktop-identical root structure
  const picked = await store.pickWorkspaceFolder();
  assert.equal(picked.status, "ready");
  assert.equal(picked.folderName, "Cartella_Mamma");
  assert.ok(root._children.has("I Miei Progetti"));
  assert.ok(root._children.has("La Mia Musica"));
  assert.ok(root._children.has("I Miei Font"));
  assert.ok(root._children.has("impostazioni_utente.json"));

  // 3. restoreWorkspaceHandle -> needs-permission -> requestWorkspacePermission -> ready
  root._setPermission("prompt");
  const restored = await store.restoreWorkspaceHandle();
  assert.equal(restored.status, "needs-permission");
  const granted = await store.requestWorkspacePermission();
  assert.equal(granted.status, "ready");

  // 4. createProjectFolder creates exact 4-folder layout + _dati_app subdirs
  const proj = await store.createProjectFolder("Ricetta: <Test>.");
  assert.equal(proj.folderName, "Ricetta Test");
  const projectsRoot = root._children.get("I Miei Progetti");
  const projDir = projectsRoot._children.get("Ricetta Test");
  assert.ok(projDir._children.has("1 - Video Originale"));
  assert.ok(projDir._children.has("2 - Video Pronti"));
  assert.ok(projDir._children.has("3 - Testi"));
  assert.ok(projDir._children.has("_dati_app"));
  const metaDir = projDir._children.get("_dati_app");
  assert.ok(metaDir._children.has("project.json"));
  assert.ok(metaDir._children.has("transcripts"));
  assert.ok(metaDir._children.has("audio"));
  assert.ok(metaDir._children.has("render_manifests"));

  // Duplicate folder name gets safe suffix
  const proj2 = await store.createProjectFolder("Ricetta: <Test>.");
  assert.equal(proj2.folderName, "Ricetta Test (2)");

  // 5. attachSourceVideo with handle + copyIntoFolder=false must NOT copy bytes into 1 - Video Originale
  const fakeMp4Bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]);
  const extHandle = makeFileHandle("mio_video.mp4", fakeMp4Bytes);
  const extFile = await extHandle.getFile();
  const attRef = await store.attachSourceVideo(proj.id, extFile, extHandle, false);
  assert.equal(attRef.copied, false);
  assert.equal(attRef.persistedHandle, true);
  assert.equal(projDir._children.get("1 - Video Originale")._children.size, 0);

  // attachSourceVideo with copyIntoFolder=true copies into 1 - Video Originale
  const attCopy = await store.attachSourceVideo(proj.id, extFile, null, true);
  assert.equal(attCopy.copied, true);
  assert.ok(projDir._children.get("1 - Video Originale")._children.has("mio_video.mp4"));

  // 6. createRenderWritableStream writes directly into 2 - Video Pronti/ and appears in listRenders
  const renderOut = await store.createRenderWritableStream(proj.id, "2026-12-23_10-30_Short_9x16.mp4");
  assert.ok(renderOut && renderOut.writable);
  await renderOut.writable.write({ type: "write", position: 0, data: fakeMp4Bytes });
  await renderOut.writable.close();
  const renders = await store.listRenders(proj.id);
  assert.equal(renders.length, 1);
  assert.equal(renders[0].filename, "2026-12-23_10-30_Short_9x16.mp4");
  assert.equal(renders[0].size_bytes, fakeMp4Bytes.byteLength);

  // 7. writeTextExports writes .txt & BOM .srt into 3 - Testi/
  await store.writeTextExports(proj.id, "Trascrizione Originale", "Ciao mondo\n", "1\n00:00:00,000 --> 00:00:01,000\nCiao mondo\n");
  const textsDir = projDir._children.get("3 - Testi");
  assert.ok(textsDir._children.has("Trascrizione_Originale.txt"));
  assert.ok(textsDir._children.has("Trascrizione_Originale.srt"));
  const srtRawBytes = new Uint8Array(await (await textsDir._children.get("Trascrizione_Originale.srt").getFile()).arrayBuffer());
  assert.deepEqual([...srtRawBytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "Exported .srt must start with UTF-8 BOM bytes (EF BB BF).");

  // 8. listProjects, read/writeJson, saveMusic, saveFont, deleteProject
  await store.writeJson(proj.id, "_dati_app/settings.json", { output_mode: "short" });
  const loadedSettings = await store.readJson(proj.id, "_dati_app/settings.json");
  assert.equal(loadedSettings.output_mode, "short");
  const listed = await store.listProjects();
  assert.equal(listed.length, 2);
  const foundProj = listed.find((p) => p.id === proj.id);
  assert.equal(foundProj.render_count, 1);
  assert.equal(foundProj.last_output_mode, "short");
  await store.deleteProject(proj2.id);
  assert.equal((await store.listProjects()).length, 1);

  // 9. Fallback browser without showDirectoryPicker
  const sbFallback = { window: {}, Blob, Uint8Array, ArrayBuffer };
  vm.runInNewContext(fsStoreSource, sbFallback);
  const fbStore = sbFallback.window.ClipFlowFSStore;
  assert.equal(fbStore.supportsDirectoryPicker(), false);
  const fbState = fbStore.getWorkspaceState("it");
  assert.equal(fbState.status, "fallback");
  assert.match(fbState.fallbackNotice, /Chrome|Edge/u);
  const fbNoticeAr = fbStore.getFallbackNotice("ar");
  assert.match(fbNoticeAr, /Chrome|Edge/u);
  const fbProj = await fbStore.createProjectFolder("Fallback Video");
  assert.ok(fbProj.id);
  assert.equal(await fbStore.createRenderWritableStream(fbProj.id, "out.mp4"), null);
}

async function testStreamingDemuxAndMuxTarget() {
  // Load real vendored mp4-muxer.js + browser_renderer.js inside sandbox
  class FakeEncodedVideoChunk {
    constructor(o) { Object.assign(this, o); }
    copyTo(buf) { buf.set([0, 0, 0, 1]); }
  }

  const appendedChunks = [];
  let flushed = false;
  const fakeMp4Box = {
    createFile() {
      const inst = {
        onReady: null,
        onSamples: null,
        onError: null,
        setExtractionOptions() {},
        start() {},
        getTrackById() { return { tkhd: { matrix: [0, 65536, 0, -65536, 0, 0, 0, 0, 1073741824] } }; },
        appendBuffer(buf) {
          appendedChunks.push({ fileStart: buf.fileStart, byteLength: buf.byteLength });
          if (appendedChunks.length === 1 && inst.onReady) {
            inst.onReady({
              videoTracks: [{ id: 1, codec: "avc1.4d002a", nb_samples: 3, timescale: 90000, duration: 90000, video: { width: 1080, height: 1920 } }],
              audioTracks: [{ id: 2, codec: "mp4a.40.2", nb_samples: 3, timescale: 48000, duration: 48000, audio: { sample_rate: 48000, channel_count: 2 } }],
            });
          }
          if (inst.onSamples) {
            inst.onSamples(1, null, [{ cts: (appendedChunks.length - 1) * 30000, duration: 30000, is_sync: appendedChunks.length === 1, data: new Uint8Array([1, 2, 3, 4]) }]);
            inst.onSamples(2, null, [{ cts: (appendedChunks.length - 1) * 1024, duration: 1024, is_sync: true, data: new Uint8Array([5, 6, 7, 8]) }]);
          }
          return buf.fileStart + buf.byteLength;
        },
        flush() { flushed = true; },
      };
      return inst;
    },
  };

  const sb = {
    window: { setTimeout },
    self: null,
    globalThis: null,
    Blob,
    Uint8Array,
    ArrayBuffer,
    EncodedVideoChunk: FakeEncodedVideoChunk,
  };
  sb.self = sb;
  sb.globalThis = sb;
  sb.window.Blob = Blob;
  sb.window.Uint8Array = Uint8Array;
  sb.window.ArrayBuffer = ArrayBuffer;
  sb.window.EncodedVideoChunk = FakeEncodedVideoChunk;
  vm.runInNewContext(mp4MuxerVendorSource, sb);
  sb.window.Mp4Muxer = sb.Mp4Muxer;
  sb.window.MP4Box = fakeMp4Box;
  vm.runInNewContext(rendererSource, sb);
  const br = sb.window.ClipFlowBrowserRenderer;

  // 1. Chunked file.slice demuxing: must slice sequentially and NEVER call file.arrayBuffer()
  const totalBytes = 700 * 1024; // 700 KB across 3 chunks of 256 KB
  const sliceCalls = [];
  const mockLargeFile = {
    size: totalBytes,
    arrayBuffer() {
      throw new Error("demuxMp4FileInChunks must NEVER call file.arrayBuffer() on the whole file!");
    },
    slice(start, end) {
      sliceCalls.push([start, end]);
      const len = Math.max(0, end - start);
      return {
        size: len,
        async arrayBuffer() { return new ArrayBuffer(len); },
      };
    },
  };

  const demuxed = await br.demuxMp4FileInChunks(mockLargeFile, { chunkSize: 256 * 1024 });
  assert.equal(sliceCalls.length, 3, "700 KB file with 256 KB chunks must issue 3 file.slice calls.");
  assert.deepEqual(sliceCalls, [[0, 262144], [262144, 524288], [524288, totalBytes]]);
  assert.deepEqual(appendedChunks.map((c) => c.fileStart), [0, 262144, 524288]);
  assert.equal(flushed, true);
  assert.equal(demuxed.samples.length, 3);
  assert.equal(demuxed.rotation, 90);
  assert.ok(demuxed.audioTrack && demuxed.audioTrack.codec === "mp4a.40.2", "Chunked demux must extract original audioTrack in the same pass.");
  assert.equal(demuxed.audioSamples.length, 3, "Chunked demux must extract original uncompressed audioSamples.");

  // 2. Output target selection: StreamTarget (fastStart: false) when writableStream is provided
  const diskWrites = [];
  let streamClosed = false;
  const mockWritable = {
    async write(cmd) { diskWrites.push({ pos: cmd.position, len: cmd.data.byteLength }); },
    async close() { streamClosed = true; },
    async abort() { streamClosed = true; },
  };
  const streamTarget = br.createMuxerTarget({ writableStream: mockWritable });
  assert.equal(streamTarget.mode, "stream");
  assert.equal(streamTarget.fastStart, false);
  const streamMuxer = new sb.Mp4Muxer.Muxer({
    target: streamTarget.target,
    fastStart: streamTarget.fastStart,
    firstTimestampBehavior: "offset",
    video: { codec: "avc", width: 1080, height: 1920 },
  });
  streamMuxer.addVideoChunk(
    new FakeEncodedVideoChunk({ type: "key", timestamp: 0, duration: 33333, byteLength: 4 }),
    { decoderConfig: { codec: "avc1.4d002a", description: new Uint8Array([1, 77, 0, 42, 255, 225, 0, 4, 103, 77, 0, 42, 1, 0, 2, 104, 238]) } },
  );
  streamMuxer.finalize();
  const streamOut = await streamTarget.finish();
  assert.equal(streamClosed, true);
  assert.equal(streamOut.streamedToDisk, true);
  assert.equal(streamOut.blob, null);
  assert.ok(streamOut.sizeBytes > 0 && diskWrites.length >= 1, "StreamTarget must flush MP4 bytes to writableStream.");

  // 3. Fallback output target: ArrayBufferTarget (fastStart: "in-memory") when writableStream is omitted
  const memTarget = br.createMuxerTarget({});
  assert.equal(memTarget.mode, "memory");
  assert.equal(memTarget.fastStart, "in-memory");
  const memMuxer = new sb.Mp4Muxer.Muxer({
    target: memTarget.target,
    fastStart: memTarget.fastStart,
    firstTimestampBehavior: "offset",
    video: { codec: "avc", width: 1080, height: 1920 },
  });
  memMuxer.addVideoChunk(
    new FakeEncodedVideoChunk({ type: "key", timestamp: 0, duration: 33333, byteLength: 4 }),
    { decoderConfig: { codec: "avc1.4d002a", description: new Uint8Array([1, 77, 0, 42, 255, 225, 0, 4, 103, 77, 0, 42, 1, 0, 2, 104, 238]) } },
  );
  memMuxer.finalize();
  const memOut = await memTarget.finish();
  assert.equal(memOut.streamedToDisk, false);
  assert.ok(memOut.blob instanceof Blob && memOut.sizeBytes > 0);
}

/* ---------- 9. Blocco 3 & Post-Deploy Web/Vercel Studio Flow Guards ---------- */
function testWebVercelStudioFlowGuards() {
  assert.doesNotMatch(
    htmlSource,
    /window\.CLIPFLOW_MODE\s*=\s*"web-vercel"/u,
    "Desktop index.html template must NOT hardcode web-vercel mode (build_vercel_public.py injects it into public/index.html).",
  );
  assert.match(jsSource, /window\.ClipFlowRuntime/u, "studio_flow.js must use window.ClipFlowRuntime.");
  assert.match(jsSource, /window\.ClipFlowFSStore/u, "studio_flow.js must use window.ClipFlowFSStore.");
  assert.match(jsSource, /window\.ClipFlowAudioExtractor/u, "studio_flow.js must use window.ClipFlowAudioExtractor.");
  assert.match(jsSource, /\/api\/transcribe-chunk/u, "studio_flow.js must upload audio chunks to /api/transcribe-chunk.");
  assert.match(jsSource, /\/api\/translate-batch/u, "studio_flow.js must call /api/translate-batch in web-vercel mode.");
  assert.match(jsSource, /\/api\/find-short/u, "studio_flow.js must call /api/find-short in web-vercel mode.");
  assert.match(jsSource, /extractAudioChunks\(/u, "studio_flow.js must use ClipFlowAudioExtractor.extractAudioChunks.");
  assert.match(jsSource, /mergeChunkTranscripts\(/u, "studio_flow.js must use ClipFlowAudioExtractor.mergeChunkTranscripts.");
  assert.match(jsSource, /createRenderWritableStream\(/u, "studio_flow.js must stream WebCodecs MP4 via createRenderWritableStream.");
  assert.match(jsSource, /writeTextExports\(/u, "studio_flow.js must export readable TXT/SRT files via writeTextExports.");
  assert.match(jsSource, /restoreWorkspaceHandle\(/u, "studio_flow.js must restore workspace handle on boot in web-vercel mode.");
  assert.match(jsSource, /requestWorkspacePermission\(/u, "studio_flow.js must support 1-click folder reopen via requestWorkspacePermission.");
  assert.match(jsSource, /mode-web-vercel/u, "studio_flow.js must toggle body.mode-web-vercel when in web-vercel mode.");

  // Item 1: Username + Password Login modal & topbar Logout button (no PIN modal)
  assert.doesNotMatch(jsSource, /data-web-pin-modal/u, "Old PIN login modal must remain removed.");
  assert.match(jsSource, /data-web-login-form/u, "Username+Password login modal form must exist.");
  assert.match(jsSource, /data-web-login-user/u, "Login modal must include username input.");
  assert.match(jsSource, /data-web-login-pass/u, "Login modal must include password input.");
  assert.match(jsSource, /"toggle-login-pass"/u, "Login modal must include show/hide password eye button.");
  assert.match(jsSource, /"web-logout"/u, "Topbar must wire discreet Logout action.");
  assert.match(jsSource, /\/api\/auth/u, "Web auth must talk to /api/auth.");

  // Item 2: Exact reload restore (hash route + pendingNavRestore + compact reconnect bar)
  assert.match(jsSource, /#\/project\//u, "Navigation must persist exact hash routes (#/project/<id>/<tab>).");
  assert.match(jsSource, /pendingNavRestore/u, "Must remember target project/tab across 1-click folder reconnect.");
  assert.match(jsSource, /function renderWebReconnectBar\(/u, "Must render compact 1-click reconnect bar with saved folder name.");

  // Item 3: Remove تحديث العربي (sync-ar) + Fixed Title Font Size (title_font_size)
  assert.doesNotMatch(jsSource, /data-action="sync-ar"/u, "sync-ar (تحديث العربي) button must be removed from UI.");
  assert.doesNotMatch(jsSource, /تحديث العربي/u, "Arabic sync-ar label must be removed from UI.");
  assert.match(jsSource, /title_overlay\.title_font_size/u, "UI must expose dedicated title_font_size slider.");
  assert.match(jsSource, /data-action="title-size-step"/u, "UI must expose - / + steppers for title_font_size.");

  // Item 5: Improved Style Templates Manager (no window.prompt for saving templates)
  assert.match(jsSource, /data-action="tpl-save-new"/u, "Template manager must support inline Save New.");
  assert.match(jsSource, /data-action="tpl-update"/u, "Template manager must support 1-click Update.");
  assert.match(jsSource, /data-action="tpl-set-default"/u, "Template manager must support Set as Default star.");
  assert.doesNotMatch(jsSource, /window\.prompt\(T\("prompt_preset"\)\)/u, "Template saving must NOT use window.prompt.");

  // Item 6: Realistic YouTube Shorts & TikTok Preview Overlays (preview-only, replacing generic safe-zone boxes)
  assert.doesNotMatch(jsSource, /data-safezone/u, "Generic safe-zone checkbox must be replaced by realistic preview overlays.");
  assert.match(jsSource, /Chiesa di San Atanasio BO/u, "Preview overlay must default to Chiesa di San Atanasio BO.");
  assert.match(jsSource, /youtube_shorts/u, "Preview must support YouTube Shorts overlay.");
  assert.match(jsSource, /tiktok/u, "Preview must support TikTok overlay.");
  assert.match(jsSource, /flow-preview-ov/u, "Preview overlays must render inside preview-only DOM container.");

  // Universal video format support & lazy ffmpeg.wasm fallback wiring
  assert.match(jsSource, /window\.ClipFlowWasmFallback/u, "studio_flow.js must integrate window.ClipFlowWasmFallback.");
  assert.match(jsSource, /preparePlayableMp4WithWasm\(/u, "studio_flow.js must support lazy WASM remux/convert for non-MP4 files.");
  assert.match(jsSource, /\.mkv,\.webm,\.avi/u, "Web file picker must accept universal video extensions (.mkv, .webm, .avi, .mxf, ...).");
  assert.match(rendererSource, /window\.ClipFlowMp4Audio/u, "browser_renderer.js must share ClipFlowMp4Audio for Premiere MP4/MOV decoding.");
  assert.match(rendererSource, /decodeAacSamplesViaAdtsStreaming/u, "browser_renderer.js must include Level 2 ADTS streaming audio fallback.");
  assert.match(rendererSource, /detachSampleSafe\(/u, "browser_renderer.js must detach MP4Box samples BEFORE releaseUsedSamples.");
  assert.match(rendererSource, /resolveSampleBytesRange\(/u, "browser_renderer.js must validate & hydrate sample bytes before EncodedAudioChunk/EncodedVideoChunk.");
  assert.match(wasmFallbackSource, /classWorkerURL:/u, "wasm_media_fallback.js must pass same-origin Blob classWorkerURL to prevent cross-origin Worker blocks.");
  const vercelRaw = fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8");
  assert.doesNotMatch(vercelRaw, /Cross-Origin-Embedder-Policy/i, "Single-thread ffmpeg.wasm must NOT require global COEP header on vercel.json.");

  // Item 7: Trilingual (AR|IT|EN) + Dark/Light Mode with anti-flash inline script
  assert.match(htmlSource, /id="flow-lang-en"/u, "Topbar must include EN language button.");
  assert.match(htmlSource, /id="flow-theme-btn"/u, "Topbar must include Dark/Light theme toggle button.");
  assert.match(htmlSource, /document\.documentElement\.dataset\.theme/u, "HTML <head> must set initial theme before paint to prevent white flash.");

  // Cohere Transcribe 2.0 UI Widget, Uncompressed WAV & Strict Anti-Groq Guards
  assert.match(htmlSource, /id="flow-asr-widget"/u, "Topbar must contain #flow-asr-widget next to #flow-bg-pill.");
  assert.match(htmlSource, /id="flow-asr-toggle"/u, "Topbar must contain #flow-asr-toggle trigger.");
  assert.match(htmlSource, /id="flow-asr-popover"/u, "Topbar must contain #flow-asr-popover panel.");
  assert.match(jsSource, /preferUncompressedWav:\s*useUncompressedWav/u, "studio_flow.js must request uncompressed 16 kHz WAV when Cohere is active.");
  assert.match(jsSource, /createCohereQuotaTracker/u, "studio_flow.js must wire Cohere monthly quota tracker & 20 req/min pacer.");
  assert.doesNotMatch(jsSource, /data-action="asr-quota-reset"/u, "Quota popover must NOT expose any manual reset counter button.");
  assert.match(jsSource, /https:\/\/dashboard\.cohere\.com/u, "Quota popover must link to Cohere Dashboard for read-only verification.");
  assert.match(jsSource, /realignSegmentWords/u, "studio_flow.js must realign per-word timestamps on sentence edit.");
  assert.match(jsSource, /switch-asr-groq-retry/u, "UI must offer explicit manual Groq backup button only when Cohere monthly quota is exhausted.");
  assert.match(jsSource, /fd\.append\("provider",\s*lockedProvider\)/u, "Web transcription must send explicit locked provider field to /api/transcribe-chunk.");

  // Strict One-Way AR -> IT Single-Segment Retranslation UI & Zero IT -> AR Guards
  assert.match(jsSource, /mode:\s*"single_segment"/u, "Single-segment retranslation must call /api/translate-batch with mode='single_segment'.");
  assert.match(jsSource, /data-action="retranslate-seg-it"/u, "Each segment row must include discreet ↻ AR->IT retranslate button.");
  assert.match(jsSource, /\[data-seg-id\]\[data-seg-field="ar"\]/u, "focusout auto-retranslation must listen ONLY on Arabic textareas.");
  assert.doesNotMatch(jsSource, /sync_ar/u, "Zero reverse IT->AR sync_ar logic may exist anywhere in studio_flow.js.");

  // Canvas compositor real word-level timestamp karaoke precision
  const { buildCanvasCues, renderOverlayFrame } = loadCanvasCompositor();
  const timedCues = buildCanvasCues(
    [{
      id: "seg-word-timing",
      start: 0.0,
      end: 5.0,
      ar: "كلمة طويلة جداً",
      it: "Parola lunga davvero",
      words: [
        { word: "كلمة", start: 0.0, end: 0.4 },
        { word: "طويلة", start: 0.5, end: 4.5 },
        { word: "جداً", start: 4.6, end: 5.0 },
      ],
    }],
    { max_words_per_cue: 3, strip_punctuation: false },
  );
  assert.equal(timedCues.length, 1);
  assert.equal(timedCues[0].arWordTimings.length, 3, "buildCanvasCues must attach aligned arWordTimings.");
  const wtCtx = createMockCanvasContext();
  // At t=4.2s, proportional split would highlight word #2 ("جداً"), but real word timing MUST keep word #1 ("طويلة") active!
  renderOverlayFrame(wtCtx.ctx, 4.2, {
    width: 1080,
    height: 1920,
    cues: timedCues,
    style: { language_mode: "ar_only", box_mode: "per_word", box_color: "#B061FF", arabic_font_size: 80, bold: true },
  });
  const boxFills = wtCtx.calls.filter((c) => c[0] === "fill" && String(c[1]).startsWith("rgba(176,97,255"));
  assert.equal(boxFills.length, 1, "Word Box Pill must render active word pill using real Cohere timestamps.");
}

/* ---------- 10. Strict One-Way AR -> IT Single-Segment Auto-Retranslation, Race-Condition & Per-Segment Reset Tests ---------- */
async function testOneWayArToItSingleSegmentRetranslation() {
  const fnStart = jsSource.indexOf("function cloneWordTimings(");
  const fnEnd = jsSource.indexOf("\n  function syncSegmentItDom(", fnStart);
  assert.notEqual(fnStart, -1, "cloneWordTimings / seedOriginalSegmentSnapshots must exist in studio_flow.js.");
  assert.notEqual(fnEnd, -1, "syncSegmentItDom boundary not found.");

  const memStorage = new Map();
  const sb = {
    window: {
      localStorage: {
        getItem(k) { return memStorage.has(k) ? memStorage.get(k) : null; },
        setItem(k, v) { memStorage.set(k, String(v)); },
      },
    },
  };
  vm.runInNewContext(
    `${jsSource.slice(fnStart, fnEnd)}\nthis.seedOriginalSegmentSnapshots = seedOriginalSegmentSnapshots;\nthis.createOneWayArToItController = createOneWayArToItController;`,
    sb,
  );

  const origWords2 = [
    { word: "النهاردة", start: 2.1, end: 2.8 },
    { word: "عندنا", start: 2.85, end: 3.4 },
    { word: "موضوع", start: 3.45, end: 4.1 },
    { word: "مهم", start: 4.15, end: 4.8 },
  ];
  const segments = [
    {
      id: "seg-1",
      start: 0.0,
      end: 2.0,
      ar: "أهلاً بكم جميعاً",
      it: "Benvenuti a tutti",
      words: [
        { word: "أهلاً", start: 0.0, end: 0.6 },
        { word: "بكم", start: 0.65, end: 1.2 },
        { word: "جميعاً", start: 1.25, end: 2.0 },
      ],
    },
    {
      id: "seg-2",
      start: 2.1,
      end: 4.8,
      ar: "النهاردة عندنا موضوع مهم",
      it: "Oggi abbiamo un tema importante",
      words: origWords2.map((w) => ({ ...w })),
    },
    {
      id: "seg-3",
      start: 5.0,
      end: 7.2,
      ar: "يلا نبدأ مع بعض",
      it: "Iniziamo insieme",
      words: [
        { word: "يلا", start: 5.0, end: 5.5 },
        { word: "نبدأ", start: 5.6, end: 6.2 },
        { word: "مع", start: 6.25, end: 6.6 },
        { word: "بعض", start: 6.65, end: 7.2 },
      ],
    },
  ];

  // Seed immutable snapshots and verify localStorage persistence across reload
  sb.seedOriginalSegmentSnapshots(segments, { projectId: "proj-1", mediaId: "media-1" });
  assert.equal(segments[1].originalAr, "النهاردة عندنا موضوع مهم");
  assert.equal(segments[1].originalIt, "Oggi abbiamo un tema importante");
  assert.deepEqual(JSON.parse(JSON.stringify(segments[1].originalWords)), origWords2);

  // Simulate reload where edited text is loaded from disk WITHOUT originalAr/It/Words -> restored from localStorage!
  const reloadedSegs = [{ id: "seg-2", start: 2.1, end: 4.8, ar: "نص معدّل", it: "Testo modificato", words: [] }];
  sb.seedOriginalSegmentSnapshots(reloadedSegs, { projectId: "proj-1", mediaId: "media-1" });
  assert.equal(reloadedSegs[0].originalAr, "النهاردة عندنا موضوع مهم", "originalAr must persist across reload.");
  assert.equal(reloadedSegs[0].originalIt, "Oggi abbiamo un tema importante", "originalIt must persist across reload.");
  assert.deepEqual(JSON.parse(JSON.stringify(reloadedSegs[0].originalWords)), origWords2, "originalWords must persist across reload.");

  const translateCalls = [];
  const appliedEvents = [];
  const resetEvents = [];
  const pendingResolvers = [];

  const ctrl = sb.createOneWayArToItController({
    translateSegment(req) {
      translateCalls.push({ ...req });
      return new Promise((resolve, reject) => {
        pendingResolvers.push({ req, resolve, reject });
      });
    },
    onApplied(seg, nextIt) {
      appliedEvents.push({ segId: seg.id, nextIt });
    },
    onReset(seg) {
      resetEvents.push({ segId: seg.id, ar: seg.ar, it: seg.it });
    },
  });
  ctrl.reset(segments);
  assert.equal(ctrl.isSegmentModified(segments[0]), false, "Unedited segment must not be marked modified.");
  assert.equal(ctrl.isSegmentModified(segments[1]), false, "Unedited seg-2 must not be marked modified.");

  // 1. Editing ITALIAN must NEVER trigger translation and MUST leave Arabic bit-for-bit identical!
  const arBefore = segments[0].ar;
  ctrl.noteSegmentEdit(segments[0], "it", "Ciao a tutti voi!");
  assert.equal(segments[0].it, "Ciao a tutti voi!");
  assert.equal(segments[0].ar, arBefore, "Editing Italian must NEVER modify Arabic text.");
  assert.equal(translateCalls.length, 0, "Editing Italian must invoke ZERO translation calls.");
  assert.equal(ctrl.isSegmentModified(segments[0]), true, "Edited seg-1 must be marked modified.");

  // 2. Blurring Arabic WITHOUT changing text must NOT invoke translation
  const noopRes = await ctrl.retranslateSegment(segments[1], segments, { force: false });
  assert.equal(noopRes.skipped, true);
  assert.equal(translateCalls.length, 0);

  // 3. Editing ARABIC of seg-2 triggers re-translation ONLY for seg-2 with prev_ar/next_ar context
  ctrl.noteSegmentEdit(segments[1], "ar", "النهاردة هنتكلم عن المحبة");
  segments[1].words = [{ word: "النهاردة", start: 2.1, end: 3.0 }];
  assert.equal(ctrl.isSegmentModified(segments[1]), true, "Edited seg-2 must be marked modified.");
  const p1 = ctrl.retranslateSegment(segments[1], segments, { force: false });
  assert.equal(translateCalls.length, 1, "Editing Arabic of seg-2 must call translateSegment exactly once.");
  assert.equal(translateCalls[0].segId, "seg-2");
  assert.equal(translateCalls[0].text, "النهاردة هنتكلم عن المحبة");
  assert.equal(translateCalls[0].prev_ar, "أهلاً بكم جميعاً");
  assert.equal(translateCalls[0].next_ar, "يلا نبدأ مع بعض");
  assert.equal(ctrl.getState("seg-2").status, "loading");

  // 4. Race-condition test A: User edits Arabic AGAIN before p1 resolves -> p1 resolves LATE and MUST be discarded!
  ctrl.noteSegmentEdit(segments[1], "ar", "النهاردة هنتكلم عن السلام");
  const p2 = ctrl.retranslateSegment(segments[1], segments, { force: false });
  assert.equal(translateCalls.length, 2);

  // Resolve newer p2 first
  pendingResolvers[1].resolve({ it: "Oggi parleremo della pace" });
  const r2 = await p2;
  assert.equal(r2.applied, true);
  assert.equal(segments[1].it, "Oggi parleremo della pace");

  // Resolve older p1 AFTER p2 -> MUST be discarded as stale!
  pendingResolvers[0].resolve({ it: "Traduzione obsoleta dell'amore" });
  const r1 = await p1;
  assert.equal(r1.applied, false);
  assert.equal(r1.stale, true);
  assert.equal(segments[1].it, "Oggi parleremo della pace", "Stale AR->IT response must NOT overwrite newer translation!");
  assert.equal(segments[0].it, "Ciao a tutti voi!", "Unedited neighbor seg-1 must remain untouched.");
  assert.equal(segments[2].it, "Iniziamo insieme", "Unedited neighbor seg-3 must remain untouched.");

  // 5. Race-condition test B: User edits Arabic -> while in flight, user manually edits Italian -> in-flight AR->IT MUST be discarded!
  ctrl.noteSegmentEdit(segments[1], "ar", "النهاردة هنتكلم عن الرجاء");
  const p3 = ctrl.retranslateSegment(segments[1], segments, { force: false });
  assert.equal(translateCalls.length, 3);
  ctrl.noteSegmentEdit(segments[1], "it", "Oggi parliamo di speranza vera");
  assert.equal(segments[1].ar, "النهاردة هنتكلم عن الرجاء", "Manual Italian edit must leave Arabic bit-for-bit identical.");
  pendingResolvers[2].resolve({ it: "Traduzione automatica in ritardo" });
  const r3 = await p3;
  assert.equal(r3.applied, false);
  assert.equal(r3.stale, true);
  assert.equal(segments[1].it, "Oggi parliamo di speranza vera", "In-flight AR->IT response must NOT overwrite user's manual Italian edit!");
  assert.equal(appliedEvents.length, 1, "Only the single non-stale retranslation should have been applied.");

  // 6. Per-segment Reset (↺): starts an in-flight AR->IT (p4), then resets ONLY seg-2 ->
  //    MUST restore originalAr/originalIt/originalWords, fire ZERO extra API calls,
  //    cancel in-flight p4, and leave neighbor segments untouched!
  ctrl.noteSegmentEdit(segments[1], "ar", "النهاردة هنتكلم عن الصبر");
  const p4 = ctrl.retranslateSegment(segments[1], segments, { force: false });
  assert.equal(translateCalls.length, 4);
  const callsBeforeReset = translateCalls.length;

  const resetRes = await ctrl.resetSegment(segments[1]);
  assert.equal(resetRes.reset, true, "resetSegment must report reset: true for a modified segment.");
  assert.equal(translateCalls.length, callsBeforeReset, "Resetting a segment must trigger ZERO AR->IT API calls!");
  assert.equal(segments[1].ar, "النهاردة عندنا موضوع مهم", "Reset must restore exact originalAr.");
  assert.equal(segments[1].it, "Oggi abbiamo un tema importante", "Reset must restore exact originalIt.");
  assert.deepEqual(JSON.parse(JSON.stringify(segments[1].words)), origWords2, "Reset must restore exact originalWords.");
  assert.equal(ctrl.isSegmentModified(segments[1]), false, "Reset segment must no longer be marked modified.");
  assert.equal(ctrl.getState("seg-2").status, "idle", "Reset must clear loading state immediately.");
  assert.equal(resetEvents.length, 1);

  // Neighbor seg-1 (modified) and seg-3 (unmodified) MUST remain completely untouched
  assert.equal(segments[0].it, "Ciao a tutti voi!", "Resetting seg-2 must NOT touch seg-1.");
  assert.equal(ctrl.isSegmentModified(segments[0]), true, "seg-1 must remain modified.");
  assert.equal(segments[2].ar, "يلا نبدأ مع بعض", "Resetting seg-2 must NOT touch seg-3.");

  // Late resolution of in-flight p4 MUST be discarded as stale!
  pendingResolvers[3].resolve({ it: "Traduzione in ritardo dopo il reset" });
  const r4 = await p4;
  assert.equal(r4.applied, false);
  assert.equal(r4.stale, true);
  assert.equal(segments[1].it, "Oggi abbiamo un tema importante", "Late in-flight AR->IT must NOT overwrite reset segment!");

  // Clicking reset a second time on already-clean seg-2 must be a safe no-op
  const noopReset = await ctrl.resetSegment(segments[1]);
  assert.equal(noopReset.reset, false);
  assert.equal(noopReset.unchanged, true);
  assert.equal(translateCalls.length, callsBeforeReset);
}

/* ---------- 11. Distinct Arabic & Italian OFL Font Sets + Canvas document.fonts.load Preload + Sun Valley UI ---------- */
async function testDistinctFontSetsAndCanvasPreload() {
  const fontsDir = path.join(ROOT, "frontend", "static", "fonts");
  const manifestPath = path.join(fontsDir, "manifest.json");
  assert.equal(fs.existsSync(manifestPath), true, "frontend/static/fonts/manifest.json must exist.");

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(Array.isArray(manifest), true);
  assert.ok(manifest.length >= 16, `Expected at least 16 font entries in manifest.json, got ${manifest.length}.`);

  const arabicFamilies = new Set();
  const latinFamilies = new Set();
  for (const entry of manifest) {
    const filePath = path.join(fontsDir, entry.filename);
    assert.equal(fs.existsSync(filePath), true, `Missing font file in static/fonts: ${entry.filename}`);
    const header = fs.readFileSync(filePath).subarray(0, 4);
    const validTtf = (
      (header[0] === 0x00 && header[1] === 0x01 && header[2] === 0x00 && header[3] === 0x00)
      || header.toString("ascii") === "OTTO"
      || header.toString("ascii") === "true"
    );
    assert.equal(validTtf, true, `Invalid TrueType/OpenType header in ${entry.filename}`);
    if (entry.script === "ar") arabicFamilies.add(entry.family);
    if (entry.script === "latin") latinFamilies.add(entry.family);
    assert.ok(
      cssSource.includes(`font-family: "${entry.family}"`),
      `style.css must declare @font-face for "${entry.family}".`,
    );
    assert.ok(
      cssSource.includes(`/static/fonts/${entry.filename}`),
      `style.css must reference /static/fonts/${entry.filename}.`,
    );
  }

  for (const fam of ["Cairo", "Tajawal", "Aref Ruqaa", "Amiri", "Rakkas", "Reem Kufi", "Marhey", "Lalezar"]) {
    assert.equal(arabicFamilies.has(fam), true, `Missing required Arabic font family: ${fam}`);
  }
  for (const fam of ["Inter", "Montserrat", "Dancing Script", "Great Vibes", "Caveat", "Playfair Display", "Cormorant Garamond", "Cinzel"]) {
    assert.equal(latinFamilies.has(fam), true, `Missing required Italian/Latin font family: ${fam}`);
  }
  assert.equal(arabicFamilies.size, 8, "Must have exactly 8 distinct Arabic font families.");
  assert.equal(latinFamilies.size, 8, "Must have exactly 8 distinct Italian/Latin font families.");

  // Verify Canvas compositor calls document.fonts.load(...) before draw / export
  const fontLoads = [];
  const compSandbox = {
    window: {},
    document: {
      fonts: {
        async load(spec, sample) {
          fontLoads.push({ spec, sample });
          return [{ family: spec, status: "loaded" }];
        },
      },
    },
    console,
  };
  vm.runInNewContext(compositorSource, compSandbox);
  const comp = compSandbox.window.ClipFlowCompositor;
  assert.equal(typeof comp.ensureCanvasFontReady, "function");
  assert.equal(typeof comp.preloadFontsForStyle, "function");

  const loaded = await comp.preloadFontsForStyle({
    font_family: "Aref Ruqaa",
    bold: true,
    arabic_font_size: 90,
  });
  assert.equal(loaded, true, "preloadFontsForStyle must resolve true when document.fonts.load succeeds.");
  assert.ok(
    fontLoads.some((c) => c.spec.includes('"Aref Ruqaa"')),
    "preloadFontsForStyle must call document.fonts.load for the active font family.",
  );
  assert.ok(
    fontLoads.some((c) => c.spec.includes('"Cairo"')),
    "preloadFontsForStyle must also ensure Cairo fallback is preloaded.",
  );

  // Verify studio_flow.js & style.css wiring for visual font cards, Reset button, and Sun Valley Fluent styling
  assert.match(jsSource, /CURATED_STUDIO_FONTS/u);
  assert.match(jsSource, /data-action="reset-seg-original"/u);
  assert.match(jsSource, /preloadFontsForStyle/u);
  assert.match(jsSource, /suppressBlurResetSegId/u);
  assert.match(cssSource, /--f-bg-mica:/u, "style.css must define Sun Valley Mica background token.");
  assert.match(cssSource, /backdrop-filter:\s*blur\(/u, "style.css must apply Sun Valley Acrylic backdrop-filter.");
  assert.match(cssSource, /\.flow-font-card\b/u, "style.css must style visual font preview cards.");
  assert.match(cssSource, /\.flow-mini-reset\b/u, "style.css must style per-segment reset button.");
}

/* ---------- 12. CC0/PD Audio Presets, Calibrated 8% (0-35%) Volume Slider, Exclusive Preview & PCM Export Mixer ---------- */
async function testAudioPresetsVolumeAndPcmMixer() {
  const presetsDir = path.join(ROOT, "frontend", "static", "audio", "presets");
  const manifestPath = path.join(presetsDir, "manifest.json");
  const creditsPath = path.join(presetsDir, "CREDITS_CC0.md");
  assert.equal(fs.existsSync(manifestPath), true, "frontend/static/audio/presets/manifest.json must exist.");
  assert.equal(fs.existsSync(creditsPath), true, "frontend/static/audio/presets/CREDITS_CC0.md must exist.");

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const creditsMd = fs.readFileSync(creditsPath, "utf8");
  assert.equal(Array.isArray(manifest), true);
  assert.ok(manifest.length >= 20, `Expected >= 20 audio presets, got ${manifest.length}.`);

  const seenIds = new Set();
  let totalPresetBytes = 0;
  for (const item of manifest) {
    assert.ok(item.id && !seenIds.has(item.id), `Duplicate or missing preset id: ${item.id}`);
    seenIds.add(item.id);
    assert.ok(item.title && item.title.ar && item.title.it && item.title.en, `Preset ${item.id} must have trilingual title.`);
    assert.ok(item.mood && typeof item.mood === "string", `Preset ${item.id} must declare mood.`);
    assert.ok(Number(item.durationSec) >= 30, `Preset ${item.id} durationSec must be >= 30s.`);
    assert.ok(Number.isFinite(Number(item.previewStartSec)) && Number(item.previewStartSec) >= 0, `Preset ${item.id} must have previewStartSec >= 0.`);
    assert.ok(item.previewStartSec < item.durationSec, `Preset ${item.id} previewStartSec must be < durationSec.`);
    const mp3Path = path.join(presetsDir, item.file);
    assert.equal(fs.existsSync(mp3Path), true, `Missing preset MP3 file on disk: ${item.file}`);
    const stat = fs.statSync(mp3Path);
    totalPresetBytes += stat.size;
    assert.ok(stat.size >= 100_000 && stat.size <= 1_500_000, `Preset ${item.file} size out of expected lightweight range: ${stat.size}B`);
    const hdr = fs.readFileSync(mp3Path).subarray(0, 3);
    const validMp3 = (
      (hdr[0] === 0x49 && hdr[1] === 0x44 && hdr[2] === 0x33) // ID3
      || (hdr[0] === 0xFF && (hdr[1] & 0xE0) === 0xE0)        // MPEG frame sync
    );
    assert.equal(validMp3, true, `Preset ${item.file} must have a valid MP3/ID3 header.`);
    assert.ok(creditsMd.includes(item.file), `CREDITS_CC0.md must document ${item.file}.`);
  }
  assert.ok(
    totalPresetBytes <= 14 * 1024 * 1024,
    `Total audio preset catalog size must remain compact (<= 14 MB), got ${(totalPresetBytes / (1024 * 1024)).toFixed(2)} MB.`,
  );

  // Extract calibrated volume & exclusive preview helpers from studio_flow.js (Most Used tracker MUST be removed!)
  const mStart = jsSource.indexOf("const MUSIC_DEFAULT_VOLUME_PCT = 8;");
  const mEnd = jsSource.indexOf("const DEFAULT_TITLE =", mStart);
  assert.notEqual(mStart, -1, "MUSIC_DEFAULT_VOLUME_PCT helpers must exist in studio_flow.js.");
  assert.notEqual(mEnd, -1, "DEFAULT_TITLE boundary not found.");
  const mSb = { FSStore: () => null, OFFLINE_ASSETS_CACHE: "clipflow-offline-assets-v1", OFFLINE_ASSETS_META_KEY: "clipflow.offline.assets.v1", S: {} };
  vm.runInNewContext(
    `${jsSource.slice(mStart, mEnd)}\nthis.MUSIC_DEFAULT_VOLUME_PCT = MUSIC_DEFAULT_VOLUME_PCT;\nthis.MUSIC_MIN_VOLUME_PCT = MUSIC_MIN_VOLUME_PCT;\nthis.MUSIC_MAX_VOLUME_PCT = MUSIC_MAX_VOLUME_PCT;\nthis.clampMusicVolumePercent = clampMusicVolumePercent;\nthis.musicPercentToGain = musicPercentToGain;\nthis.gainToMusicPercent = gainToMusicPercent;\nthis.createExclusiveAudioPreviewController = createExclusiveAudioPreviewController;`,
    mSb,
  );

  // Verify "Più usate" sorting, tracker & badges are COMPLETELY REMOVED (clean fixed manifest.json order)
  for (const removed of ["clipflow.music.usage.v1", "createMusicUsageTracker", "musicUsageTracker", "is-top-used", "flow-music-sort-hint"]) {
    assert.equal(jsSource.includes(removed), false, `Removed Most Used music artifact '${removed}' must not exist in studio_flow.js.`);
    assert.equal(cssSource.includes(removed), false, `Removed Most Used music CSS '${removed}' must not exist in style.css.`);
  }

  // Step 7 (Music) markup must ALWAYS keep "Nessuna musica" card pinned BEFORE the fixed manifest.json preset list
  const s7mStart = jsSource.indexOf("function step7MusicLeftColumnHtml()");
  const s7mEnd = jsSource.indexOf("function step7Music()", s7mStart);
  assert.notEqual(s7mStart, -1);
  const s7mBody = jsSource.slice(s7mStart, s7mEnd);
  const idxNoneCard = s7mBody.indexOf('class="flow-music-none-card');
  const idxPresetsRender = s7mBody.indexOf("${presetCardsHtml}");
  assert.ok(idxNoneCard !== -1 && idxPresetsRender !== -1 && idxNoneCard < idxPresetsRender, "Step 7 Music must keep 'Nessuna musica' pinned above preset tracks.");
  assert.match(s7mBody, /const presets = Array\.isArray\(S\.presetTracks\)/u, "Step 7 Music must render S.presetTracks in clean fixed manifest.json order.");

  const trA = manifest[0];
  const trB = manifest[1];

  // Verify default 8% & strict [0, 35] clamping
  assert.equal(mSb.MUSIC_DEFAULT_VOLUME_PCT, 8);
  assert.equal(mSb.MUSIC_MIN_VOLUME_PCT, 0);
  assert.equal(mSb.MUSIC_MAX_VOLUME_PCT, 35);
  assert.equal(mSb.clampMusicVolumePercent(undefined), 8);
  assert.equal(mSb.clampMusicVolumePercent(NaN), 8);
  assert.equal(mSb.clampMusicVolumePercent(-10), 0);
  assert.equal(mSb.clampMusicVolumePercent(0), 0);
  assert.equal(mSb.clampMusicVolumePercent(8), 8);
  assert.equal(mSb.clampMusicVolumePercent(35), 35);
  assert.equal(mSb.clampMusicVolumePercent(90), 35);
  assert.equal(mSb.musicPercentToGain(8), 0.08);
  assert.equal(mSb.musicPercentToGain(60), 0.35);
  assert.equal(mSb.gainToMusicPercent(0.08), 8);
  assert.equal(mSb.gainToMusicPercent(0.55), 35);

  // Verify exclusive preview controller: starts at previewStartSec, pauses stageVideo & stops stage music
  let stageMusicStopped = 0;
  let stateLog = [];
  const fakeStageVideo = { paused: false, pauseCalls: 0, pause() { this.paused = true; this.pauseCalls += 1; } };
  const fakePreviewAudio = {
    src: "",
    volume: 1,
    currentTime: 0,
    duration: 68,
    readyState: 2,
    paused: true,
    pauseCalls: 0,
    playCalls: 0,
    pause() { this.paused = true; this.pauseCalls += 1; },
    async play() { this.paused = false; this.playCalls += 1; },
    addEventListener() {},
  };
  const previewCtrl = mSb.createExclusiveAudioPreviewController({
    previewAudio: fakePreviewAudio,
    getStageVideo: () => fakeStageVideo,
    onStopStageMusic: () => { stageMusicStopped += 1; },
    onStateChange: (id) => { stateLog.push(id); },
  });

  const rA = await previewCtrl.toggleTrack(trA, { resolveUrl: async (t) => t.url, volumePercent: 8 });
  assert.equal(rA.playing, true);
  assert.equal(rA.trackId, trA.id);
  assert.equal(fakeStageVideo.paused, true, "Starting track preview must pause main stage video.");
  assert.equal(stageMusicStopped, 1, "Starting track preview must stop synced stage music.");
  assert.equal(fakePreviewAudio.volume, 0.08, "Preview must start at calibrated 8% slider volume.");
  assert.equal(fakePreviewAudio.currentTime, trA.previewStartSec, "Preview must seek to preset previewStartSec.");

  // Switching to track B stops A and starts B at trB.previewStartSec
  const rB = await previewCtrl.toggleTrack(trB, { resolveUrl: async (t) => t.url, volumePercent: 14 });
  assert.equal(rB.playing, true);
  assert.equal(rB.trackId, trB.id);
  assert.equal(fakePreviewAudio.volume, 0.14);
  assert.equal(fakePreviewAudio.currentTime, trB.previewStartSec);

  // Clicking track B again pauses it
  const rStop = await previewCtrl.toggleTrack(trB, { resolveUrl: async (t) => t.url, volumePercent: 14 });
  assert.equal(rStop.playing, false);
  assert.equal(fakePreviewAudio.paused, true);
  assert.equal(previewCtrl.getPlayingId(), null);

  // Verify PCM Export Mixer in browser_renderer.js: loop + fade-in (1.2s) + fade-out (1.5s) + anti-clipping [-1, 1]
  const rendSb = { window: { Mp4Muxer: {} }, document: {}, performance: { now: () => 0 }, console };
  vm.runInNewContext(rendererSource, rendSb);
  const br = rendSb.window.ClipFlowBrowserRenderer;
  assert.equal(typeof br.mixVoiceAndMusicPcm, "function");
  assert.equal(typeof br.softLimitSample, "function");

  const sr = 10000; // lightweight 10 kHz rate for fast exact verification
  const totalFrames = 5 * sr; // 5.0 seconds clip
  const musicFrames = 1 * sr; // 1.0 second loopable music (repeats 5x!)
  const voiceL = new Float32Array(totalFrames);
  const voiceR = new Float32Array(totalFrames);
  const musicL = new Float32Array(musicFrames).fill(0.8);
  const musicR = new Float32Array(musicFrames).fill(0.8);

  // 1) Music-only loop + fade-in (1.2s) + fade-out (1.5s) at volume 0.10 (10%)
  const resFade = br.mixVoiceAndMusicPcm({
    voiceLeft: voiceL,
    voiceRight: voiceR,
    musicLeft: musicL,
    musicRight: musicR,
    totalFrames,
    sampleRate: sr,
    musicVolume: 0.10,
    fadeInSeconds: 1.2,
    fadeOutSeconds: 1.5,
  });
  assert.ok(Math.abs(resFade.left[0]) < 1e-4, "Fade-in must start near 0 at t=0s.");
  assert.ok(resFade.left[Math.round(0.6 * sr)] > 0.03 && resFade.left[Math.round(0.6 * sr)] < 0.05, "Mid fade-in (0.6s) must ramp smoothly.");
  assert.ok(Math.abs(resFade.left[Math.round(2.5 * sr)] - 0.08) < 0.005, "Steady middle looped section (2.5s = 3rd loop iteration) must hold full 0.8 * 0.10 = 0.08.");
  assert.ok(resFade.left[Math.round(4.25 * sr)] < resFade.left[Math.round(2.5 * sr)], "Fade-out region (4.25s) must attenuate smoothly.");
  assert.ok(Math.abs(resFade.left[totalFrames - 1]) < 1e-4, "Fade-out must end at 0 on final sample.");

  // 2) Anti-clipping soft limiter when loud voice (0.98) + music (0.35 * 1.0) sum > 1.0
  const loudVoice = new Float32Array(sr).fill(0.98);
  const loudMusic = new Float32Array(sr).fill(1.0);
  const resClip = br.mixVoiceAndMusicPcm({
    voiceLeft: loudVoice,
    voiceRight: loudVoice,
    musicLeft: loudMusic,
    musicRight: loudMusic,
    totalFrames: sr,
    sampleRate: sr,
    musicVolume: 0.35,
    fadeInSeconds: 0,
    fadeOutSeconds: 0,
  });
  assert.ok(resClip.peak <= 1.0, `Soft-limiter must keep mixed peak strictly <= 1.0, got ${resClip.peak}.`);
  assert.ok(resClip.peak >= 0.92, "Soft-limiter must preserve loudness cleanly without muting signal.");

  // 3) Verify ffmpeg.wasm fallback music filter graph helper
  const wasmSb = { window: {}, document: {}, console };
  vm.runInNewContext(wasmFallbackSource, wasmSb);
  const graph = wasmSb.window.ClipFlowWasmFallback.buildBackgroundMusicFilterGraph({
    durationSeconds: 30,
    musicVolume: 0.08,
    fadeInSeconds: 1.2,
    fadeOutSeconds: 1.5,
  });
  assert.match(graph, /volume=0\.0800/u);
  assert.match(graph, /afade=t=in:st=0:d=1\.20/u);
  assert.match(graph, /afade=t=out:st=28\.50:d=1\.50/u);
  assert.match(graph, /amix=inputs=2/u);
  assert.match(graph, /alimiter=/u);

  // 4) Step 7 (Music) Canvas + Combined Video + Synced Music Playback Controller test
  assert.match(jsSource, /function step7Music\(\) \{\s*return `<div class="flow-step flow-w-1120">[\s\S]*?<div class="flow-split-r">\$\{stageHtml\(\)\}<\/div>/u, "Step 7 Music must mount stageHtml() (<video> + <canvas>) with .flow-w-1120 split layout identical to Step 4.");
  assert.match(cssSource, /\.flow-stage\s*\{[\s\S]*?isolation:\s*isolate;/u, ".flow-stage must isolate stacking context.");
  assert.match(cssSource, /\.flow-stage video\s*\{[\s\S]*?z-index:\s*1;/u, ".flow-stage video must stay strictly behind canvas (z-index: 2).");
  assert.match(jsSource, /createStageMusicSyncController/u, "studio_flow.js must define createStageMusicSyncController.");

  const syncSb = { FSStore: () => null, OFFLINE_ASSETS_CACHE: "clipflow-offline-assets-v1", OFFLINE_ASSETS_META_KEY: "clipflow.offline.assets.v1", S: {} };
  vm.runInNewContext(
    `${jsSource.slice(mStart, mEnd)}\nthis.createStageMusicSyncController = createStageMusicSyncController;`,
    syncSb,
  );
  const stageVid = {
    paused: true,
    muted: false,
    currentTime: 5.0,
    playCalls: 0,
    pauseCalls: 0,
    async play() { this.paused = false; this.playCalls += 1; },
    pause() { this.paused = true; this.pauseCalls += 1; },
  };
  const bgAudio = {
    src: "",
    volume: 1,
    muted: false,
    currentTime: 0,
    duration: 68,
    readyState: 2,
    paused: true,
    loadCalls: 0,
    playCalls: 0,
    pauseCalls: 0,
    load() { this.loadCalls += 1; },
    async play() { this.paused = false; this.playCalls += 1; },
    pause() { this.paused = true; this.pauseCalls += 1; },
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeSettings = {
    background_music: { enabled: false, track_id: null, music_volume: 0.08, fade_in_seconds: 1.2, fade_out_seconds: 1.5 },
  };
  let canvasActivated = 0;
  let fontEnsured = 0;
  let standaloneStopped = 0;
  const stageCtrl = syncSb.createStageMusicSyncController({
    stageMusicAudio: bgAudio,
    getStageVideo: () => stageVid,
    getSettings: () => fakeSettings,
    getTrimWindow: () => ({ lo: 2.0, hi: 45.0 }),
    findTrack: (id) => manifest.find((t) => t.id === id) ? { ...manifest.find((t) => t.id === id), isPreset: true } : null,
    onStopStandalonePreview: () => { standaloneStopped += 1; },
    onEnsureCanvasActive: () => { canvasActivated += 1; },
    onEnsureFontReady: () => { fontEnsured += 1; },
  });

  // Case A: Video paused -> clicking a preset starts combined Video + Canvas + Synced Music immediately!
  const sel1 = await stageCtrl.selectTrackAndPlay(trA.id);
  assert.equal(sel1.started, true);
  assert.equal(sel1.hotSwapped, false);
  assert.equal(stageVid.paused, false, "Selecting a track when paused must start stageVideo immediately.");
  assert.equal(bgAudio.paused, false, "Selecting a track must start stageMusicAudio in sync.");
  assert.equal(bgAudio.volume, 0.08, "Synced music must start at calibrated 8% volume.");
  assert.ok(Math.abs(bgAudio.currentTime - 3.0) < 0.05, "Music time must align to video.currentTime - trimLo (5.0 - 2.0 = 3.0s).");
  assert.ok(canvasActivated >= 1 && fontEnsured >= 1, "Canvas loop & OFL font must be ensured active in Step 6.");

  // Case B: Video already playing -> clicking track B hot-swaps music uninterrupted (no video pause/reset)!
  const prevPlayCalls = stageVid.playCalls;
  stageVid.currentTime = 12.5;
  const sel2 = await stageCtrl.selectTrackAndPlay(trB.id);
  assert.equal(sel2.started, true);
  assert.equal(sel2.hotSwapped, true, "Switching track while playing must hot-swap without pausing video.");
  assert.equal(stageVid.pauseCalls, 0, "Hot-swapping track must NEVER pause stageVideo.");
  assert.equal(stageVid.playCalls, prevPlayCalls, "Hot-swapping track must NOT restart stageVideo.");
  assert.equal(stageCtrl.getLoadedTrackId(), trB.id);
  assert.ok(Math.abs(bgAudio.currentTime - 10.5) < 0.05, "Hot-swapped music must align to current clip time (12.5 - 2.0 = 10.5s).");

  // Case C: Dragging volume slider live adjusts gain instantaneously without pausing video; 0% mutes music only
  const volUp = stageCtrl.updateVolumePercent(18);
  assert.equal(volUp.pct, 18);
  assert.equal(bgAudio.volume, 0.18);
  assert.equal(stageVid.paused, false);
  stageCtrl.updateVolumePercent(0);
  assert.equal(bgAudio.paused, true, "Volume 0% must pause background music cleanly.");
  assert.equal(stageVid.paused, false, "Volume 0% must keep video playing cleanly.");
  stageCtrl.updateVolumePercent(10);
  assert.equal(bgAudio.paused, false, "Raising volume from 0% while video plays must resume music immediately.");
  assert.equal(bgAudio.volume, 0.10);

  // Case D: Selecting "Nessuna musica" stops background music immediately while leaving video + Canvas clean
  stageCtrl.clearMusic();
  assert.equal(fakeSettings.background_music.enabled, false);
  assert.equal(fakeSettings.background_music.track_id, null);
  assert.equal(bgAudio.paused, true, "Selecting 'Nessuna musica' must stop stageMusicAudio immediately.");
  assert.equal(stageVid.paused, false, "Selecting 'Nessuna musica' must leave video voice + Canvas intact.");
  assert.ok(standaloneStopped >= 1);
}

/* ---------- 13. Localization (lang/dir sync), Google Translate Block & Strict Per-Field LTR/RTL Isolation ---------- */
function testLocalizationSyncNotranslateAndBidiFields() {
  // 1. HTML head must block browser Google Translate and contain zero hardcoded Arabic shell strings
  assert.match(htmlSource, /<meta\s+name="google"\s+content="notranslate">/u);
  assert.match(htmlSource, /<meta\s+http-equiv="Content-Language"\s+content="it">/u);
  assert.match(htmlSource, /<html[^>]+translate="no"[^>]*class="notranslate"/u);
  assert.match(htmlSource, /d\.lang=l;\s*d\.dir=l==="ar"\?"rtl":"ltr";/u, "Head inline script must sync lang/dir before first paint.");
  assert.doesNotMatch(htmlSource, /[\u0600-\u06FF]/u, "index.html shell must not hardcode Arabic strings that confuse Chrome language detection.");

  // 2. Extract and run syncDocumentLanguage against a mock document across IT, AR, EN switches
  const fnStart = jsSource.indexOf("function syncDocumentLanguage(");
  const fnEnd = jsSource.indexOf("\n  function getSavedTheme(", fnStart);
  assert.notEqual(fnStart, -1, "syncDocumentLanguage must exist in studio_flow.js.");
  assert.notEqual(fnEnd, -1);
  const langSb = {};
  vm.runInNewContext(
    `${jsSource.slice(fnStart, fnEnd)}\nthis.syncDocumentLanguage = syncDocumentLanguage;`,
    langSb,
  );

  const metaContent = { value: "it", setAttribute(k, v) { if (k === "content") this.value = v; } };
  const classes = new Set();
  const attrs = {};
  const mockDoc = {
    documentElement: {
      lang: "",
      dir: "",
      dataset: {},
      setAttribute(k, v) { attrs[k] = v; },
      classList: { add(c) { classes.add(c); } },
    },
    querySelector(sel) {
      return sel === 'meta[http-equiv="Content-Language"]' ? metaContent : null;
    },
  };

  langSb.syncDocumentLanguage("it", mockDoc);
  assert.equal(mockDoc.documentElement.lang, "it");
  assert.equal(mockDoc.documentElement.dir, "ltr");
  assert.equal(mockDoc.documentElement.dataset.lang, "it");
  assert.equal(metaContent.value, "it");
  assert.equal(attrs.translate, "no");
  assert.equal(classes.has("notranslate"), true);

  langSb.syncDocumentLanguage("ar", mockDoc);
  assert.equal(mockDoc.documentElement.lang, "ar");
  assert.equal(mockDoc.documentElement.dir, "rtl");
  assert.equal(mockDoc.documentElement.dataset.lang, "ar");
  assert.equal(metaContent.value, "ar");

  langSb.syncDocumentLanguage("en", mockDoc);
  assert.equal(mockDoc.documentElement.lang, "en");
  assert.equal(mockDoc.documentElement.dir, "ltr");
  assert.equal(mockDoc.documentElement.dataset.lang, "en");
  assert.equal(metaContent.value, "en");

  // 3. Verify strict per-field direction & language attributes in Revisione Testi (independent of UI language!)
  assert.match(
    jsSource,
    /<textarea rows="2" dir="rtl" lang="ar" translate="no" class="flow-ar notranslate" data-seg-id="\$\{esc\(seg\.id\)\}" data-seg-field="ar"/u,
    "Arabic textareas must always enforce dir='rtl' lang='ar' translate='no' class='flow-ar notranslate'.",
  );
  assert.match(
    jsSource,
    /<textarea rows="2" dir="ltr" lang="it" translate="no" class="flow-it notranslate/u,
    "Italian textareas must always enforce dir='ltr' lang='it' translate='no' class='flow-it notranslate'.",
  );

  // 4. Verify CSS enforces directional isolation via unicode-bidi: isolate on both IT (LTR) and AR (RTL) fields
  assert.match(
    cssSource,
    /textarea\[data-seg-field="it"\][\s\S]*?direction:\s*ltr\s*!important;[\s\S]*?text-align:\s*left\s*!important;[\s\S]*?unicode-bidi:\s*isolate;/u,
    "CSS must isolate Italian fields strictly LTR regardless of UI direction.",
  );
  assert.match(
    cssSource,
    /textarea\[data-seg-field="ar"\][\s\S]*?direction:\s*rtl\s*!important;[\s\S]*?text-align:\s*right\s*!important;[\s\S]*?unicode-bidi:\s*isolate;/u,
    "CSS must isolate Arabic fields strictly RTL regardless of UI direction.",
  );
}

/* ---------- 14. Smartphone Responsive CSS & Security/UI Audit Regressions ---------- */
function testMobileResponsiveAndSecurityAuditRegressions() {
  // 1. Mobile responsive @media breakpoints (<= 768px and <= 480px)
  assert.match(cssSource, /@media\s*\(max-width:\s*768px\)/u, "style.css must define @media (max-width: 768px) responsive block.");
  assert.match(cssSource, /@media\s*\(max-width:\s*480px\)/u, "style.css must define @media (max-width: 480px) responsive block.");
  assert.match(cssSource, /overflow-x:\s*clip;/u, "html/body must prevent horizontal overflow with overflow-x: clip.");
  assert.match(cssSource, /overflow-x:\s*auto;[\s\S]*?-webkit-overflow-scrolling:\s*touch;[\s\S]*?scrollbar-width:\s*none;/u, "Mobile stepper (.flow-dots) must scroll horizontally smoothly without scrollbar.");
  assert.match(cssSource, /env\(safe-area-inset-bottom/u, "Mobile footer and main area must respect safe-area-inset-bottom.");
  assert.match(cssSource, /@media\s*\(max-width:\s*768px\)[\s\S]*?\.flow-font-grid\s*\{[\s\S]*?repeat\(2,\s*minmax\(0,\s*1fr\)\)/u, "Mobile font grid must render 2 columns on <= 768px.");
  assert.match(cssSource, /@media\s*\(max-width:\s*768px\)[\s\S]*?textarea,[\s\S]*?font-size:\s*16px;/u, "Mobile inputs/textareas must enforce font-size >= 16px to prevent iOS Safari auto-zoom.");

  // 2. CSS audit fixes: --radius-md defined & .flow-play-btn dark-mode readable color
  assert.match(cssSource, /--radius-md:\s*12px;/u, ":root must define --radius-md.");
  assert.match(cssSource, /\.flow-play-btn\s*\{[\s\S]*?color:\s*var\(--f-primary-text\);/u, ".flow-play-btn must use var(--f-primary-text) so Play/Pause icon stays visible in Dark Mode.");

  // 3. JS audit fixes: safeCssFont/safeCssColor sanitization, defined pause/square icons, valid toast keys
  const helperStart = jsSource.indexOf("const esc = (v) =>");
  const helperEnd = jsSource.indexOf("const setPath =", helperStart);
  assert.notEqual(helperStart, -1);
  assert.notEqual(helperEnd, -1);
  const secSb = {};
  vm.runInNewContext(
    `${jsSource.slice(helperStart, helperEnd)}\nthis.esc = esc;\nthis.safeCssFont = safeCssFont;\nthis.safeCssColor = safeCssColor;`,
    secSb,
  );
  assert.equal(secSb.safeCssFont("Cairo';background:url(javascript:alert(1))"), "Cairobackground:urljavascript:alert1");
  assert.equal(secSb.safeCssFont("''\";{}"), "Cairo");
  assert.equal(secSb.safeCssColor("#B061FF"), "#B061FF");
  assert.equal(secSb.safeCssColor("transparent"), "transparent");
  assert.equal(secSb.safeCssColor("red;background:url(x)", "#FFFFFF"), "#FFFFFF");

  const iconsStart = jsSource.indexOf("const ICONS = {");
  const iconsEnd = jsSource.indexOf("const ICO = ICONS;", iconsStart);
  assert.notEqual(iconsStart, -1);
  const iconsSlice = jsSource.slice(iconsStart, iconsEnd);
  assert.match(iconsSlice, /\bpause:\s*ico\(/u, "ICONS.pause must be defined.");
  assert.match(iconsSlice, /\bsquare:\s*ico\(/u, "ICONS.square must be defined.");
  assert.equal((iconsSlice.match(/\brefresh:\s*ico\(/gu) || []).length, 1, "ICONS.refresh must not be duplicated.");

  for (const badKey of ["toast_preset_deleted", "toast_preset_updated", "toast_preset_default"]) {
    assert.equal(jsSource.includes(badKey), false, `Undefined i18n key '${badKey}' must not appear in studio_flow.js.`);
  }
  assert.match(jsSource, /window\.addEventListener\("beforeunload"/u, "studio_flow.js must clean up object URLs on beforeunload.");

  // 4. Security headers in vercel.json (safe for WebCodecs/ffmpeg.wasm, zero COEP)
  const vercelCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
  const globalHeadersEntry = (vercelCfg.headers || []).find((h) => h.source === "/(.*)");
  assert.ok(globalHeadersEntry, "vercel.json must define global security headers on /(.*).");
  const hdrMap = Object.fromEntries((globalHeadersEntry.headers || []).map((h) => [h.key, h.value]));
  assert.equal(hdrMap["X-Content-Type-Options"], "nosniff");
  assert.equal(hdrMap["Referrer-Policy"], "strict-origin-when-cross-origin");
  assert.equal(hdrMap["X-Frame-Options"], "DENY");
  assert.ok(hdrMap["Permissions-Policy"], "vercel.json must define Permissions-Policy.");
  assert.equal(JSON.stringify(vercelCfg).includes("Cross-Origin-Embedder-Policy"), false, "vercel.json must never set COEP.");
}

/* ---------- 15. Phase 2: 8-Step Flow, Persistent Logo, 500-Char Tags, Never-Auto Music, Redesigned UI & Renders Store ---------- */
async function testPhase2EightStepsLogoTagsMusicAndRenders() {
  // 1. 8-step stepper invariants (Logo at Step 6, Music at Step 7, Export at Step 8)
  assert.match(jsSource, /const TOTAL_STEPS = 8;/u, "Studio must use 8 guided steps.");
  assert.match(jsSource, /const STEP_LOGO = 6;/u);
  assert.match(jsSource, /const STEP_MUSIC = 7;/u);
  assert.match(jsSource, /const STEP_EXPORT = 8;/u);
  assert.match(jsSource, /6:\s*"logo"/u, "STEP_TO_TAB must map step 6 to 'logo'.");
  assert.match(jsSource, /7:\s*"music"/u, "STEP_TO_TAB must map step 7 to 'music'.");
  assert.match(jsSource, /8:\s*"export"/u, "STEP_TO_TAB must map step 8 to 'export'.");
  assert.match(jsSource, /\[step1Video,\s*step2Mode,\s*step3Language,\s*step4Style,\s*step5Title,\s*step6Logo,\s*step7Music,\s*step8Export\]/u, "renderSurvey must dispatch all 8 steps in exact order.");

  // 2. Canvas Compositor Logo Watermark 1:1 geometry + drawLogoWatermark + renderOverlayFrame burn-in
  const comp = loadCanvasCompositor();
  assert.equal(typeof comp.computeLogoDrawRect, "function");
  assert.equal(typeof comp.drawLogoWatermark, "function");

  const rTR = comp.computeLogoDrawRect(1080, 1920, 400, 200, { position: "top_right", size_percent: 20, margin_percent: 5, opacity: 80 });
  assert.equal(rTR.w, 216, "20% of 1080px width must be 216px.");
  assert.equal(rTR.h, 108, "2:1 logo must preserve exact aspect ratio.");
  assert.equal(rTR.x, 1080 - 54 - 216, "top_right x must respect 5% margin of min(1080,1920)=54px.");
  assert.equal(rTR.y, 54);
  assert.ok(Math.abs(rTR.alpha - 0.8) < 1e-6);

  const rBL = comp.computeLogoDrawRect(1080, 1920, 400, 400, { position: "bottom_left", size_percent: 15, margin_percent: 4, opacity: 100 });
  assert.equal(rBL.x, Math.round(1080 * 0.04));
  assert.equal(rBL.y, 1920 - Math.round(1080 * 0.04) - rBL.h);

  const logoDraw = createMockCanvasContext();
  comp.renderOverlayFrame(logoDraw.ctx, 1.0, {
    width: 1080,
    height: 1920,
    cues: [],
    style: {},
    logoOverlay: { enabled: true, position: "top_left", size_percent: 16, opacity: 85, margin_percent: 4 },
    logoImage: { naturalWidth: 300, naturalHeight: 150 },
  });
  const logoCall = logoDraw.calls.find((c) => c[0] === "drawImage");
  assert.ok(logoCall, "renderOverlayFrame must draw enabled logo watermark onto Canvas.");
  assert.equal(logoCall[3], 173, "Logo width should be ~16% of 1080.");
  assert.match(rendererSource, /logoOverlay:\s*activeLogoOverlay/u, "browser_renderer.js must burn logoOverlay into exported MP4 frames.");
  assert.match(jsSource, /function step6Logo\(\) \{\s*return `<div class="flow-step flow-w-1120">[\s\S]*?<div class="flow-split-r">\$\{stageHtml\(\)\}<\/div>/u, "Step 6 Logo must mount live Video + Canvas stageHtml().");

  // 3. Extract Phase 2 pure helpers from studio_flow.js and run unit tests
  const mStart = jsSource.indexOf("const MUSIC_DEFAULT_VOLUME_PCT = 8;");
  const mEnd = jsSource.indexOf("const DEFAULT_TITLE =", mStart);
  assert.notEqual(mStart, -1);
  assert.notEqual(mEnd, -1);
  const p2Sb = { FSStore: () => null, OFFLINE_ASSETS_CACHE: "clipflow-offline-assets-v1", OFFLINE_ASSETS_META_KEY: "clipflow.offline.assets.v1", S: {} };
  vm.runInNewContext(
    `${jsSource.slice(mStart, mEnd)}
    this.createStageMusicSyncController = createStageMusicSyncController;
    this.createPersistentLogoStore = createPersistentLogoStore;
    this.createOfflineAssetsManager = createOfflineAssetsManager;
    this.parseTagTokens = parseTagTokens;
    this.packTagsWithinLimit = packTagsWithinLimit;
    this.addTagsWithinLimit = addTagsWithinLimit;
    this.applyFindReplaceSegments = applyFindReplaceSegments;
    this.buildSubtitleFileText = buildSubtitleFileText;`,
    p2Sb,
  );

  // 3a. Persistent Logo Store round-trip (save -> load -> remove)
  const logoMem = new Map();
  const logoStore = p2Sb.createPersistentLogoStore({
    indexedDBRef: null,
    storage: {
      getItem: (k) => (logoMem.has(k) ? logoMem.get(k) : null),
      setItem: (k, v) => logoMem.set(k, String(v)),
      removeItem: (k) => logoMem.delete(k),
    },
    storageKey: "clipflow.logo.v1",
  });
  assert.equal(await logoStore.load(), null);
  await logoStore.save({ dataUrl: "data:image/png;base64,iVBORw0KGgo=", name: "chiesa.png", width: 256, height: 256 });
  const loadedLogo = await logoStore.load();
  assert.ok(loadedLogo && loadedLogo.name === "chiesa.png" && loadedLogo.dataUrl.startsWith("data:image/png"));
  await logoStore.remove();
  assert.equal(await logoStore.load(), null);

  // 3b. Strict <= 500-char Tag Manager packing, dedup & hard cap enforcement
  const manyTags = [
    "عظة قبطية", "تأملات روحية", "القداس الإلهي", "الكتاب المقدس", "صلاة يومية",
    "كنيسة الإسكندرية", "كلمات روحية", "مسيحية", "إيمان ورجاء", "ترانيم هادئة",
    "chiesa copta", "riflessioni spirituali", "omelia tradotta", "fede cristiana", "preghiera del giorno",
    "vangelo spiegato", "sottotitoli italiano", "parole di luce", "pace interiore", "spiritualità",
    "coptic orthodox", "bible reflection", "vita cristiana", "messaggio di speranza", "comunità cristiana",
    "عظة مؤثرة", "تفسير الإنجيل", "رسالة اليوم", "حياة الصلاة", "المحبة والسلام",
    "tag extra lunghissimo che deve essere tagliato se supera esattamente cinquecento caratteri finali",
    "altro tag molto lungo per verificare il blocco rigido a cinquecento caratteri",
  ];
  const packed = p2Sb.packTagsWithinLimit(manyTags, 500);
  assert.ok(packed.list.length >= 20, `Expected >= 20 packed bilingual tags near 500 chars, got ${packed.list.length}.`);
  assert.ok(packed.length <= 500, `Packed tags must NEVER exceed 500 chars, got ${packed.length}.`);
  assert.ok(packed.length >= 420, `Dense bilingual tags should fill most of the 500-char budget, got ${packed.length}.`);

  const addRes = p2Sb.addTagsWithinLimit(packed.list, "nuovo tag impossibile molto lungo che supera il tetto massimo consentito di cinquecento caratteri");
  assert.ok(addRes.length <= 500, "Adding tags must NEVER exceed 500 chars.");
  assert.equal(addRes.rejectedLimit, true, "Over-limit tag addition must flag rejectedLimit=true.");

  // 3c. Fix Musica MAI automatica: stale enabled=true without user_selected=true OR non-music step MUST stay silent!
  const fakeVid = { paused: false, muted: false, currentTime: 3.0, async play() {}, pause() {} };
  const fakeAud = { src: "", volume: 1, muted: false, currentTime: 0, duration: 68, readyState: 2, paused: true, playCalls: 0, async play() { this.paused = false; this.playCalls += 1; }, pause() { this.paused = true; }, load() {}, addEventListener() {} };
  const staleSettings = { background_music: { enabled: true, track_id: "piano-meditation", user_selected: false, music_volume: 0.08 } };
  const strictCtrl = p2Sb.createStageMusicSyncController({
    stageMusicAudio: fakeAud,
    getStageVideo: () => fakeVid,
    getSettings: () => staleSettings,
    getTrimWindow: () => ({ lo: 0, hi: 60 }),
    findTrack: () => ({ id: "piano-meditation", isPreset: true, url: "/static/audio/presets/01-piano-meditation.mp3" }),
    canPlayOnCurrentStep: () => true,
  });
  const blockedSync = await strictCtrl.sync({ wantPlay: true });
  assert.equal(blockedSync.active, false, "Music without explicit user_selected=true must NEVER auto-play.");
  assert.equal(fakeAud.playCalls, 0);

  // Even if user_selected=true, non-music/non-export steps (canPlayOnCurrentStep=false) must keep music silent
  staleSettings.background_music.user_selected = true;
  const wrongStepCtrl = p2Sb.createStageMusicSyncController({
    stageMusicAudio: fakeAud,
    getStageVideo: () => fakeVid,
    getSettings: () => staleSettings,
    getTrimWindow: () => ({ lo: 0, hi: 60 }),
    findTrack: () => ({ id: "piano-meditation", isPreset: true, url: "/static/audio/presets/01-piano-meditation.mp3" }),
    canPlayOnCurrentStep: () => false,
  });
  const blockedStep = await wrongStepCtrl.sync({ wantPlay: true });
  assert.equal(blockedStep.active, false, "Music must not play on unrelated steps when canPlayOnCurrentStep() is false.");
  assert.match(jsSource, /DEFAULT_MUSIC = \{\s*enabled: false,\s*track_id: null,\s*user_selected: false/u, "DEFAULT_MUSIC must explicitly default to user_selected: false.");

  // 3d. Find & Replace (#1) + 1-click SRT/VTT/TXT export (#3) + Playback Speed (#9) + Cover HD (#5)
  const frSegs = [
    { id: "s1", start: 0, end: 3.5, ar: "كنيسة القديس أثناسيوس", it: "Chiesa di San Atanasio" },
    { id: "s2", start: 3.5, end: 7.0, ar: "أثناسيوس الرسولي", it: "Sant'Atanasio" },
  ];
  const frRes = p2Sb.applyFindReplaceSegments(frSegs, { find: "أثناسيوس", replace: "أثناسيوس العظيم", scope: "ar" });
  assert.equal(frRes.totalMatches, 2);
  assert.equal(frSegs[0].ar, "كنيسة القديس أثناسيوس العظيم");
  assert.equal(frSegs[0].it, "Chiesa di San Atanasio", "AR-only Find & Replace must never alter Italian.");

  const srtBoth = p2Sb.buildSubtitleFileText(frSegs, { format: "srt", mode: "both" });
  assert.match(srtBoth, /00:00:00,000 --> 00:00:03,500/u);
  assert.match(srtBoth, /Chiesa di San Atanasio/u);
  assert.match(srtBoth, /كنيسة القديس أثناسيوس العظيم/u);
  const vttAr = p2Sb.buildSubtitleFileText(frSegs, { format: "vtt", mode: "ar" });
  assert.match(vttAr, /^WEBVTT\n/u);
  assert.match(vttAr, /00:00:00\.000 --> 00:00:03\.500/u);
  assert.doesNotMatch(vttAr, /Chiesa di San Atanasio/u);

  assert.match(jsSource, /data-action="stage-speed"/u, "Stage player must expose playback speed controls.");
  assert.match(jsSource, /data-action="capture-cover-hd"/u, "Stage player must expose HD cover capture button.");

  // 3e. Redesigned Local Renders Store ("Scarica render vecchi") exports & UI hooks
  assert.match(localStoreSource, /listAllRenders/u, "local_renders_store.js must export listAllRenders().");
  assert.match(localStoreSource, /thumbnail_data_url/u, "local_renders_store.js must store thumbnail_data_url.");
  assert.match(localStoreSource, /project_name/u, "local_renders_store.js must store project_name.");
  assert.match(jsSource, /class="flow-renders-grid"/u, "Past renders must render as Sun Valley cards grid.");
  assert.match(jsSource, /class="flow-renders-empty"/u, "Past renders must render clean empty state.");
}

/* ---------- 16. Final Release Polish: 20-Attempt Login Lockout, Non-Resettable Cohere, Free Drag Logo, Offline Cache & Fast Translation ---------- */
async function testFinalSixInterventions() {
  // 1. Login 20-attempt lockout UI & countdown
  assert.match(jsSource, /function startLoginLockoutCountdown\(/u, "Login modal must enforce live lockout countdown on 429.");
  assert.match(jsSource, /login_wrong_remaining/u, "Login modal must show remaining attempts out of 20.");
  assert.match(jsSource, /login_locked_msg/u, "Login modal must show localized lockout message.");

  // 2. Non-resettable Cohere popover (zero reset/edit buttons + Cohere Dashboard link + faithful recordConfirmedCall)
  for (const forbidden of ["asr-quota-reset", "asr-quota-edit-toggle", "asr-quota-save", "asrQuotaEditing"]) {
    assert.equal(jsSource.includes(forbidden), false, `Cohere manual reset/edit control '${forbidden}' must be completely removed.`);
  }
  assert.match(jsSource, /https:\/\/dashboard\.cohere\.com/u, "Cohere popover must link directly to dashboard.cohere.com.");
  assert.match(jsSource, /recordConfirmedCall\(/u, "studio_flow.js must record Cohere calls via recordConfirmedCall on backend confirmation.");

  // 3. Free Draggable Logo (xPct / yPct in 0..1, strict clamp, preview-only selection frame, persistent placement)
  const comp = loadCanvasCompositor();
  assert.equal(typeof comp.cornerToLogoCoords, "function");
  assert.equal(typeof comp.resolveLogoNormalizedPos, "function");

  const rCenter = comp.computeLogoDrawRect(1080, 1920, 400, 200, { x_pct: 0.5, y_pct: 0.5, size_percent: 20, opacity: 90 });
  assert.equal(rCenter.w, 216);
  assert.equal(rCenter.h, 108);
  assert.equal(rCenter.x, Math.round((1080 - 216) * 0.5), "x_pct=0.5 must center logo horizontally.");
  assert.equal(rCenter.y, Math.round((1920 - 108) * 0.5), "y_pct=0.5 must center logo vertically.");
  assert.equal(rCenter.xPct, 0.5);
  assert.equal(rCenter.yPct, 0.5);

  // Out-of-bounds free coords strictly clamp inside canvas edges
  const rClampHi = comp.computeLogoDrawRect(1080, 1920, 400, 200, { x_pct: 1.9, y_pct: 2.5, size_percent: 20 });
  assert.equal(rClampHi.x, 1080 - rClampHi.w, "x_pct > 1 must clamp flush to right canvas edge.");
  assert.equal(rClampHi.y, 1920 - rClampHi.h, "y_pct > 1 must clamp flush to bottom canvas edge.");
  const rClampLo = comp.computeLogoDrawRect(1080, 1920, 400, 200, { x_pct: -0.5, y_pct: -0.2, size_percent: 20 });
  assert.equal(rClampLo.x, 0);
  assert.equal(rClampLo.y, 0);

  // Selection frame drawn ONLY when showSelectionFrame=true (Step 6 live preview), NEVER on export (default false)!
  const exportCtx = createMockCanvasContext();
  exportCtx.ctx.strokeRect = (...args) => exportCtx.calls.push(["strokeRect", ...args]);
  comp.renderOverlayFrame(exportCtx.ctx, 1.0, {
    width: 1080,
    height: 1920,
    cues: [],
    style: {},
    logoOverlay: { enabled: true, x_pct: 0.4, y_pct: 0.3, size_percent: 16, opacity: 90 },
    logoImage: { naturalWidth: 300, naturalHeight: 150 },
  });
  assert.equal(exportCtx.calls.some((c) => c[0] === "strokeRect"), false, "Export renderOverlayFrame must NEVER draw logo selection frame.");

  const previewCtx = createMockCanvasContext();
  previewCtx.ctx.strokeRect = (...args) => previewCtx.calls.push(["strokeRect", ...args]);
  comp.renderOverlayFrame(previewCtx.ctx, 1.0, {
    width: 1080,
    height: 1920,
    cues: [],
    style: {},
    logoOverlay: { enabled: true, x_pct: 0.4, y_pct: 0.3, size_percent: 16, opacity: 90 },
    logoImage: { naturalWidth: 300, naturalHeight: 150 },
    showLogoSelectionFrame: true,
  });
  assert.equal(previewCtx.calls.some((c) => c[0] === "strokeRect"), true, "Step 6 live preview with showLogoSelectionFrame=true must draw selection guide.");

  assert.match(jsSource, /setPointerCapture\(ev\.pointerId\)/u, "Logo drag must capture pointer via Pointer Events.");
  assert.match(cssSource, /\.flow-stage\.is-logo-draggable canvas\s*\{[\s\S]*?touch-action:\s*none;/u, "Draggable logo canvas must set touch-action: none.");

  // Persistent Logo Store saves & restores free coordinates (xPct, yPct, position, sizePercent, opacity)
  const mStart = jsSource.indexOf("const MUSIC_DEFAULT_VOLUME_PCT = 8;");
  const mEnd = jsSource.indexOf("const DEFAULT_TITLE =", mStart);
  const sb = { FSStore: () => null, OFFLINE_ASSETS_CACHE: "clipflow-offline-assets-v1", OFFLINE_ASSETS_META_KEY: "clipflow.offline.assets.v1", S: {} };
  vm.runInNewContext(
    `${jsSource.slice(mStart, mEnd)}
    this.createPersistentLogoStore = createPersistentLogoStore;
    this.createOfflineAssetsManager = createOfflineAssetsManager;`,
    sb,
  );
  const logoMem = new Map();
  let wsLogo = null;
  const logoStore = sb.createPersistentLogoStore({
    indexedDBRef: null,
    storage: {
      getItem: (k) => (logoMem.has(k) ? logoMem.get(k) : null),
      setItem: (k, v) => logoMem.set(k, String(v)),
      removeItem: (k) => logoMem.delete(k),
    },
    onPersistWorkspace: async (r) => { wsLogo = r; },
    onLoadWorkspace: async () => wsLogo,
  });
  await logoStore.save({ dataUrl: "data:image/png;base64,iVBORw0KGgo=", name: "cross.png", width: 200, height: 200, xPct: 0.72, yPct: 0.18, position: "custom", sizePercent: 18, opacity: 85 });
  await logoStore.updatePlacement({ xPct: 0.25, yPct: 0.64, position: "custom", sizePercent: 22, opacity: 80 });
  const restoredLogo = await logoStore.load();
  assert.equal(restoredLogo.xPct, 0.25);
  assert.equal(restoredLogo.yPct, 0.64);
  assert.equal(restoredLogo.position, "custom");
  assert.equal(restoredLogo.sizePercent, 22);
  assert.equal(restoredLogo.opacity, 80);
  assert.equal(wsLogo.xPct, 0.25, "Logo placement must sync to ClipFlow workspace folder.");

  // 4. Offline Assets Pre-Downloader & Cache-First Loader + ClipFlow assets_cache/
  const fsAssetMap = new Map();
  const fakeCacheMap = new Map();
  const fakeMetaStore = new Map();
  const fakeFs = {
    getWorkspaceState: () => ({ status: "ready", folderName: "ClipFlow" }),
    saveCachedAsset: async (rel, blob) => { fsAssetMap.set(rel, blob); return true; },
    readCachedAsset: async (rel) => fsAssetMap.get(rel) || null,
    saveWorkspaceMetaJson: async () => true,
    readWorkspaceMetaJson: async () => null,
  };
  const fakeCaches = {
    open: async () => ({
      put: async (url, resp) => { fakeCacheMap.set(url, resp); },
      match: async (url) => fakeCacheMap.get(url) || null,
    }),
  };
  const makeResp = (bodyStr) => ({
    ok: true,
    clone() { return makeResp(bodyStr); },
    async json() { return JSON.parse(bodyStr); },
    async blob() {
      return {
        size: bodyStr.length,
        async text() { return bodyStr; },
        async arrayBuffer() { return new TextEncoder().encode(bodyStr).buffer; },
      };
    },
  });
  let fetchCalls = 0;
  const fakeFetch = async (url) => {
    fetchCalls += 1;
    if (url === "/static/audio/presets/manifest.json") {
      return makeResp(JSON.stringify([{ id: "t1", file: "01-piano-meditation.mp3", url: "/static/audio/presets/01-piano-meditation.mp3" }]));
    }
    if (url === "/static/fonts/manifest.json") {
      return makeResp(JSON.stringify([{ filename: "Cairo-Regular.ttf", url: "/static/fonts/Cairo-Regular.ttf" }]));
    }
    if (url === "/api/fonts") {
      return makeResp(JSON.stringify([]));
    }
    return makeResp(`DATA:${url}`);
  };
  const oaMgr = sb.createOfflineAssetsManager({
    cachesRef: fakeCaches,
    fetchRef: fakeFetch,
    storage: {
      getItem: (k) => (fakeMetaStore.has(k) ? fakeMetaStore.get(k) : null),
      setItem: (k, v) => fakeMetaStore.set(k, String(v)),
    },
    fsStoreGetter: () => fakeFs,
  });
  const progressEvents = [];
  const meta = await oaMgr.downloadAll({ onProgress: (p) => progressEvents.push(p) });
  assert.ok(meta.savedCount >= 10, `Expected >= 10 offline assets cached, got ${meta.savedCount}.`);
  assert.ok(progressEvents.length >= 2 && progressEvents[progressEvents.length - 1].pct === 100);
  assert.ok(fsAssetMap.has("static/audio/presets/01-piano-meditation.mp3"), "Audio preset must mirror into ClipFlow/assets_cache/.");
  assert.ok(fsAssetMap.has("static/fonts/Cairo-Regular.ttf"), "OFL font must mirror into ClipFlow/assets_cache/.");
  const prevFetches = fetchCalls;
  const cachedAudioAb = await oaMgr.readAssetArrayBuffer("/static/audio/presets/01-piano-meditation.mp3");
  assert.ok(cachedAudioAb && cachedAudioAb.byteLength > 0, "Cache-first readAssetArrayBuffer must return cached audio.");
  assert.equal(fetchCalls, prevFetches, "Cache-first read must NOT hit network.");
  assert.match(fsStoreSource, /DIR_ASSETS_CACHE\s*=\s*"assets_cache"/u, "fs_workspace_store.js must define DIR_ASSETS_CACHE.");
  assert.match(rendererSource, /ClipFlowOfflineAssets\.readAssetArrayBuffer/u, "browser_renderer.js must load preset music cache-first.");

  // 5. Drastic Translation Speedup: BATCH_SIZE = 10, concurrencyCap = Math.min(3, ...), non-blocking background metadata & manual regen
  assert.match(jsSource, /const BATCH_SIZE = 10;/u, "Web translation must use smaller 10-segment batches.");
  assert.match(jsSource, /let concurrencyCap = Math\.min\(3,\s*batches\.length\);/u, "Web translation must use controlled concurrency of 3.");
  assert.match(jsSource, /function generateWebMetadataInBackground\(/u, "Metadata & tags must run asynchronously in background without blocking Step 4.");
  assert.match(jsSource, /data-action="regenerate-metadata"/u, "Step 8/Hub must expose manual metadata & tags regeneration button.");
}

async function main() {
  testLegacyRemovalAndDomParity();
  testBilingualI18nParity();
  testCanvasCompositorParity();
  await testBrowserRendererHelpers();
  await testOrderedApprovalsAndArchitectureGuards();
  await testRuntimeAdapter();
  await testFsWorkspaceStore();
  await testStreamingDemuxAndMuxTarget();
  testWebVercelStudioFlowGuards();
  await testOneWayArToItSingleSegmentRetranslation();
  await testDistinctFontSetsAndCanvasPreload();
  await testAudioPresetsVolumeAndPcmMixer();
  testLocalizationSyncNotranslateAndBidiFields();
  testMobileResponsiveAndSecurityAuditRegressions();
  await testPhase2EightStepsLogoTagsMusicAndRenders();
  await testFinalSixInterventions();
  process.stdout.write("Unified trilingual frontend, 8-step studio (Free-Draggable Persistent Logo, Never-Auto Fixed-Order 22 CC0 Music, Non-Resettable Cohere Quota, 20-Attempt Login Lockout, Offline Assets Cache, Fast Parallel Translation & Non-Blocking Tags, Redesigned Text Review & Export, Past Renders Store), Canvas compositor, WebCodecs streaming, smartphone responsive CSS, security/UI audit fixes, i18n/notranslate/BiDi isolation, one-way AR->IT retranslation, per-segment reset, 16-font catalog & Web/Vercel storage tests passed.\n");
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
