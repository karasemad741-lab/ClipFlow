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

  function Mp4Audio() {
    return typeof window !== "undefined" ? window.ClipFlowMp4Audio || null : null;
  }

  function findAudioDecoderSpecificInfo(node) {
    const helper = Mp4Audio();
    if (helper && typeof helper.findAudioDecoderSpecificInfo === "function") {
      return helper.findAudioDecoderSpecificInfo(node);
    }
    if (!node || typeof node !== "object") return null;
    if (node.tag === 5 && node.data && node.data.byteLength > 0) {
      return ArrayBuffer.isView(node.data)
        ? new Uint8Array(node.data.buffer, node.data.byteOffset, node.data.byteLength).slice()
        : new Uint8Array(node.data).slice();
    }
    if (Array.isArray(node.descs)) {
      for (const child of node.descs) {
        const found = findAudioDecoderSpecificInfo(child);
        if (found) return found;
      }
    }
    return null;
  }

  function extractAudioCodecDescription(mp4boxFile, trackId) {
    const helper = Mp4Audio();
    if (helper && typeof helper.extractAudioCodecDescription === "function") {
      return helper.extractAudioCodecDescription(mp4boxFile, trackId);
    }
    if (!mp4boxFile || typeof mp4boxFile.getTrackById !== "function" || trackId == null) return undefined;
    const trak = mp4boxFile.getTrackById(trackId);
    const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
    for (const entry of entries) {
      if (entry.esds && entry.esds.esd) {
        const dsi = findAudioDecoderSpecificInfo(entry.esds.esd);
        if (dsi && dsi.byteLength > 0) return dsi;
      }
      if (entry.dOps && typeof entry.dOps.write === "function") {
        const DataStreamCtor = window.DataStream || (window.MP4Box && window.MP4Box.DataStream);
        if (DataStreamCtor) {
          const stream = new DataStreamCtor(undefined, 0, DataStreamCtor.BIG_ENDIAN);
          entry.dOps.write(stream);
          const len = Math.max(0, (stream.position || stream.byteLength || stream.buffer.byteLength) - 8);
          if (len > 0) return new Uint8Array(stream.buffer, 8, len).slice();
        }
      }
    }
    return undefined;
  }

  function isAacCodec(codec) {
    const helper = Mp4Audio();
    if (helper && typeof helper.isAacCodec === "function") return helper.isAacCodec(codec);
    return /^mp4a\.40\./i.test(String(codec || "").trim());
  }

  function pickAudioTrackFromInfo(info, preferredTrackId = null) {
    const helper = Mp4Audio();
    if (helper && typeof helper.selectBestAudioTrack === "function") {
      return helper.selectBestAudioTrack(info, { preferredTrackId }).selectedTrack;
    }
    return (info.audioTracks && info.audioTracks[0]) || null;
  }

  function canPassthroughAudioTrack({ audioTrack, audioSamples, hasMusic }) {
    if (hasMusic) return false;
    if (!audioTrack || !isAacCodec(audioTrack.codec)) return false;
    if (!Array.isArray(audioSamples) || audioSamples.length === 0) return false;
    return typeof window.EncodedAudioChunk === "function";
  }

  function detachSampleSafe(s) {
    const helper = Mp4Audio();
    if (helper && typeof helper.detachMp4Sample === "function") return helper.detachMp4Sample(s);
    if (!s || typeof s !== "object") return null;
    let data = null;
    if (s.data && ArrayBuffer.isView(s.data) && s.data.byteLength > 0) {
      data = new Uint8Array(s.data.buffer, s.data.byteOffset, s.data.byteLength).slice();
    } else if (s.data instanceof ArrayBuffer && s.data.byteLength > 0) {
      data = new Uint8Array(s.data).slice();
    }
    return {
      number: s.number,
      cts: s.cts,
      dts: s.dts,
      duration: s.duration,
      is_sync: s.is_sync,
      offset: s.offset,
      size: s.size,
      data,
    };
  }

  function validSampleBytes(raw) {
    const helper = Mp4Audio();
    if (helper && typeof helper.toValidByteView === "function") return helper.toValidByteView(raw);
    if (raw && ArrayBuffer.isView(raw) && raw.byteLength > 0) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
    }
    if (raw instanceof ArrayBuffer && raw.byteLength > 0) return new Uint8Array(raw).slice();
    return null;
  }

  function sliceAudioSamplesForClip(audioSamples, audioTimescale, clipStart, clipEnd) {
    if (!Array.isArray(audioSamples) || !audioSamples.length) return [];
    const ts = Math.max(1, Number(audioTimescale) || 48000);
    const out = [];
    for (const s of audioSamples) {
      if (!s || (!s.data && !(Number.isFinite(Number(s.offset)) && Number(s.size) > 0))) continue;
      const startSec = (Number(s.cts) || 0) / ts;
      const durSec = Math.max(0, (Number(s.duration) || 0) / ts);
      const endSec = startSec + durSec;
      if (endSec <= clipStart + 0.001) continue;
      if (startSec >= clipEnd - 0.001) break;
      out.push(s);
    }
    return out;
  }

  const DEFAULT_DEMUX_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB chunks (2-4 MB window)
  const DEFAULT_MUX_CHUNK_BYTES = 4 * 1024 * 1024;

  function demuxMp4Video(arrayBuffer) {
    return new Promise((resolve, reject) => {
      const mp4box = window.MP4Box.createFile();
      let videoTrack = null;
      let audioTrack = null;
      const samples = [];
      const audioSamples = [];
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
            audioTrack,
            audioSamples,
            audioDescription: audioTrack ? extractAudioCodecDescription(mp4box, audioTrack.id) : undefined,
          });
        }
      };

      mp4box.onError = (e) => {
        finish(new BrowserRenderError(`File MP4 non leggibile nel browser (${e || "demux"}).`, { unsupported: true }));
      };

      mp4box.onReady = (info) => {
        videoTrack = (info.videoTracks && info.videoTracks[0]) || null;
        audioTrack = pickAudioTrackFromInfo(info);
        if (!videoTrack) {
          finish(new BrowserRenderError("Nessuna traccia video MP4 trovata.", { unsupported: true }));
          return;
        }
        mp4box.setExtractionOptions(videoTrack.id, null, { nbSamples: Math.max(1000, videoTrack.nb_samples || 10000) });
        if (audioTrack) {
          mp4box.setExtractionOptions(audioTrack.id, null, { nbSamples: Math.max(1000, audioTrack.nb_samples || 10000) });
        }
        mp4box.start();
      };

      mp4box.onSamples = (trackId, _user, batch) => {
        if (videoTrack && trackId === videoTrack.id) {
          for (const s of batch) { const d = detachSampleSafe(s); if (d) samples.push(d); }
        } else if (audioTrack && trackId === audioTrack.id) {
          for (const s of batch) { const d = detachSampleSafe(s); if (d) audioSamples.push(d); }
        }
        const vidDone = Boolean(videoTrack && videoTrack.nb_samples > 0 && samples.length >= videoTrack.nb_samples);
        const audDone = !audioTrack || !audioTrack.nb_samples || audioSamples.length >= audioTrack.nb_samples;
        if (vidDone && audDone) {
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
   * Extracts BOTH video AND original uncompressed audio tracks in a single streaming pass.
   * Never loads the full MP4 into RAM via file.arrayBuffer().
   */
  async function demuxMp4FileInChunks(fileOrBlob, {
    chunkSize = DEFAULT_DEMUX_CHUNK_BYTES,
    signal = null,
    onProgress = null,
    preferredAudioTrackId = null,
  } = {}) {
    if (!fileOrBlob || typeof fileOrBlob.slice !== "function" || !Number.isFinite(Number(fileOrBlob.size))) {
      throw new BrowserRenderError("Sorgente video non valida per la lettura a blocchi.", { unsupported: true });
    }
    const totalSize = Number(fileOrBlob.size);
    if (totalSize <= 0) {
      throw new BrowserRenderError("Il file video sorgente è vuoto.", { unsupported: true });
    }
    const helper = Mp4Audio();
    const safeChunk = Math.max(256 * 1024, Math.min(4 * 1024 * 1024, Number(chunkSize) || DEFAULT_DEMUX_CHUNK_BYTES));
    const mp4box = window.MP4Box.createFile();
    let videoTrack = null;
    let audioTrack = null;
    const samples = [];
    const audioSamples = [];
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
      audioTrack = pickAudioTrackFromInfo(info, preferredAudioTrackId);
      if (!videoTrack) {
        mp4Error = new BrowserRenderError("Nessuna traccia video MP4 trovata.", { unsupported: true });
        return;
      }
      mp4box.setExtractionOptions(videoTrack.id, null, {
        nbSamples: Math.max(1000, videoTrack.nb_samples || 10000),
      });
      if (audioTrack) {
        mp4box.setExtractionOptions(audioTrack.id, null, {
          nbSamples: Math.max(1000, audioTrack.nb_samples || 10000),
        });
      }
      mp4box.start();
    };

    mp4box.onSamples = (trackId, _user, batch) => {
      // CRITICAL: Detach every sample BEFORE releaseUsedSamples mutates s.data = null!
      if (videoTrack && trackId === videoTrack.id) {
        for (const s of batch) { const d = detachSampleSafe(s); if (d) samples.push(d); }
      } else if (audioTrack && trackId === audioTrack.id) {
        for (const s of batch) { const d = detachSampleSafe(s); if (d) audioSamples.push(d); }
      }
      if (typeof mp4box.releaseUsedSamples === "function" && batch.length > 0) {
        const last = batch[batch.length - 1];
        if (last && typeof last.number === "number") {
          try { mp4box.releaseUsedSamples(trackId, last.number + 1); } catch { /* ignore */ }
        }
      }
      const vidDone = Boolean(videoTrack && videoTrack.nb_samples > 0 && samples.length >= videoTrack.nb_samples);
      const audDone = !audioTrack || !audioTrack.nb_samples || audioSamples.length >= audioTrack.nb_samples;
      if (vidDone && audDone) {
        complete = true;
      }
    };

    let chunksRead = 0;
    const scan = helper && typeof helper.scanMp4TopLevelBoxes === "function"
      ? await helper.scanMp4TopLevelBoxes(fileOrBlob, { signal })
      : { moovAtEnd: false };

    if (scan.moovAtEnd && helper && typeof helper.feedMp4MoovAtEndInChunks === "function") {
      const fed = await helper.feedMp4MoovAtEndInChunks({
        fileOrBlob,
        mp4box,
        scan,
        chunkSize: safeChunk,
        signal,
        onProgress,
        shouldStop: () => Boolean(mp4Error || complete),
      });
      chunksRead = fed.chunksRead;
    } else {
      let offset = 0;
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
      audioTrack,
      audioSamples,
      audioDescription: audioTrack ? extractAudioCodecDescription(mp4box, audioTrack.id) : undefined,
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

  /* ---------- 4. Audio Ducking Schedule, Pure PCM Mixer & OfflineAudioContext Mixer ---------- */
  const DUCK_GAINS = { light: 0.6, medium: 0.32, strong: 0.18 };
  const DEFAULT_MUSIC_FADE_IN_SEC = 1.2;
  const DEFAULT_MUSIC_FADE_OUT_SEC = 1.5;

  function softLimitSample(x) {
    if (!Number.isFinite(x)) return 0;
    const ax = Math.abs(x);
    if (ax <= 0.92) return x;
    // Smooth tanh soft-knee limiter mapped strictly inside [-1.0, 1.0] for zero clipping distortion
    const over = (ax - 0.92) / 0.08;
    const limited = 0.92 + 0.08 * Math.tanh(over);
    return Math.max(-1.0, Math.min(1.0, x < 0 ? -limited : limited));
  }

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
    const baseVol = Math.max(0, Math.min(1, Number(musicOptions?.music_volume ?? 0.08)));
    const duckEnabled = musicOptions?.ducking_enabled !== false;
    const mult = duckEnabled ? (DUCK_GAINS[musicOptions?.ducking_strength] ?? DUCK_GAINS.medium) : 1.0;
    return {
      intervals,
      baseVolume: baseVol,
      duckVolume: baseVol * mult,
      fadeIn: Math.max(0, Math.min(dur / 2, Number(musicOptions?.fade_in_seconds ?? DEFAULT_MUSIC_FADE_IN_SEC))),
      fadeOut: Math.max(0, Math.min(dur / 2, Number(musicOptions?.fade_out_seconds ?? DEFAULT_MUSIC_FADE_OUT_SEC))),
    };
  }

  /**
   * Pure deterministic stereo PCM mixer used by WebCodecs export & unit tests:
   *  - Loops music cleanly across the entire clip length
   *  - Applies calibrated music gain (volume / 100), optional speech ducking,
   *    soft fade-in (default 1.2s) and soft fade-out (default 1.5s)
   *  - Mixes under original voice with smooth soft-limiting strictly within [-1.0, 1.0]
   */
  function mixVoiceAndMusicPcm({
    voiceLeft = null,
    voiceRight = null,
    musicLeft = null,
    musicRight = null,
    totalFrames = 0,
    sampleRate = 48000,
    musicVolume = 0.08,
    fadeInSeconds = DEFAULT_MUSIC_FADE_IN_SEC,
    fadeOutSeconds = DEFAULT_MUSIC_FADE_OUT_SEC,
    duckIntervals = [],
    duckMultiplier = 1.0,
  } = {}) {
    const sr = Math.max(8000, Number(sampleRate) || 48000);
    const vLen = voiceLeft ? voiceLeft.length : 0;
    const frames = Math.max(0, Math.floor(totalFrames || vLen || (musicLeft ? musicLeft.length : 0)));
    const outLeft = new Float32Array(frames);
    const outRight = new Float32Array(frames);
    if (frames === 0) return { left: outLeft, right: outRight, peak: 0 };

    const mLen = musicLeft && musicLeft.length > 0 ? musicLeft.length : 0;
    const mRight = musicRight && musicRight.length === mLen ? musicRight : musicLeft;
    const vRight = voiceRight && voiceRight.length === vLen ? voiceRight : voiceLeft;
    const baseGain = Math.max(0, Math.min(1, Number(musicVolume) || 0));
    const hasMusic = mLen > 0 && baseGain > 0;
    const clipDur = frames / sr;
    const fadeIn = Math.max(0, Math.min(clipDur / 2, Number(fadeInSeconds ?? DEFAULT_MUSIC_FADE_IN_SEC)));
    const fadeOut = Math.max(0, Math.min(clipDur / 2, Number(fadeOutSeconds ?? DEFAULT_MUSIC_FADE_OUT_SEC)));
    const fadeInFrames = Math.round(fadeIn * sr);
    const fadeOutFrames = Math.round(fadeOut * sr);
    const fadeOutStart = Math.max(0, frames - fadeOutFrames);
    const duckMult = Math.max(0.05, Math.min(1, Number(duckMultiplier) || 1.0));
    const useDuck = hasMusic && vLen > 0 && duckMult < 0.999 && Array.isArray(duckIntervals) && duckIntervals.length > 0;
    const atkFrames = Math.max(1, Math.round(0.08 * sr));
    const relFrames = Math.max(1, Math.round(0.25 * sr));
    const intervalsF = useDuck
      ? duckIntervals.map(([s0, s1]) => [Math.round(Math.max(0, s0) * sr), Math.round(Math.min(clipDur, s1) * sr)])
      : [];

    let ivCursor = 0;
    let peak = 0;
    for (let i = 0; i < frames; i += 1) {
      const vl = i < vLen ? voiceLeft[i] : 0;
      const vr = i < vLen ? vRight[i] : 0;
      let ml = 0;
      let mr = 0;
      if (hasMusic) {
        const mIdx = i % mLen;
        let env = baseGain;
        if (fadeInFrames > 0 && i < fadeInFrames) {
          env *= i / fadeInFrames;
        }
        if (fadeOutFrames > 0 && i >= fadeOutStart) {
          const rem = Math.max(0, frames - 1 - i);
          env *= rem / fadeOutFrames;
        }
        if (useDuck) {
          while (ivCursor < intervalsF.length && i > intervalsF[ivCursor][1] + relFrames) {
            ivCursor += 1;
          }
          let dm = 1.0;
          if (ivCursor < intervalsF.length) {
            const [a, b] = intervalsF[ivCursor];
            if (i >= a && i <= b) {
              dm = duckMult;
            } else if (i >= a - atkFrames && i < a) {
              const frac = (i - (a - atkFrames)) / atkFrames;
              dm = 1.0 - frac * (1.0 - duckMult);
            } else if (i > b && i <= b + relFrames) {
              const frac = (i - b) / relFrames;
              dm = duckMult + frac * (1.0 - duckMult);
            }
          }
          env *= dm;
        }
        ml = musicLeft[mIdx] * env;
        mr = mRight[mIdx] * env;
      }
      const sl = softLimitSample(vl + ml);
      const srVal = softLimitSample(vr + mr);
      outLeft[i] = sl;
      outRight[i] = srVal;
      const aL = Math.abs(sl);
      const aR = Math.abs(srVal);
      if (aL > peak) peak = aL;
      if (aR > peak) peak = aR;
    }
    return { left: outLeft, right: outRight, peak };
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

  /**
   * Decodes original source audio samples in [clipStart, clipEnd] into an uncompressed stereo
   * AudioBuffer (zero Whisper 32 kbps proxy, zero whole-video arrayBuffer()):
   *   - Level 1: Shared Premiere-hardened WebCodecs AudioDecoder prober + multi-ch downmix.
   *   - Level 2: Pure-JS 7-byte ADTS streaming -> decodeAudioData() for AAC tracks when WebCodecs rejects.
   */
  async function decodeOriginalAudioSamplesToBuffer({
    audioTrack,
    audioSamples,
    audioDescription,
    fileOrBlob = null,
    clipStart,
    clipEnd,
    signal,
  }) {
    if (!audioTrack || !Array.isArray(audioSamples) || !audioSamples.length) {
      return null;
    }
    const helper = Mp4Audio();
    const asc = helper && audioDescription ? helper.parseAudioSpecificConfig(audioDescription) : null;
    const sr = Math.max(8000, Number(asc?.sampleRate || audioTrack.audio?.sample_rate || audioTrack.timescale || 48000));
    const audioTs = Math.max(1, Number(audioTrack.timescale || sr));
    const sliced = sliceAudioSamplesForClip(audioSamples, audioTs, Math.max(0, clipStart - 0.12), clipEnd + 0.12);
    if (!sliced.length) return null;

    // Level 1: WebCodecs AudioDecoder with Premiere-hardened config probing & multi-channel downmix
    if (typeof window.AudioDecoder === "function" && typeof window.EncodedAudioChunk === "function") {
      let decCfg = null;
      if (helper && typeof helper.probeAudioDecoderConfig === "function") {
        const probe = await helper.probeAudioDecoderConfig({
          track: audioTrack,
          description: audioDescription,
        });
        if (probe.supported) decCfg = probe.config;
      } else {
        const chCount = Math.max(1, Number(audioTrack.audio?.channel_count || 2));
        const fallbackCfg = {
          codec: audioTrack.codec || "mp4a.40.2",
          sampleRate: sr,
          numberOfChannels: chCount,
          ...(audioDescription ? { description: audioDescription } : {}),
        };
        try {
          const sup = await window.AudioDecoder.isConfigSupported(fallbackCfg);
          if (sup && sup.supported) decCfg = fallbackCfg;
        } catch { decCfg = null; }
      }

      if (decCfg) {
        const pcmChunks = [];
        let totalFrames = 0;
        let decodedRate = decCfg.sampleRate || sr;
        let firstDecodedStartSec = null;
        let decErr = null;

        const decoder = new window.AudioDecoder({
          output: (audioData) => {
            try {
              if (decErr) return;
              decodedRate = audioData.sampleRate || decodedRate;
              if (firstDecodedStartSec === null) {
                firstDecodedStartSec = Math.max(0, (Number(audioData.timestamp) || 0) / 1e6);
              }
              if (helper && typeof helper.downmixAudioDataToStereo === "function") {
                const { left, right, frames } = helper.downmixAudioDataToStereo(audioData);
                pcmChunks.push({ left, right, frames });
                totalFrames += frames;
              } else {
                const frames = audioData.numberOfFrames;
                const srcCh = Math.max(1, audioData.numberOfChannels || 1);
                const left = new Float32Array(frames);
                const right = new Float32Array(frames);
                audioData.copyTo(left, { planeIndex: 0 });
                if (srcCh > 1) audioData.copyTo(right, { planeIndex: 1 });
                else right.set(left);
                pcmChunks.push({ left, right, frames });
                totalFrames += frames;
              }
            } catch (err) {
              decErr = decErr || err;
            } finally {
              try { audioData.close(); } catch { /* ignore */ }
            }
          },
          error: (err) => { decErr = decErr || err; },
        });

        try {
          decoder.configure(decCfg);
          const BATCH = 256;
          for (let start = 0; start < sliced.length; start += BATCH) {
            checkAborted(signal);
            if (decErr) break;
            const count = Math.min(BATCH, sliced.length - start);
            const resolvedBytes = helper && typeof helper.resolveSampleBytesRange === "function"
              ? await helper.resolveSampleBytesRange(fileOrBlob, sliced, start, count, { signal })
              : sliced.slice(start, start + count).map((s) => validSampleBytes(s?.data));
            for (let j = 0; j < count; j += 1) {
              checkAborted(signal);
              if (decErr) break;
              while (decoder.decodeQueueSize > 16) {
                checkAborted(signal);
                await sleep(4);
              }
              const s = sliced[start + j];
              const chunkData = resolvedBytes[j];
              resolvedBytes[j] = null;
              if (!(chunkData instanceof Uint8Array) || chunkData.byteLength <= 0) {
                const detail = helper ? helper.describeInvalidSample(s, start + j) : `audio sample[${start + j}] invalid`;
                decErr = new Error(detail);
                break;
              }
              const chunk = new window.EncodedAudioChunk({
                type: s.is_sync === false ? "delta" : "key",
                timestamp: Math.round(((Number(s.cts) || 0) / audioTs) * 1e6),
                duration: Math.round(((Number(s.duration) || 0) / audioTs) * 1e6),
                data: chunkData,
              });
              decoder.decode(chunk);
            }
          }
          if (!decErr) await decoder.flush();
        } finally {
          try { if (decoder.state !== "closed") decoder.close(); } catch { /* ignore */ }
        }

        if (!decErr && totalFrames > 0) {
          const probeCtx = new window.OfflineAudioContext(2, totalFrames, decodedRate);
          const outBuf = probeCtx.createBuffer(2, totalFrames, decodedRate);
          const dstL = outBuf.getChannelData(0);
          const dstR = outBuf.getChannelData(1);
          let cursor = 0;
          for (const c of pcmChunks) {
            dstL.set(c.left, cursor);
            dstR.set(c.right, cursor);
            cursor += c.frames;
          }
          return {
            buffer: outBuf,
            bufferStartSec: firstDecodedStartSec ?? Math.max(0, clipStart - 0.12),
          };
        }
      }
    }

    // Level 2: Pure-JS 7-byte ADTS streaming -> decodeAudioData() on ONLY the clip's AAC samples!
    if (isAacCodec(audioTrack.codec) && helper && typeof helper.decodeAacSamplesViaAdtsStreaming === "function") {
      const chunks = [];
      let totalFrames = 0;
      let decodedRate = sr;
      const firstStartSec = Math.max(0, (Number(sliced[0]?.cts) || 0) / audioTs);
      try {
        await helper.decodeAacSamplesViaAdtsStreaming({
          samples: sliced,
          fileOrBlob,
          timescale: audioTs,
          sampleRate: sr,
          channels: (asc && asc.numberOfChannels > 0) ? asc.numberOfChannels : (audioTrack.audio?.channel_count || 2),
          profile: asc?.audioObjectType === 5 ? 2 : (asc?.audioObjectType || 2),
          blockDurationSeconds: 90,
          signal,
          onBlockDecoded: async (audioBuffer) => {
            decodedRate = audioBuffer.sampleRate || decodedRate;
            const frames = audioBuffer.length;
            const ch = Math.max(1, audioBuffer.numberOfChannels || 1);
            const left = new Float32Array(frames);
            const right = new Float32Array(frames);
            left.set(audioBuffer.getChannelData(0));
            if (ch > 1) right.set(audioBuffer.getChannelData(1));
            else right.set(left);
            chunks.push({ left, right, frames });
            totalFrames += frames;
          },
        });
        if (totalFrames > 0) {
          const probeCtx = new window.OfflineAudioContext(2, totalFrames, decodedRate);
          const outBuf = probeCtx.createBuffer(2, totalFrames, decodedRate);
          const dstL = outBuf.getChannelData(0);
          const dstR = outBuf.getChannelData(1);
          let cursor = 0;
          for (const c of chunks) {
            dstL.set(c.left, cursor);
            dstR.set(c.right, cursor);
            cursor += c.frames;
          }
          return { buffer: outBuf, bufferStartSec: firstStartSec };
        }
      } catch { /* fall through to null */ }
    }

    return null;
  }

  async function resampleAudioBufferToStereo(audioBuffer, targetRate) {
    if (!audioBuffer) return null;
    if (audioBuffer.sampleRate === targetRate && audioBuffer.numberOfChannels >= 1) {
      const left = audioBuffer.getChannelData(0);
      const right = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : left;
      return { left, right };
    }
    const outFrames = Math.max(1, Math.ceil(audioBuffer.duration * targetRate));
    const ctx = new window.OfflineAudioContext(2, outFrames, targetRate);
    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(ctx.destination);
    src.start(0);
    const rendered = await ctx.startRendering();
    return {
      left: rendered.getChannelData(0),
      right: rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rendered.getChannelData(0),
    };
  }

  async function mixAudioOffline({
    voiceBuffer,
    voiceBufferStartSec = 0,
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

    let voiceLeft = new Float32Array(totalFrames);
    let voiceRight = new Float32Array(totalFrames);
    if (voiceBuffer) {
      const voiceStereo = await resampleAudioBufferToStereo(voiceBuffer, sampleRate);
      if (voiceStereo) {
        const offsetSec = Math.max(0, clipStart - (Number(voiceBufferStartSec) || 0));
        const startFrame = Math.min(voiceStereo.left.length, Math.round(offsetSec * sampleRate));
        const copyLen = Math.min(totalFrames, Math.max(0, voiceStereo.left.length - startFrame));
        if (copyLen > 0) {
          voiceLeft.set(voiceStereo.left.subarray(startFrame, startFrame + copyLen), 0);
          voiceRight.set(voiceStereo.right.subarray(startFrame, startFrame + copyLen), 0);
        }
      }
    }

    let musicLeft = null;
    let musicRight = null;
    const musicVol = Number(backgroundMusic?.music_volume ?? 0);
    const applyMusic = Boolean(musicBuffer && backgroundMusic && backgroundMusic.enabled && musicVol > 0);
    let sched = null;
    if (applyMusic) {
      const musicStereo = await resampleAudioBufferToStereo(musicBuffer, sampleRate);
      if (musicStereo && musicStereo.left.length > 0) {
        musicLeft = musicStereo.left;
        musicRight = musicStereo.right;
        sched = buildDuckingSchedule(segments, clipStart, clipEnd, backgroundMusic);
      }
    }

    const duckMult = sched && sched.baseVolume > 0 ? (sched.duckVolume / sched.baseVolume) : 1.0;
    const mixed = mixVoiceAndMusicPcm({
      voiceLeft,
      voiceRight,
      musicLeft,
      musicRight,
      totalFrames,
      sampleRate,
      musicVolume: sched ? sched.baseVolume : 0,
      fadeInSeconds: sched ? sched.fadeIn : DEFAULT_MUSIC_FADE_IN_SEC,
      fadeOutSeconds: sched ? sched.fadeOut : DEFAULT_MUSIC_FADE_OUT_SEC,
      duckIntervals: sched ? sched.intervals : [],
      duckMultiplier: duckMult,
    });
    voiceLeft = null;
    voiceRight = null;
    musicLeft = null;
    musicRight = null;

    const outCtx = new window.OfflineAudioContext(2, totalFrames, sampleRate);
    const outBuf = outCtx.createBuffer(2, totalFrames, sampleRate);
    outBuf.getChannelData(0).set(mixed.left);
    outBuf.getChannelData(1).set(mixed.right);
    return outBuf;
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
    // Export is ALWAYS locked to native maximum quality (never downscaled or low-bitrate)
    const quality = "high";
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
    const srcAudioTrack = demuxed.audioTrack || null;
    let srcAudioSamples = demuxed.audioSamples || [];
    const srcAudioDescription = demuxed.audioDescription;
    demuxed.samples = [];
    demuxed.audioSamples = [];
    demuxed = null;

    // 3. Prepare UNCOMPRESSED original audio (ZERO Whisper 32 kbps proxy!)
    //    - Path A: Direct AAC passthrough when no music/ducking and source track is AAC (bit-exact original!)
    //    - Path B: Full-quality original decode + optional ducking + 256 kbps (fallback 192 kbps) stereo 48 kHz AAC
    emit(14, "audio");
    let musicBuf = null;
    const requestedMusicVol = Number(options.backgroundMusic?.music_volume ?? 0);
    const wantsMusic = Boolean(options.backgroundMusic && options.backgroundMusic.enabled && requestedMusicVol > 0);
    const audioCfg = await pickAudioEncoderConfig(48000, 2);

    if (wantsMusic && audioCfg) {
      const probeCtx = new window.OfflineAudioContext(2, 1, audioCfg.sampleRate);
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
          let mb = null;
          if (window.ClipFlowOfflineAssets && typeof window.ClipFlowOfflineAssets.readAssetArrayBuffer === "function") {
            mb = await window.ClipFlowOfflineAssets.readAssetArrayBuffer(options.musicUrl).catch(() => null);
          }
          if (!mb) {
            mb = await fetchArrayBufferWithProgress(options.musicUrl, abortSignal);
          }
          musicBuf = await decodeAudioSafe(probeCtx, mb);
          mb = null;
        } catch (err) {
          if (err && err.aborted) throw err;
        }
      }
    }

    const hasMusic = Boolean(wantsMusic && musicBuf);
    let passthroughAudio = null;
    let mixedAudio = null;
    let audioMode = "none";

    if (canPassthroughAudioTrack({ audioTrack: srcAudioTrack, audioSamples: srcAudioSamples, hasMusic })) {
      const helper = Mp4Audio();
      const asc = helper && srcAudioDescription ? helper.parseAudioSpecificConfig(srcAudioDescription) : null;
      const audioTs = Math.max(1, Number(srcAudioTrack.timescale || asc?.sampleRate || srcAudioTrack.audio?.sample_rate || 48000));
      const slicedAud = sliceAudioSamplesForClip(srcAudioSamples, audioTs, clipStart, clipEnd);
      if (slicedAud.length > 0) {
        const sr = Math.max(8000, Number(asc?.sampleRate || srcAudioTrack.audio?.sample_rate || audioTs));
        const ch = Math.max(1, Number((asc && asc.numberOfChannels > 0) ? asc.numberOfChannels : (srcAudioTrack.audio?.channel_count || 2)));
        const cleanDesc = srcAudioDescription
          || (helper ? helper.buildAacLcAudioSpecificConfig(sr, ch, 2) : undefined);
        passthroughAudio = {
          codec: srcAudioTrack.codec || "mp4a.40.2",
          sampleRate: sr,
          numberOfChannels: ch,
          timescale: audioTs,
          description: cleanDesc,
          samples: slicedAud,
        };
        audioMode = "passthrough";
      }
    }

    if (!passthroughAudio && audioCfg) {
      let voiceBuf = null;
      let voiceStartSec = 0;

      // Primary: decode ONLY the clip window directly from original demuxed MP4 audio samples (low RAM, 100% original quality)
      if (srcAudioTrack && srcAudioSamples.length) {
        const decodedClip = await decodeOriginalAudioSamplesToBuffer({
          audioTrack: srcAudioTrack,
          audioSamples: srcAudioSamples,
          audioDescription: srcAudioDescription,
          fileOrBlob: inputFile,
          clipStart,
          clipEnd,
          signal: abortSignal,
        }).catch(() => null);
        if (decodedClip && decodedClip.buffer) {
          voiceBuf = decodedClip.buffer;
          voiceStartSec = decodedClip.bufferStartSec;
        }
      }

      // Secondary (local desktop mode / non-WebCodecs audio codec): lossless server FLAC / original source buffer
      if (!voiceBuf) {
        const probeCtx = new window.OfflineAudioContext(2, 1, audioCfg.sampleRate);
        if (options.audioUrl) {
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
      }

      checkAborted(abortSignal);
      emit(20, "audio");
      mixedAudio = await mixAudioOffline({
        voiceBuffer: voiceBuf,
        voiceBufferStartSec: voiceStartSec,
        musicBuffer: musicBuf,
        clipStart,
        clipEnd,
        segments: options.segments || [],
        backgroundMusic: options.backgroundMusic,
        sampleRate: audioCfg.sampleRate,
      });
      if (mixedAudio) audioMode = "reencoded_hq";
      voiceBuf = null;
      musicBuf = null;
    }
    srcAudioSamples = [];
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
    if (passthroughAudio) {
      muxerConfig.audio = {
        codec: "aac",
        numberOfChannels: passthroughAudio.numberOfChannels,
        sampleRate: passthroughAudio.sampleRate,
      };
    } else if (mixedAudio && audioCfg) {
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
    if (!passthroughAudio && mixedAudio && audioCfg) {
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

    // Prepare optional persistent logo watermark once before the frame loop
    const activeLogoOverlay = options.logoOverlay && options.logoOverlay.enabled ? options.logoOverlay : null;
    let activeLogoImage = activeLogoOverlay ? (options.logoImage || null) : null;
    let ownedLogoBitmap = null;
    if (activeLogoOverlay && !activeLogoImage && (options.logoDataUrl || activeLogoOverlay.dataUrl)) {
      const logoSrc = String(options.logoDataUrl || activeLogoOverlay.dataUrl);
      try {
        if (typeof window.fetch === "function" && typeof window.createImageBitmap === "function") {
          const resp = await window.fetch(logoSrc);
          const blob = await resp.blob();
          ownedLogoBitmap = await window.createImageBitmap(blob);
          activeLogoImage = ownedLogoBitmap;
        } else if (typeof window.Image === "function") {
          activeLogoImage = await new Promise((resolve) => {
            const img = new window.Image();
            img.onload = () => resolve(img);
            img.onerror = () => resolve(null);
            img.src = logoSrc;
          });
        }
      } catch {
        activeLogoImage = null;
      }
    }

    let encodedFrames = 0;
    let capturedThumbDataUrl = null;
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

        // 2) Draw subtitles + Word Box Pill + Title Hook + Logo Watermark on top
        window.ClipFlowCompositor.renderOverlayFrame(ctx, srcSec, {
          width: outW,
          height: outH,
          clear: false,
          cues,
          style: options.styleOptions || {},
          titleOverlay: options.titleOverlay || null,
          logoOverlay: activeLogoOverlay,
          logoImage: activeLogoImage,
          trimStart: clipStart,
          trimEnd: clipEnd,
          videoDuration: totalDur,
        });

        // Capture a lightweight JPEG thumbnail once on an early visible frame for Render History cards
        if (!capturedThumbDataUrl && (encodedFrames === 12 || (encodedFrames === 0 && targetFrameCount < 15))) {
          try {
            if (typeof document !== "undefined" && typeof document.createElement === "function") {
              const tw = outW >= outH ? 320 : 180;
              const th = Math.max(64, Math.round((tw * outH) / outW));
              const tc = document.createElement("canvas");
              tc.width = tw;
              tc.height = th;
              const tctx = tc.getContext("2d");
              if (tctx) {
                tctx.drawImage(canvas, 0, 0, outW, outH, 0, 0, tw, th);
                capturedThumbDataUrl = tc.toDataURL("image/jpeg", 0.74);
              }
            }
          } catch { /* ignore thumbnail capture error */ }
        }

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
      // Mux original AAC audio directly (zero recompression) OR encode full-quality mixed audio
      if (passthroughAudio) {
        emit(22, "audio");
        const audTs = passthroughAudio.timescale;
        const firstCts = Number(passthroughAudio.samples[0]?.cts) || 0;
        const firstMeta = {
          decoderConfig: {
            codec: passthroughAudio.codec,
            sampleRate: passthroughAudio.sampleRate,
            numberOfChannels: passthroughAudio.numberOfChannels,
            ...(passthroughAudio.description ? { description: passthroughAudio.description } : {}),
          },
        };
        let lastAudUs = -1;
        const helper = Mp4Audio();
        const BATCH = 256;
        let firstMuxed = false;
        for (let start = 0; start < passthroughAudio.samples.length; start += BATCH) {
          checkAborted(abortSignal);
          const count = Math.min(BATCH, passthroughAudio.samples.length - start);
          const resolvedBytes = helper && typeof helper.resolveSampleBytesRange === "function"
            ? await helper.resolveSampleBytesRange(inputFile, passthroughAudio.samples, start, count, { signal: abortSignal })
            : passthroughAudio.samples.slice(start, start + count).map((s) => validSampleBytes(s?.data));
          for (let j = 0; j < count; j += 1) {
            checkAborted(abortSignal);
            const idx = start + j;
            const s = passthroughAudio.samples[idx];
            const chunkData = resolvedBytes[j];
            resolvedBytes[j] = null;
            if (!(chunkData instanceof Uint8Array) || chunkData.byteLength <= 0) {
              const info = helper ? helper.describeInvalidSample(s, idx) : `passthrough sample[${idx}] invalid`;
              throw new BrowserRenderError(`Dati audio sorgente non validi (${info}).`, { unsupported: true });
            }
            let tsUs = Math.max(0, Math.round((((Number(s.cts) || 0) - firstCts) / audTs) * 1e6));
            if (tsUs <= lastAudUs) tsUs = lastAudUs + 1;
            lastAudUs = tsUs;
            const durUs = Math.max(1, Math.round(((Number(s.duration) || 1024) / audTs) * 1e6));
            const chunk = new window.EncodedAudioChunk({
              type: s.is_sync === false ? "delta" : "key",
              timestamp: tsUs,
              duration: durUs,
              data: chunkData,
            });
            muxer.addAudioChunk(chunk, !firstMuxed ? firstMeta : undefined);
            firstMuxed = true;
            passthroughAudio.samples[idx] = null;
          }
        }
        passthroughAudio = null;
      } else if (mixedAudio && audioEncoder) {
        emit(22, "audio");
        await encodeMixedAudio(mixedAudio, audioEncoder, abortSignal);
        mixedAudio = null;
      }

      // Feed video samples with strict RAM backpressure across decode, async draw, and encode queues
      emit(25, "rendering", { frameIndex: 0, totalFrames: targetFrameCount });
      const vHelper = Mp4Audio();
      const V_BATCH = 64;
      for (let start = 0; start < activeSamples.length; start += V_BATCH) {
        checkAborted(abortSignal);
        if (fatalError) throw fatalError;
        const count = Math.min(V_BATCH, activeSamples.length - start);
        const resolvedVidBytes = vHelper && typeof vHelper.resolveSampleBytesRange === "function"
          ? await vHelper.resolveSampleBytesRange(inputFile, activeSamples, start, count, { signal: abortSignal })
          : activeSamples.slice(start, start + count).map((s) => validSampleBytes(s?.data));
        for (let j = 0; j < count; j += 1) {
          checkAborted(abortSignal);
          if (fatalError) throw fatalError;
          while (videoDecoder.decodeQueueSize > 6 || videoEncoder.encodeQueueSize > 6 || pendingFrames > 4) {
            checkAborted(abortSignal);
            if (fatalError) throw fatalError;
            await sleep(10);
          }
          const idx = start + j;
          const s = activeSamples[idx];
          const vData = resolvedVidBytes[j];
          resolvedVidBytes[j] = null;
          if (!(vData instanceof Uint8Array) || vData.byteLength <= 0) {
            const info = vHelper ? vHelper.describeInvalidSample(s, idx) : `video sample[${idx}] invalid`;
            throw new BrowserRenderError(`Dati video sorgente non validi (${info}).`, { unsupported: true });
          }
          const chunk = new window.EncodedVideoChunk({
            type: s.is_sync ? "key" : "delta",
            timestamp: Math.round((s.cts / timescale) * 1e6),
            duration: Math.round((s.duration / timescale) * 1e6),
            data: vData,
          });
          videoDecoder.decode(chunk);
          if (s) s.data = null;
        }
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
        audioMode,
        thumbnailDataUrl: capturedThumbDataUrl,
      };
    } finally {
      try { await frameChain; } catch { /* ignore */ }
      try { if (ownedLogoBitmap && typeof ownedLogoBitmap.close === "function") ownedLogoBitmap.close(); } catch { /* ignore */ }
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
    isAacCodec,
    canPassthroughAudioTrack,
    sliceAudioSamplesForClip,
    demuxMp4FileInChunks,
    createMuxerTarget,
    buildDuckingSchedule,
    softLimitSample,
    mixVoiceAndMusicPcm,
    renderVideoInBrowser,
  };
})();
