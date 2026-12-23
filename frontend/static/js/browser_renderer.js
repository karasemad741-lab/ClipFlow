/* ClipFlow — Client-Side WebCodecs MP4 Renderer (Additive, GPU-accelerated)
   Uses vendored MP4Box (demux) + ClipFlowCompositor (1:1 video/subtitle/title) +
   OfflineAudioContext (audio mix + speech ducking) + WebCodecs + Mp4Muxer (fastStart MP4). */
(() => {
  "use strict";

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  class BrowserRenderError extends Error {
    constructor(message, { unsupported = false, aborted = false } = {}) {
      super(message);
      this.name = "BrowserRenderError";
      this.unsupported = Boolean(unsupported);
      this.aborted = Boolean(aborted);
    }
  }

  function checkAborted(signal) {
    if (signal && signal.aborted) {
      throw new BrowserRenderError("Rendering annullato.", { aborted: true });
    }
  }

  /* ---------- 1. Always-High-Quality Dynamic Bitrates & Real Browser Capability Detection ---------- */
  const QUALITY_VIDEO_BITRATES = {
    preview: 16_000_000,
    balanced: 16_000_000,
    high: 18_000_000,
  };
  const AUDIO_BITRATE_BPS = 192_000;

  function resolveQualityBitrate(qualityPreset = "high", { width = 1080, height = 1920, fps = 30 } = {}) {
    const safeW = Math.max(320, Number(width) || 1080);
    const safeH = Math.max(320, Number(height) || 1920);
    const safeFps = Math.max(15, Number(fps) || 30);
    const pixelRatio = Math.max(1.0, (safeW * safeH) / (1920 * 1080));

    // Always High Quality: >= 16 Mbps for 1080p@30fps, 24 Mbps for 1080p@60fps (22-26 Mbps)
    let baseBps;
    if (safeFps >= 50) {
      baseBps = qualityPreset === "high" ? 26_000_000 : 24_000_000;
    } else if (safeFps >= 40) {
      baseBps = 20_000_000;
    } else {
      baseBps = QUALITY_VIDEO_BITRATES[qualityPreset] || QUALITY_VIDEO_BITRATES.balanced;
    }
    return Math.round(baseBps * pixelRatio);
  }

  function estimateRenderSizeBytes(durationSeconds, qualityPreset = "high", videoMeta = {}) {
    const dur = Math.max(0.5, Number(durationSeconds) || 0);
    const totalBps = resolveQualityBitrate(qualityPreset, videoMeta) + AUDIO_BITRATE_BPS;
    return Math.round((dur * totalBps) / 8);
  }

  let cachedCapability = null;

  async function pickVideoEncoderConfig(width, height, bitrate, fps) {
    if (typeof window.VideoEncoder !== "function") return null;
    // Prefer H.264 High Profile (Level 5.0 for >=50fps/high-res, Level 4.2 for 1080p@30) with Main/Baseline fallback
    const codecs = fps >= 50 || (width * height) > (1920 * 1080)
      ? ["avc1.640032", "avc1.64002a", "avc1.640028", "avc1.4d002a", "avc1.4d0028", "avc1.42001f"]
      : ["avc1.64002a", "avc1.640032", "avc1.640028", "avc1.4d002a", "avc1.4d0028", "avc1.42001f"];
    const accelModes = ["prefer-hardware", "no-preference"];
    for (const hardwareAcceleration of accelModes) {
      for (const codec of codecs) {
        const cfg = {
          codec,
          width,
          height,
          bitrate,
          framerate: fps,
          hardwareAcceleration,
          avc: { format: "avc" },
        };
        try {
          const res = await window.VideoEncoder.isConfigSupported(cfg);
          if (res && res.supported) return cfg;
        } catch { /* try next codec */ }
      }
    }
    return null;
  }

  async function pickAudioEncoderConfig(sampleRate = 48000, numberOfChannels = 2) {
    if (typeof window.AudioEncoder !== "function") return null;
    const rates = [sampleRate, 48000, 44100];
    const bitrates = [256_000, 192_000, 128_000];
    for (const sr of [...new Set(rates)]) {
      for (const bitrate of bitrates) {
        const cfg = {
          codec: "mp4a.40.2",
          sampleRate: sr,
          numberOfChannels,
          bitrate,
        };
        try {
          const res = await window.AudioEncoder.isConfigSupported(cfg);
          if (res && res.supported) return cfg;
        } catch { /* try next bitrate / sample rate */ }
      }
    }
    return null;
  }

  async function canRenderInBrowser() {
    if (cachedCapability) return cachedCapability;
    const hasApis = (
      typeof window.VideoDecoder === "function"
      && typeof window.VideoEncoder === "function"
      && typeof window.VideoFrame === "function"
      && typeof window.EncodedVideoChunk === "function"
      && typeof window.OfflineAudioContext === "function"
      && Boolean(window.Mp4Muxer && window.Mp4Muxer.Muxer && window.Mp4Muxer.ArrayBufferTarget)
      && Boolean(window.MP4Box && typeof window.MP4Box.createFile === "function")
      && Boolean(window.ClipFlowCompositor && typeof window.ClipFlowCompositor.composeVideoAndOverlay === "function")
    );
    if (!hasApis) {
      cachedCapability = { supported: false, reason: "WebCodecs API non supportata da questo browser." };
      return cachedCapability;
    }
    const videoCfg = await pickVideoEncoderConfig(1080, 1920, 16_000_000, 30);
    if (!videoCfg) {
      cachedCapability = { supported: false, reason: "Encoder H.264 WebCodecs non disponibile." };
      return cachedCapability;
    }
    const audioCfg = await pickAudioEncoderConfig(48000, 2);
    cachedCapability = {
      supported: true,
      videoCodec: videoCfg.codec,
      hardwareAccelerated: videoCfg.hardwareAcceleration === "prefer-hardware",
      audioSupported: Boolean(audioCfg),
      audioCodec: audioCfg ? audioCfg.codec : null,
    };
    return cachedCapability;
  }

  /* ---------- 2. MP4 Demuxing & Rotation Matrix Helpers (MP4Box) ---------- */
  /**
   * Extracts clockwise display rotation (0 | 90 | 180 | 270) from ISO 14496-12 tkhd.matrix.
   * Matrix layout: [a, b, u, c, d, v, tx, ty, w] where a, b, c, d are 16.16 fixed-point.
   */
  function extractTrackRotation(track, trak) {
    const matrix = (track && track.matrix) || (trak && trak.tkhd && trak.tkhd.matrix) || null;
    if (!matrix || matrix.length < 5) return 0;
    const a = Number(matrix[0]) / 65536;
    const b = Number(matrix[1]) / 65536;
    if (!Number.isFinite(a) || !Number.isFinite(b) || (Math.abs(a) < 1e-4 && Math.abs(b) < 1e-4)) {
      return 0;
    }
    const deg = (Math.atan2(b, a) * 180) / Math.PI;
    const snapped = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
    return snapped === 90 || snapped === 180 || snapped === 270 ? snapped : 0;
  }

  function extractCodecDescription(mp4boxFile, trackId) {
    const trak = mp4boxFile.getTrackById(trackId);
    if (!trak || !trak.mdia || !trak.mdia.minf || !trak.mdia.minf.stbl || !trak.mdia.minf.stbl.stsd) {
      return undefined;
    }
    const entries = trak.mdia.minf.stbl.stsd.entries || [];
    const DataStreamCtor = window.DataStream || (window.MP4Box && window.MP4Box.DataStream);
    if (!DataStreamCtor) return undefined;
    for (const entry of entries) {
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (box && typeof box.write === "function") {
        const stream = new DataStreamCtor(undefined, 0, DataStreamCtor.BIG_ENDIAN);
        box.write(stream);
        const len = Math.max(0, (stream.position || stream.byteLength || stream.buffer.byteLength) - 8);
        return new Uint8Array(stream.buffer, 8, len);
      }
    }
    return undefined;
  }

  const DEFAULT_DEMUX_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB chunks (2-4 MB window)
  const DEFAULT_MUX_CHUNK_BYTES = 4 * 1024 * 1024;

  function demuxMp4Video(arrayBuffer) {
    return new Promise((resolve, reject) => {
      const mp4box = window.MP4Box.createFile();
      let videoTrack = null;
      const samples = [];
      let settled = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) {
          reject(err);
        } else {
          const trak = mp4box.getTrackById(videoTrack.id);
          resolve({
            track: videoTrack,
            samples,
            description: extractCodecDescription(mp4box, videoTrack.id),
            rotation: extractTrackRotation(videoTrack, trak),
          });
        }
      };

      mp4box.onError = (e) => {
        finish(new BrowserRenderError(`File MP4 non leggibile nel browser (${e || "demux"}).`, { unsupported: true }));
      };

      mp4box.onReady = (info) => {
        videoTrack = (info.videoTracks && info.videoTracks[0]) || null;
        if (!videoTrack) {
          finish(new BrowserRenderError("Nessuna traccia video MP4 trovata.", { unsupported: true }));
          return;
        }
        mp4box.setExtractionOptions(videoTrack.id, null, { nbSamples: Math.max(1000, videoTrack.nb_samples || 10000) });
        mp4box.start();
      };

      mp4box.onSamples = (_id, _user, batch) => {
        for (const s of batch) samples.push(s);
        if (videoTrack && samples.length >= videoTrack.nb_samples) {
          finish(null);
        }
      };

      try {
        const copy = arrayBuffer.slice(0);
        copy.fileStart = 0;
        mp4box.appendBuffer(copy);
        mp4box.flush();
        if (!settled) {
          if (videoTrack && samples.length > 0) finish(null);
          else finish(new BrowserRenderError("Impossibile estrarre i frame video da questo file.", { unsupported: true }));
        }
      } catch (err) {
        finish(new BrowserRenderError(err.message || "Errore parsing MP4.", { unsupported: true }));
      }
    });
  }

  /**
   * Low-RAM chunked MP4 demuxer using File/Blob.slice(offset, offset + chunkSize).
   * Never loads the full MP4 into RAM via file.arrayBuffer().
   */
  async function demuxMp4FileInChunks(fileOrBlob, {
    chunkSize = DEFAULT_DEMUX_CHUNK_BYTES,
    signal = null,
    onProgress = null,
  } = {}) {
    if (!fileOrBlob || typeof fileOrBlob.slice !== "function" || !Number.isFinite(Number(fileOrBlob.size))) {
      throw new BrowserRenderError("Sorgente video non valida per la lettura a blocchi.", { unsupported: true });
    }
    const totalSize = Number(fileOrBlob.size);
    if (totalSize <= 0) {
      throw new BrowserRenderError("Il file video sorgente è vuoto.", { unsupported: true });
    }
    const safeChunk = Math.max(256 * 1024, Math.min(4 * 1024 * 1024, Number(chunkSize) || DEFAULT_DEMUX_CHUNK_BYTES));
    const mp4box = window.MP4Box.createFile();
    let videoTrack = null;
    const samples = [];
    let mp4Error = null;
    let complete = false;

    mp4box.onError = (e) => {
      mp4Error = mp4Error || new BrowserRenderError(
        `File MP4 non leggibile nel browser (${e || "demux"}).`,
        { unsupported: true },
      );
    };

    mp4box.onReady = (info) => {
      videoTrack = (info.videoTracks && info.videoTracks[0]) || null;
      if (!videoTrack) {
        mp4Error = new BrowserRenderError("Nessuna traccia video MP4 trovata.", { unsupported: true });
        return;
      }
      mp4box.setExtractionOptions(videoTrack.id, null, {
        nbSamples: Math.max(1000, videoTrack.nb_samples || 10000),
      });
      mp4box.start();
    };

    mp4box.onSamples = (_id, _user, batch) => {
      for (const s of batch) samples.push(s);
      if (videoTrack && videoTrack.nb_samples > 0 && samples.length >= videoTrack.nb_samples) {
        complete = true;
      }
    };

    let offset = 0;
    let chunksRead = 0;
    const maxReads = Math.ceil(totalSize / safeChunk) * 3 + 8;

    while (offset < totalSize && !complete && !mp4Error && chunksRead < maxReads) {
      checkAborted(signal);
      const end = Math.min(totalSize, offset + safeChunk);
      const slice = fileOrBlob.slice(offset, end);
      let buf = await slice.arrayBuffer();
      buf.fileStart = offset;
      const nextPos = mp4box.appendBuffer(buf);
      buf = null;
      chunksRead += 1;

      if (onProgress) onProgress(Math.min(1, end / totalSize));
      if (mp4Error || complete) break;

      if (typeof nextPos === "number" && Number.isFinite(nextPos) && nextPos >= 0 && nextPos < totalSize && nextPos !== offset) {
        offset = nextPos;
      } else {
        offset = end;
      }
    }

    checkAborted(signal);
    if (mp4Error) throw mp4Error;
    mp4box.flush();
    if (mp4Error) throw mp4Error;
    if (!videoTrack || samples.length === 0) {
      throw new BrowserRenderError("Impossibile estrarre i frame video da questo file.", { unsupported: true });
    }
    const trak = typeof mp4box.getTrackById === "function" ? mp4box.getTrackById(videoTrack.id) : null;
    return {
      track: videoTrack,
      samples,
      description: extractCodecDescription(mp4box, videoTrack.id),
      rotation: extractTrackRotation(videoTrack, trak),
      chunksRead,
    };
  }

  /**
   * Selects Mp4Muxer.StreamTarget (streaming directly to FileSystemWritableFileStream with
   * fastStart: false so RAM stays flat) when writableStream is provided and StreamTarget exists;
   * falls back cleanly to ArrayBufferTarget (fastStart: "in-memory") otherwise.
   */
  function createMuxerTarget({ writableStream = null, chunkSize = DEFAULT_MUX_CHUNK_BYTES } = {}) {
    const canStream = Boolean(
      writableStream
      && typeof writableStream.write === "function"
      && typeof writableStream.close === "function"
      && window.Mp4Muxer
      && typeof window.Mp4Muxer.StreamTarget === "function",
    );

    if (canStream) {
      let writeChain = Promise.resolve();
      let streamError = null;
      let writtenBytes = 0;
      let closed = false;

      const target = new window.Mp4Muxer.StreamTarget({
        chunked: true,
        chunkSize: Math.max(512 * 1024, Number(chunkSize) || DEFAULT_MUX_CHUNK_BYTES),
        onData: (data, position) => {
          if (streamError) return;
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          const pos = Number(position) || 0;
          writtenBytes = Math.max(writtenBytes, pos + copy.byteLength);
          writeChain = writeChain.then(async () => {
            if (streamError) return;
            try {
              await writableStream.write({ type: "write", position: pos, data: copy });
            } catch (err) {
              streamError = err;
            }
          });
        },
      });

      return {
        mode: "stream",
        target,
        fastStart: false,
        getStreamError: () => streamError,
        async finish() {
          await writeChain;
          if (streamError) throw streamError;
          if (!closed) {
            closed = true;
            await writableStream.close();
          }
          return { blob: null, sizeBytes: writtenBytes, streamedToDisk: true };
        },
        async abort() {
          try { await writeChain; } catch { /* ignore */ }
          if (!closed) {
            closed = true;
            try {
              if (typeof writableStream.abort === "function") await writableStream.abort();
              else await writableStream.close();
            } catch { /* ignore */ }
          }
        },
      };
    }

    const target = new window.Mp4Muxer.ArrayBufferTarget();
    return {
      mode: "memory",
      target,
      fastStart: "in-memory",
      getStreamError: () => null,
      async finish() {
        const blob = new Blob([target.buffer], { type: "video/mp4" });
        return { blob, sizeBytes: blob.size, streamedToDisk: false };
      },
      async abort() {
        // Nothing to close for in-memory buffer
      },
    };
  }

  /* ---------- 3. Pixel Sanity Check & Safe VideoFrame Fallback Helpers ---------- */
  function createRenderCanvas(width, height) {
    // Prefer standard HTMLCanvasElement on main thread to avoid Chromium Windows
    // OffscreenCanvas + alpha:false GPU VideoFrame black-texture issues.
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const c = document.createElement("canvas");
      c.width = width;
      c.height = height;
      return c;
    }
    return new window.OffscreenCanvas(width, height);
  }

  function createBlackProbe() {
    const size = 32;
    const probe = createRenderCanvas(size, size);
    const pctx = probe.getContext("2d", { willReadFrequently: true });
    return { size, ctx: pctx };
  }

  function isCanvasFrameAllBlack(sourceCanvas, probe) {
    if (!probe || !probe.ctx) return false;
    try {
      probe.ctx.clearRect(0, 0, probe.size, probe.size);
      probe.ctx.drawImage(sourceCanvas, 0, 0, probe.size, probe.size);
      const data = probe.ctx.getImageData(0, 0, probe.size, probe.size).data;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 2 || data[i + 1] > 2 || data[i + 2] > 2) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async function copyVideoFrameToStagingCanvas(frame, stagingHolder) {
    if (!frame || typeof frame.copyTo !== "function") return null;
    const w = frame.displayWidth || frame.codedWidth || 0;
    const h = frame.displayHeight || frame.codedHeight || 0;
    if (w <= 0 || h <= 0) return null;
    try {
      const byteLen = frame.allocationSize({ format: "RGBA" });
      if (!byteLen || byteLen < w * h * 4) return null;
      if (!stagingHolder.buf || stagingHolder.buf.byteLength < byteLen) {
        stagingHolder.buf = new Uint8ClampedArray(byteLen);
      }
      await frame.copyTo(stagingHolder.buf, { format: "RGBA" });
      if (!stagingHolder.canvas || stagingHolder.canvas.width !== w || stagingHolder.canvas.height !== h) {
        stagingHolder.canvas = createRenderCanvas(w, h);
        stagingHolder.ctx = stagingHolder.canvas.getContext("2d");
      }
      const ImageDataCtor = window.ImageData || globalThis.ImageData;
      if (typeof ImageDataCtor !== "function") return null;
      const imgData = new ImageDataCtor(stagingHolder.buf.subarray(0, w * h * 4), w, h);
      stagingHolder.ctx.putImageData(imgData, 0, 0);
      return stagingHolder.canvas;
    } catch {
      return null;
    }
  }

  /* ---------- 4. Audio Ducking Schedule & OfflineAudioContext Mixer ---------- */
  const DUCK_GAINS = { light: 0.6, medium: 0.32, strong: 0.18 };

  function buildDuckingSchedule(segments, clipStart, clipEnd, musicOptions) {
    const dur = Math.max(0.1, Number(clipEnd) - Number(clipStart));
    const intervals = [];
    for (const seg of (segments || [])) {
      if (!seg) continue;
      const s0 = Math.max(0, Number(seg.start) - clipStart);
      const s1 = Math.min(dur, Number(seg.end) - clipStart);
      if (s1 <= s0) continue;
      if (intervals.length && s0 - intervals[intervals.length - 1][1] <= 0.25) {
        intervals[intervals.length - 1][1] = Math.max(intervals[intervals.length - 1][1], s1);
      } else {
        intervals.push([s0, s1]);
      }
    }
    const baseVol = Math.max(0, Math.min(1, Number(musicOptions?.music_volume ?? 0.25)));
    const duckEnabled = musicOptions?.ducking_enabled !== false;
    const mult = duckEnabled ? (DUCK_GAINS[musicOptions?.ducking_strength] ?? DUCK_GAINS.medium) : 1.0;
    return {
      intervals,
      baseVolume: baseVol,
      duckVolume: baseVol * mult,
      fadeIn: Math.max(0, Math.min(dur / 2, Number(musicOptions?.fade_in_seconds ?? 1.0))),
      fadeOut: Math.max(0, Math.min(dur / 2, Number(musicOptions?.fade_out_seconds ?? 2.0))),
    };
  }

  async function fetchArrayBufferWithProgress(url, signal, onFrac) {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new BrowserRenderError(`Download sorgente fallito (HTTP ${res.status}).`);
    const total = Number(res.headers.get("content-length") || 0);
    if (!res.body || !total) {
      const buf = await res.arrayBuffer();
      if (onFrac) onFrac(1);
      return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      checkAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      if (onFrac) onFrac(Math.min(1, received / total));
    }
    const out = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
    return out.buffer;
  }

  async function decodeAudioSafe(audioCtx, arrayBuffer) {
    if (!arrayBuffer || !arrayBuffer.byteLength) return null;
    try {
      return await audioCtx.decodeAudioData(arrayBuffer.slice(0));
    } catch {
      return null;
    }
  }

  async function mixAudioOffline({
    voiceBuffer,
    musicBuffer,
    clipStart,
    clipEnd,
    segments,
    backgroundMusic,
    sampleRate,
  }) {
    const clipDuration = Math.max(0.1, clipEnd - clipStart);
    const totalFrames = Math.max(1, Math.ceil(clipDuration * sampleRate));
    if (!voiceBuffer && !musicBuffer) return null;

    const offline = new window.OfflineAudioContext(2, totalFrames, sampleRate);
    const limiter = offline.createDynamicsCompressor();
    limiter.threshold.value = -2.0;
    limiter.knee.value = 6.0;
    limiter.ratio.value = 12.0;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;
    limiter.connect(offline.destination);

    if (voiceBuffer) {
      const voiceSrc = offline.createBufferSource();
      voiceSrc.buffer = voiceBuffer;
      const offset = Math.max(0, Math.min(voiceBuffer.duration, clipStart));
      const playDur = Math.max(0, Math.min(clipDuration, voiceBuffer.duration - offset));
      if (playDur > 0.01) {
        voiceSrc.connect(limiter);
        voiceSrc.start(0, offset, playDur);
      }
    }

    if (musicBuffer && backgroundMusic && backgroundMusic.enabled) {
      const sched = buildDuckingSchedule(segments, clipStart, clipEnd, backgroundMusic);
      const musicSrc = offline.createBufferSource();
      musicSrc.buffer = musicBuffer;
      musicSrc.loop = true;

      const duckGain = offline.createGain();
      duckGain.gain.setValueAtTime(sched.baseVolume, 0);
      if (voiceBuffer && backgroundMusic.ducking_enabled !== false) {
        const atk = 0.08;
        const rel = 0.25;
        for (const [s0, s1] of sched.intervals) {
          const tDown = Math.max(0, s0 - atk);
          duckGain.gain.setValueAtTime(sched.baseVolume, tDown);
          duckGain.gain.linearRampToValueAtTime(sched.duckVolume, s0);
          duckGain.gain.setValueAtTime(sched.duckVolume, s1);
          duckGain.gain.linearRampToValueAtTime(sched.baseVolume, Math.min(clipDuration, s1 + rel));
        }
      }

      const fadeGain = offline.createGain();
      if (sched.fadeIn > 0.05) {
        fadeGain.gain.setValueAtTime(0.0001, 0);
        fadeGain.gain.linearRampToValueAtTime(1.0, sched.fadeIn);
      } else {
        fadeGain.gain.setValueAtTime(1.0, 0);
      }
      if (sched.fadeOut > 0.05 && clipDuration > sched.fadeOut) {
        fadeGain.gain.setValueAtTime(1.0, Math.max(0, clipDuration - sched.fadeOut));
        fadeGain.gain.linearRampToValueAtTime(0.0001, clipDuration);
      }

      musicSrc.connect(duckGain);
      duckGain.connect(fadeGain);
      fadeGain.connect(limiter);
      musicSrc.start(0, 0, clipDuration);
    }

    return offline.startRendering();
  }

  async function encodeMixedAudio(audioBuffer, audioEncoder, signal) {
    const sampleRate = audioBuffer.sampleRate;
    const channels = audioBuffer.numberOfChannels;
    const total = audioBuffer.length;
    const chunkSize = 4096;
    const channelData = [];
    for (let ch = 0; ch < channels; ch += 1) channelData.push(audioBuffer.getChannelData(ch));

    for (let offset = 0; offset < total; offset += chunkSize) {
      checkAborted(signal);
      while (audioEncoder.encodeQueueSize > 12) {
        checkAborted(signal);
        await sleep(8);
      }
      const frames = Math.min(chunkSize, total - offset);
      const planar = new Float32Array(frames * channels);
      for (let ch = 0; ch < channels; ch += 1) {
        planar.set(channelData[ch].subarray(offset, offset + frames), ch * frames);
      }
      const audioData = new window.AudioData({
        format: "f32-planar",
        sampleRate,
        numberOfFrames: frames,
        numberOfChannels: channels,
        timestamp: Math.round((offset / sampleRate) * 1e6),
        data: planar,
      });
      try {
        audioEncoder.encode(audioData);
      } finally {
        audioData.close();
      }
    }
  }

  /* ---------- 5. Main End-to-End WebCodecs Rendering Pipeline ---------- */
  async function renderVideoInBrowser(options, onProgress, abortSignal) {
    const startedAt = performance.now();
    const emit = (pct, phase, extra = {}) => {
      if (!onProgress) return;
      const elapsedSec = (performance.now() - startedAt) / 1000;
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      const etaSeconds = clamped >= 8 && clamped < 99 && elapsedSec > 1.2
        ? Math.max(1, Math.round((elapsedSec * (100 - clamped)) / clamped))
        : null;
      onProgress({ pct: clamped, phase, elapsedSeconds: elapsedSec, etaSeconds, ...extra });
    };

    const caps = await canRenderInBrowser();
    if (!caps.supported) {
      throw new BrowserRenderError(caps.reason || "Browser non compatibile con WebCodecs.", { unsupported: true });
    }
    checkAborted(abortSignal);

    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch { /* ignore */ }
    }

    const aspectRatio = options.aspectRatio === "16:9" ? "16:9" : "9:16";
    const cropPosition = options.cropPosition || "center";
    const cropOffsetPercent = options.cropOffsetPercent ?? null;
    const backgroundFillMode = options.backgroundFillMode === "black" ? "black" : "blur";
    const quality = options.qualityPreset || "high";
    // Always export full resolution (no downscaling) in High Quality
    const outW = aspectRatio === "16:9" ? 1920 : 1080;
    const outH = aspectRatio === "16:9" ? 1080 : 1920;

    // 1 & 2. Demux MP4 video track (chunked file.slice for File/Blob to keep RAM flat; URL fallback)
    emit(2, "loading");
    const inputFile = options.sourceFile || options.localFile || null;
    const inputUrl = options.sourceUrl || options.videoUrl || null;
    let videoBuffer = null;
    let demuxed = null;
    if (inputFile && typeof inputFile.slice === "function" && Number(inputFile.size) > 0) {
      emit(4, "demux");
      demuxed = await demuxMp4FileInChunks(inputFile, {
        chunkSize: options.demuxChunkSize || DEFAULT_DEMUX_CHUNK_BYTES,
        signal: abortSignal,
        onProgress: (f) => emit(4 + f * 9, "demux"),
      });
    } else if (inputUrl) {
      videoBuffer = await fetchArrayBufferWithProgress(inputUrl, abortSignal, (f) => {
        emit(2 + f * 8, "loading");
      });
      checkAborted(abortSignal);
      emit(11, "demux");
      demuxed = await demuxMp4Video(videoBuffer);
    } else {
      throw new BrowserRenderError("Nessun file o URL video sorgente fornito.", { unsupported: true });
    }
    checkAborted(abortSignal);

    const track = demuxed.track;
    const rotation = demuxed.rotation || 0;
    const timescale = track.timescale || 90000;
    const rawDuration = track.duration ? track.duration / timescale : Number(options.durationSeconds || 0);
    const totalDur = Math.max(0.5, rawDuration || Number(options.durationSeconds || 10));
    const clipStart = options.trimStart != null ? Math.max(0, Number(options.trimStart)) : 0;
    const clipEnd = options.trimEnd != null ? Math.min(totalDur, Number(options.trimEnd)) : totalDur;
    const clipDuration = Math.max(0.25, clipEnd - clipStart);
    const fps = Math.max(15, Math.min(60, Math.round((track.nb_samples || 30) / Math.max(0.1, totalDur)) || 30));
    const bitrate = resolveQualityBitrate(quality, { width: outW, height: outH, fps });

    const decoderConfig = {
      codec: track.codec,
      codedWidth: track.video ? track.video.width : track.track_width,
      codedHeight: track.video ? track.video.height : track.track_height,
      ...(demuxed.description ? { description: demuxed.description } : {}),
    };
    let decSupport = null;
    try { decSupport = await window.VideoDecoder.isConfigSupported(decoderConfig); } catch { decSupport = null; }
    if (!decSupport || !decSupport.supported) {
      throw new BrowserRenderError(`Codec sorgente (${track.codec}) non decodificabile via WebCodecs.`, { unsupported: true });
    }

    const encoderConfig = await pickVideoEncoderConfig(outW, outH, bitrate, fps);
    if (!encoderConfig) {
      throw new BrowserRenderError("Encoder video H.264 non supportato per questa risoluzione.", { unsupported: true });
    }

    // Slice demuxed samples to [nearest sync keyframe <= clipStart .. clipEnd]
    let startIdx = 0;
    for (let i = 0; i < demuxed.samples.length; i += 1) {
      const sec = demuxed.samples[i].cts / timescale;
      if (sec <= clipStart + 0.001 && demuxed.samples[i].is_sync) startIdx = i;
      if (sec > clipStart + 0.001) break;
    }
    let endIdx = demuxed.samples.length;
    for (let i = startIdx; i < demuxed.samples.length; i += 1) {
      const sec = demuxed.samples[i].cts / timescale;
      if (sec > clipEnd + 0.25) { endIdx = i; break; }
    }
    let activeSamples = demuxed.samples.slice(startIdx, endIdx);
    const targetFrameCount = Math.max(1, activeSamples.filter((s) => (s.cts / timescale) >= clipStart - 0.01 && (s.cts / timescale) <= clipEnd + 0.01).length);
    demuxed.samples = [];
    demuxed = null;

    // 3. Prepare & mix audio (voice + optional ducked background music)
    emit(14, "audio");
    const audioCfg = await pickAudioEncoderConfig(48000, 2);
    let mixedAudio = null;
    if (audioCfg) {
      const probeCtx = new window.OfflineAudioContext(2, 1, audioCfg.sampleRate);
      let voiceBuf = null;
      if (options.audioBlob && typeof options.audioBlob.arrayBuffer === "function") {
        try {
          let ab = await options.audioBlob.arrayBuffer();
          voiceBuf = await decodeAudioSafe(probeCtx, ab);
          ab = null;
        } catch (err) {
          if (err && err.aborted) throw err;
        }
      }
      if (!voiceBuf && options.audioUrl) {
        try {
          let ab = await fetchArrayBufferWithProgress(options.audioUrl, abortSignal);
          voiceBuf = await decodeAudioSafe(probeCtx, ab);
          ab = null;
        } catch (err) {
          if (err && err.aborted) throw err;
        }
      }
      if (!voiceBuf && videoBuffer) {
        voiceBuf = await decodeAudioSafe(probeCtx, videoBuffer);
      }
      if (!voiceBuf && inputFile && typeof inputFile.arrayBuffer === "function") {
        try {
          let fallbackAudioAb = await inputFile.arrayBuffer();
          voiceBuf = await decodeAudioSafe(probeCtx, fallbackAudioAb);
          fallbackAudioAb = null;
        } catch { /* silent fallback if audio track unreadable */ }
      }

      let musicBuf = null;
      if (options.backgroundMusic && options.backgroundMusic.enabled) {
        if (options.musicBlob && typeof options.musicBlob.arrayBuffer === "function") {
          try {
            let mb = await options.musicBlob.arrayBuffer();
            musicBuf = await decodeAudioSafe(probeCtx, mb);
            mb = null;
          } catch (err) {
            if (err && err.aborted) throw err;
          }
        } else if (options.musicUrl) {
          try {
            let mb = await fetchArrayBufferWithProgress(options.musicUrl, abortSignal);
            musicBuf = await decodeAudioSafe(probeCtx, mb);
            mb = null;
          } catch (err) {
            if (err && err.aborted) throw err;
          }
        }
      }
      checkAborted(abortSignal);
      emit(20, "audio");
      mixedAudio = await mixAudioOffline({
        voiceBuffer: voiceBuf,
        musicBuffer: musicBuf,
        clipStart,
        clipEnd,
        segments: options.segments || [],
        backgroundMusic: options.backgroundMusic,
        sampleRate: audioCfg.sampleRate,
      });
      voiceBuf = null;
      musicBuf = null;
    }
    // Release raw source video ArrayBuffer now that video samples and audio are extracted
    videoBuffer = null;
    checkAborted(abortSignal);

    // 4. Configure Mp4Muxer (StreamTarget -> disk when writableStream provided; ArrayBufferTarget fallback)
    const muxTarget = createMuxerTarget({
      writableStream: options.writableStream || null,
      chunkSize: options.muxChunkSize || DEFAULT_MUX_CHUNK_BYTES,
    });
    const muxerConfig = {
      target: muxTarget.target,
      fastStart: muxTarget.fastStart,
      firstTimestampBehavior: "offset",
      video: { codec: "avc", width: outW, height: outH },
    };
    if (mixedAudio && audioCfg) {
      muxerConfig.audio = {
        codec: "aac",
        numberOfChannels: audioCfg.numberOfChannels,
        sampleRate: audioCfg.sampleRate,
      };
    }
    const muxer = new window.Mp4Muxer.Muxer(muxerConfig);
    let renderSucceeded = false;

    let fatalError = null;
    const videoEncoder = new window.VideoEncoder({
      output: (chunk, meta) => {
        try { muxer.addVideoChunk(chunk, meta); } catch (e) { fatalError = fatalError || e; }
      },
      error: (err) => { fatalError = fatalError || new BrowserRenderError(`Errore VideoEncoder: ${err.message || err}`); },
    });
    videoEncoder.configure(encoderConfig);

    let audioEncoder = null;
    if (mixedAudio && audioCfg) {
      audioEncoder = new window.AudioEncoder({
        output: (chunk, meta) => {
          try { muxer.addAudioChunk(chunk, meta); } catch (e) { fatalError = fatalError || e; }
        },
        error: (err) => { fatalError = fatalError || new BrowserRenderError(`Errore AudioEncoder: ${err.message || err}`); },
      });
      audioEncoder.configure(audioCfg);
    }

    const canvas = createRenderCanvas(outW, outH);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const blackProbe = createBlackProbe();
    const stagingHolder = { canvas: null, ctx: null, buf: null };
    const cues = window.ClipFlowCompositor.buildCanvasCues(options.segments || [], options.styleOptions || {});
    const defaultFrameDurUs = Math.round(1e6 / fps);
    const keyInterval = Math.max(15, fps * 2);

    let encodedFrames = 0;
    let lastTimestampUs = -1;
    let drawStrategy = "direct"; // "direct" -> "bitmap" -> "copyTo"
    let verifiedNonBlack = false;
    let pendingFrames = 0;
    let frameChain = Promise.resolve();

    const drawOpts = { aspectRatio, cropPosition, cropOffsetPercent, backgroundFillMode, rotation };

    async function drawDecodedFrameToCanvas(frame) {
      const { srcW, srcH } = window.ClipFlowCompositor.getVideoSourceDimensions(frame);
      if (srcW <= 0 || srcH <= 0) {
        throw new BrowserRenderError(`Frame video con dimensioni non valide (${srcW}x${srcH}).`, { unsupported: true });
      }

      if (drawStrategy === "bitmap" && typeof window.createImageBitmap === "function") {
        const bmp = await window.createImageBitmap(frame);
        try {
          window.ClipFlowCompositor.drawVideoFrame(ctx, bmp, outW, outH, drawOpts);
        } finally {
          bmp.close();
        }
        return;
      }

      if (drawStrategy === "copyTo") {
        const staged = await copyVideoFrameToStagingCanvas(frame, stagingHolder);
        if (staged) {
          window.ClipFlowCompositor.drawVideoFrame(ctx, staged, outW, outH, drawOpts);
          return;
        }
      }

      // Direct drawImage(VideoFrame)
      window.ClipFlowCompositor.drawVideoFrame(ctx, frame, outW, outH, drawOpts);

      // Pixel sanity check on the first rendered frame (and periodic re-checks if frame 0 is a black fade-in)
      const shouldProbe = !verifiedNonBlack && (
        encodedFrames === 0 || encodedFrames === 5 || encodedFrames === 15 || encodedFrames === 30 || encodedFrames === 60
      );
      if (!shouldProbe) return;

      if (!isCanvasFrameAllBlack(canvas, blackProbe)) {
        verifiedNonBlack = true;
        return;
      }

      // Frame rendered pure black despite valid VideoFrame dimensions -> retry via createImageBitmap(frame)
      if (typeof window.createImageBitmap === "function") {
        const bmp = await window.createImageBitmap(frame);
        try {
          window.ClipFlowCompositor.drawVideoFrame(ctx, bmp, outW, outH, drawOpts);
        } finally {
          bmp.close();
        }
        if (!isCanvasFrameAllBlack(canvas, blackProbe)) {
          drawStrategy = "bitmap";
          verifiedNonBlack = true;
          if (typeof console !== "undefined" && typeof console.warn === "function") {
            console.warn("[ClipFlowBrowserRenderer] Direct drawImage(VideoFrame) produced black frame; switched to createImageBitmap fallback.");
          }
          return;
        }
      }

      // Secondary fallback: explicit RGBA pixel copy via VideoFrame.copyTo()
      const staged = await copyVideoFrameToStagingCanvas(frame, stagingHolder);
      if (staged) {
        window.ClipFlowCompositor.drawVideoFrame(ctx, staged, outW, outH, drawOpts);
        if (!isCanvasFrameAllBlack(canvas, blackProbe)) {
          drawStrategy = "copyTo";
          verifiedNonBlack = true;
          if (typeof console !== "undefined" && typeof console.warn === "function") {
            console.warn("[ClipFlowBrowserRenderer] Switched to VideoFrame.copyTo RGBA fallback.");
          }
        }
      }
    }

    async function processDecodedFrame(frame) {
      try {
        if (fatalError || (abortSignal && abortSignal.aborted)) return;
        const srcSec = (frame.timestamp || 0) / 1e6;
        if (srcSec < clipStart - 0.002 || srcSec > clipEnd + 0.002) return;

        // 1) Draw video background BEFORE frame.close() (with rotation + black-frame fallback)
        await drawDecodedFrameToCanvas(frame);

        // 2) Draw subtitles + Word Box Pill + Title Hook on top
        window.ClipFlowCompositor.renderOverlayFrame(ctx, srcSec, {
          width: outW,
          height: outH,
          clear: false,
          cues,
          style: options.styleOptions || {},
          titleOverlay: options.titleOverlay || null,
          trimStart: clipStart,
          trimEnd: clipEnd,
          videoDuration: totalDur,
        });

        let tsUs = Math.max(0, Math.round((srcSec - clipStart) * 1e6));
        if (tsUs <= lastTimestampUs) tsUs = lastTimestampUs + 1000;
        lastTimestampUs = tsUs;

        const outFrame = new window.VideoFrame(canvas, {
          timestamp: tsUs,
          duration: frame.duration || defaultFrameDurUs,
        });
        try {
          videoEncoder.encode(outFrame, { keyFrame: encodedFrames % keyInterval === 0 });
        } finally {
          outFrame.close();
        }

        encodedFrames += 1;
        if (encodedFrames === 1 || encodedFrames % 4 === 0 || encodedFrames >= targetFrameCount) {
          const frac = Math.min(1, encodedFrames / targetFrameCount);
          emit(25 + frac * 68, "rendering", { frameIndex: encodedFrames, totalFrames: targetFrameCount });
        }
      } catch (err) {
        fatalError = fatalError || err;
      } finally {
        pendingFrames = Math.max(0, pendingFrames - 1);
        try { frame.close(); } catch { /* ignore */ }
      }
    }

    const videoDecoder = new window.VideoDecoder({
      output: (frame) => {
        if (fatalError || (abortSignal && abortSignal.aborted)) {
          try { frame.close(); } catch { /* ignore */ }
          return;
        }
        pendingFrames += 1;
        frameChain = frameChain.then(() => processDecodedFrame(frame));
      },
      error: (err) => {
        fatalError = fatalError || new BrowserRenderError(`Errore VideoDecoder: ${err.message || err}`, { unsupported: true });
      },
    });
    videoDecoder.configure(decoderConfig);

    try {
      // Encode audio track first (fast, in memory)
      if (mixedAudio && audioEncoder) {
        emit(22, "audio");
        await encodeMixedAudio(mixedAudio, audioEncoder, abortSignal);
        mixedAudio = null;
      }

      // Feed video samples with strict RAM backpressure across decode, async draw, and encode queues
      emit(25, "rendering", { frameIndex: 0, totalFrames: targetFrameCount });
      for (let i = 0; i < activeSamples.length; i += 1) {
        checkAborted(abortSignal);
        if (fatalError) throw fatalError;
        while (videoDecoder.decodeQueueSize > 6 || videoEncoder.encodeQueueSize > 6 || pendingFrames > 4) {
          checkAborted(abortSignal);
          if (fatalError) throw fatalError;
          await sleep(10);
        }
        const s = activeSamples[i];
        const chunk = new window.EncodedVideoChunk({
          type: s.is_sync ? "key" : "delta",
          timestamp: Math.round((s.cts / timescale) * 1e6),
          duration: Math.round((s.duration / timescale) * 1e6),
          data: s.data,
        });
        videoDecoder.decode(chunk);
      }

      await videoDecoder.flush();
      await frameChain;
      checkAborted(abortSignal);
      if (fatalError) throw fatalError;

      emit(95, "muxing");
      await videoEncoder.flush();
      if (audioEncoder) await audioEncoder.flush();
      if (fatalError) throw fatalError;
      if (encodedFrames === 0) {
        throw new BrowserRenderError("Nessun frame renderizzato nell'intervallo selezionato.", { unsupported: true });
      }

      muxer.finalize();
      const targetErr = muxTarget.getStreamError();
      if (targetErr) throw targetErr;
      const outputInfo = await muxTarget.finish();
      renderSucceeded = true;
      emit(100, "done");

      const safeBase = String(options.filenameBase || "clipflow-video")
        .replace(/[^A-Za-z0-9_\-\u0600-\u06FF]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "clipflow-video";
      return {
        blob: outputInfo.blob,
        streamedToDisk: outputInfo.streamedToDisk,
        outputMode: muxTarget.mode,
        filename: options.outputFilename || `${safeBase}-${aspectRatio.replace(":", "x")}.mp4`,
        width: outW,
        height: outH,
        durationSeconds: clipDuration,
        sizeBytes: outputInfo.sizeBytes,
        framesRendered: encodedFrames,
        hardwareAccelerated: caps.hardwareAccelerated,
        drawStrategy,
      };
    } finally {
      try { await frameChain; } catch { /* ignore */ }
      try { if (videoDecoder.state !== "closed") videoDecoder.close(); } catch { /* ignore */ }
      try { if (videoEncoder.state !== "closed") videoEncoder.close(); } catch { /* ignore */ }
      try { if (audioEncoder && audioEncoder.state !== "closed") audioEncoder.close(); } catch { /* ignore */ }
      if (!renderSucceeded) {
        await muxTarget.abort();
      }
      videoBuffer = null;
      mixedAudio = null;
      demuxed = null;
      activeSamples = null;
      if (canvas) {
        try { canvas.width = 0; canvas.height = 0; } catch { /* ignore */ }
      }
    }
  }

  window.ClipFlowBrowserRenderer = {
    BrowserRenderError,
    DEFAULT_DEMUX_CHUNK_BYTES,
    DEFAULT_MUX_CHUNK_BYTES,
    QUALITY_VIDEO_BITRATES,
    AUDIO_BITRATE_BPS,
    resolveQualityBitrate,
    estimateRenderSizeBytes,
    pickVideoEncoderConfig,
    pickAudioEncoderConfig,
    canRenderInBrowser,
    extractTrackRotation,
    demuxMp4FileInChunks,
    createMuxerTarget,
    buildDuckingSchedule,
    renderVideoInBrowser,
  };
})();
