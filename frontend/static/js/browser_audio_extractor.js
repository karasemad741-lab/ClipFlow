/* ClipFlow — Client-Side Low-RAM Audio Extractor & Chunker (WebCodecs + MP4Box + Mp4Muxer)
   Extracts voice audio directly in the browser without FFmpeg and without loading full
   long videos into RAM:
     1. Streams input MP4 via 4 MB file.slice() into MP4Box (audio track only).
     2. Incrementally decodes audio via WebCodecs AudioDecoder -> mono 16 kHz resampler ->
        WebCodecs AudioEncoder (AAC mono 32 kbps) -> .m4a chunks strictly <= 3.5 MB / <= 9 min
        with 1.5 s overlap on original audio so no word is cut at chunk boundaries.
     3. Simultaneously muxes a continuous lightweight mono playback .m4a (saved to
        _dati_app/audio/ via ClipFlowFSStore.saveAudioBlob) for instant Text Review playback.
     4. Controlled OfflineAudioContext fallback only for short/medium clips when needed,
        plus mergeChunkTranscripts() with exact offset shifting and overlap deduplication. */
(() => {
  "use strict";

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  const DEFAULT_MAX_CHUNK_BYTES = 3_500_000;
  const DEFAULT_MAX_CHUNK_SECONDS = 9 * 60; // 9 minutes max per chunk
  const DEFAULT_OVERLAP_SECONDS = 1.5;
  const DEFAULT_TARGET_SAMPLE_RATE = 16000;
  const DEFAULT_TARGET_BITRATE = 32000; // 32 kbps mono AAC (~0.24 MB/min)
  const DEMUX_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB streaming slices (matches browser_renderer.js)
  const MUXER_OVERHEAD_MARGIN_BYTES = 64 * 1024; // safety margin for ftyp + moov boxes
  const FALLBACK_MAX_FILE_BYTES = 120 * 1024 * 1024; // 120 MB safe cap for OfflineAudioContext fallback
  const FALLBACK_MAX_DURATION_SECONDS = 12 * 60; // 12 min safe cap for fallback
  const PCM_FEED_FRAME_SIZE = 4096;

  function activeLang() {
    if (typeof document !== "undefined" && document.documentElement && document.documentElement.lang === "it") {
      return "it";
    }
    return "ar";
  }

  function msg(key, arg) {
    const isIt = activeLang() === "it";
    const dict = {
      aborted: isIt ? "Estrazione audio annullata." : "تم إلغاء استخراج الصوت.",
      empty: isIt ? "Il file video è vuoto o non leggibile." : "ملف الفيديو فارغ أو غير قابل للقراءة.",
      no_audio: isIt ? "Questo video non contiene una traccia audio." : "هذا الفيديو لا يحتوي على مسار صوتي.",
      unsupported_codec: isIt
        ? `Il codec audio di questo video (${arg || "sconosciuto"}) non è supportato dal browser. Converti il file in MP4 (AAC) oppure usa Chrome/Edge desktop.`
        : `صيغة الصوت في هذا الفيديو (${arg || "غير معروفة"}) غير مدعومة في المتصفح. جرّب ملف MP4 بصوت AAC أو استخدم متصفح Chrome/Edge على الكمبيوتر.`,
      too_large_fallback: isIt
        ? `Il codec audio (${arg || "sconosciuto"}) non è decodificabile in streaming e il video è troppo grande per il fallback in memoria.`
        : `صيغة الصوت (${arg || "غير معروفة"}) غير مدعومة للبث المباشر والفيديو كبير جداً للوضع البديل.`,
      demux_failed: isIt
        ? `Impossibile leggere la traccia audio del video (${arg || "demux"}).`
        : `تعذر قراءة الصوت من ملف الفيديو (${arg || "demux"}).`,
    };
    return dict[key] || String(key);
  }

  class AudioExtractError extends Error {
    constructor(message, { code = "extract_error", codec = null, aborted = false, unsupported = false } = {}) {
      super(message);
      this.name = "AudioExtractError";
      this.code = code;
      this.codec = codec;
      this.aborted = Boolean(aborted);
      this.unsupported = Boolean(unsupported);
    }
  }

  function checkAborted(signal) {
    if (signal && signal.aborted) {
      throw new AudioExtractError(msg("aborted"), { code: "aborted", aborted: true });
    }
  }

  /* ---------- 1. Streaming Audio-Track Demuxer (4 MB file.slice + MP4Box) ---------- */
  function findDecoderSpecificInfo(node) {
    if (!node || typeof node !== "object") return null;
    if (node.tag === 5 && node.data && node.data.byteLength > 0) {
      return new Uint8Array(node.data);
    }
    if (Array.isArray(node.descs)) {
      for (const child of node.descs) {
        const found = findDecoderSpecificInfo(child);
        if (found) return found;
      }
    }
    return null;
  }

  function extractAudioCodecDescription(mp4boxFile, trackId) {
    if (!mp4boxFile || typeof mp4boxFile.getTrackById !== "function") return undefined;
    const trak = mp4boxFile.getTrackById(trackId);
    const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
    for (const entry of entries) {
      if (entry.esds && entry.esds.esd) {
        const dsi = findDecoderSpecificInfo(entry.esds.esd);
        if (dsi && dsi.byteLength > 0) return dsi;
      }
      if (entry.dOps && typeof entry.dOps.write === "function") {
        const DataStreamCtor = window.DataStream || (window.MP4Box && window.MP4Box.DataStream);
        if (DataStreamCtor) {
          const stream = new DataStreamCtor(undefined, 0, DataStreamCtor.BIG_ENDIAN);
          entry.dOps.write(stream);
          const len = Math.max(0, (stream.position || stream.byteLength || stream.buffer.byteLength) - 8);
          if (len > 0) return new Uint8Array(stream.buffer, 8, len);
        }
      }
    }
    return undefined;
  }

  async function demuxAudioTrackInChunks(fileOrBlob, {
    chunkSize = DEMUX_CHUNK_BYTES,
    signal = null,
    onProgress = null,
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

    const safeChunk = Math.max(256 * 1024, Math.min(4 * 1024 * 1024, Number(chunkSize) || DEMUX_CHUNK_BYTES));
    const mp4box = window.MP4Box.createFile();
    let audioTrack = null;
    const samples = [];
    let demuxErr = null;
    let complete = false;

    mp4box.onError = (e) => {
      demuxErr = demuxErr || new AudioExtractError(msg("demux_failed", e), { code: "demux_error", unsupported: true });
    };

    mp4box.onReady = (info) => {
      audioTrack = (info.audioTracks && info.audioTracks[0]) || null;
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
      for (const s of batch) samples.push(s);
      if (typeof mp4box.releaseUsedSamples === "function" && batch.length > 0) {
        const last = batch[batch.length - 1];
        if (last && typeof last.number === "number") {
          try { mp4box.releaseUsedSamples(id, last.number); } catch { /* ignore */ }
        }
      }
      if (audioTrack && audioTrack.nb_samples > 0 && samples.length >= audioTrack.nb_samples) {
        complete = true;
      }
    };

    let offset = 0;
    let chunksRead = 0;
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

    checkAborted(signal);
    if (demuxErr) throw demuxErr;
    mp4box.flush();
    if (demuxErr) throw demuxErr;
    if (!audioTrack || samples.length === 0) {
      throw new AudioExtractError(msg("no_audio"), { code: "no_audio" });
    }

    const timescale = audioTrack.timescale || audioTrack.audio?.sample_rate || 48000;
    const durationSeconds = audioTrack.duration
      ? audioTrack.duration / timescale
      : (samples.reduce((acc, s) => acc + (s.duration || 0), 0) / timescale);

    return {
      track: audioTrack,
      samples,
      timescale,
      durationSeconds: Math.max(0, durationSeconds),
      sampleRate: audioTrack.audio?.sample_rate || timescale,
      numberOfChannels: audioTrack.audio?.channel_count || 1,
      codec: audioTrack.codec || "mp4a.40.2",
      description: extractAudioCodecDescription(mp4box, audioTrack.id),
      chunksRead,
    };
  }

  /* ---------- 2. Lightweight Block Mono Converter & Linear Resampler (Zero Full-Video Buffers) ---------- */
  function audioDataToMonoFloat32(audioData) {
    const frames = audioData.numberOfFrames;
    const channels = Math.max(1, audioData.numberOfChannels || 1);
    const fmt = String(audioData.format || "f32-planar");
    const mono = new Float32Array(frames);

    if (fmt.endsWith("-planar")) {
      const Ctor = fmt.startsWith("s16") ? Int16Array
        : fmt.startsWith("s32") ? Int32Array
          : fmt.startsWith("u8") ? Uint8Array
            : Float32Array;
      const scale = fmt.startsWith("s16") ? 1 / 32768
        : fmt.startsWith("s32") ? 1 / 2147483648
          : fmt.startsWith("u8") ? 1 / 128
            : 1;
      const bias = fmt.startsWith("u8") ? -128 : 0;
      const chBuf = new Ctor(frames);
      for (let ch = 0; ch < channels; ch += 1) {
        audioData.copyTo(chBuf, { planeIndex: ch });
        for (let i = 0; i < frames; i += 1) {
          mono[i] += (chBuf[i] + bias) * scale;
        }
      }
      if (channels > 1) {
        const inv = 1 / channels;
        for (let i = 0; i < frames; i += 1) mono[i] *= inv;
      }
      return mono;
    }

    // Interleaved layout
    const Ctor = fmt.startsWith("s16") ? Int16Array
      : fmt.startsWith("s32") ? Int32Array
        : fmt.startsWith("u8") ? Uint8Array
          : Float32Array;
    const scale = fmt.startsWith("s16") ? 1 / 32768
      : fmt.startsWith("s32") ? 1 / 2147483648
        : fmt.startsWith("u8") ? 1 / 128
          : 1;
    const bias = fmt.startsWith("u8") ? -128 : 0;
    const interleaved = new Ctor(frames * channels);
    audioData.copyTo(interleaved, { planeIndex: 0 });
    const inv = 1 / channels;
    for (let i = 0; i < frames; i += 1) {
      let sum = 0;
      const base = i * channels;
      for (let ch = 0; ch < channels; ch += 1) {
        sum += (interleaved[base + ch] + bias) * scale;
      }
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

  /* ---------- 3. Chunk Planner & AAC M4A Streaming Chunk Builder ---------- */
  async function pickMonoAacEncoderConfig(preferredSampleRate = DEFAULT_TARGET_SAMPLE_RATE, bitrate = DEFAULT_TARGET_BITRATE) {
    if (typeof window.AudioEncoder !== "function") return null;
    const candidates = [...new Set([preferredSampleRate, 16000, 24000, 32000, 44100, 48000])];
    for (const sampleRate of candidates) {
      const cfg = {
        codec: "mp4a.40.2",
        sampleRate,
        numberOfChannels: 1,
        bitrate,
      };
      try {
        const res = await window.AudioEncoder.isConfigSupported(cfg);
        if (res && res.supported) return cfg;
      } catch { /* try next sample rate */ }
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

  function createM4aMuxer(sampleRate) {
    const target = new window.Mp4Muxer.ArrayBufferTarget();
    const muxer = new window.Mp4Muxer.Muxer({
      target,
      fastStart: "in-memory",
      firstTimestampBehavior: "offset",
      audio: {
        codec: "aac",
        numberOfChannels: 1,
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
   * encodes with WebCodecs AudioEncoder (AAC mono 32 kbps), rotates chunks strictly before
   * exceeding `maxChunkBytes` (3.5 MB) OR `maxChunkSeconds` (9 min), seeds each next chunk
   * with the trailing `overlapSeconds` (1.5 s) of mono PCM (only ~96 KB in RAM!), and
   * simultaneously feeds a single continuous playback M4A muxer without duplicating overlap.
   */
  function createStreamingAudioChunker({
    encoderConfig,
    maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
    maxChunkSeconds = DEFAULT_MAX_CHUNK_SECONDS,
    overlapSeconds = DEFAULT_OVERLAP_SECONDS,
    signal = null,
  }) {
    const sampleRate = encoderConfig.sampleRate;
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
    const playbackMux = createM4aMuxer(sampleRate);
    let playbackSamplesEncoded = 0;
    let playbackTimestampUs = 0;
    let totalInputSamples = 0;

    let chunkMux = createM4aMuxer(sampleRate);
    let chunkStartOffsetSec = 0;
    let chunkEncodedSamples = 0;
    let chunkOverlapCutoffUs = 0;
    let fatalError = null;
    let activeEncoder = null;

    function openEncoder() {
      const enc = new window.AudioEncoder({
        output: (encodedChunk, meta) => {
          try {
            chunkMux.muxer.addAudioChunk(encodedChunk, meta);
            chunkMux.packetCount += 1;
            chunkMux.encodedBytes += encodedChunk.byteLength || 0;

            // Only forward non-overlap packets to the continuous playback M4A with monotonic timestamps!
            if (encodedChunk.timestamp >= chunkOverlapCutoffUs) {
              const durUs = Math.max(1, Number(encodedChunk.duration) || Math.round((1024 / sampleRate) * 1e6));
              playbackMux.muxer.addAudioChunk(
                encodedChunk,
                playbackMux.packetCount === 0 ? meta : undefined,
                playbackTimestampUs,
              );
              playbackTimestampUs += durUs;
              playbackMux.packetCount += 1;
              playbackMux.encodedBytes += encodedChunk.byteLength || 0;
            }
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
        const audioData = new window.AudioData({
          format: "f32-planar",
          sampleRate,
          numberOfFrames: sliceLen,
          numberOfChannels: 1,
          timestamp: Math.round((chunkEncodedSamples / sampleRate) * 1e6),
          data: sub,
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
      chunkOverlapCutoffUs = Math.round(overlapActualSec * 1e6);
      chunkMux = createM4aMuxer(sampleRate);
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
          playbackSamplesEncoded += take;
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

        let playbackBlob = null;
        if (playbackMux.packetCount > 0) {
          playbackMux.muxer.finalize();
          playbackBlob = new Blob([playbackMux.target.buffer], { type: "audio/mp4" });
        } else if (completedChunks.length === 1) {
          playbackBlob = completedChunks[0].blob;
        }

        return {
          chunks: completedChunks,
          playbackBlob,
          durationSeconds: Number((totalInputSamples / sampleRate).toFixed(3)),
          sampleRate,
          playbackSamplesEncoded,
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

  async function extractWithControlledOfflineFallback(fileOrBlob, {
    codecName,
    maxChunkBytes,
    maxChunkSeconds,
    overlapSeconds,
    targetSampleRate,
    targetBitrate,
    onProgress,
    abortSignal,
  }) {
    if (
      typeof window.OfflineAudioContext !== "function"
      || Number(fileOrBlob.size || 0) > FALLBACK_MAX_FILE_BYTES
    ) {
      throw new AudioExtractError(
        Number(fileOrBlob.size || 0) > FALLBACK_MAX_FILE_BYTES
          ? msg("too_large_fallback", codecName)
          : msg("unsupported_codec", codecName),
        { code: "unsupported_codec", codec: codecName, unsupported: true },
      );
    }

    checkAborted(abortSignal);
    if (onProgress) onProgress({ pct: 12, phase: "fallback_decode" });

    let rawBuf = await fileOrBlob.arrayBuffer();
    let decoded = null;
    try {
      const probeCtx = new window.OfflineAudioContext(1, 1, targetSampleRate);
      decoded = await probeCtx.decodeAudioData(rawBuf);
    } catch {
      rawBuf = null;
      throw new AudioExtractError(msg("unsupported_codec", codecName), {
        code: "unsupported_codec",
        codec: codecName,
        unsupported: true,
      });
    }
    rawBuf = null;

    if (!decoded || decoded.duration <= 0) {
      throw new AudioExtractError(msg("no_audio"), { code: "no_audio" });
    }
    if (decoded.duration > FALLBACK_MAX_DURATION_SECONDS) {
      decoded = null;
      throw new AudioExtractError(msg("too_large_fallback", codecName), {
        code: "too_large_fallback",
        codec: codecName,
        unsupported: true,
      });
    }

    // Mix to mono in bounded blocks + resample to targetSampleRate
    const srcRate = decoded.sampleRate;
    const chCount = Math.max(1, decoded.numberOfChannels);
    const totalSrcFrames = decoded.length;
    const channels = Array.from({ length: chCount }, (_, i) => decoded.getChannelData(i));
    const encCfg = await pickMonoAacEncoderConfig(targetSampleRate, targetBitrate);
    const outRate = encCfg ? encCfg.sampleRate : targetSampleRate;
    const resampler = createMonoResampler(srcRate, outRate);

    if (encCfg && window.Mp4Muxer && window.Mp4Muxer.Muxer && window.Mp4Muxer.ArrayBufferTarget) {
      const chunker = createStreamingAudioChunker({
        encoderConfig: encCfg,
        maxChunkBytes,
        maxChunkSeconds,
        overlapSeconds,
        signal: abortSignal,
      });
      try {
        const stepFrames = Math.max(4096, srcRate * 2); // 2-second processing blocks
        const monoBlock = new Float32Array(stepFrames);
        for (let pos = 0; pos < totalSrcFrames; pos += stepFrames) {
          checkAborted(abortSignal);
          const count = Math.min(stepFrames, totalSrcFrames - pos);
          const inv = 1 / chCount;
          for (let i = 0; i < count; i += 1) {
            let sum = 0;
            for (let c = 0; c < chCount; c += 1) sum += channels[c][pos + i];
            monoBlock[i] = sum * inv;
          }
          const resampled = resampler.push(count === stepFrames ? monoBlock : monoBlock.subarray(0, count));
          await chunker.pushPcm(resampled);
          if (onProgress) onProgress({ pct: 15 + Math.round((pos / totalSrcFrames) * 80), phase: "encoding" });
        }
        const out = await chunker.finalize();
        if (onProgress) onProgress({ pct: 100, phase: "done" });
        return out;
      } finally {
        chunker.close();
        decoded = null;
      }
    }

    // Last-resort mono 16 kHz WAV chunking (strictly <= maxChunkBytes with 1.5s overlap)
    const wavBytesPerSec = outRate * 2;
    const wavMaxSec = Math.max(10, Math.floor(((maxChunkBytes - 4096) / wavBytesPerSec) * 0.95));
    const plans = planChunkBoundaries(decoded.duration, {
      maxChunkBytes,
      maxChunkSeconds: Math.min(maxChunkSeconds, wavMaxSec),
      overlapSeconds,
      targetBitrate: wavBytesPerSec * 8,
      overheadBytes: 4096,
    });
    const chunks = [];
    for (let idx = 0; idx < plans.length; idx += 1) {
      checkAborted(abortSignal);
      const p = plans[idx];
      const s0 = Math.max(0, Math.floor(p.startOffset * srcRate));
      const s1 = Math.min(totalSrcFrames, Math.ceil(p.endOffset * srcRate));
      const len = Math.max(0, s1 - s0);
      const mono = new Float32Array(len);
      const inv = 1 / chCount;
      for (let i = 0; i < len; i += 1) {
        let sum = 0;
        for (let c = 0; c < chCount; c += 1) sum += channels[c][s0 + i];
        mono[i] = sum * inv;
      }
      const localResampler = createMonoResampler(srcRate, outRate);
      const pcm = localResampler.push(mono);
      const blob = encodeMonoWavBlob(pcm, outRate);
      chunks.push({
        index: idx,
        startOffset: p.startOffset,
        endOffset: p.endOffset,
        duration: p.duration,
        blob,
        sizeBytes: blob.size,
        mimeType: "audio/wav",
        filename: `chunk-${padChunkIndex(idx)}.wav`,
      });
      if (onProgress) onProgress({ pct: 20 + Math.round(((idx + 1) / plans.length) * 75), phase: "encoding" });
    }
    const playbackBlob = chunks.length === 1 ? chunks[0].blob : chunks[0]?.blob || null;
    const dur = Number(decoded.duration.toFixed(3));
    decoded = null;
    if (onProgress) onProgress({ pct: 100, phase: "done" });
    return { chunks, playbackBlob, durationSeconds: dur, sampleRate: outRate };
  }

  /* ---------- 5. Main Entry Point: extractAudioChunks ---------- */
  async function extractAudioChunks(fileOrBlob, options = {}) {
    const {
      maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
      maxChunkSeconds = DEFAULT_MAX_CHUNK_SECONDS,
      overlapSeconds = DEFAULT_OVERLAP_SECONDS,
      targetSampleRate = DEFAULT_TARGET_SAMPLE_RATE,
      targetBitrate = DEFAULT_TARGET_BITRATE,
      onProgress = null,
      abortSignal = null,
      demuxChunkSize = DEMUX_CHUNK_BYTES,
      saveToWorkspace = null, // optional { projectId, mediaId, filename?, fsStore? }
    } = options || {};

    checkAborted(abortSignal);
    if (!fileOrBlob || Number(fileOrBlob.size || 0) <= 0) {
      throw new AudioExtractError(msg("empty"), { code: "empty_file" });
    }

    const emit = (pct, phase, extra = {}) => {
      if (typeof onProgress === "function") {
        onProgress({ pct: Math.max(0, Math.min(100, Math.round(pct))), phase, ...extra });
      }
    };

    emit(2, "demux");
    let demuxed = null;
    try {
      demuxed = await demuxAudioTrackInChunks(fileOrBlob, {
        chunkSize: demuxChunkSize,
        signal: abortSignal,
        onProgress: (f) => emit(2 + f * 18, "demux"),
      });
    } catch (err) {
      if (err && (err.aborted || err.code === "no_audio")) throw err;
      // Non-MP4 container (e.g. WebM/WAV/MP3 audio file) -> controlled OfflineAudioContext fallback
      const fallbackOut = await extractWithControlledOfflineFallback(fileOrBlob, {
        codecName: fileOrBlob.type || "audio",
        maxChunkBytes,
        maxChunkSeconds,
        overlapSeconds,
        targetSampleRate,
        targetBitrate,
        onProgress,
        abortSignal,
      });
      await maybePersistPlaybackAudio(fallbackOut.playbackBlob, saveToWorkspace);
      return fallbackOut;
    }

    checkAborted(abortSignal);
    const hasWebCodecsAudio = (
      typeof window.AudioDecoder === "function"
      && typeof window.AudioEncoder === "function"
      && typeof window.EncodedAudioChunk === "function"
      && typeof window.AudioData === "function"
      && Boolean(window.Mp4Muxer && window.Mp4Muxer.Muxer && window.Mp4Muxer.ArrayBufferTarget)
    );

    const decoderConfig = {
      codec: demuxed.codec,
      sampleRate: demuxed.sampleRate,
      numberOfChannels: demuxed.numberOfChannels,
      ...(demuxed.description ? { description: demuxed.description } : {}),
    };

    let decSupported = false;
    if (hasWebCodecsAudio) {
      try {
        const res = await window.AudioDecoder.isConfigSupported(decoderConfig);
        decSupported = Boolean(res && res.supported);
      } catch {
        decSupported = false;
      }
    }

    const encoderConfig = decSupported
      ? await pickMonoAacEncoderConfig(targetSampleRate, targetBitrate)
      : null;

    if (!decSupported || !encoderConfig) {
      const codecLabel = demuxed.codec;
      demuxed.samples = [];
      demuxed = null;
      const fallbackOut = await extractWithControlledOfflineFallback(fileOrBlob, {
        codecName: codecLabel,
        maxChunkBytes,
        maxChunkSeconds,
        overlapSeconds,
        targetSampleRate,
        targetBitrate,
        onProgress,
        abortSignal,
      });
      await maybePersistPlaybackAudio(fallbackOut.playbackBlob, saveToWorkspace);
      return fallbackOut;
    }

    // Streaming WebCodecs pipeline: AudioDecoder -> Mono Resampler -> AudioEncoder -> M4A chunks
    const resampler = createMonoResampler(demuxed.sampleRate, encoderConfig.sampleRate);
    const chunker = createStreamingAudioChunker({
      encoderConfig,
      maxChunkBytes,
      maxChunkSeconds,
      overlapSeconds,
      signal: abortSignal,
    });

    let fatalError = null;
    let decodeChain = Promise.resolve();
    let pendingDecoded = 0;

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
            const mono = audioDataToMonoFloat32(audioData);
            const resampled = resampler.push(mono);
            await chunker.pushPcm(resampled);
          } catch (err) {
            fatalError = fatalError || err;
          } finally {
            pendingDecoded = Math.max(0, pendingDecoded - 1);
            try { audioData.close(); } catch { /* ignore */ }
          }
        });
      },
      error: (err) => {
        fatalError = fatalError || new AudioExtractError(
          msg("unsupported_codec", demuxed?.codec || err?.message),
          { code: "decoder_error", codec: demuxed?.codec || null, unsupported: true },
        );
      },
    });

    try {
      decoder.configure(decoderConfig);
      const samples = demuxed.samples;
      const timescale = demuxed.timescale;
      const totalSamples = samples.length;

      emit(22, "transcoding", { totalSamples });
      for (let i = 0; i < totalSamples; i += 1) {
        checkAborted(abortSignal);
        if (fatalError) throw fatalError;
        while (decoder.decodeQueueSize > 16 || pendingDecoded > 16) {
          checkAborted(abortSignal);
          if (fatalError) throw fatalError;
          await sleep(4);
        }
        const s = samples[i];
        const encChunk = new window.EncodedAudioChunk({
          type: s.is_sync === false ? "delta" : "key",
          timestamp: Math.round(((s.cts || 0) / timescale) * 1e6),
          duration: Math.round(((s.duration || 0) / timescale) * 1e6),
          data: s.data,
        });
        decoder.decode(encChunk);
        samples[i] = null; // release compressed audio packet immediately as it is fed!

        if (i === 0 || i % 120 === 0 || i + 1 === totalSamples) {
          emit(22 + ((i + 1) / totalSamples) * 70, "transcoding");
        }
      }

      await decoder.flush();
      await decodeChain;
      checkAborted(abortSignal);
      if (fatalError) throw fatalError;

      emit(94, "finalizing");
      const result = await chunker.finalize();
      await maybePersistPlaybackAudio(result.playbackBlob, saveToWorkspace);
      emit(100, "done");
      return result;
    } finally {
      try { await decodeChain; } catch { /* ignore */ }
      try { if (decoder.state !== "closed") decoder.close(); } catch { /* ignore */ }
      chunker.close();
      if (demuxed) {
        demuxed.samples = [];
        demuxed = null;
      }
    }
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
        return {
          chunkIndex: item?.index ?? idx,
          startOffset: Math.max(0, startOffset),
          endOffset: Math.max(startOffset, endOffset),
          language: item?.language || src?.language || null,
          segments: Array.isArray(src.segments) ? src.segments : [],
          words: Array.isArray(src.words) ? src.words : [],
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
      });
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
    demuxAudioTrackInChunks,
    createMonoResampler,
    planChunkBoundaries,
    createStreamingAudioChunker,
    extractAudioChunks,
    savePlaybackAudioToWorkspace,
    readPlaybackAudioFromWorkspace,
    mergeChunkTranscripts,
  };
})();
