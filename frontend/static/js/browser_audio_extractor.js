/* ClipFlow — Client-Side Low-RAM Audio Extractor & Chunker (3-Level Universal Pipeline)
   Extracts voice audio directly in the browser without uploading full videos to Vercel:
     - Level 1: Fast MP4 box scanner (moov-at-end) + 4 MB file.slice() MP4Box audio demux +
       robust esds/AudioSpecificConfig WebCodecs AudioDecoder probing (Premiere Pro MP4/MOV,
       >2 ch downmix, tmcd track skipping) -> mono resampler -> AAC/WAV chunks <= 3.5 MB
       with 1.5 s overlap (strictly whisperOnly: true, playbackBlob: null).
     - Level 2 (0 KB extra): Streaming audio-only 7-byte ADTS framing -> decodeAudioData()
       in 90 s blocks for AAC (mp4a.*) on multi-GB files with zero 120 MB memory cap.
     - Level 3 (lazy): On-demand single-thread ffmpeg.wasm (WORKERFS) for non-MP4 containers
       (.mkv, .avi, .webm, .mxf, .wmv, .mts, .ts, ...) and exotic codecs (AC-3, DTS, PCM, ALAC). */
(() => {
  "use strict";

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  const DEFAULT_MAX_CHUNK_BYTES = 3_500_000;
  const DEFAULT_MAX_CHUNK_SECONDS = 9 * 60; // 9 minutes max per chunk
  const DEFAULT_OVERLAP_SECONDS = 1.5;
  const DEFAULT_TARGET_SAMPLE_RATE = 16000;
  const DEFAULT_TARGET_BITRATE = 32000; // 32 kbps mono AAC preferred (~0.24 MB/min)
  const DEMUX_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB streaming slices (matches browser_renderer.js)
  const MUXER_OVERHEAD_MARGIN_BYTES = 64 * 1024; // safety margin for ftyp + moov boxes
  const FALLBACK_MAX_FILE_BYTES = 120 * 1024 * 1024; // legacy exported constant
  const FALLBACK_MAX_DURATION_SECONDS = 12 * 60; // legacy exported constant
  const PCM_FEED_FRAME_SIZE = 4096;

  function Mp4Audio() {
    return typeof window !== "undefined" ? window.ClipFlowMp4Audio || null : null;
  }

  function WasmFallback() {
    return typeof window !== "undefined" ? window.ClipFlowWasmFallback || null : null;
  }

  function activeLang(override) {
    if (override === "ar" || override === "it" || override === "en") return override;
    const l = typeof document !== "undefined" && document.documentElement ? document.documentElement.lang : "ar";
    if (l === "it" || l === "en") return l;
    return "ar";
  }

  function msg(key, arg, diagSummary = "", langOverride = null) {
    const lang = activeLang(langOverride);
    const isIt = lang === "it";
    const isEn = lang === "en";
    const suffix = diagSummary ? ` (${diagSummary})` : "";
    const dict = {
      aborted: isIt ? "Estrazione audio annullata." : isEn ? "Audio extraction cancelled." : "تم إلغاء استخراج الصوت.",
      empty: isIt ? "Il file video è vuoto o non leggibile." : isEn ? "The video file is empty or unreadable." : "ملف الفيديو فارغ أو غير قابل للقراءة.",
      no_audio: isIt ? "Questo video non contiene una traccia audio." : isEn ? "This video does not contain an audio track." : "هذا الفيديو لا يحتوي على مسار صوتي.",
      unsupported_codec: isIt
        ? `Il codec audio (${arg || "sconosciuto"}) non è stato decodificato dal browser né dai fallback disponibili.${suffix}`
        : isEn
          ? `The audio codec (${arg || "unknown"}) could not be decoded by the browser or available fallbacks.${suffix}`
          : `تعذر فك ترميز الصوت (${arg || "غير معروف"}) في المتصفح أو عبر المحرك البديل.${suffix}`,
      demux_failed: isIt
        ? `Impossibile leggere la traccia audio del video (${arg || "demux"}).${suffix}`
        : isEn
          ? `Could not read the audio track from the video (${arg || "demux"}).${suffix}`
          : `تعذر قراءة الصوت من ملف الفيديو (${arg || "demux"}).${suffix}`,
    };
    return dict[key] || String(key);
  }

  class AudioExtractError extends Error {
    constructor(message, { code = "extract_error", codec = null, aborted = false, unsupported = false, diagnostics = null } = {}) {
      super(message);
      this.name = "AudioExtractError";
      this.code = code;
      this.codec = codec;
      this.aborted = Boolean(aborted);
      this.unsupported = Boolean(unsupported);
      this.diagnostics = diagnostics || null;
    }
  }

  function checkAborted(signal) {
    if (signal && signal.aborted) {
      throw new AudioExtractError(msg("aborted"), { code: "aborted", aborted: true });
    }
  }

  /* ---------- 1. Streaming Audio-Track Demuxer (moov-at-end scanner + 4 MB file.slice + MP4Box) ---------- */
  function findDecoderSpecificInfoFallback(node) {
    if (!node || typeof node !== "object") return null;
    if (node.tag === 5 && node.data && node.data.byteLength > 0) {
      return ArrayBuffer.isView(node.data)
        ? new Uint8Array(node.data.buffer, node.data.byteOffset, node.data.byteLength).slice()
        : new Uint8Array(node.data).slice();
    }
    if (Array.isArray(node.descs)) {
      for (const child of node.descs) {
        const found = findDecoderSpecificInfoFallback(child);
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
    if (!mp4boxFile || typeof mp4boxFile.getTrackById !== "function") return undefined;
    const trak = mp4boxFile.getTrackById(trackId);
    const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
    for (const entry of entries) {
      if (entry.esds && entry.esds.esd) {
        const dsi = findDecoderSpecificInfoFallback(entry.esds.esd);
        if (dsi && dsi.byteLength > 0) return dsi;
      }
    }
    return undefined;
  }

  async function demuxAudioTrackInChunks(fileOrBlob, {
    chunkSize = DEMUX_CHUNK_BYTES,
    signal = null,
    onProgress = null,
    preferredTrackId = null,
  } = {}) {
    if (!fileOrBlob || typeof fileOrBlob.slice !== "function" || !Number.isFinite(Number(fileOrBlob.size))) {
      throw new AudioExtractError(msg("empty"), { code: "invalid_input" });
    }
    const totalSize = Number(fileOrBlob.size);
    if (totalSize <= 0) {
      throw new AudioExtractError(msg("empty"), { code: "empty_file" });
    }
    if (!window.MP4Box || typeof window.MP4Box.createFile !== "function") {
      throw new AudioExtractError(msg("demux_failed", "MP4Box"), { code: "missing_mp4box", unsupported: true });
    }

    const helper = Mp4Audio();
    const safeChunk = Math.max(256 * 1024, Math.min(4 * 1024 * 1024, Number(chunkSize) || DEMUX_CHUNK_BYTES));
    const mp4box = window.MP4Box.createFile();
    let audioTrack = null;
    let availableAudioTracks = [];
    let skippedTracks = [];
    const samples = [];
    let demuxErr = null;
    let complete = false;

    mp4box.onError = (e) => {
      demuxErr = demuxErr || new AudioExtractError(msg("demux_failed", e), { code: "demux_error", unsupported: true });
    };

    mp4box.onReady = (info) => {
      if (helper && typeof helper.selectBestAudioTrack === "function") {
        const pick = helper.selectBestAudioTrack(info, { preferredTrackId });
        audioTrack = pick.selectedTrack;
        availableAudioTracks = pick.validTracks || [];
        skippedTracks = pick.skippedTracks || [];
      } else {
        availableAudioTracks = Array.isArray(info.audioTracks) ? info.audioTracks : [];
        audioTrack = availableAudioTracks[0] || null;
      }
      if (!audioTrack) {
        demuxErr = new AudioExtractError(msg("no_audio"), { code: "no_audio" });
        return;
      }
      mp4box.setExtractionOptions(audioTrack.id, null, {
        nbSamples: Math.max(1000, audioTrack.nb_samples || 10000),
      });
      mp4box.start();
    };

    mp4box.onSamples = (id, _user, batch) => {
      if (audioTrack && id !== audioTrack.id) return;
      for (const s of batch) {
        // CRITICAL: Detach sample into an owned copy BEFORE releaseUsedSamples mutates s.data = null!
        const detached = helper && typeof helper.detachMp4Sample === "function"
          ? helper.detachMp4Sample(s)
          : {
              number: s.number,
              cts: s.cts,
              duration: s.duration,
              is_sync: s.is_sync,
              offset: s.offset,
              size: s.size,
              data: s.data && ArrayBuffer.isView(s.data) && s.data.byteLength > 0
                ? new Uint8Array(s.data.buffer, s.data.byteOffset, s.data.byteLength).slice()
                : (s.data instanceof ArrayBuffer && s.data.byteLength > 0 ? new Uint8Array(s.data).slice() : null),
            };
        if (detached) samples.push(detached);
      }
      if (typeof mp4box.releaseUsedSamples === "function" && batch.length > 0) {
        const last = batch[batch.length - 1];
        if (last && typeof last.number === "number") {
          try { mp4box.releaseUsedSamples(id, last.number + 1); } catch { /* ignore */ }
        }
      }
      if (audioTrack && audioTrack.nb_samples > 0 && samples.length >= audioTrack.nb_samples) {
        complete = true;
      }
    };

    // Fast top-level box scan (reads only ~64 bytes) to locate moov-at-end on Premiere exports
    let chunksRead = 0;
    const scan = helper && typeof helper.scanMp4TopLevelBoxes === "function"
      ? await helper.scanMp4TopLevelBoxes(fileOrBlob, { signal })
      : { moovAtEnd: false };

    if (scan.moovAtEnd && helper && typeof helper.feedMp4MoovAtEndInChunks === "function") {
      if (typeof console !== "undefined" && typeof console.debug === "function") {
        console.debug("[ClipFlowAudioExtractor] Non-Fast-Start MP4 detected (moov at end); loading moov first:", {
          moovOffset: scan.moov.offset,
          moovSize: scan.moov.size,
          bytesScanned: scan.bytesScanned,
        });
      }
      const fed = await helper.feedMp4MoovAtEndInChunks({
        fileOrBlob,
        mp4box,
        scan,
        chunkSize: safeChunk,
        signal,
        onProgress,
        shouldStop: () => Boolean(demuxErr || complete),
      });
      chunksRead = fed.chunksRead;
    } else {
      let offset = 0;
      const maxReads = Math.ceil(totalSize / safeChunk) * 3 + 8;

      while (offset < totalSize && !complete && !demuxErr && chunksRead < maxReads) {
        checkAborted(signal);
        const end = Math.min(totalSize, offset + safeChunk);
        let buf = await fileOrBlob.slice(offset, end).arrayBuffer();
        buf.fileStart = offset;
        const nextPos = mp4box.appendBuffer(buf);
        buf = null;
        chunksRead += 1;

        if (onProgress) onProgress(Math.min(1, end / totalSize));
        if (demuxErr || complete) break;

        if (typeof nextPos === "number" && Number.isFinite(nextPos) && nextPos >= 0 && nextPos < totalSize && nextPos !== offset) {
          offset = nextPos;
        } else {
          offset = end;
        }
      }
    }

    checkAborted(signal);
    if (demuxErr) throw demuxErr;
    mp4box.flush();
    if (demuxErr) throw demuxErr;
    if (!audioTrack || samples.length === 0) {
      throw new AudioExtractError(msg("no_audio"), { code: "no_audio" });
    }

    const description = extractAudioCodecDescription(mp4box, audioTrack.id);
    const asc = helper && description ? helper.parseAudioSpecificConfig(description) : null;
    const timescale = audioTrack.timescale || audioTrack.audio?.sample_rate || asc?.sampleRate || 48000;
    const durationSeconds = audioTrack.duration
      ? audioTrack.duration / timescale
      : (samples.reduce((acc, s) => acc + (s.duration || 0), 0) / timescale);

    return {
      track: audioTrack,
      availableAudioTracks: availableAudioTracks.map((t) => ({
        id: t.id,
        codec: t.codec,
        sampleRate: t.audio?.sample_rate || t.timescale || 0,
        channels: t.audio?.channel_count || 0,
        nbSamples: t.nb_samples || 0,
        name: t.name || "",
      })),
      skippedTracks,
      samples,
      timescale,
      durationSeconds: Math.max(0, durationSeconds),
      sampleRate: asc?.sampleRate || audioTrack.audio?.sample_rate || timescale,
      numberOfChannels: (asc && asc.numberOfChannels > 0) ? asc.numberOfChannels : (audioTrack.audio?.channel_count || 1),
      codec: audioTrack.codec || "mp4a.40.2",
      description,
      asc,
      chunksRead,
      moovAtEnd: Boolean(scan.moovAtEnd),
    };
  }

  /* ---------- 2. Lightweight Block Mono Converter & Linear Resampler (Zero Full-Video Buffers) ---------- */
  function audioDataToMonoFloat32(audioData) {
    const helper = Mp4Audio();
    if (helper && typeof helper.downmixAudioDataToMono === "function") {
      return helper.downmixAudioDataToMono(audioData);
    }
    const frames = audioData.numberOfFrames;
    const channels = Math.max(1, audioData.numberOfChannels || 1);
    const fmt = String(audioData.format || "f32-planar");
    const mono = new Float32Array(frames);
    const Ctor = fmt.startsWith("s16") ? Int16Array
      : fmt.startsWith("s32") ? Int32Array
        : fmt.startsWith("u8") ? Uint8Array
          : Float32Array;
    const scale = fmt.startsWith("s16") ? 1 / 32768
      : fmt.startsWith("s32") ? 1 / 2147483648
        : fmt.startsWith("u8") ? 1 / 128
          : 1;
    const bias = fmt.startsWith("u8") ? -128 : 0;

    if (fmt.endsWith("-planar")) {
      const chBuf = new Ctor(frames);
      for (let ch = 0; ch < channels; ch += 1) {
        audioData.copyTo(chBuf, { planeIndex: ch });
        for (let i = 0; i < frames; i += 1) mono[i] += (chBuf[i] + bias) * scale;
      }
      if (channels > 1) {
        const inv = 1 / channels;
        for (let i = 0; i < frames; i += 1) mono[i] *= inv;
      }
      return mono;
    }

    const interleaved = new Ctor(frames * channels);
    audioData.copyTo(interleaved, { planeIndex: 0 });
    const inv = 1 / channels;
    for (let i = 0; i < frames; i += 1) {
      let sum = 0;
      const base = i * channels;
      for (let ch = 0; ch < channels; ch += 1) sum += (interleaved[base + ch] + bias) * scale;
      mono[i] = sum * inv;
    }
    return mono;
  }

  /**
   * Stateful block resampler (mono Float32) keeping continuous phase across AudioData packets.
   * Uses box-averaging downsampling when ratio >= 2 (clean anti-aliasing for speech -> 16 kHz)
   * and linear interpolation otherwise.
   */
  function createMonoResampler(srcRate, dstRate) {
    const inRate = Math.max(8000, Number(srcRate) || 48000);
    const outRate = Math.max(8000, Number(dstRate) || DEFAULT_TARGET_SAMPLE_RATE);
    if (inRate === outRate) {
      return {
        push(input) { return input; },
        reset() {},
      };
    }
    const step = inRate / outRate;
    let phase = 0;
    let prevTail = 0;
    let hasTail = false;

    return {
      push(input) {
        if (!input || input.length === 0) return new Float32Array(0);
        const len = input.length;
        const estOut = Math.max(0, Math.floor((len - phase) / step) + 1);
        const out = new Float32Array(estOut);
        let outIdx = 0;

        if (step >= 2.0) {
          // Box-averaged downsampling prevents speech aliasing into 16 kHz
          while (phase < len) {
            const start = Math.max(0, Math.floor(phase));
            const end = Math.min(len, Math.max(start + 1, Math.floor(phase + step)));
            let sum = 0;
            for (let i = start; i < end; i += 1) sum += input[i];
            out[outIdx] = sum / (end - start);
            outIdx += 1;
            phase += step;
          }
        } else {
          while (phase < len) {
            const i0 = Math.floor(phase);
            const frac = phase - i0;
            const s0 = i0 < 0 ? (hasTail ? prevTail : input[0]) : input[i0];
            const s1 = i0 + 1 < len ? input[i0 + 1] : input[len - 1];
            out[outIdx] = s0 + (s1 - s0) * frac;
            outIdx += 1;
            phase += step;
          }
        }

        phase -= len;
        prevTail = input[len - 1];
        hasTail = true;
        return outIdx === out.length ? out : out.subarray(0, outIdx);
      },
      reset() {
        phase = 0;
        prevTail = 0;
        hasTail = false;
      },
    };
  }

  /* ---------- 3. Chunk Planner & AAC / WAV Streaming Chunk Builders ---------- */
  /**
   * Probes WebCodecs AudioEncoder across bitrates & sample rates so Windows Media Foundation
   * (which rejects 16 kHz / 32 kbps AAC and requires 44.1/48 kHz + 96/128 kbps) succeeds cleanly
   * instead of failing with a false "codec not decodable" error!
   */
  async function pickMonoAacEncoderConfig(preferredSampleRate = DEFAULT_TARGET_SAMPLE_RATE, bitrate = DEFAULT_TARGET_BITRATE) {
    if (typeof window.AudioEncoder !== "function") return null;
    const sampleRates = [...new Set([preferredSampleRate, 16000, 24000, 32000, 44100, 48000])];
    const bitrates = [...new Set([bitrate, 32000, 48000, 64000, 96000, 128000])];
    // Try mono lowest bitrate first (smallest Whisper chunks -> fewest requests), then stereo fallback
    for (const numberOfChannels of [1, 2]) {
      for (const bps of bitrates) {
        for (const sampleRate of sampleRates) {
          const cfg = {
            codec: "mp4a.40.2",
            sampleRate,
            numberOfChannels,
            bitrate: bps,
          };
          try {
            const res = await window.AudioEncoder.isConfigSupported(cfg);
            if (res && res.supported) return res.config || cfg;
          } catch { /* try next combo */ }
        }
      }
    }
    return null;
  }

  /**
   * Computes deterministic chunk time boundaries [startOffset, endOffset] given total duration,
   * bitrate, maxChunkBytes, maxChunkSeconds, and overlapSeconds (default 1.5s).
   * Exported for deterministic verification and fallback slicing.
   */
  function planChunkBoundaries(totalDurationSeconds, {
    maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
    maxChunkSeconds = DEFAULT_MAX_CHUNK_SECONDS,
    overlapSeconds = DEFAULT_OVERLAP_SECONDS,
    targetBitrate = DEFAULT_TARGET_BITRATE,
    overheadBytes = MUXER_OVERHEAD_MARGIN_BYTES,
  } = {}) {
    const total = Math.max(0, Number(totalDurationSeconds) || 0);
    if (total <= 0) return [];
    const safeBytes = Math.max(128 * 1024, Number(maxChunkBytes) || DEFAULT_MAX_CHUNK_BYTES);
    const usableBytes = Math.max(64 * 1024, safeBytes - Math.max(0, Number(overheadBytes) || 0));
    const bps = Math.max(8000, Number(targetBitrate) || DEFAULT_TARGET_BITRATE);
    const bytesPerSecond = bps / 8;
    const maxSecBySize = Math.max(5, Math.floor((usableBytes / bytesPerSecond) * 0.92));
    const maxSec = Math.max(5, Math.min(Number(maxChunkSeconds) || DEFAULT_MAX_CHUNK_SECONDS, maxSecBySize));
    const overlap = Math.max(0, Math.min(maxSec / 3, Number(overlapSeconds) || 0));

    const plans = [];
    let start = 0;
    let index = 0;
    while (start < total - 0.01) {
      const end = Math.min(total, start + maxSec);
      plans.push({
        index,
        startOffset: Number(start.toFixed(3)),
        endOffset: Number(end.toFixed(3)),
        duration: Number((end - start).toFixed(3)),
      });
      if (end >= total - 0.01) break;
      start = Math.max(start + 1, end - overlap);
      index += 1;
    }
    return plans;
  }

  function createM4aMuxer(sampleRate, numberOfChannels = 1) {
    const target = new window.Mp4Muxer.ArrayBufferTarget();
    const muxer = new window.Mp4Muxer.Muxer({
      target,
      fastStart: "in-memory",
      firstTimestampBehavior: "offset",
      audio: {
        codec: "aac",
        numberOfChannels: Math.max(1, Number(numberOfChannels) || 1),
        sampleRate,
      },
    });
    return { target, muxer, packetCount: 0, encodedBytes: 0 };
  }

  function padChunkIndex(i) {
    return String(i).padStart(3, "0");
  }

  /**
   * Stateful incremental M4A chunker: accepts decoded mono Float32 PCM blocks at `sampleRate`,
   * encodes with WebCodecs AudioEncoder (AAC mono or stereo fallback), rotates chunks strictly
   * before exceeding `maxChunkBytes` (3.5 MB) OR `maxChunkSeconds` (9 min), and seeds each next
   * chunk with the trailing `overlapSeconds` (1.5 s) of mono PCM (~96 KB in RAM!).
   */
  function createStreamingAudioChunker({
    encoderConfig,
    maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
    maxChunkSeconds = DEFAULT_MAX_CHUNK_SECONDS,
    overlapSeconds = DEFAULT_OVERLAP_SECONDS,
    signal = null,
  }) {
    const sampleRate = encoderConfig.sampleRate;
    const numChannels = Math.max(1, Number(encoderConfig.numberOfChannels) || 1);
    const safeMaxBytes = Math.max(128 * 1024, Number(maxChunkBytes) || DEFAULT_MAX_CHUNK_BYTES);
    const byteRotateThreshold = Math.max(64 * 1024, safeMaxBytes - MUXER_OVERHEAD_MARGIN_BYTES);
    const safeMaxSec = Math.max(5, Number(maxChunkSeconds) || DEFAULT_MAX_CHUNK_SECONDS);
    const safeOverlapSec = Math.max(0, Math.min(safeMaxSec / 3, Number(overlapSeconds) || 0));
    const overlapSampleCap = Math.round(safeOverlapSec * sampleRate);

    // Circular ring buffer holding only the last `overlapSeconds` of mono PCM (~96 KB at 16 kHz)
    const ring = new Float32Array(Math.max(1, overlapSampleCap));
    let ringWritePos = 0;
    let ringFilled = 0;

    function pushRing(pcm) {
      if (overlapSampleCap <= 0 || !pcm.length) return;
      if (pcm.length >= overlapSampleCap) {
        ring.set(pcm.subarray(pcm.length - overlapSampleCap), 0);
        ringWritePos = 0;
        ringFilled = overlapSampleCap;
        return;
      }
      const firstPart = Math.min(pcm.length, overlapSampleCap - ringWritePos);
      ring.set(pcm.subarray(0, firstPart), ringWritePos);
      const rem = pcm.length - firstPart;
      if (rem > 0) ring.set(pcm.subarray(firstPart), 0);
      ringWritePos = (ringWritePos + pcm.length) % overlapSampleCap;
      ringFilled = Math.min(overlapSampleCap, ringFilled + pcm.length);
    }

    function snapshotRing() {
      if (ringFilled <= 0) return new Float32Array(0);
      const out = new Float32Array(ringFilled);
      if (ringFilled < overlapSampleCap) {
        out.set(ring.subarray(0, ringFilled), 0);
      } else {
        const tailLen = overlapSampleCap - ringWritePos;
        out.set(ring.subarray(ringWritePos), 0);
        if (ringWritePos > 0) out.set(ring.subarray(0, ringWritePos), tailLen);
      }
      return out;
    }

    const completedChunks = [];
    let totalInputSamples = 0;

    let chunkMux = createM4aMuxer(sampleRate, numChannels);
    let chunkStartOffsetSec = 0;
    let chunkEncodedSamples = 0;
    let fatalError = null;
    let activeEncoder = null;

    function openEncoder() {
      const enc = new window.AudioEncoder({
        output: (encodedChunk, meta) => {
          try {
            // Whisper-only compressed chunks — NEVER reused for preview playback or MP4 export
            chunkMux.muxer.addAudioChunk(encodedChunk, meta);
            chunkMux.packetCount += 1;
            chunkMux.encodedBytes += encodedChunk.byteLength || 0;
          } catch (err) {
            fatalError = fatalError || err;
          }
        },
        error: (err) => {
          fatalError = fatalError || new AudioExtractError(
            `AudioEncoder error: ${err?.message || err}`,
            { code: "encoder_error", unsupported: true },
          );
        },
      });
      enc.configure(encoderConfig);
      return enc;
    }

    activeEncoder = openEncoder();

    async function encodeRawPcm(pcm) {
      if (!pcm || pcm.length === 0) return;
      for (let off = 0; off < pcm.length; off += PCM_FEED_FRAME_SIZE) {
        checkAborted(signal);
        if (fatalError) throw fatalError;
        while (activeEncoder.encodeQueueSize > 12) {
          checkAborted(signal);
          if (fatalError) throw fatalError;
          await sleep(4);
        }
        const sliceLen = Math.min(PCM_FEED_FRAME_SIZE, pcm.length - off);
        const sub = pcm.subarray(off, off + sliceLen);
        let dataBuf = sub;
        if (numChannels > 1) {
          dataBuf = new Float32Array(sliceLen * numChannels);
          for (let c = 0; c < numChannels; c += 1) dataBuf.set(sub, c * sliceLen);
        }
        const audioData = new window.AudioData({
          format: "f32-planar",
          sampleRate,
          numberOfFrames: sliceLen,
          numberOfChannels: numChannels,
          timestamp: Math.round((chunkEncodedSamples / sampleRate) * 1e6),
          data: dataBuf,
        });
        try {
          activeEncoder.encode(audioData);
        } finally {
          audioData.close();
        }
        chunkEncodedSamples += sliceLen;
      }
    }

    async function rotateChunk() {
      await activeEncoder.flush();
      if (fatalError) throw fatalError;
      if (chunkMux.packetCount > 0) {
        chunkMux.muxer.finalize();
        const blob = new Blob([chunkMux.target.buffer], { type: "audio/mp4" });
        const endOffsetSec = Number((totalInputSamples / sampleRate).toFixed(3));
        const idx = completedChunks.length;
        completedChunks.push({
          index: idx,
          startOffset: Number(chunkStartOffsetSec.toFixed(3)),
          endOffset: endOffsetSec,
          duration: Number(Math.max(0, endOffsetSec - chunkStartOffsetSec).toFixed(3)),
          blob,
          sizeBytes: blob.size,
          mimeType: "audio/mp4",
          filename: `chunk-${padChunkIndex(idx)}.m4a`,
        });
      }

      // Close old encoder cleanly before starting next chunk
      try { if (activeEncoder && activeEncoder.state !== "closed") activeEncoder.close(); } catch { /* ignore */ }

      const overlapPcm = snapshotRing();
      const overlapActualSec = overlapPcm.length / sampleRate;
      const currentEndSec = totalInputSamples / sampleRate;
      chunkStartOffsetSec = Math.max(0, currentEndSec - overlapActualSec);
      chunkEncodedSamples = 0;
      chunkMux = createM4aMuxer(sampleRate, numChannels);
      activeEncoder = openEncoder();

      if (overlapPcm.length > 0) {
        await encodeRawPcm(overlapPcm);
      }
    }

    return {
      async pushPcm(pcm) {
        if (!pcm || pcm.length === 0) return;
        let cursor = 0;
        while (cursor < pcm.length) {
          checkAborted(signal);
          if (fatalError) throw fatalError;

          const currentChunkDurSec = chunkEncodedSamples / sampleRate;
          const remainingSec = Math.max(0, safeMaxSec - currentChunkDurSec);
          const nearByteLimit = chunkMux.encodedBytes >= byteRotateThreshold;
          if (nearByteLimit || remainingSec <= 0.05) {
            await rotateChunk();
            continue;
          }

          const maxSamplesNow = Math.max(1, Math.min(PCM_FEED_FRAME_SIZE, Math.floor(remainingSec * sampleRate)));
          const take = Math.min(pcm.length - cursor, maxSamplesNow);
          const block = pcm.subarray(cursor, cursor + take);
          await encodeRawPcm(block);
          pushRing(block);
          totalInputSamples += take;
          cursor += take;

          // Check again immediately after encoding so chunk never exceeds 3.5 MB
          if (chunkMux.encodedBytes >= byteRotateThreshold && cursor < pcm.length) {
            await rotateChunk();
          }
        }
      },

      async finalize() {
        checkAborted(signal);
        if (fatalError) throw fatalError;
        if (activeEncoder && activeEncoder.state !== "closed") {
          await activeEncoder.flush();
        }
        if (fatalError) throw fatalError;

        if (chunkMux.packetCount > 0) {
          chunkMux.muxer.finalize();
          const blob = new Blob([chunkMux.target.buffer], { type: "audio/mp4" });
          const endOffsetSec = Number((totalInputSamples / sampleRate).toFixed(3));
          const idx = completedChunks.length;
          completedChunks.push({
            index: idx,
            startOffset: Number(chunkStartOffsetSec.toFixed(3)),
            endOffset: endOffsetSec,
            duration: Number(Math.max(0, endOffsetSec - chunkStartOffsetSec).toFixed(3)),
            blob,
            sizeBytes: blob.size,
            mimeType: "audio/mp4",
            filename: `chunk-${padChunkIndex(idx)}.m4a`,
          });
        }

        // Compressed 32 kbps mono audio is STRICTLY for Whisper transcription only — never saved for playback/export!
        return {
          chunks: completedChunks,
          playbackBlob: null,
          whisperOnly: true,
          outputFormat: "aac",
          durationSeconds: Number((totalInputSamples / sampleRate).toFixed(3)),
          sampleRate,
        };
      },

      close() {
        try { if (activeEncoder && activeEncoder.state !== "closed") activeEncoder.close(); } catch { /* ignore */ }
        activeEncoder = null;
      },
    };
  }

  /* ---------- 4. Minimal Mono 16-bit WAV Encoder (Last-Resort Offline Fallback When AudioEncoder Unavailable) ---------- */
  function encodeMonoWavBlob(float32Samples, sampleRate) {
    const numSamples = float32Samples.length;
    const dataBytes = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i += 1) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true); // PCM
    view.setUint16(20, 1, true); // linear PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, dataBytes, true);

    let offset = 44;
    for (let i = 0; i < numSamples; i += 1) {
      const clamped = Math.max(-1, Math.min(1, float32Samples[i]));
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      offset += 2;
    }
    return new Blob([buffer], { type: "audio/wav" });
  }

  /**
   * Streaming mono 16 kHz 16-bit PCM WAV chunker (used automatically if WebCodecs AudioEncoder
   * is completely unavailable on the browser): strictly <= maxChunkBytes (3.5 MB = ~100s/chunk)
   * with 1.5 s overlap ring buffer and zero full-video RAM retention.
   */
  function createStreamingWavChunker({
    sampleRate = DEFAULT_TARGET_SAMPLE_RATE,
    maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
    maxChunkSeconds = DEFAULT_MAX_CHUNK_SECONDS,
    overlapSeconds = DEFAULT_OVERLAP_SECONDS,
    signal = null,
  }) {
    const sr = Math.max(8000, Number(sampleRate) || DEFAULT_TARGET_SAMPLE_RATE);
    const maxSamplesByBytes = Math.max(sr * 5, Math.floor((Math.max(128 * 1024, maxChunkBytes) - 4096) / 2));
    const maxSamplesPerChunk = Math.min(maxSamplesByBytes, Math.round(Math.max(10, maxChunkSeconds) * sr));
    const overlapSampleCap = Math.round(Math.max(0, Math.min(maxSamplesPerChunk / 3 / sr, overlapSeconds)) * sr);

    const completedChunks = [];
    let totalInputSamples = 0;
    let chunkStartOffsetSec = 0;
    let buf = new Float32Array(maxSamplesPerChunk);
    let filled = 0;

    function flushChunk(seedOverlap) {
      if (filled <= 0) return;
      const pcm = buf.subarray(0, filled);
      const blob = encodeMonoWavBlob(pcm, sr);
      const endOffsetSec = Number((totalInputSamples / sr).toFixed(3));
      const idx = completedChunks.length;
      completedChunks.push({
        index: idx,
        startOffset: Number(chunkStartOffsetSec.toFixed(3)),
        endOffset: endOffsetSec,
        duration: Number(Math.max(0, endOffsetSec - chunkStartOffsetSec).toFixed(3)),
        blob,
        sizeBytes: blob.size,
        mimeType: "audio/wav",
        filename: `chunk-${padChunkIndex(idx)}.wav`,
      });
      if (seedOverlap && overlapSampleCap > 0) {
        const take = Math.min(filled, overlapSampleCap);
        const tail = buf.slice(filled - take, filled);
        buf = new Float32Array(maxSamplesPerChunk);
        buf.set(tail, 0);
        filled = take;
        chunkStartOffsetSec = Math.max(0, (totalInputSamples / sr) - (take / sr));
      } else {
        filled = 0;
      }
    }

    return {
      async pushPcm(pcm) {
        if (!pcm || pcm.length === 0) return;
        let cursor = 0;
        while (cursor < pcm.length) {
          checkAborted(signal);
          const space = maxSamplesPerChunk - filled;
          if (space <= 0) {
            flushChunk(true);
            continue;
          }
          const take = Math.min(space, pcm.length - cursor);
          buf.set(pcm.subarray(cursor, cursor + take), filled);
          filled += take;
          totalInputSamples += take;
          cursor += take;
        }
      },
      async finalize() {
        checkAborted(signal);
        flushChunk(false);
        return {
          chunks: completedChunks,
          playbackBlob: null,
          whisperOnly: true,
          outputFormat: "wav",
          durationSeconds: Number((totalInputSamples / sr).toFixed(3)),
          sampleRate: sr,
        };
      },
      close() {
        buf = new Float32Array(0);
        filled = 0;
      },
    };
  }

  async function openBestWhisperChunker({
    outputFormat = "aac",
    targetSampleRate,
    targetBitrate,
    maxChunkBytes,
    maxChunkSeconds,
    overlapSeconds,
    signal,
  }) {
    // Cohere Transcribe 2.0 path: ALWAYS produce uncompressed 16 kHz Mono 16-bit PCM WAV (<= 3.5 MB, ~1.80 min/chunk)
    // without touching lossy AudioEncoder compression.
    if (String(outputFormat || "").toLowerCase() === "wav") {
      const wavSr = Math.max(8000, Number(targetSampleRate) || DEFAULT_TARGET_SAMPLE_RATE);
      return {
        sampleRate: wavSr,
        outputFormat: "wav",
        chunker: createStreamingWavChunker({
          sampleRate: wavSr,
          maxChunkBytes,
          maxChunkSeconds,
          overlapSeconds,
          signal,
        }),
      };
    }
    const canMuxAac = Boolean(
      typeof window.AudioEncoder === "function"
      && typeof window.AudioData === "function"
      && window.Mp4Muxer
      && window.Mp4Muxer.Muxer
      && window.Mp4Muxer.ArrayBufferTarget,
    );
    const encCfg = canMuxAac ? await pickMonoAacEncoderConfig(targetSampleRate, targetBitrate) : null;
    if (encCfg) {
      return {
        sampleRate: encCfg.sampleRate,
        outputFormat: "aac",
        chunker: createStreamingAudioChunker({
          encoderConfig: encCfg,
          maxChunkBytes,
          maxChunkSeconds,
          overlapSeconds,
          signal,
        }),
      };
    }
    return {
      sampleRate: DEFAULT_TARGET_SAMPLE_RATE,
      outputFormat: "wav",
      chunker: createStreamingWavChunker({
        sampleRate: DEFAULT_TARGET_SAMPLE_RATE,
        maxChunkBytes,
        maxChunkSeconds,
        overlapSeconds,
        signal,
      }),
    };
  }

  function downmixAudioBufferBlockToMono(audioBuffer, startFrame, count, outMono) {
    const chCount = Math.max(1, audioBuffer.numberOfChannels || 1);
    if (chCount === 1) {
      outMono.set(audioBuffer.getChannelData(0).subarray(startFrame, startFrame + count), 0);
      return;
    }
    const channels = Array.from({ length: chCount }, (_, i) => audioBuffer.getChannelData(i));
    const inv = 1 / chCount;
    for (let i = 0; i < count; i += 1) {
      let sum = 0;
      const idx = startFrame + i;
      for (let c = 0; c < chCount; c += 1) sum += channels[c][idx];
      outMono[i] = sum * inv;
    }
  }

  /* ---------- 5. Main Entry Point: extractAudioChunks (Level 1 -> Level 2 ADTS -> Level 3 WASM) ---------- */
  async function extractAudioChunks(fileOrBlob, options = {}) {
    const {
      maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
      maxChunkSeconds = DEFAULT_MAX_CHUNK_SECONDS,
      overlapSeconds = DEFAULT_OVERLAP_SECONDS,
      targetSampleRate = DEFAULT_TARGET_SAMPLE_RATE,
      targetBitrate = DEFAULT_TARGET_BITRATE,
      outputFormat: rawOutputFormat = null,
      preferUncompressedWav = false,
      onProgress = null,
      abortSignal = null,
      demuxChunkSize = DEMUX_CHUNK_BYTES,
      preferredTrackId = null,
      lang = null,
      allowWasmFallback = true,
      wasmOptions = null,
    } = options || {};
    const outputFormat = (preferUncompressedWav || String(rawOutputFormat || "").toLowerCase() === "wav") ? "wav" : "aac";

    checkAborted(abortSignal);
    if (!fileOrBlob || Number(fileOrBlob.size || 0) <= 0) {
      throw new AudioExtractError(msg("empty", "", "", lang), { code: "empty_file" });
    }

    const helper = Mp4Audio();
    const wasm = WasmFallback();
    const emit = (pct, phase, extra = {}) => {
      if (typeof onProgress === "function") {
        onProgress({ pct: Math.max(0, Math.min(100, Math.round(pct))), phase, ...extra });
      }
    };

    // Pre-check: non-MP4 containers (.mkv, .avi, .webm, .wmv, .flv, .mts, .m2ts, .ts, .mxf, .3gp)
    // route directly to Level 3 lazy ffmpeg.wasm (WORKERFS) without wasting time on MP4Box.
    if (allowWasmFallback && wasm && typeof wasm.classifyVideoFile === "function") {
      const cls = wasm.classifyVideoFile(fileOrBlob);
      if (cls.needsWasmContainer) {
        return wasm.extractWhisperChunksWithWasm(fileOrBlob, {
          maxChunkBytes,
          maxChunkSeconds,
          overlapSeconds,
          outputFormat,
          onProgress,
          abortSignal,
          lang,
          ...(wasmOptions || {}),
        });
      }
    }

    emit(2, "demux");
    let demuxed = null;
    try {
      demuxed = await demuxAudioTrackInChunks(fileOrBlob, {
        chunkSize: demuxChunkSize,
        signal: abortSignal,
        preferredTrackId,
        onProgress: (f) => emit(2 + f * 18, "demux"),
      });
    } catch (err) {
      if (err && (err.aborted || err.code === "no_audio")) throw err;
      // Non-MP4 or MP4Box-unreadable container -> Level 3 lazy ffmpeg.wasm (WORKERFS)
      if (allowWasmFallback && wasm && typeof wasm.extractWhisperChunksWithWasm === "function") {
        try {
          return await wasm.extractWhisperChunksWithWasm(fileOrBlob, {
            maxChunkBytes,
            maxChunkSeconds,
            overlapSeconds,
            outputFormat,
            onProgress,
            abortSignal,
            lang,
            ...(wasmOptions || {}),
          });
        } catch (wasmErr) {
          if (wasmErr && wasmErr.aborted) throw wasmErr;
          throw new AudioExtractError(
            msg("demux_failed", `${err?.message || "container"} | WASM: ${wasmErr?.message || "failed"}`, "", lang),
            { code: "demux_failed", unsupported: true },
          );
        }
      }
      throw err;
    }

    checkAborted(abortSignal);
    const codecLabel = demuxed.codec || "mp4a.40.2";
    const isAac = helper ? helper.isAacCodec(codecLabel) : /^mp4a\.40/i.test(codecLabel);

    // Build Level 1 WebCodecs AudioDecoder config via shared Premiere-hardened prober
    let probe = null;
    if (typeof window.AudioDecoder === "function" && typeof window.EncodedAudioChunk === "function") {
      if (helper && typeof helper.probeAudioDecoderConfig === "function") {
        probe = await helper.probeAudioDecoderConfig({
          track: demuxed.track,
          description: demuxed.description,
        });
      } else {
        const cfg = {
          codec: codecLabel,
          sampleRate: demuxed.sampleRate,
          numberOfChannels: demuxed.numberOfChannels,
          ...(demuxed.description ? { description: demuxed.description } : {}),
        };
        let ok = false;
        try {
          const r = await window.AudioDecoder.isConfigSupported(cfg);
          ok = Boolean(r && r.supported);
        } catch { ok = false; }
        probe = {
          supported: ok,
          config: ok ? cfg : null,
          label: "direct",
          asc: demuxed.asc || null,
          diagnostics: {
            trackId: demuxed.track?.id ?? null,
            rawCodec: codecLabel,
            headerSampleRate: demuxed.sampleRate,
            headerChannels: demuxed.numberOfChannels,
            hasDescription: Boolean(demuxed.description),
            descriptionLength: demuxed.description ? demuxed.description.byteLength : 0,
            descriptionHex: helper ? helper.bytesToHex(demuxed.description) : "n/a",
            decoderError: null,
          },
        };
      }
    }

    const diagnostics = (probe && probe.diagnostics) || {
      trackId: demuxed.track?.id ?? null,
      rawCodec: codecLabel,
      headerSampleRate: demuxed.sampleRate,
      headerChannels: demuxed.numberOfChannels,
      hasDescription: Boolean(demuxed.description),
      descriptionLength: demuxed.description ? demuxed.description.byteLength : 0,
      descriptionHex: helper ? helper.bytesToHex(demuxed.description) : "n/a",
    };

    if (!probe || !probe.supported || !probe.config) {
      diagnostics.l1Error = typeof window.AudioDecoder !== "function"
        ? "WebCodecs AudioDecoder unavailable"
        : `isConfigSupported=false (${codecLabel})`;
    }

    // ---------- LEVEL 1: Native WebCodecs AudioDecoder (Premiere Pro MP4/MOV/M4V) ----------
    if (probe && probe.supported && probe.config) {
      const { sampleRate: outRate, chunker } = await openBestWhisperChunker({
        outputFormat,
        targetSampleRate,
        targetBitrate,
        maxChunkBytes,
        maxChunkSeconds,
        overlapSeconds,
        signal: abortSignal,
      });

      let resampler = null;
      let fatalError = null;
      let decodeChain = Promise.resolve();
      let pendingDecoded = 0;
      let decodedFrames = 0;

      const decoder = new window.AudioDecoder({
        output: (audioData) => {
          if (fatalError || (abortSignal && abortSignal.aborted)) {
            try { audioData.close(); } catch { /* ignore */ }
            return;
          }
          pendingDecoded += 1;
          decodeChain = decodeChain.then(async () => {
            try {
              if (fatalError || (abortSignal && abortSignal.aborted)) return;
              const actualRate = audioData.sampleRate || probe.config.sampleRate || demuxed.sampleRate;
              if (!resampler) resampler = createMonoResampler(actualRate, outRate);
              const mono = audioDataToMonoFloat32(audioData);
              const resampled = resampler.push(mono);
              await chunker.pushPcm(resampled);
              decodedFrames += audioData.numberOfFrames || 0;
            } catch (err) {
              fatalError = fatalError || err;
            } finally {
              pendingDecoded = Math.max(0, pendingDecoded - 1);
              try { audioData.close(); } catch { /* ignore */ }
            }
          });
        },
        error: (err) => {
          const errStr = String(err?.message || err || "AudioDecoder error");
          diagnostics.decoderError = errStr;
          diagnostics.l1Error = errStr;
          fatalError = fatalError || new AudioExtractError(errStr, {
            code: "decoder_error",
            codec: codecLabel,
            unsupported: true,
            diagnostics,
          });
        },
      });

      let level1Succeeded = false;
      try {
        decoder.configure(probe.config);
        const samples = demuxed.samples;
        const timescale = demuxed.timescale;
        const totalSamples = samples.length;
        const BATCH_WINDOW = 256;

        emit(22, "transcoding", { totalSamples, engine: "webcodecs" });
        for (let start = 0; start < totalSamples; start += BATCH_WINDOW) {
          checkAborted(abortSignal);
          if (fatalError) throw fatalError;
          const count = Math.min(BATCH_WINDOW, totalSamples - start);
          const resolvedBytes = helper && typeof helper.resolveSampleBytesRange === "function"
            ? await helper.resolveSampleBytesRange(fileOrBlob, samples, start, count, { signal: abortSignal })
            : samples.slice(start, start + count).map((s) => (
                s && s.data && ArrayBuffer.isView(s.data) && s.data.byteLength > 0
                  ? new Uint8Array(s.data.buffer, s.data.byteOffset, s.data.byteLength).slice()
                  : null
              ));

          for (let j = 0; j < count; j += 1) {
            const i = start + j;
            checkAborted(abortSignal);
            if (fatalError) throw fatalError;
            while (decoder.decodeQueueSize > 16 || pendingDecoded > 16) {
              checkAborted(abortSignal);
              if (fatalError) throw fatalError;
              await sleep(4);
            }
            const s = samples[i];
            const chunkData = resolvedBytes[j];
            resolvedBytes[j] = null;
            if (!(chunkData instanceof Uint8Array) || chunkData.byteLength <= 0) {
              const info = helper && typeof helper.describeInvalidSample === "function"
                ? helper.describeInvalidSample(s, i)
                : `sample[${i}] invalid data (typeof=${typeof s?.data}, offset=${s?.offset}, size=${s?.size}, number=${s?.number})`;
              throw new AudioExtractError(info, {
                code: "invalid_sample_data",
                codec: codecLabel,
                unsupported: true,
                diagnostics,
              });
            }
            const encChunk = new window.EncodedAudioChunk({
              type: s.is_sync === false ? "delta" : "key",
              timestamp: Math.round(((s.cts || 0) / timescale) * 1e6),
              duration: Math.round(((s.duration || 0) / timescale) * 1e6),
              data: chunkData,
            });
            decoder.decode(encChunk);
            // Release compressed bytes once WebCodecs is actively outputting frames, keeping offset/size intact for L2!
            if (decodedFrames > 0 && s) s.data = null;

            if (i === 0 || i % 120 === 0 || i + 1 === totalSamples) {
              emit(22 + ((i + 1) / totalSamples) * 70, "transcoding");
            }
          }
        }

        await decoder.flush();
        await decodeChain;
        checkAborted(abortSignal);
        if (fatalError) throw fatalError;
        if (decodedFrames <= 0) {
          throw new AudioExtractError("AudioDecoder produced 0 frames", {
            code: "zero_frames",
            codec: codecLabel,
            unsupported: true,
          });
        }

        emit(94, "finalizing");
        const result = await chunker.finalize();
        result.engine = "webcodecs";
        result.availableAudioTracks = demuxed.availableAudioTracks;
        level1Succeeded = true;
        emit(100, "done");
        return result;
      } catch (err) {
        if (err && err.aborted) throw err;
        diagnostics.l1Error = String(err?.message || err);
        if (!diagnostics.decoderError) diagnostics.decoderError = diagnostics.l1Error;
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn("[ClipFlowAudioExtractor] Level 1 WebCodecs failed, trying Level 2 ADTS / Level 3 WASM:", diagnostics.l1Error, diagnostics);
        }
      } finally {
        try { await decodeChain; } catch { /* ignore */ }
        try { if (decoder.state !== "closed") decoder.close(); } catch { /* ignore */ }
        chunker.close();
        if (level1Succeeded && demuxed) {
          demuxed.samples = [];
          demuxed = null;
        }
      }
    }

    // ---------- LEVEL 2: Streaming Audio-Only 7-Byte ADTS -> decodeAudioData (0 KB extra, NO 120 MB cap!) ----------
    const hasReadableAdtsSamples = Boolean(
      demuxed
      && Array.isArray(demuxed.samples)
      && demuxed.samples.length > 0
      && demuxed.samples.some((s) => (
        (helper && helper.toValidByteView(s?.data))
        || (helper && helper.canHydrateSampleFromFile(s, fileOrBlob))
      )),
    );
    const hasWebAudioDecode = typeof window.OfflineAudioContext === "function"
      || typeof window.AudioContext === "function"
      || typeof window.webkitOfflineAudioContext === "function";

    if (!isAac) {
      diagnostics.l2Error = `skipped (non-AAC: ${codecLabel})`;
    } else if (!hasReadableAdtsSamples) {
      diagnostics.l2Error = `no readable AAC sample bytes (${helper ? helper.describeInvalidSample(demuxed?.samples?.[0], 0) : "empty"})`;
    } else if (!hasWebAudioDecode) {
      diagnostics.l2Error = "Web Audio decodeAudioData unavailable";
    } else if (helper && typeof helper.decodeAacSamplesViaAdtsStreaming === "function") {
      if (typeof console !== "undefined" && typeof console.info === "function") {
        console.info("[ClipFlowAudioExtractor] Falling back to Level 2 streaming ADTS -> decodeAudioData()");
      }
      const { sampleRate: outRate, chunker } = await openBestWhisperChunker({
        outputFormat,
        targetSampleRate,
        targetBitrate,
        maxChunkBytes,
        maxChunkSeconds,
        overlapSeconds,
        signal: abortSignal,
      });
      let resampler = null;
      let level2Ok = false;
      try {
        emit(22, "adts_fallback", { engine: "adts-webaudio" });
        await helper.decodeAacSamplesViaAdtsStreaming({
          samples: demuxed.samples,
          fileOrBlob,
          timescale: demuxed.timescale,
          sampleRate: demuxed.asc?.sampleRate || demuxed.sampleRate,
          channels: demuxed.asc?.numberOfChannels || demuxed.numberOfChannels,
          profile: demuxed.asc?.audioObjectType === 5 ? 2 : (demuxed.asc?.audioObjectType || 2),
          blockDurationSeconds: 90,
          signal: abortSignal,
          onProgress: (f) => emit(22 + f * 70, "adts_fallback"),
          onBlockDecoded: async (audioBuffer) => {
            if (!resampler) resampler = createMonoResampler(audioBuffer.sampleRate, outRate);
            const stepFrames = Math.max(4096, audioBuffer.sampleRate * 2);
            const monoBlock = new Float32Array(stepFrames);
            for (let pos = 0; pos < audioBuffer.length; pos += stepFrames) {
              checkAborted(abortSignal);
              const count = Math.min(stepFrames, audioBuffer.length - pos);
              downmixAudioBufferBlockToMono(audioBuffer, pos, count, monoBlock);
              const resampled = resampler.push(count === stepFrames ? monoBlock : monoBlock.subarray(0, count));
              await chunker.pushPcm(resampled);
            }
          },
        });
        emit(94, "finalizing");
        const result = await chunker.finalize();
        result.engine = "adts-webaudio";
        result.availableAudioTracks = demuxed.availableAudioTracks;
        level2Ok = true;
        emit(100, "done");
        return result;
      } catch (adtsErr) {
        if (adtsErr && adtsErr.aborted) throw adtsErr;
        diagnostics.l2Error = String(adtsErr?.message || adtsErr);
        diagnostics.adtsError = diagnostics.l2Error;
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn("[ClipFlowAudioExtractor] Level 2 ADTS fallback failed:", diagnostics.l2Error);
        }
      } finally {
        chunker.close();
        if (level2Ok && demuxed) {
          demuxed.samples = [];
          demuxed = null;
        }
      }
    }

    // Free demuxed sample arrays before Level 3 WASM or error throw
    const savedDuration = demuxed?.durationSeconds || 0;
    if (demuxed) {
      demuxed.samples = [];
      demuxed = null;
    }

    // ---------- LEVEL 3: Lazy Single-Thread ffmpeg.wasm (WORKERFS) ----------
    if (!allowWasmFallback) {
      diagnostics.l3Error = "disabled";
    } else if (!wasm || typeof wasm.extractWhisperChunksWithWasm !== "function") {
      diagnostics.l3Error = "wasm module unavailable";
    } else {
      try {
        return await wasm.extractWhisperChunksWithWasm(fileOrBlob, {
          maxChunkBytes,
          maxChunkSeconds,
          overlapSeconds,
          outputFormat,
          durationSeconds: savedDuration,
          onProgress,
          abortSignal,
          lang,
          ...(wasmOptions || {}),
        });
      } catch (wasmErr) {
        if (wasmErr && wasmErr.aborted) throw wasmErr;
        diagnostics.l3Error = String(wasmErr?.message || wasmErr);
        diagnostics.wasmError = diagnostics.l3Error;
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn("[ClipFlowAudioExtractor] Level 3 ffmpeg.wasm fallback failed:", diagnostics.l3Error);
        }
      }
    }

    const diagSummary = helper
      ? helper.formatAudioDiagnosticSummary(diagnostics, activeLang(lang))
      : `L1=${diagnostics.l1Error || "?"} | L2=${diagnostics.l2Error || "?"} | L3=${diagnostics.l3Error || "?"}`;
    throw new AudioExtractError(
      msg("unsupported_codec", codecLabel, diagSummary, lang),
      {
        code: "unsupported_codec",
        codec: codecLabel,
        unsupported: true,
        diagnostics,
      },
    );
  }

  /* ---------- 6. ClipFlowFSStore Local Review-Audio Helpers ---------- */
  async function savePlaybackAudioToWorkspace(projectId, mediaId, playbackBlob, {
    fsStore = null,
    filename = "review.m4a",
  } = {}) {
    if (!playbackBlob || !projectId) return false;
    const store = fsStore || (typeof window !== "undefined" ? window.ClipFlowFSStore : null);
    if (!store || typeof store.saveAudioBlob !== "function") return false;
    return store.saveAudioBlob(projectId, mediaId || "default", playbackBlob, filename);
  }

  async function readPlaybackAudioFromWorkspace(projectId, mediaId, {
    fsStore = null,
    filename = "review.m4a",
  } = {}) {
    if (!projectId) return null;
    const store = fsStore || (typeof window !== "undefined" ? window.ClipFlowFSStore : null);
    if (!store || typeof store.readAudioBlob !== "function") return null;
    return store.readAudioBlob(projectId, mediaId || "default", filename);
  }

  async function maybePersistPlaybackAudio(playbackBlob, saveSpec) {
    if (!playbackBlob || !saveSpec || !saveSpec.projectId) return false;
    return savePlaybackAudioToWorkspace(saveSpec.projectId, saveSpec.mediaId, playbackBlob, {
      fsStore: saveSpec.fsStore || null,
      filename: saveSpec.filename || (playbackBlob.type === "audio/wav" ? "review.wav" : "review.m4a"),
    });
  }

  /* ---------- 7. Timestamp Merging & Overlap Deduplication (mergeChunkTranscripts) ---------- */
  const _STRIP_PUNCT_RE = /[\s.,;:!?؟،؛…"“”«»()[\]{}\-—–_]+/gu;
  const _ARABIC_DIACRITICS_RE = /[\u064B-\u065F\u0670]/gu;

  function normalizeForMatch(text) {
    return String(text || "")
      .normalize("NFKC")
      .replace(_ARABIC_DIACRITICS_RE, "")
      .replace(/[أإآ]/gu, "ا")
      .replace(/ة/gu, "ه")
      .replace(/ى/gu, "ي")
      .replace(_STRIP_PUNCT_RE, " ")
      .trim()
      .toLowerCase();
  }

  function tokenizeWords(text) {
    return String(text || "").trim().split(/\s+/u).filter(Boolean);
  }

  function tokenSimilarity(a, b) {
    const na = normalizeForMatch(a);
    const nb = normalizeForMatch(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    const ta = na.split(" ");
    const tb = nb.split(" ");
    if (ta.length === 1 && tb.length === 1) {
      // Character-level similarity for single word (handles minor Whisper spelling jitter)
      const longer = na.length >= nb.length ? na : nb;
      const shorter = na.length >= nb.length ? nb : na;
      if (longer.includes(shorter) && shorter.length / longer.length >= 0.75) return 0.9;
      let matches = 0;
      const minLen = Math.min(na.length, nb.length);
      for (let i = 0; i < minLen; i += 1) {
        if (na[i] === nb[i]) matches += 1;
      }
      return matches / Math.max(na.length, nb.length);
    }
    const setB = new Set(tb);
    let shared = 0;
    for (const w of ta) {
      if (setB.has(w)) shared += 1;
    }
    return (2 * shared) / (ta.length + tb.length);
  }

  function roundTs(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.round(n * 1000) / 1000;
  }

  /**
   * Merges per-chunk Groq Whisper responses into a single transcript document:
   *  - Shifts every segment & word by chunk.startOffset.
   *  - Deduplicates overlapping segments and words across the overlap window (default 1.5 s)
   *    without duplicated words/phrases or timestamp inversions.
   *  - Returns { segments, words, text, language, duration } matching ClipFlow's exact schema.
   */
  function mergeChunkTranscripts(chunkResults, overlapSeconds = DEFAULT_OVERLAP_SECONDS) {
    const list = Array.isArray(chunkResults) ? [...chunkResults] : [];
    const overlap = Math.max(0, Number(overlapSeconds) || 0);
    if (list.length === 0) {
      return { segments: [], words: [], text: "", language: null, duration: 0 };
    }

    const normalizedChunks = list
      .map((item, idx) => {
        const src = (item && item.response && typeof item.response === "object") ? item.response : (item || {});
        const startOffset = Number(item?.startOffset ?? item?.start_seconds ?? 0) || 0;
        const rawEnd = item?.endOffset ?? item?.end_seconds ?? null;
        const chunkDuration = Number(item?.duration ?? src?.duration ?? 0) || 0;
        const endOffset = rawEnd != null ? Number(rawEnd) : (startOffset + chunkDuration);
        const segList = Array.isArray(src.segments) ? src.segments : [];
        let wordList = Array.isArray(src.words) ? src.words : [];
        if (!wordList.length && segList.length) {
          const collected = [];
          for (const seg of segList) {
            if (seg && Array.isArray(seg.words)) {
              for (const w of seg.words) collected.push(w);
            }
          }
          wordList = collected;
        }
        return {
          chunkIndex: item?.index ?? idx,
          startOffset: Math.max(0, startOffset),
          endOffset: Math.max(startOffset, endOffset),
          language: item?.language || src?.language || null,
          segments: segList,
          words: wordList,
        };
      })
      .sort((a, b) => (a.startOffset - b.startOffset) || (a.chunkIndex - b.chunkIndex));

    let detectedLanguage = null;
    let maxDuration = 0;
    const rawWords = [];
    const rawSegments = [];

    for (let cIdx = 0; cIdx < normalizedChunks.length; cIdx += 1) {
      const ch = normalizedChunks[cIdx];
      if (!detectedLanguage && ch.language) detectedLanguage = ch.language;
      if (ch.endOffset > maxDuration) maxDuration = ch.endOffset;

      const prevChunk = cIdx > 0 ? normalizedChunks[cIdx - 1] : null;
      const overlapStart = prevChunk ? ch.startOffset : -1;
      const overlapEnd = prevChunk ? Math.max(ch.startOffset, Math.min(prevChunk.endOffset, ch.startOffset + overlap + 0.5)) : -1;
      const overlapMid = prevChunk && overlapEnd > overlapStart ? (overlapStart + overlapEnd) / 2 : -1;

      // 1. Shift & deduplicate words
      for (const w of ch.words) {
        if (!w || typeof w !== "object") continue;
        const text = String(w.word ?? w.text ?? "").trim();
        if (!text) continue;
        const start = roundTs(ch.startOffset + (Number(w.start) || 0));
        const end = roundTs(Math.max(start + 0.01, ch.startOffset + (Number(w.end) || 0)));
        if (end > maxDuration) maxDuration = end;

        let isDup = false;
        if (prevChunk && start <= overlapEnd + 0.35) {
          const norm = normalizeForMatch(text);
          const mid = (start + end) / 2;
          // Compare against recent words from previous chunks
          for (let k = rawWords.length - 1; k >= 0; k -= 1) {
            const prev = rawWords[k];
            if (prev._chunkIndex === cIdx) continue;
            if (prev.end < overlapStart - 0.5) break;
            const timeOverlap = Math.min(prev.end, end) - Math.max(prev.start, start);
            const nearTime = Math.abs(prev.start - start) <= 0.45 || timeOverlap > -0.18;
            if (nearTime && (norm === prev._norm || tokenSimilarity(norm, prev._norm) >= 0.8)) {
              isDup = true;
              break;
            }
            // Drop clipped leading artifact from chunk i+1 strictly before the last prev-chunk word inside overlap
            if (mid < prev.end - 0.05 && start < overlapMid) {
              isDup = true;
              break;
            }
          }
        }
        if (!isDup) {
          rawWords.push({
            start,
            end,
            word: text,
            _norm: normalizeForMatch(text),
            _chunkIndex: cIdx,
          });
        }
      }

      // 2. Shift & deduplicate segments (handling partial boundary text overlap too)
      for (const s of ch.segments) {
        if (!s || typeof s !== "object") continue;
        let text = String(s.text ?? "").trim();
        if (!text) continue;
        let start = roundTs(ch.startOffset + (Number(s.start) || 0));
        const end = roundTs(Math.max(start + 0.02, ch.startOffset + (Number(s.end) || 0)));
        if (end > maxDuration) maxDuration = end;

        let skipSeg = false;
        if (prevChunk && start <= overlapEnd + 0.35) {
          const norm = normalizeForMatch(text);
          for (let k = rawSegments.length - 1; k >= 0; k -= 1) {
            const prev = rawSegments[k];
            if (prev._chunkIndex === cIdx) continue;
            if (prev.end < overlapStart - 0.5) break;
            const overlapDur = Math.min(prev.end, end) - Math.max(prev.start, start);
            const sim = tokenSimilarity(norm, prev._norm);
            if (overlapDur > -0.25 && sim >= 0.78) {
              // If the new segment extends significantly beyond the clipped previous segment, replace/extend
              if (end > prev.end + 0.35 && norm.length > prev._norm.length) {
                prev.end = end;
                prev.text = text;
                prev._norm = norm;
              }
              skipSeg = true;
              break;
            }
            // Partial word overlap at boundary: strip duplicated leading words from the new segment
            if (overlapDur > -0.25) {
              const prevTokens = tokenizeWords(prev.text);
              const curTokens = tokenizeWords(text);
              const maxMatch = Math.min(prevTokens.length, curTokens.length, 6);
              let overlapCount = 0;
              for (let m = maxMatch; m >= 1; m -= 1) {
                const tailPrev = prevTokens.slice(prevTokens.length - m).map(normalizeForMatch).join(" ");
                const headCur = curTokens.slice(0, m).map(normalizeForMatch).join(" ");
                if (tailPrev && tailPrev === headCur) {
                  overlapCount = m;
                  break;
                }
              }
              if (overlapCount > 0) {
                const remaining = curTokens.slice(overlapCount).join(" ").trim();
                if (!remaining) {
                  skipSeg = true;
                  break;
                }
                text = remaining;
                start = roundTs(Math.max(start, prev.end));
              }
            }
          }
        }
        if (!skipSeg && text) {
          rawSegments.push({
            start,
            end: roundTs(Math.max(start + 0.02, end)),
            text,
            _norm: normalizeForMatch(text),
            _chunkIndex: cIdx,
          });
        }
      }
    }

    // Enforce strict monotonic ordering across merged words & segments
    rawWords.sort((a, b) => (a.start - b.start) || (a.end - b.end));
    rawSegments.sort((a, b) => (a.start - b.start) || (a.end - b.end));

    const words = [];
    for (let i = 0; i < rawWords.length; i += 1) {
      const w = rawWords[i];
      const prev = words[words.length - 1];
      const start = prev && w.start < prev.start ? prev.start : w.start;
      const end = roundTs(Math.max(start + 0.01, w.end));
      words.push({
        id: `word-${String(i + 1).padStart(6, "0")}`,
        start,
        end,
        word: w.word,
      });
    }

    const segments = [];
    for (let i = 0; i < rawSegments.length; i += 1) {
      const s = rawSegments[i];
      const prev = segments[segments.length - 1];
      const start = prev && s.start < prev.start ? prev.start : s.start;
      const end = roundTs(Math.max(start + 0.02, s.end));
      segments.push({
        id: `seg-${String(i + 1).padStart(6, "0")}`,
        start,
        end,
        text: s.text,
        words: [],
      });
    }

    // Attach globally deduplicated word timestamps to their owning segment (1-to-1, strict order)
    if (segments.length && words.length) {
      let segCursor = 0;
      for (const w of words) {
        const mid = (w.start + w.end) / 2;
        while (segCursor + 1 < segments.length && mid > segments[segCursor].end + 0.04) {
          segCursor += 1;
        }
        let targetIdx = segCursor;
        if (segCursor + 1 < segments.length) {
          const curSeg = segments[segCursor];
          const nextSeg = segments[segCursor + 1];
          const dCur = mid < curSeg.start ? (curSeg.start - mid) : (mid > curSeg.end ? (mid - curSeg.end) : 0);
          const dNext = mid < nextSeg.start ? (nextSeg.start - mid) : (mid > nextSeg.end ? (mid - nextSeg.end) : 0);
          if (dNext < dCur) {
            targetIdx = segCursor + 1;
            segCursor = targetIdx;
          }
        }
        const owner = segments[targetIdx];
        if (mid >= owner.start - 0.35 && mid <= owner.end + 0.35) {
          owner.words.push({ word: w.word, start: w.start, end: w.end });
        }
      }
    }

    const text = segments.map((s) => s.text).join(" ");
    return {
      segments,
      words,
      text,
      language: detectedLanguage,
      duration: roundTs(maxDuration),
    };
  }

  /* ---------- 8. Deterministic Word-Timestamp Realignment After Sentence Edit ---------- */
  function distributeWordsAcrossWindow(tokens, winStart, winEnd) {
    const list = Array.isArray(tokens) ? tokens : [];
    if (!list.length) return [];
    const t0 = Math.max(0, Number(winStart) || 0);
    const t1 = Math.max(t0 + Math.max(0.02, list.length * 0.02), Number(winEnd) || (t0 + 0.2));
    const span = t1 - t0;
    const weights = list.map((tok) => Math.max(1, String(tok || "").replace(/\s+/gu, "").length));
    const totalWeight = weights.reduce((acc, w) => acc + w, 0) || list.length;
    const out = [];
    let acc = 0;
    for (let i = 0; i < list.length; i += 1) {
      const s = roundTs(t0 + (span * acc) / totalWeight);
      acc += weights[i];
      const e = roundTs(Math.max(s + 0.01, t0 + (span * acc) / totalWeight));
      out.push({ word: list[i], start: s, end: e });
    }
    return out;
  }

  /**
   * Realigns per-word timestamps deterministically when the user edits a segment's sentence:
   *  - Computes LCS alignment between old words and new tokens.
   *  - Preserves exact Cohere word timestamps on all unchanged/matched words.
   *  - Proportionally interpolates modified/inserted words within the exact gap between neighboring anchors.
   */
  function realignSegmentWords(oldWords, newText, segStart = 0, segEnd = 0) {
    const newTokens = tokenizeWords(newText);
    if (!newTokens.length) return [];

    const s0 = Math.max(0, Number(segStart) || 0);
    const cleanOld = (Array.isArray(oldWords) ? oldWords : [])
      .filter((w) => w && typeof w === "object" && String(w.word ?? w.text ?? "").trim())
      .map((w) => {
        const ws = Math.max(0, Number(w.start) || 0);
        const we = Math.max(ws + 0.01, Number(w.end) || ws + 0.05);
        return { word: String(w.word ?? w.text).trim(), start: roundTs(ws), end: roundTs(we) };
      })
      .sort((a, b) => (a.start - b.start) || (a.end - b.end));

    const inferredEnd = cleanOld.length ? cleanOld[cleanOld.length - 1].end : s0 + 0.5;
    const s1 = Math.max(s0 + 0.05, Number(segEnd) || inferredEnd);

    if (!cleanOld.length) {
      return distributeWordsAcrossWindow(newTokens, s0, s1);
    }

    const n = cleanOld.length;
    const m = newTokens.length;
    const oldNorms = cleanOld.map((w) => normalizeForMatch(w.word));
    const newNorms = newTokens.map((w) => normalizeForMatch(w));

    const isMatch = (i, j) => {
      if (!oldNorms[i] || !newNorms[j]) return false;
      if (oldNorms[i] === newNorms[j]) return true;
      return tokenSimilarity(oldNorms[i], newNorms[j]) >= 0.8;
    };

    // Standard LCS DP table
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        if (isMatch(i, j)) {
          dp[i][j] = 1 + dp[i + 1][j + 1];
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    // Backtrack anchored (oldIdx, newIdx) pairs
    const anchors = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (isMatch(i, j) && dp[i][j] === 1 + dp[i + 1][j + 1]) {
        anchors.push({ oldIdx: i, newIdx: j });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i += 1;
      } else {
        j += 1;
      }
    }

    if (!anchors.length) {
      return distributeWordsAcrossWindow(newTokens, s0, s1);
    }

    const result = new Array(m);
    for (const a of anchors) {
      result[a.newIdx] = {
        word: newTokens[a.newIdx],
        start: cleanOld[a.oldIdx].start,
        end: cleanOld[a.oldIdx].end,
      };
    }

    // Fill unmatched gaps between anchors (plus leading & trailing gaps)
    const sentinels = [
      { oldIdx: -1, newIdx: -1 },
      ...anchors,
      { oldIdx: n, newIdx: m },
    ];
    for (let k = 0; k < sentinels.length - 1; k += 1) {
      const left = sentinels[k];
      const right = sentinels[k + 1];
      const gapNewStart = left.newIdx + 1;
      const gapNewEnd = right.newIdx; // exclusive
      const gapCount = gapNewEnd - gapNewStart;
      if (gapCount <= 0) continue;

      const leftBound = left.oldIdx >= 0 ? cleanOld[left.oldIdx].end : s0;
      const rightBound = right.oldIdx < n ? cleanOld[right.oldIdx].start : s1;

      // If old words were replaced inside this gap, prefer their exact span clamped inside [leftBound, rightBound]
      const hasOldGap = (right.oldIdx - left.oldIdx) > 1;
      let winStart = leftBound;
      let winEnd = rightBound;
      if (hasOldGap) {
        const oldFirst = cleanOld[left.oldIdx + 1].start;
        const oldLast = cleanOld[right.oldIdx - 1].end;
        winStart = Math.max(leftBound, Math.min(oldFirst, rightBound));
        winEnd = Math.min(rightBound, Math.max(oldLast, winStart));
      }
      if (winEnd - winStart < 0.02 * gapCount) {
        winStart = leftBound;
        winEnd = Math.max(leftBound + 0.02 * gapCount, rightBound);
      }
      const distributed = distributeWordsAcrossWindow(
        newTokens.slice(gapNewStart, gapNewEnd),
        winStart,
        winEnd,
      );
      for (let g = 0; g < gapCount; g += 1) {
        result[gapNewStart + g] = distributed[g];
      }
    }

    // Enforce strict monotonic non-decreasing timestamps
    for (let idx = 0; idx < result.length; idx += 1) {
      const cur = result[idx];
      if (idx > 0 && cur.start < result[idx - 1].start) {
        cur.start = result[idx - 1].start;
      }
      cur.end = roundTs(Math.max(cur.start + 0.01, cur.end));
    }
    return result;
  }

  /* ---------- 9. Cohere Monthly Quota Tracker (1,000 req/month, Faithful & Non-Resettable) & 20 req/min Pacer ---------- */
  const COHERE_MONTHLY_LIMIT = 1000;
  const COHERE_RPM_LIMIT = 20;
  const COHERE_RPM_SAFE_CAP = 19;
  const COHERE_MINUTES_PER_WAV_REQ = 1.80;
  const COHERE_QUOTA_IDB_NAME = "clipflow_cohere_quota_db_v1";
  const COHERE_QUOTA_IDB_STORE = "months";
  const COHERE_MONTH_RE = /^\d{4}-\d{2}$/;

  function getCohereUtcMonth(nowMs = Date.now()) {
    const d = new Date(Number(nowMs) || Date.now());
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    return `${yyyy}-${mm}`;
  }

  function getCohereQuotaMonthKey(nowMs = Date.now(), explicitMonth = null) {
    const month = (typeof explicitMonth === "string" && COHERE_MONTH_RE.test(explicitMonth.trim()))
      ? explicitMonth.trim()
      : getCohereUtcMonth(nowMs);
    return `clipflow_cohere_quota_${month}`;
  }

  function openCohereQuotaIdb() {
    if (typeof window === "undefined" || !window.indexedDB) return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const req = window.indexedDB.open(COHERE_QUOTA_IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(COHERE_QUOTA_IDB_STORE)) {
            db.createObjectStore(COHERE_QUOTA_IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function idbReadCohereMonth(monthKey) {
    try {
      const db = await openCohereQuotaIdb();
      if (!db) return null;
      return await new Promise((resolve) => {
        const tx = db.transaction(COHERE_QUOTA_IDB_STORE, "readonly");
        const req = tx.objectStore(COHERE_QUOTA_IDB_STORE).get(monthKey);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function idbWriteCohereMonth(monthKey, record) {
    try {
      const db = await openCohereQuotaIdb();
      if (!db) return false;
      return await new Promise((resolve) => {
        const tx = db.transaction(COHERE_QUOTA_IDB_STORE, "readwrite");
        tx.objectStore(COHERE_QUOTA_IDB_STORE).put(record, monthKey);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch {
      return false;
    }
  }

  function createCohereQuotaTracker({
    storage = null,
    monthlyLimit = COHERE_MONTHLY_LIMIT,
    rpmLimit = COHERE_RPM_LIMIT,
    rpmSafeCap = COHERE_RPM_SAFE_CAP,
    minutesPerRequest = COHERE_MINUTES_PER_WAV_REQ,
    nowFn = () => Date.now(),
    onPersistExternal = null,
    useIndexedDb = true,
  } = {}) {
    const limit = Math.max(1, Math.round(Number(monthlyLimit) || COHERE_MONTHLY_LIMIT));
    const rpmMax = Math.max(1, Math.round(Number(rpmLimit) || COHERE_RPM_LIMIT));
    const rpmCap = Math.max(1, Math.min(rpmMax, Math.round(Number(rpmSafeCap) || COHERE_RPM_SAFE_CAP)));
    const minPerReq = Math.max(0.1, Number(minutesPerRequest) || COHERE_MINUTES_PER_WAV_REQ);
    const store = storage || (typeof window !== "undefined" && window.localStorage ? window.localStorage : null);

    let memoryMap = Object.create(null);
    let recentTimestamps = [];
    let lastRpmTelemetry = null;

    function pruneRpmWindow(now) {
      const cutoff = now - 60_000;
      if (recentTimestamps.length && recentTimestamps[0] <= cutoff) {
        recentTimestamps = recentTimestamps.filter((ts) => ts > cutoff);
      }
      return recentTimestamps;
    }

    function normalizeRecord(rawRec, month) {
      const idsSet = new Set();
      if (rawRec && Array.isArray(rawRec.callIds)) {
        for (const id of rawRec.callIds) {
          const clean = String(id || "").trim();
          if (clean && idsSet.size < limit) idsSet.add(clean);
        }
      }
      const callIds = Array.from(idsSet);
      const rawUsed = Math.max(0, Math.min(limit, Math.round(Number(rawRec?.used) || 0)));
      return {
        month,
        used: Math.min(limit, Math.max(rawUsed, callIds.length)),
        callIds,
        updatedAt: rawRec?.updatedAt || null,
      };
    }

    function readMonthRecord(monthKey, month) {
      let parsed = null;
      try {
        const raw = store && typeof store.getItem === "function"
          ? store.getItem(monthKey)
          : memoryMap[monthKey];
        if (raw) {
          parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        }
      } catch { /* fallback */ }
      if (!parsed && memoryMap[monthKey]) {
        try {
          parsed = typeof memoryMap[monthKey] === "string" ? JSON.parse(memoryMap[monthKey]) : memoryMap[monthKey];
        } catch { parsed = null; }
      }
      return normalizeRecord(parsed, month);
    }

    function writeMonthRecord(monthKey, rec, { persistExternal = true } = {}) {
      const normalized = normalizeRecord(rec, rec.month || monthKey.replace(/^clipflow_cohere_quota_/, ""));
      normalized.updatedAt = new Date(nowFn()).toISOString();
      const serialized = JSON.stringify(normalized);
      memoryMap[monthKey] = serialized;
      try {
        if (store && typeof store.setItem === "function") {
          store.setItem(monthKey, serialized);
        }
      } catch { /* ignore storage quota errors */ }
      if (useIndexedDb) {
        idbWriteCohereMonth(monthKey, normalized).catch(() => { });
      }
      if (persistExternal && typeof onPersistExternal === "function") {
        try {
          Promise.resolve(onPersistExternal(normalized)).catch(() => { });
        } catch { /* ignore external sync errors */ }
      }
      return normalized;
    }

    function getSnapshot(explicitMonth = null) {
      const now = nowFn();
      const month = (typeof explicitMonth === "string" && COHERE_MONTH_RE.test(explicitMonth.trim()))
        ? explicitMonth.trim()
        : getCohereUtcMonth(now);
      const monthKey = getCohereQuotaMonthKey(now, month);
      const rec = readMonthRecord(monthKey, month);
      const remaining = Math.max(0, limit - rec.used);
      const estRemainingMinutes = Math.round(remaining * minPerReq);
      const rpmUsed = pruneRpmWindow(now).length;
      return {
        month,
        monthKey,
        limit,
        used: rec.used,
        remaining,
        callCount: rec.callIds.length,
        pctUsed: Math.min(100, Math.round((rec.used / limit) * 100)),
        pctRemaining: Math.max(0, Math.round((remaining / limit) * 100)),
        estRemainingMinutes,
        minutesPerRequest: minPerReq,
        rpmUsed,
        rpmLimit: rpmMax,
        rpmSafeCap: rpmCap,
        rpmTelemetry: lastRpmTelemetry ? { ...lastRpmTelemetry } : null,
        updatedAt: rec.updatedAt,
      };
    }

    function getPacingWaitMs() {
      const now = nowFn();
      const windowTs = pruneRpmWindow(now);
      if (windowTs.length < rpmCap) return 0;
      const oldest = windowTs[0];
      return Math.max(1000, (oldest + 60_500) - now);
    }

    function recordConfirmedCall({
      cohereCallsUsed = 1,
      cohereMonth = null,
      callId = null,
      rateLimit = null,
    } = {}) {
      const now = nowFn();
      const month = (typeof cohereMonth === "string" && COHERE_MONTH_RE.test(cohereMonth.trim()))
        ? cohereMonth.trim()
        : getCohereUtcMonth(now);
      const monthKey = getCohereQuotaMonthKey(now, month);
      const rec = readMonthRecord(monthKey, month);

      if (rateLimit && typeof rateLimit === "object") {
        lastRpmTelemetry = {
          limit: Number.isFinite(Number(rateLimit["x-ratelimit-limit"] ?? rateLimit.limit))
            ? Number(rateLimit["x-ratelimit-limit"] ?? rateLimit.limit)
            : null,
          remaining: Number.isFinite(Number(rateLimit["x-ratelimit-remaining"] ?? rateLimit.remaining))
            ? Number(rateLimit["x-ratelimit-remaining"] ?? rateLimit.remaining)
            : null,
          reset: rateLimit["x-ratelimit-reset"] ?? rateLimit.reset ?? null,
          observedAt: now,
        };
      }

      const calls = Math.max(0, Math.round(Number(cohereCallsUsed) || 0));
      if (calls <= 0) {
        return getSnapshot(month);
      }

      pruneRpmWindow(now);
      recentTimestamps.push(now);

      const cleanId = callId ? String(callId).trim().slice(0, 96) : "";
      if (cleanId && rec.callIds.includes(cleanId)) {
        // Deduplicated: chunk/call already counted in this month!
        return getSnapshot(month);
      }

      const nextIds = cleanId ? [...rec.callIds, cleanId].slice(0, limit) : rec.callIds;
      // STRICT RULE: Monthly quota ONLY increments on confirmed Cohere 2.0 calls (NEVER overwritten by RPM burst headers)
      const nextUsed = Math.min(limit, Math.max(rec.used + calls, nextIds.length));
      writeMonthRecord(monthKey, { month, used: nextUsed, callIds: nextIds });
      return getSnapshot(month);
    }

    function recordRequest(opts = {}) {
      return recordConfirmedCall({
        cohereCallsUsed: opts?.cohereCallsUsed ?? 1,
        cohereMonth: opts?.cohereMonth ?? null,
        callId: opts?.callId ?? null,
        rateLimit: opts?.rateLimit ?? null,
      });
    }

    function hydrateFromExternal(externalRec) {
      if (!externalRec || typeof externalRec !== "object") return getSnapshot();
      const now = nowFn();
      const currentMonth = getCohereUtcMonth(now);
      const extMonth = (typeof externalRec.month === "string" && COHERE_MONTH_RE.test(externalRec.month.trim()))
        ? externalRec.month.trim()
        : currentMonth;
      // Only merge records belonging to the active UTC calendar month (auto-resets on month rollover!)
      if (extMonth !== currentMonth) return getSnapshot();
      const monthKey = getCohereQuotaMonthKey(now, currentMonth);
      const local = readMonthRecord(monthKey, currentMonth);
      const ext = normalizeRecord(externalRec, currentMonth);
      const mergedIds = Array.from(new Set([...local.callIds, ...ext.callIds])).slice(0, limit);
      const mergedUsed = Math.min(limit, Math.max(local.used, ext.used, mergedIds.length));
      if (mergedUsed !== local.used || mergedIds.length !== local.callIds.length) {
        writeMonthRecord(monthKey, { month: currentMonth, used: mergedUsed, callIds: mergedIds }, { persistExternal: false });
      }
      return getSnapshot();
    }

    async function hydrateFromIndexedDb() {
      if (!useIndexedDb) return getSnapshot();
      const now = nowFn();
      const month = getCohereUtcMonth(now);
      const monthKey = getCohereQuotaMonthKey(now, month);
      const saved = await idbReadCohereMonth(monthKey);
      if (saved) hydrateFromExternal(saved);
      return getSnapshot();
    }

    function markExhausted() {
      const now = nowFn();
      const month = getCohereUtcMonth(now);
      const monthKey = getCohereQuotaMonthKey(now, month);
      const rec = readMonthRecord(monthKey, month);
      writeMonthRecord(monthKey, { month, used: limit, callIds: rec.callIds });
      return getSnapshot();
    }

    function resetRpmWindow() {
      recentTimestamps = [];
      lastRpmTelemetry = null;
    }

    // FAITHFUL & NON-RESETTABLE: no resetCounter / setUsed / setRemaining exposed!
    return {
      getSnapshot,
      getPacingWaitMs,
      recordConfirmedCall,
      recordRequest,
      hydrateFromExternal,
      hydrateFromIndexedDb,
      markExhausted,
      resetRpmWindow,
    };
  }

  window.ClipFlowAudioExtractor = {
    AudioExtractError,
    DEFAULT_MAX_CHUNK_BYTES,
    DEFAULT_MAX_CHUNK_SECONDS,
    DEFAULT_OVERLAP_SECONDS,
    DEFAULT_TARGET_SAMPLE_RATE,
    DEFAULT_TARGET_BITRATE,
    DEMUX_CHUNK_BYTES,
    FALLBACK_MAX_FILE_BYTES,
    FALLBACK_MAX_DURATION_SECONDS,
    COHERE_MONTHLY_LIMIT,
    COHERE_RPM_LIMIT,
    COHERE_RPM_SAFE_CAP,
    COHERE_MINUTES_PER_WAV_REQ,
    demuxAudioTrackInChunks,
    pickMonoAacEncoderConfig,
    realignSegmentWords,
    getCohereUtcMonth,
    getCohereQuotaMonthKey,
    createCohereQuotaTracker,
    createMonoResampler,
    planChunkBoundaries,
    createStreamingAudioChunker,
    createStreamingWavChunker,
    extractAudioChunks,
    savePlaybackAudioToWorkspace,
    readPlaybackAudioFromWorkspace,
    mergeChunkTranscripts,
  };
})();
