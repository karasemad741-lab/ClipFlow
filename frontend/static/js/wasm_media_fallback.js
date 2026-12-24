/* ClipFlow — Level 3 Universal Multi-Format & Codec Fallback (Lazy Single-Thread ffmpeg.wasm + WORKERFS)
   Loaded strictly ON-DEMAND only when:
     - Levels 1 (WebCodecs) & 2 (ADTS -> decodeAudioData) both fail on an MP4/MOV/M4V, OR
     - User imports a non-MP4 container (.mkv, .avi, .webm, .wmv, .flv, .mts, .m2ts, .ts, .mxf, .mpg, .3gp)
       or an unsupported audio/video codec (AC-3, E-AC-3, DTS, PCM, ALAC, WMA, Vorbis, etc.).
   Zero bytes of WASM are fetched on normal MP4/MOV workflows.
   Uses single-thread @ffmpeg/core so NO global COOP/COEP headers are required on Vercel.
   Mounts local File objects via WORKERFS to read from disk without copying multi-GB files into WASM RAM. */
(() => {
  "use strict";

  const NATIVE_MP4_EXTENSIONS = new Set([".mp4", ".mov", ".m4v"]);
  const WASM_CONTAINER_EXTENSIONS = new Set([
    ".mkv", ".webm", ".avi", ".wmv", ".flv", ".mts", ".m2ts", ".ts", ".mxf", ".mpg", ".mpeg", ".3gp",
  ]);
  const ALL_VIDEO_EXTENSIONS = new Set([...NATIVE_MP4_EXTENSIONS, ...WASM_CONTAINER_EXTENSIONS]);
  const ACCEPT_VIDEO_EXTENSIONS = [...ALL_VIDEO_EXTENSIONS].join(",");

  const WASM_AUDIO_CODEC_RE = /^(?:ac-3|ac3|ec-3|eac3|dts|dtsc|dtse|dtsh|dtsl|pcm|lpcm|sowt|twos|raw|in24|in32|fl32|fl64|alac|wma|wmav\d|vorbis|amr|samr|sawb|mulaw|alaw)/i;

  const FFMPEG_VERSION = "0.12.10";
  const CORE_VERSION = "0.12.6";

  const CDN_MIRRORS = [
    {
      name: "jsdelivr",
      ffmpegScript: `https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd/ffmpeg.js`,
      ffmpegWorker: `https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd/814.ffmpeg.js`,
      coreBase: `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/umd`,
    },
    {
      name: "unpkg",
      ffmpegScript: `https://unpkg.com/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd/ffmpeg.js`,
      ffmpegWorker: `https://unpkg.com/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd/814.ffmpeg.js`,
      coreBase: `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/umd`,
    },
  ];

  const DEFAULT_MAX_CHUNK_BYTES = 3_500_000;
  const DEFAULT_MAX_CHUNK_SECONDS = 9 * 60;
  const DEFAULT_OVERLAP_SECONDS = 1.5;

  let loadedFfmpeg = null;
  let loadPromise = null;
  let loadCount = 0;

  function activeLang(override) {
    if (override === "ar" || override === "it" || override === "en") return override;
    const l = typeof document !== "undefined" && document.documentElement ? document.documentElement.lang : "ar";
    if (l === "it" || l === "en") return l;
    return "ar";
  }

  function msg(key, arg, langOverride) {
    const lang = activeLang(langOverride);
    const isIt = lang === "it";
    const isEn = lang === "en";
    const dict = {
      loading_engine: isIt
        ? "Caricamento motore universale FFmpeg (solo questa volta)…"
        : isEn
          ? "Loading universal FFmpeg engine (first time only)…"
          : "جاري تحميل محرك الفيديو الشامل FFmpeg (مرة واحدة فقط)…",
      load_failed: isIt
        ? `Impossibile scaricare il motore FFmpeg WASM (${arg || "rete"}). Controlla la connessione internet o riprova.`
        : isEn
          ? `Unable to download the FFmpeg WASM engine (${arg || "network"}). Check your internet connection and retry.`
          : `تعذر تحميل محرك FFmpeg WASM (${arg || "الشبكة"}). تحقق من الاتصال بالإنترنت وحاول مرة أخرى.`,
      remuxing: isIt
        ? "Conversione rapida del contenitore in MP4 compatibile (senza perdita video)…"
        : isEn
          ? "Fast remuxing into compatible MP4 (lossless video copy)…"
          : "جاري تجهيز ملف MP4 متوافق بسرعة (بدون إعادة ضغط الفيديو)…",
      transcoding_video: isIt
        ? "Questo formato richiede ricodifica video H.264 nel browser (può richiedere qualche minuto)…"
        : isEn
          ? "This format requires H.264 video transcoding in the browser (this may take a few minutes)…"
          : "هذه الصيغة تحتاج إلى تحويل الفيديو إلى H.264 داخل المتصفح (قد يستغرق بضع دقائق)…",
      extracting_whisper: isIt
        ? `Estrazione audio universale (${arg || "FFmpeg"})…`
        : isEn
          ? `Universal audio extraction (${arg || "FFmpeg"})…`
          : `استخراج الصوت الشامل (${arg || "FFmpeg"})…`,
      aborted: isIt ? "Operazione annullata." : isEn ? "Operation cancelled." : "تم إلغاء العملية.",
    };
    return dict[key] || String(key);
  }

  function getFileExtension(fileOrName) {
    const name = typeof fileOrName === "string"
      ? fileOrName
      : String(fileOrName?.name || "");
    const m = /\.([a-z0-9]{2,5})$/i.exec(name.trim());
    return m ? `.${m[1].toLowerCase()}` : "";
  }

  function classifyVideoFile(fileOrName) {
    const ext = getFileExtension(fileOrName);
    const mime = typeof fileOrName === "object" && fileOrName ? String(fileOrName.type || "").toLowerCase() : "";
    const isMp4Like = NATIVE_MP4_EXTENSIONS.has(ext) || (!ext && (mime === "video/mp4" || mime === "video/quicktime"));
    const needsWasmContainer = WASM_CONTAINER_EXTENSIONS.has(ext) || (
      !ext && Boolean(mime) && !isMp4Like && mime.startsWith("video/")
    );
    const isSupportedVideo = ALL_VIDEO_EXTENSIONS.has(ext) || mime.startsWith("video/");
    return {
      ext,
      mime,
      isMp4Like,
      needsWasmContainer,
      isSupportedVideo,
    };
  }

  function isCodecRequiringWasm(codec) {
    return WASM_AUDIO_CODEC_RE.test(String(codec || "").trim());
  }

  function shouldUseWasmForMedia({ file, codec = null, levelsFailed = false } = {}) {
    if (levelsFailed) return true;
    if (codec && isCodecRequiringWasm(codec)) return true;
    if (file) {
      const cls = classifyVideoFile(file);
      if (cls.needsWasmContainer) return true;
    }
    return false;
  }

  function loadExternalScript(src) {
    return new Promise((resolve, reject) => {
      if (typeof document === "undefined") {
        reject(new Error("DOM unavailable for lazy script loading."));
        return;
      }
      const existing = document.querySelector(`script[data-clipflow-wasm-src="${src}"]`);
      if (existing && existing.dataset.loaded === "1") {
        resolve();
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.crossOrigin = "anonymous";
      script.dataset.clipflowWasmSrc = src;
      script.onload = () => { script.dataset.loaded = "1"; resolve(); };
      script.onerror = () => {
        script.remove();
        reject(new Error(`Failed to load ${src}`));
      };
      document.head.appendChild(script);
    });
  }

  async function fetchAsBlobUrl(url, mimeType) {
    const res = await fetch(url, { mode: "cors", cache: "force-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    const buf = await res.arrayBuffer();
    const blob = new Blob([buf], { type: mimeType });
    return URL.createObjectURL(blob);
  }

  function getConfiguredMirrors() {
    const customBase = typeof window !== "undefined" && typeof window.CLIPFLOW_FFMPEG_WASM_BASE === "string"
      ? window.CLIPFLOW_FFMPEG_WASM_BASE.replace(/\/+$/u, "")
      : "";
    if (customBase) {
      return [
        {
          name: "local-vendor",
          ffmpegScript: `${customBase}/ffmpeg.js`,
          ffmpegWorker: `${customBase}/814.ffmpeg.js`,
          coreBase: customBase,
        },
        ...CDN_MIRRORS,
      ];
    }
    return CDN_MIRRORS;
  }

  /**
   * Lazily initializes single-thread ffmpeg.wasm (ZERO downloads until actually called).
   * Accepts optional `ffmpegFactory` for deterministic unit testing without network access.
   */
  async function ensureLoaded({ onProgress = null, lang = null, ffmpegFactory = null } = {}) {
    if (loadedFfmpeg) return loadedFfmpeg;
    if (loadPromise) return loadPromise;

    loadPromise = (async () => {
      loadCount += 1;
      if (typeof onProgress === "function") {
        onProgress({ pct: 3, phase: "wasm_loading", message: msg("loading_engine", "", lang) });
      }

      if (typeof ffmpegFactory === "function") {
        const inst = await ffmpegFactory();
        loadedFfmpeg = inst;
        return inst;
      }

      const mirrors = getConfiguredMirrors();
      let lastErr = null;
      for (const mirror of mirrors) {
        let workerUrl = null;
        let coreUrl = null;
        let wasmUrl = null;
        try {
          if (!(window.FFmpegWASM && typeof window.FFmpegWASM.FFmpeg === "function")) {
            await loadExternalScript(mirror.ffmpegScript);
          }
          const FFmpegCtor = window.FFmpegWASM && window.FFmpegWASM.FFmpeg;
          if (typeof FFmpegCtor !== "function") {
            throw new Error("FFmpegWASM.FFmpeg constructor missing after script load.");
          }
          // Convert worker, core, and wasm into same-origin Blob URLs so cross-origin CDN
          // Workers are NEVER blocked by browser Same-Origin Policy (zero COOP/COEP needed!).
          if (mirror.ffmpegWorker) {
            workerUrl = await fetchAsBlobUrl(mirror.ffmpegWorker, "text/javascript");
          }
          coreUrl = await fetchAsBlobUrl(`${mirror.coreBase}/ffmpeg-core.js`, "text/javascript");
          wasmUrl = await fetchAsBlobUrl(`${mirror.coreBase}/ffmpeg-core.wasm`, "application/wasm");

          const ffmpeg = new FFmpegCtor();
          await ffmpeg.load({
            ...(workerUrl ? { classWorkerURL: workerUrl } : {}),
            coreURL: coreUrl,
            wasmURL: wasmUrl,
          });
          loadedFfmpeg = ffmpeg;
          return ffmpeg;
        } catch (err) {
          lastErr = err;
          if (typeof console !== "undefined" && typeof console.warn === "function") {
            console.warn(`[ClipFlowWasmFallback] Mirror '${mirror.name}' failed:`, err?.message || err);
          }
          if (workerUrl) { try { URL.revokeObjectURL(workerUrl); } catch { /* ignore */ } }
          if (coreUrl) { try { URL.revokeObjectURL(coreUrl); } catch { /* ignore */ } }
          if (wasmUrl) { try { URL.revokeObjectURL(wasmUrl); } catch { /* ignore */ } }
        }
      }

      throw new Error(msg("load_failed", lastErr?.message || "CDN", lang));
    })();

    try {
      return await loadPromise;
    } catch (err) {
      loadPromise = null;
      throw err;
    }
  }

  async function mountLocalFileWorkerFs(ffmpeg, file) {
    const mountDir = `/in_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const outDir = `/out_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    try { await ffmpeg.createDir(mountDir); } catch { /* ignore if exists */ }
    try { await ffmpeg.createDir(outDir); } catch { /* ignore if exists */ }

    let mountedWorkerFs = false;
    const safeName = String(file.name || "input.bin").replace(/[/\\]+/g, "_");
    let inputPath = `${mountDir}/${safeName}`;

    if (typeof ffmpeg.mount === "function") {
      try {
        await ffmpeg.mount("WORKERFS", { files: [file] }, mountDir);
        mountedWorkerFs = true;
      } catch (err) {
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn("[ClipFlowWasmFallback] WORKERFS mount failed, checking bounded writeFile fallback:", err);
        }
      }
    }

    if (!mountedWorkerFs) {
      if (Number(file.size || 0) > 250 * 1024 * 1024) {
        throw new Error("WORKERFS non disponibile per file > 250 MB.");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      await ffmpeg.writeFile(inputPath, bytes);
    }

    return {
      mountDir,
      outDir,
      inputPath,
      mountedWorkerFs,
      async cleanup() {
        if (mountedWorkerFs && typeof ffmpeg.unmount === "function") {
          try { await ffmpeg.unmount(mountDir); } catch { /* ignore */ }
        } else {
          try { await ffmpeg.deleteFile(inputPath); } catch { /* ignore */ }
        }
        try {
          if (typeof ffmpeg.listDir === "function") {
            const entries = await ffmpeg.listDir(outDir);
            for (const entry of entries || []) {
              if (entry && entry.name && entry.name !== "." && entry.name !== "..") {
                try { await ffmpeg.deleteFile(`${outDir}/${entry.name}`); } catch { /* ignore */ }
              }
            }
          }
        } catch { /* ignore */ }
        try { if (typeof ffmpeg.deleteDir === "function") await ffmpeg.deleteDir(mountDir); } catch { /* ignore */ }
        try { if (typeof ffmpeg.deleteDir === "function") await ffmpeg.deleteDir(outDir); } catch { /* ignore */ }
      },
    };
  }

  function parseDurationFromFfmpegLogs(logs) {
    const text = Array.isArray(logs) ? logs.join("\n") : String(logs || "");
    const m = /Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i.exec(text);
    if (!m) return 0;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }

  async function probeDurationWithWasm(ffmpeg, inputPath) {
    const logs = [];
    const onLog = ({ message }) => { if (message) logs.push(String(message)); };
    if (typeof ffmpeg.on === "function") ffmpeg.on("log", onLog);
    try {
      await ffmpeg.exec(["-hide_banner", "-i", inputPath]);
    } catch {
      // ffmpeg -i without output exits non-zero after printing stream/duration metadata
    } finally {
      if (typeof ffmpeg.off === "function") ffmpeg.off("log", onLog);
    }
    return parseDurationFromFfmpegLogs(logs);
  }

  function computeChunkPlans(durationSeconds, {
    maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
    maxChunkSeconds = DEFAULT_MAX_CHUNK_SECONDS,
    overlapSeconds = DEFAULT_OVERLAP_SECONDS,
    targetBitrate = 32000,
  } = {}) {
    if (window.ClipFlowAudioExtractor && typeof window.ClipFlowAudioExtractor.planChunkBoundaries === "function") {
      return window.ClipFlowAudioExtractor.planChunkBoundaries(durationSeconds, {
        maxChunkBytes,
        maxChunkSeconds,
        overlapSeconds,
        targetBitrate,
      });
    }
    const total = Math.max(1, Number(durationSeconds) || 0);
    const maxSec = Math.max(30, Math.min(Number(maxChunkSeconds) || 540, Math.floor(((maxChunkBytes - 65536) / (targetBitrate / 8)) * 0.9)));
    const overlap = Math.max(0, Math.min(maxSec / 3, Number(overlapSeconds) || 1.5));
    const plans = [];
    let start = 0;
    let index = 0;
    while (start < total - 0.05) {
      const end = Math.min(total, start + maxSec);
      plans.push({
        index,
        startOffset: Number(start.toFixed(3)),
        endOffset: Number(end.toFixed(3)),
        duration: Number((end - start).toFixed(3)),
      });
      if (end >= total - 0.05) break;
      start = Math.max(start + 1, end - overlap);
      index += 1;
    }
    return plans;
  }

  /**
   * Level 3 Whisper/Cohere audio extractor using single-thread ffmpeg.wasm + WORKERFS.
   * Supports:
   *  - outputFormat === "wav": uncompressed 16 kHz Mono 16-bit PCM WAV (<= 3.5 MB, ~108s/chunk, 1.5s overlap) for Cohere Transcribe 2.0
   *  - outputFormat === "aac" (default): 16 kHz Mono 32 kbps AAC .m4a chunks for Groq backup
   * NEVER saved or reused for Text Review or MP4 export (playbackBlob: null).
   */
  async function extractWhisperChunksWithWasm(file, options = {}) {
    const {
      maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
      maxChunkSeconds = DEFAULT_MAX_CHUNK_SECONDS,
      overlapSeconds = DEFAULT_OVERLAP_SECONDS,
      outputFormat = "aac",
      durationSeconds = 0,
      onProgress = null,
      abortSignal = null,
      lang = null,
      ffmpegFactory = null,
    } = options || {};
    const wantWav = String(outputFormat || "").toLowerCase() === "wav";
    // Uncompressed 16 kHz mono 16-bit PCM = 256 kbps (32,000 bytes/sec -> ~108s per 3.5 MB chunk)
    const effectiveBitrate = wantWav ? (16000 * 16) : 32000;
    const effectiveMaxSec = wantWav
      ? Math.min(maxChunkSeconds, Math.max(30, Math.floor((maxChunkBytes - 8192) / 32000)))
      : maxChunkSeconds;

    if (abortSignal && abortSignal.aborted) {
      const err = new Error(msg("aborted", "", lang));
      err.aborted = true;
      throw err;
    }

    const emit = (pct, phase, extra = {}) => {
      if (typeof onProgress === "function") {
        onProgress({ pct: Math.max(0, Math.min(100, Math.round(pct))), phase, engine: "ffmpeg-wasm", ...extra });
      }
    };

    const ffmpeg = await ensureLoaded({ onProgress: (p) => emit(p.pct, p.phase, p), lang, ffmpegFactory });
    const session = await mountLocalFileWorkerFs(ffmpeg, file);
    const chunks = [];

    try {
      let totalDur = Number(durationSeconds) || 0;
      if (totalDur <= 0) {
        emit(12, "wasm_probing", { message: msg("extracting_whisper", "probe", lang) });
        totalDur = await probeDurationWithWasm(ffmpeg, session.inputPath);
      }

      const plans = totalDur > 0
        ? computeChunkPlans(totalDur, {
            maxChunkBytes,
            maxChunkSeconds: effectiveMaxSec,
            overlapSeconds,
            targetBitrate: effectiveBitrate,
          })
        : [{ index: 0, startOffset: 0, endOffset: 0, duration: 0 }];

      for (let i = 0; i < plans.length; i += 1) {
        if (abortSignal && abortSignal.aborted) {
          const err = new Error(msg("aborted", "", lang));
          err.aborted = true;
          throw err;
        }
        const plan = plans[i];
        const ext = wantWav ? "wav" : "m4a";
        const mimeType = wantWav ? "audio/wav" : "audio/mp4";
        const fname = `chunk-${String(i).padStart(3, "0")}.${ext}`;
        const outPath = `${session.outDir}/${fname}`;
        const args = ["-hide_banner", "-y"];
        if (plan.startOffset > 0) args.push("-ss", String(plan.startOffset));
        args.push("-i", session.inputPath);
        if (plan.duration > 0) args.push("-t", String(plan.duration));
        if (wantWav) {
          args.push(
            "-vn",
            "-ac", "1",
            "-ar", "16000",
            "-c:a", "pcm_s16le",
            outPath,
          );
        } else {
          args.push(
            "-vn",
            "-ac", "1",
            "-ar", "16000",
            "-c:a", "aac",
            "-b:a", "32k",
            "-movflags", "+faststart",
            outPath,
          );
        }

        emit(15 + Math.round((i / Math.max(1, plans.length)) * 78), "wasm_extracting", {
          message: msg("extracting_whisper", `${i + 1}/${plans.length}`, lang),
        });

        const exitCode = await ffmpeg.exec(args);
        if (exitCode !== 0 && exitCode !== undefined) {
          throw new Error(`FFmpeg WASM audio extraction exited with code ${exitCode}.`);
        }

        const rawData = await ffmpeg.readFile(outPath);
        try { await ffmpeg.deleteFile(outPath); } catch { /* ignore */ }
        const bytes = rawData instanceof Uint8Array ? rawData : new Uint8Array(rawData);
        const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)], {
          type: mimeType,
        });

        chunks.push({
          index: i,
          startOffset: plan.startOffset,
          endOffset: plan.endOffset,
          duration: plan.duration,
          blob,
          sizeBytes: blob.size,
          mimeType,
          filename: fname,
        });
      }

      emit(100, "done");
      return {
        chunks,
        playbackBlob: null,
        whisperOnly: true,
        outputFormat: wantWav ? "wav" : "aac",
        durationSeconds: totalDur,
        sampleRate: 16000,
        engine: "ffmpeg-wasm",
      };
    } finally {
      await session.cleanup();
    }
  }

  /**
   * Prepares a browser-compatible MP4 with 256 kbps stereo 48 kHz AAC audio for non-MP4
   * containers (.mkv, .avi, .mxf, .webm, .mts, .ts, .wmv, .flv) or incompatible audio codecs
   * (AC-3, E-AC-3, DTS, PCM, ALAC):
   *   1. Tries fast lossless video remux (`-c:v copy -c:a aac -b:a 256k`) first.
   *   2. Falls back to H.264 transcode ONLY if stream copy fails, notifying the UI with
   *      explicit trilingual progress & warning.
   * Optionally caches the resulting compatible MP4 inside `1 - Video Originale/` via ClipFlowFSStore.
   */
  async function preparePlayableMp4WithWasm(file, options = {}) {
    const {
      onProgress = null,
      abortSignal = null,
      lang = null,
      projectId = null,
      fsStore = null,
      ffmpegFactory = null,
    } = options || {};

    if (abortSignal && abortSignal.aborted) {
      const err = new Error(msg("aborted", "", lang));
      err.aborted = true;
      throw err;
    }

    const emit = (pct, phase, message) => {
      if (typeof onProgress === "function") {
        onProgress({ pct: Math.max(0, Math.min(100, Math.round(pct))), phase, message: message || "" });
      }
    };

    const ffmpeg = await ensureLoaded({ onProgress: (p) => emit(p.pct, p.phase, p.message), lang, ffmpegFactory });
    const session = await mountLocalFileWorkerFs(ffmpeg, file);
    const outPath = `${session.outDir}/compatible.mp4`;

    let progressHandler = null;
    try {
      let currentBasePct = 15;
      let currentSpanPct = 75;
      let currentPhase = "wasm_remux";
      let currentMessage = msg("remuxing", "", lang);

      progressHandler = ({ progress }) => {
        const frac = Math.max(0, Math.min(1, Number(progress) || 0));
        emit(currentBasePct + frac * currentSpanPct, currentPhase, currentMessage);
      };
      if (typeof ffmpeg.on === "function") ffmpeg.on("progress", progressHandler);

      // Step 1: Fast lossless video copy + high-quality 256 kbps stereo AAC audio
      emit(15, "wasm_remux", msg("remuxing", "", lang));
      let mode = "remux";
      let rc = -1;
      try {
        rc = await ffmpeg.exec([
          "-hide_banner", "-y",
          "-i", session.inputPath,
          "-map", "0:v:0",
          "-map", "0:a:0?",
          "-c:v", "copy",
          "-c:a", "aac",
          "-b:a", "256k",
          "-ar", "48000",
          "-ac", "2",
          "-movflags", "+faststart",
          outPath,
        ]);
      } catch {
        rc = 1;
      }

      let outBytes = null;
      if (rc === 0 || rc === undefined) {
        try {
          const data = await ffmpeg.readFile(outPath);
          const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
          if (u8.byteLength > 1024) outBytes = u8;
        } catch {
          outBytes = null;
        }
      }

      // Step 2: Only if fast remux failed -> transcode video to H.264 with explicit user warning
      if (!outBytes) {
        mode = "transcode";
        currentPhase = "transcoding_video";
        currentMessage = msg("transcoding_video", "", lang);
        currentBasePct = 20;
        currentSpanPct = 72;
        emit(20, currentPhase, currentMessage);
        try { await ffmpeg.deleteFile(outPath); } catch { /* ignore */ }
        const rc2 = await ffmpeg.exec([
          "-hide_banner", "-y",
          "-i", session.inputPath,
          "-map", "0:v:0",
          "-map", "0:a:0?",
          "-c:v", "libx264",
          "-preset", "veryfast",
          "-crf", "18",
          "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          "-b:a", "256k",
          "-ar", "48000",
          "-ac", "2",
          "-movflags", "+faststart",
          outPath,
        ]);
        if (rc2 !== 0 && rc2 !== undefined) {
          throw new Error(`FFmpeg WASM transcode exited with code ${rc2}.`);
        }
        const data2 = await ffmpeg.readFile(outPath);
        outBytes = data2 instanceof Uint8Array ? data2 : new Uint8Array(data2);
      }

      const stem = String(file.name || "video").replace(/\.[^.]+$/u, "").slice(0, 64) || "video";
      const outFilename = `${stem}_compat.mp4`;
      const ownedBuf = outBytes.buffer.slice(outBytes.byteOffset, outBytes.byteOffset + outBytes.byteLength);
      const outFile = typeof File === "function"
        ? new File([ownedBuf], outFilename, { type: "video/mp4", lastModified: Date.now() })
        : Object.assign(new Blob([ownedBuf], { type: "video/mp4" }), { name: outFilename, lastModified: Date.now() });

      let persistedToWorkspace = false;
      const store = fsStore || (typeof window !== "undefined" ? window.ClipFlowFSStore : null);
      if (projectId && store && typeof store.attachSourceVideo === "function") {
        try {
          emit(94, "wasm_saving", currentMessage);
          await store.attachSourceVideo(projectId, outFile, null, true);
          persistedToWorkspace = true;
        } catch {
          persistedToWorkspace = false;
        }
      }

      emit(100, "done", "");
      return {
        file: outFile,
        filename: outFilename,
        mode,
        persistedToWorkspace,
      };
    } finally {
      if (progressHandler && typeof ffmpeg.off === "function") {
        try { ffmpeg.off("progress", progressHandler); } catch { /* ignore */ }
      }
      await session.cleanup();
    }
  }

  /**
   * Builds deterministic FFmpeg filter_complex arguments for looping background music
   * under the original voice track with soft fade-in (1.2s), fade-out (1.5s) and limiter.
   */
  function buildBackgroundMusicFilterGraph({
    durationSeconds = 30,
    musicVolume = 0.08,
    fadeInSeconds = 1.2,
    fadeOutSeconds = 1.5,
  } = {}) {
    const dur = Math.max(0.5, Number(durationSeconds) || 30);
    const gain = Math.max(0, Math.min(1, Number(musicVolume) || 0));
    const fi = Math.max(0, Math.min(dur / 2, Number(fadeInSeconds ?? 1.2)));
    const fo = Math.max(0, Math.min(dur / 2, Number(fadeOutSeconds ?? 1.5)));
    const foStart = Math.max(0, dur - fo);
    return (
      `[1:a]volume=${gain.toFixed(4)},`
      + `afade=t=in:st=0:d=${fi.toFixed(2)},`
      + `afade=t=out:st=${foStart.toFixed(2)}:d=${fo.toFixed(2)},`
      + `atrim=0:${dur.toFixed(3)},asetpts=PTS-STARTPTS[bg];`
      + `[0:a][bg]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,`
      + `alimiter=limit=0.98:attack=5:release=50[aout]`
    );
  }

  /**
   * Optional Level 3 fallback: mixes looped background music into an MP4 with ffmpeg.wasm
   * (lossless video copy `-c:v copy` + stereo 256k AAC audio). Returns original file untouched
   * when volume <= 0 or no music is provided.
   */
  async function mixBackgroundMusicWithWasm(videoFile, musicBlob, options = {}) {
    const musicVolume = Math.max(0, Math.min(1, Number(options.musicVolume ?? 0.08)));
    if (!musicBlob || musicVolume <= 0) {
      return { file: videoFile, mixed: false };
    }
    const {
      durationSeconds = 0,
      fadeInSeconds = 1.2,
      fadeOutSeconds = 1.5,
      onProgress = null,
      lang = null,
      ffmpegFactory = null,
    } = options || {};
    const ffmpeg = await ensureLoaded({ onProgress, lang, ffmpegFactory });
    const session = await mountLocalFileWorkerFs(ffmpeg, videoFile);
    const musicPath = `${session.outDir}/bg_music.mp3`;
    const outPath = `${session.outDir}/mixed.mp4`;
    try {
      const mBytes = new Uint8Array(await musicBlob.arrayBuffer());
      await ffmpeg.writeFile(musicPath, mBytes);
      let dur = Number(durationSeconds) || 0;
      if (dur <= 0) dur = await probeDurationWithWasm(ffmpeg, session.inputPath);
      const graph = buildBackgroundMusicFilterGraph({
        durationSeconds: dur || 60,
        musicVolume,
        fadeInSeconds,
        fadeOutSeconds,
      });
      const rc = await ffmpeg.exec([
        "-hide_banner", "-y",
        "-i", session.inputPath,
        "-stream_loop", "-1",
        "-i", musicPath,
        "-filter_complex", graph,
        "-map", "0:v:0",
        "-map", "[aout]",
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "256k",
        "-ar", "48000",
        "-ac", "2",
        "-shortest",
        "-movflags", "+faststart",
        outPath,
      ]);
      if (rc !== 0 && rc !== undefined) {
        throw new Error(`FFmpeg WASM background music mix exited with code ${rc}.`);
      }
      const data = await ffmpeg.readFile(outPath);
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      const owned = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      const fname = String(videoFile.name || "clipflow-video.mp4");
      const outFile = typeof File === "function"
        ? new File([owned], fname, { type: "video/mp4", lastModified: Date.now() })
        : Object.assign(new Blob([owned], { type: "video/mp4" }), { name: fname, lastModified: Date.now() });
      return { file: outFile, mixed: true };
    } finally {
      try { await ffmpeg.deleteFile(musicPath); } catch { /* ignore */ }
      await session.cleanup();
    }
  }

  window.ClipFlowWasmFallback = {
    FFMPEG_VERSION,
    CORE_VERSION,
    NATIVE_MP4_EXTENSIONS,
    WASM_CONTAINER_EXTENSIONS,
    ALL_VIDEO_EXTENSIONS,
    ACCEPT_VIDEO_EXTENSIONS,
    getFileExtension,
    classifyVideoFile,
    isCodecRequiringWasm,
    shouldUseWasmForMedia,
    isLoaded: () => Boolean(loadedFfmpeg),
    getLoadCount: () => loadCount,
    ensureLoaded,
    extractWhisperChunksWithWasm,
    preparePlayableMp4WithWasm,
    buildBackgroundMusicFilterGraph,
    mixBackgroundMusicWithWasm,
    _resetForTest() {
      loadedFfmpeg = null;
      loadPromise = null;
      loadCount = 0;
    },
  };
})();
