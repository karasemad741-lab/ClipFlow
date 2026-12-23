/* ClipFlow — Shared MP4 Box Scanner, Robust esds/AAC WebCodecs Probing & Streaming ADTS Decoder
   Shared by browser_audio_extractor.js (Whisper chunks) and browser_renderer.js (MP4 export):
     - Level 1: Fast top-level MP4 box scanner (handles moov-at-end without loading mdat),
       safe esds/wave DecoderSpecificInfo extraction (honoring byteOffset/byteLength),
       tmcd/empty track filtering, ordered AudioDecoder.isConfigSupported probing (Premiere
       5-byte esds, synthesized 2-byte AAC-LC AudioSpecificConfig, HE-AAC mp4a.40.5, >2 ch
       downmix), and structured AR/IT/EN diagnostics.
     - Level 2: Pure-JS 7-byte ADTS framing + streaming block-by-block decodeAudioData()
       fallback for AAC (mp4a.*) with zero external dependencies and flat RAM on multi-GB files. */
(() => {
  "use strict";

  const AAC_SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000,
    24000, 22050, 16000, 12000, 11025, 8000, 7350,
  ];
  const CHANNEL_CONFIG_TO_COUNT = [0, 1, 2, 3, 4, 5, 6, 8];

  const IGNORED_CODEC_PREFIXES = [
    "tmcd", "subt", "sbtl", "text", "tx3g", "meta", "hint", "clcp", "c608", "c708", "rtp ",
  ];

  const VALID_TOP_LEVEL_MP4_TYPES = new Set([
    "ftyp", "moov", "mdat", "free", "skip", "wide", "pnot", "uuid", "meta", "udta",
    "moof", "mfra", "sidx", "styp", "pdin", "prft", "emsg", "junk", "pict",
  ]);

  /* ---------- 1. Safe Binary Copy, Sample Validation & Batched File Fallback ---------- */
  /**
   * Accepts ONLY a non-empty ArrayBuffer or ArrayBufferView (rejecting undefined, null,
   * plain objects, detached buffers, or 0-byte views) and returns an owned Uint8Array
   * honoring byteOffset/byteLength. Returns null otherwise.
   */
  function toValidByteView(raw) {
    if (!raw) return null;
    try {
      if (ArrayBuffer.isView(raw)) {
        if (!raw.buffer || raw.byteLength <= 0) return null;
        if (raw.buffer.byteLength < raw.byteOffset + raw.byteLength) return null;
        return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
      }
      if (raw instanceof ArrayBuffer) {
        if (raw.byteLength <= 0) return null;
        return new Uint8Array(raw).slice();
      }
    } catch {
      return null;
    }
    return null;
  }

  function toOwnedUint8Array(bufOrView) {
    const valid = toValidByteView(bufOrView);
    if (valid) return valid;
    if (Array.isArray(bufOrView) && bufOrView.length > 0) {
      return new Uint8Array(bufOrView);
    }
    return null;
  }

  /**
   * Detaches an MP4Box sample object onto a fresh plain object with an owned Uint8Array `data`
   * BEFORE mp4box.releaseUsedSamples() mutates the internal sample's `.data = null`!
   */
  function detachMp4Sample(sample) {
    if (!sample || typeof sample !== "object") return null;
    return {
      number: sample.number,
      cts: sample.cts,
      dts: sample.dts,
      duration: sample.duration,
      is_sync: sample.is_sync,
      offset: sample.offset,
      size: sample.size,
      data: toValidByteView(sample.data),
    };
  }

  function describeInvalidSample(sample, index = -1) {
    const type = sample && typeof sample === "object" ? typeof sample.data : typeof sample;
    const keys = sample && typeof sample === "object" ? Object.keys(sample).join(",") : "";
    return `sample[${index}] invalid data (typeof=${type}, offset=${sample?.offset}, size=${sample?.size}, number=${sample?.number}, keys=[${keys}])`;
  }

  function canHydrateSampleFromFile(sample, fileOrBlob) {
    return Boolean(
      fileOrBlob
      && typeof fileOrBlob.slice === "function"
      && sample
      && Number.isFinite(Number(sample.offset))
      && Number(sample.offset) >= 0
      && Number.isFinite(Number(sample.size))
      && Number(sample.size) > 0,
    );
  }

  /**
   * Resolves valid Uint8Array bytes for `samples[startIdx .. startIdx + count - 1]`.
   * Uses `toValidByteView(sample.data)` when present; for any sample whose `data` is missing
   * but `offset`/`size` are valid, merges contiguous/nearby byte ranges (<= 64 KB gap,
   * <= 4 MB per slice) and reads them directly from the original File/Blob with flat RAM.
   */
  async function resolveSampleBytesRange(fileOrBlob, samples, startIdx, count, {
    maxReadChunkBytes = 4 * 1024 * 1024,
    mergeGapBytes = 64 * 1024,
    signal = null,
  } = {}) {
    const total = Math.max(0, Math.min(count, samples.length - startIdx));
    const result = new Array(total).fill(null);
    const missing = [];

    for (let i = 0; i < total; i += 1) {
      const s = samples[startIdx + i];
      const existing = toValidByteView(s?.data);
      if (existing) {
        result[i] = existing;
      } else if (canHydrateSampleFromFile(s, fileOrBlob)) {
        missing.push({
          localIdx: i,
          offset: Number(s.offset),
          size: Number(s.size),
        });
      }
    }

    if (missing.length === 0) return result;

    // Sort by file offset and coalesce nearby samples into bounded <= 4 MB File.slice() reads
    missing.sort((a, b) => a.offset - b.offset);
    const maxChunk = Math.max(256 * 1024, Number(maxReadChunkBytes) || 4 * 1024 * 1024);
    const gapCap = Math.max(0, Number(mergeGapBytes) || 64 * 1024);
    const fileSize = Number(fileOrBlob.size || Infinity);

    let cursor = 0;
    while (cursor < missing.length) {
      if (signal && signal.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.aborted = true;
        throw abortErr;
      }
      const runStart = missing[cursor].offset;
      let runEnd = missing[cursor].offset + missing[cursor].size;
      const runItems = [missing[cursor]];
      cursor += 1;

      while (cursor < missing.length) {
        const next = missing[cursor];
        const nextEnd = next.offset + next.size;
        const proposedEnd = Math.max(runEnd, nextEnd);
        if (next.offset - runEnd <= gapCap && proposedEnd - runStart <= maxChunk) {
          runEnd = proposedEnd;
          runItems.push(next);
          cursor += 1;
        } else {
          break;
        }
      }

      const clampedEnd = Math.min(fileSize, runEnd);
      if (clampedEnd <= runStart) continue;
      const ab = await fileOrBlob.slice(runStart, clampedEnd).arrayBuffer();
      const bufView = new Uint8Array(ab);

      for (const item of runItems) {
        const relStart = item.offset - runStart;
        const relEnd = relStart + item.size;
        if (relStart >= 0 && relEnd <= bufView.byteLength && item.size > 0) {
          result[item.localIdx] = bufView.slice(relStart, relEnd);
        }
      }
    }

    return result;
  }

  function bytesToHex(bytes, maxLen = 16) {
    const u8 = toOwnedUint8Array(bytes);
    if (!u8 || u8.byteLength === 0) return "none";
    const cap = Math.min(u8.byteLength, maxLen);
    const parts = [];
    for (let i = 0; i < cap; i += 1) {
      parts.push(u8[i].toString(16).padStart(2, "0"));
    }
    return u8.byteLength > cap ? `${parts.join("")}…(${u8.byteLength}B)` : parts.join("");
  }

  function isAacCodec(codec) {
    const c = String(codec || "").trim().toLowerCase();
    return c === "mp4a" || /^mp4a\.40(?:\.|$)/i.test(c) || c === "aac";
  }

  /* ---------- 2. Robust MPEG-4 esds & QuickTime wave DecoderSpecificInfo (tag 0x05) ---------- */
  function readDescriptorLength(bytes, pos, limit) {
    let len = 0;
    let cursor = pos;
    let count = 0;
    while (cursor < limit && count < 4) {
      const b = bytes[cursor];
      cursor += 1;
      count += 1;
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return { length: len, nextPos: cursor };
  }

  function parseDescriptorRangeForDsi(bytes, start, end, depth = 0) {
    if (depth > 8 || start >= end) return null;
    let pos = start;
    while (pos + 2 <= end) {
      const tag = bytes[pos];
      pos += 1;
      const { length, nextPos } = readDescriptorLength(bytes, pos, end);
      pos = nextPos;
      if (length <= 0 || pos >= end) break;
      const descEnd = Math.min(end, pos + length);

      if (tag === 0x05) {
        // DecoderSpecificInfo (AudioSpecificConfig)
        return bytes.slice(pos, descEnd);
      }
      if (tag === 0x03) {
        // ES_Descriptor: ES_ID(2) + flags(1) + optional fields + child descriptors
        if (pos + 3 <= descEnd) {
          const flags = bytes[pos + 2];
          let childPos = pos + 3;
          if (flags & 0x80) childPos += 2; // dependsOn_ES_ID
          if (flags & 0x40 && childPos < descEnd) {
            const urlLen = bytes[childPos];
            childPos += 1 + urlLen;
          }
          if (flags & 0x20) childPos += 2; // OCR_ES_Id
          const nested = parseDescriptorRangeForDsi(bytes, childPos, descEnd, depth + 1);
          if (nested && nested.byteLength > 0) return nested;
        }
      } else if (tag === 0x04) {
        // DecoderConfigDescriptor: 13 fixed header bytes + child descriptors
        if (pos + 13 < descEnd) {
          const nested = parseDescriptorRangeForDsi(bytes, pos + 13, descEnd, depth + 1);
          if (nested && nested.byteLength > 0) return nested;
        }
      }
      pos = descEnd;
    }
    return null;
  }

  /**
   * Parses raw `esds` payload (with or without 4-byte full-box version+flags, or even a full
   * box header containing "esds" fourCC) and extracts the exact owned Uint8Array for tag 0x05.
   */
  function parseEsdsBufferForDsi(rawBufOrView) {
    const bytes = toOwnedUint8Array(rawBufOrView);
    if (!bytes || bytes.byteLength < 4) return null;

    // 1. Direct descriptor stream (starts with ES_Descriptor 0x03, DecoderConfig 0x04, or DSI 0x05)
    if (bytes[0] === 0x03 || bytes[0] === 0x04 || bytes[0] === 0x05) {
      const direct = parseDescriptorRangeForDsi(bytes, 0, bytes.byteLength, 0);
      if (direct && direct.byteLength > 0) return direct;
    }

    // 2. FullBox payload: 4-byte version+flags (usually 00 00 00 00) followed by tag 0x03
    if (bytes.byteLength >= 8 && (bytes[4] === 0x03 || bytes[4] === 0x04 || bytes[4] === 0x05)) {
      const fullBox = parseDescriptorRangeForDsi(bytes, 4, bytes.byteLength, 0);
      if (fullBox && fullBox.byteLength > 0) return fullBox;
    }

    // 3. Scan for embedded "esds" fourCC (e.g. inside QuickTime MOV `wave` atom)
    for (let i = 0; i + 12 < bytes.byteLength; i += 1) {
      if (bytes[i] === 0x65 && bytes[i + 1] === 0x73 && bytes[i + 2] === 0x64 && bytes[i + 3] === 0x73) {
        // Skip "esds" (4B) + version/flags (4B)
        const dsi = parseDescriptorRangeForDsi(bytes, i + 8, bytes.byteLength, 0);
        if (dsi && dsi.byteLength > 0) return dsi;
      }
    }
    return null;
  }

  function findAudioDecoderSpecificInfo(node, depth = 0) {
    if (!node || typeof node !== "object" || depth > 8) return null;
    if (node.tag === 5 && node.data) {
      const owned = toOwnedUint8Array(node.data);
      if (owned && owned.byteLength > 0) return owned;
    }
    if (Array.isArray(node.descs)) {
      for (const child of node.descs) {
        const found = findAudioDecoderSpecificInfo(child, depth + 1);
        if (found) return found;
      }
    }
    if (node.esd) {
      const fromEsd = findAudioDecoderSpecificInfo(node.esd, depth + 1);
      if (fromEsd) return fromEsd;
    }
    return null;
  }

  function scanBoxTreeForAudioDsi(box, depth = 0) {
    if (!box || typeof box !== "object" || depth > 6) return null;
    if (box.esd) {
      const dsi = findAudioDecoderSpecificInfo(box.esd, 0);
      if (dsi && dsi.byteLength > 0) return dsi;
    }
    if (box.esds) {
      const dsi = scanBoxTreeForAudioDsi(box.esds, depth + 1);
      if (dsi && dsi.byteLength > 0) return dsi;
    }
    if (box.type === "esds" || box.type === "wave") {
      if (box.data) {
        const parsed = parseEsdsBufferForDsi(box.data);
        if (parsed && parsed.byteLength > 0) return parsed;
      }
      const DataStreamCtor = (typeof window !== "undefined" && (window.DataStream || window.MP4Box?.DataStream)) || null;
      if (typeof box.write === "function" && DataStreamCtor) {
        try {
          const stream = new DataStreamCtor(undefined, 0, DataStreamCtor.BIG_ENDIAN);
          box.write(stream);
          const totalLen = stream.position || stream.byteLength || stream.buffer.byteLength;
          if (totalLen > 8) {
            const raw = new Uint8Array(stream.buffer, 0, totalLen).slice();
            const parsed = parseEsdsBufferForDsi(raw);
            if (parsed && parsed.byteLength > 0) return parsed;
          }
        } catch { /* ignore */ }
      }
    }
    if (Array.isArray(box.boxes)) {
      for (const child of box.boxes) {
        const found = scanBoxTreeForAudioDsi(child, depth + 1);
        if (found && found.byteLength > 0) return found;
      }
    }
    return null;
  }

  function extractAudioCodecDescription(mp4boxFile, trackId) {
    if (!mp4boxFile || typeof mp4boxFile.getTrackById !== "function" || trackId == null) {
      return undefined;
    }
    const trak = mp4boxFile.getTrackById(trackId);
    const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;

      // 1. Standard MP4 esds / QuickTime MOV nested wave->esds
      const fromEsds = scanBoxTreeForAudioDsi(entry, 0);
      if (fromEsds && fromEsds.byteLength > 0) return fromEsds;

      // 2. Opus dOps box
      if (entry.dOps && typeof entry.dOps.write === "function") {
        const DataStreamCtor = (typeof window !== "undefined" && (window.DataStream || window.MP4Box?.DataStream)) || null;
        if (DataStreamCtor) {
          try {
            const stream = new DataStreamCtor(undefined, 0, DataStreamCtor.BIG_ENDIAN);
            entry.dOps.write(stream);
            const len = Math.max(0, (stream.position || stream.byteLength || stream.buffer.byteLength) - 8);
            if (len > 0) return new Uint8Array(stream.buffer, 8, len).slice();
          } catch { /* ignore */ }
        }
      }
    }
    return undefined;
  }

  /* ---------- 3. AudioSpecificConfig (ISO/IEC 14496-3) Parse & Synthesize ---------- */
  function findNearestAacFreqIndex(sampleRate) {
    const sr = Number(sampleRate) || 48000;
    const exact = AAC_SAMPLE_RATES.indexOf(sr);
    if (exact >= 0) return exact;
    let bestIdx = 3; // 48000 Hz default
    let bestDiff = Infinity;
    for (let i = 0; i < AAC_SAMPLE_RATES.length; i += 1) {
      const diff = Math.abs(AAC_SAMPLE_RATES[i] - sr);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function channelCountToAacConfig(channels) {
    const ch = Math.max(1, Math.round(Number(channels) || 2));
    if (ch >= 1 && ch <= 6) return ch;
    if (ch === 8) return 7;
    return 2;
  }

  function parseAudioSpecificConfig(bytesOrView) {
    const bytes = toOwnedUint8Array(bytesOrView);
    if (!bytes || bytes.byteLength < 2) return null;

    let bitPos = 0;
    const totalBits = bytes.byteLength * 8;
    const readBits = (n) => {
      if (bitPos + n > totalBits) return -1;
      let val = 0;
      for (let i = 0; i < n; i += 1) {
        const byteIdx = bitPos >> 3;
        const bitIdx = 7 - (bitPos & 7);
        val = (val << 1) | ((bytes[byteIdx] >> bitIdx) & 1);
        bitPos += 1;
      }
      return val;
    };

    let audioObjectType = readBits(5);
    if (audioObjectType === 31) {
      const ext = readBits(6);
      if (ext < 0) return null;
      audioObjectType = 32 + ext;
    }
    const samplingFrequencyIndex = readBits(4);
    if (samplingFrequencyIndex < 0) return null;

    let sampleRate = 0;
    if (samplingFrequencyIndex === 15) {
      sampleRate = readBits(24);
    } else if (samplingFrequencyIndex < AAC_SAMPLE_RATES.length) {
      sampleRate = AAC_SAMPLE_RATES[samplingFrequencyIndex];
    }
    const channelConfiguration = readBits(4);
    if (channelConfiguration < 0) return null;

    const numberOfChannels = channelConfiguration < CHANNEL_CONFIG_TO_COUNT.length
      ? CHANNEL_CONFIG_TO_COUNT[channelConfiguration]
      : 0;

    if (audioObjectType <= 0 || sampleRate < 7350 || sampleRate > 96000) {
      return null;
    }

    return {
      audioObjectType,
      samplingFrequencyIndex,
      sampleRate,
      channelConfiguration,
      numberOfChannels,
      isHeAac: audioObjectType === 5 || audioObjectType === 29,
      rawLength: bytes.byteLength,
    };
  }

  /**
   * Builds a clean standard 2-byte AAC-LC (audioObjectType = 2) AudioSpecificConfig.
   * Useful when Premiere Pro / Media Encoder writes extended or quirky esds descriptors.
   */
  function buildAacLcAudioSpecificConfig(sampleRate, numberOfChannels, audioObjectType = 2) {
    const aot = Math.max(1, Math.min(30, Number(audioObjectType) || 2));
    const freqIdx = findNearestAacFreqIndex(sampleRate);
    const chanCfg = channelCountToAacConfig(numberOfChannels);
    const b0 = ((aot & 0x1f) << 3) | ((freqIdx >> 1) & 0x07);
    const b1 = ((freqIdx & 0x01) << 7) | ((chanCfg & 0x0f) << 3);
    return new Uint8Array([b0, b1]);
  }

  /* ---------- 4. Smart Audio Track Filtering & Selection (Skips tmcd / Empty Tracks) ---------- */
  function isNonAudioOrIgnoredTrack(track) {
    if (!track || typeof track !== "object") return true;
    const type = String(track.type || "").trim().toLowerCase();
    if (type && type !== "audio") return true;
    const codec = String(track.codec || "").trim().toLowerCase();
    if (!codec) return true;
    for (const prefix of IGNORED_CODEC_PREFIXES) {
      if (codec.startsWith(prefix)) return true;
    }
    const name = String(track.name || "").trim().toLowerCase();
    if (name.includes("timecode") && !track.audio) return true;
    return false;
  }

  function scoreAudioTrack(track, preferredTrackId = null) {
    let score = 0;
    if (preferredTrackId != null && String(track.id) === String(preferredTrackId)) score += 10000;
    const nbSamples = Number(track.nb_samples) || 0;
    if (nbSamples > 0) score += 200;
    const codec = String(track.codec || "").trim().toLowerCase();
    if (isAacCodec(codec)) score += 120;
    else if (codec.startsWith("opus") || codec === "mp3" || codec === "mp4a.6b" || codec === "mp4a.69") score += 90;
    const ch = Number(track.audio?.channel_count) || 0;
    if (ch === 2) score += 45;
    else if (ch === 1) score += 25;
    else if (ch > 2) score += 20;
    const sr = Number(track.audio?.sample_rate) || 0;
    if (sr === 48000 || sr === 44100) score += 30;
    else if (sr >= 16000) score += 15;
    // Prefer track with most audio samples / duration
    score += Math.min(100, Math.log10(Math.max(1, nbSamples)) * 15);
    return score;
  }

  function selectBestAudioTrack(info, { preferredTrackId = null } = {}) {
    const rawList = Array.isArray(info?.audioTracks) ? info.audioTracks : [];
    const validTracks = [];
    const skippedTracks = [];

    for (const t of rawList) {
      if (isNonAudioOrIgnoredTrack(t)) {
        skippedTracks.push({ id: t?.id, codec: t?.codec, reason: "non_audio_or_tmcd" });
        continue;
      }
      validTracks.push(t);
    }

    // Filter out 0-sample tracks if at least one track actually has samples
    const withSamples = validTracks.filter((t) => (Number(t.nb_samples) || 0) > 0);
    const pool = withSamples.length > 0 ? withSamples : validTracks;
    if (withSamples.length > 0) {
      for (const t of validTracks) {
        if ((Number(t.nb_samples) || 0) <= 0) {
          skippedTracks.push({ id: t.id, codec: t.codec, reason: "zero_samples" });
        }
      }
    }

    if (pool.length === 0) {
      return { selectedTrack: null, validTracks: [], skippedTracks };
    }

    const sorted = [...pool].sort((a, b) => {
      const diff = scoreAudioTrack(b, preferredTrackId) - scoreAudioTrack(a, preferredTrackId);
      if (diff !== 0) return diff;
      const nbDiff = (Number(b.nb_samples) || 0) - (Number(a.nb_samples) || 0);
      if (nbDiff !== 0) return nbDiff;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });

    return {
      selectedTrack: sorted[0],
      validTracks: sorted,
      skippedTracks,
    };
  }

  /* ---------- 5. Ordered WebCodecs AudioDecoder Probing & Diagnostics ---------- */
  function normalizeCodecString(rawCodec, asc) {
    const c = String(rawCodec || "").trim();
    if (!c || c.toLowerCase() === "mp4a") {
      if (asc?.isHeAac) return "mp4a.40.5";
      return "mp4a.40.2";
    }
    if (c.toLowerCase() === "mp4a.40.02") return "mp4a.40.2";
    if (c.toLowerCase() === "mp4a.40.05") return "mp4a.40.5";
    return c;
  }

  async function probeAudioDecoderConfig({ track, description = undefined, AudioDecoderCtor = null } = {}) {
    const Dec = AudioDecoderCtor || (typeof window !== "undefined" ? window.AudioDecoder : null);
    const ownedDesc = toOwnedUint8Array(description);
    const asc = ownedDesc ? parseAudioSpecificConfig(ownedDesc) : null;

    const headerRate = Math.max(8000, Number(track?.audio?.sample_rate || track?.timescale || 48000));
    const headerChannels = Math.max(1, Number(track?.audio?.channel_count || 2));
    const ascRate = asc?.sampleRate || headerRate;
    const ascChannels = (asc && asc.numberOfChannels > 0) ? asc.numberOfChannels : headerChannels;
    const rawCodec = String(track?.codec || "").trim() || "mp4a.40.2";
    const exactCodec = normalizeCodecString(rawCodec, asc);
    const aacLike = isAacCodec(rawCodec) || isAacCodec(exactCodec);

    const diagnostics = {
      trackId: track?.id ?? null,
      rawCodec,
      exactCodec,
      headerSampleRate: headerRate,
      headerChannels,
      ascSampleRate: asc?.sampleRate || null,
      ascChannels: asc?.numberOfChannels || null,
      ascObjectType: asc?.audioObjectType || null,
      hasDescription: Boolean(ownedDesc && ownedDesc.byteLength > 0),
      descriptionHex: bytesToHex(ownedDesc),
      descriptionLength: ownedDesc ? ownedDesc.byteLength : 0,
      attempts: [],
      decoderError: null,
    };

    if (typeof Dec !== "function") {
      return { supported: false, config: null, label: null, asc, diagnostics };
    }

    const candidates = [];
    const seenKeys = new Set();
    const addCandidate = (label, codec, sampleRate, numberOfChannels, desc) => {
      const d = desc ? toOwnedUint8Array(desc) : null;
      const key = `${codec}|${sampleRate}|${numberOfChannels}|${d ? bytesToHex(d, 32) : "none"}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      candidates.push({
        label,
        config: {
          codec,
          sampleRate: Math.max(8000, Math.round(Number(sampleRate) || 48000)),
          numberOfChannels: Math.max(1, Math.round(Number(numberOfChannels) || 2)),
          ...(d && d.byteLength > 0 ? { description: d } : {}),
        },
      });
    };

    // 1. Exact codec + extracted esds description + ASC-derived (then header) sampleRate/channels
    if (ownedDesc) {
      addCandidate("exact+esds+asc", exactCodec, ascRate, ascChannels, ownedDesc);
      if (headerRate !== ascRate || headerChannels !== ascChannels) {
        addCandidate("exact+esds+hdr", exactCodec, headerRate, headerChannels, ownedDesc);
      }
    }

    // 2. Clean 2-byte synthesized AAC-LC AudioSpecificConfig (crucial for Premiere 5-byte/extended esds)
    if (aacLike) {
      const synthAsc = buildAacLcAudioSpecificConfig(ascRate, ascChannels, 2);
      addCandidate("aac_lc+synth2b+asc", "mp4a.40.2", ascRate, ascChannels, synthAsc);
      if (headerRate !== ascRate || headerChannels !== ascChannels) {
        const synthHdr = buildAacLcAudioSpecificConfig(headerRate, headerChannels, 2);
        addCandidate("aac_lc+synth2b+hdr", "mp4a.40.2", headerRate, headerChannels, synthHdr);
      }
      // Also try first 2 bytes of esds if Premiere wrote a 5+ byte extended descriptor
      if (ownedDesc && ownedDesc.byteLength > 2) {
        addCandidate("aac_lc+esds2b", "mp4a.40.2", ascRate, ascChannels, ownedDesc.slice(0, 2));
      }
    }

    // 3. Without description (some Chromium builds decode raw AAC / Opus without description)
    addCandidate("exact+nodesc+asc", exactCodec, ascRate, ascChannels, null);
    if (aacLike && exactCodec !== "mp4a.40.2") {
      addCandidate("aac_lc+nodesc", "mp4a.40.2", ascRate, ascChannels, null);
    }
    if (headerRate !== ascRate || headerChannels !== ascChannels) {
      addCandidate("exact+nodesc+hdr", exactCodec, headerRate, headerChannels, null);
    }

    // 4. HE-AAC (mp4a.40.5) fallback where applicable
    if (aacLike) {
      if (ownedDesc) addCandidate("he_aac+esds", "mp4a.40.5", ascRate, ascChannels, ownedDesc);
      const synthHe = buildAacLcAudioSpecificConfig(ascRate, ascChannels, 5);
      addCandidate("he_aac+synth2b", "mp4a.40.5", ascRate, ascChannels, synthHe);
      addCandidate("he_aac+nodesc", "mp4a.40.5", ascRate, ascChannels, null);
    }

    // 5. >2 channels fallback (e.g. Premiere 4ch / 5.1 where browser prefers header or ASC count)
    if (aacLike && (ascChannels > 2 || headerChannels > 2)) {
      const chHigh = Math.max(ascChannels, headerChannels);
      addCandidate("multich+synth2b", "mp4a.40.2", ascRate, chHigh, buildAacLcAudioSpecificConfig(ascRate, chHigh, 2));
      addCandidate("multich+nodesc", "mp4a.40.2", ascRate, chHigh, null);
    }

    for (const cand of candidates) {
      try {
        const res = await Dec.isConfigSupported(cand.config);
        const supported = Boolean(res && res.supported);
        diagnostics.attempts.push({
          label: cand.label,
          codec: cand.config.codec,
          sampleRate: cand.config.sampleRate,
          numberOfChannels: cand.config.numberOfChannels,
          hasDescription: Boolean(cand.config.description),
          supported,
        });
        if (supported) {
          if (typeof console !== "undefined" && typeof console.debug === "function") {
            console.debug("[ClipFlowMp4Audio] AudioDecoder config matched:", cand.label, {
              trackId: diagnostics.trackId,
              codec: cand.config.codec,
              sampleRate: cand.config.sampleRate,
              numberOfChannels: cand.config.numberOfChannels,
              descHex: bytesToHex(cand.config.description),
            });
          }
          return {
            supported: true,
            config: res.config || cand.config,
            label: cand.label,
            asc,
            diagnostics,
          };
        }
      } catch (err) {
        diagnostics.attempts.push({
          label: cand.label,
          codec: cand.config.codec,
          sampleRate: cand.config.sampleRate,
          numberOfChannels: cand.config.numberOfChannels,
          hasDescription: Boolean(cand.config.description),
          supported: false,
          error: String(err?.message || err),
        });
      }
    }

    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn("[ClipFlowMp4Audio] All WebCodecs AudioDecoder configs rejected:", diagnostics);
    }
    return { supported: false, config: null, label: null, asc, diagnostics };
  }

  function formatAudioDiagnosticSummary(diag, lang = "it") {
    if (!diag) return "";
    const sr = diag.ascSampleRate || diag.headerSampleRate || "?";
    const ch = diag.ascChannels || diag.headerChannels || "?";
    const descState = diag.hasDescription ? `${diag.descriptionLength}B (${diag.descriptionHex})` : "none";
    const parts = [
      `track=#${diag.trackId ?? "?"}`,
      `codec=${diag.rawCodec || "?"}`,
      `${sr}Hz`,
      `${ch}ch`,
      `esds=${descState}`,
    ];
    const l1 = diag.l1Error || diag.decoderError;
    const l2 = diag.l2Error || diag.adtsError;
    const l3 = diag.l3Error || diag.wasmError;
    if (l1) parts.push(`L1=${l1}`);
    if (l2) parts.push(`L2=${l2}`);
    if (l3) parts.push(`L3=${l3}`);
    const detail = parts.join(" | ");
    if (lang === "ar") return `تفاصيل تقنية: ${detail}`;
    if (lang === "en") return `Technical details: ${detail}`;
    return `Dettagli tecnici: ${detail}`;
  }

  /* ---------- 6. Fast Top-Level MP4 Box Scanner (Locates moov-at-end in <1 KB I/O) ---------- */
  function isPrintableFourCC(bytes, offset) {
    for (let i = 0; i < 4; i += 1) {
      const c = bytes[offset + i];
      if (c < 0x20 || c > 0x7e) return false;
    }
    return true;
  }

  async function scanMp4TopLevelBoxes(fileOrBlob, { signal = null, maxBoxes = 128 } = {}) {
    const empty = { isMp4: false, boxes: [], ftyp: null, moov: null, mdatBoxes: [], moovAtEnd: false, bytesScanned: 0 };
    if (!fileOrBlob || typeof fileOrBlob.slice !== "function") return empty;
    const totalSize = Number(fileOrBlob.size || 0);
    if (totalSize < 16) return empty;

    const boxes = [];
    let offset = 0;
    let bytesScanned = 0;

    while (offset + 8 <= totalSize && boxes.length < maxBoxes) {
      if (signal && signal.aborted) break;
      const readLen = Math.min(16, totalSize - offset);
      const ab = await fileOrBlob.slice(offset, offset + readLen).arrayBuffer();
      bytesScanned += ab.byteLength;
      if (ab.byteLength < 8) break;

      const u8 = new Uint8Array(ab);
      if (!isPrintableFourCC(u8, 4)) break;
      const view = new DataView(ab);
      let boxSize = view.getUint32(0, false);
      const type = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
      let headerSize = 8;

      if (boxSize === 1) {
        if (ab.byteLength < 16) break;
        const hi = view.getUint32(8, false);
        const lo = view.getUint32(12, false);
        boxSize = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = totalSize - offset;
      }

      if (!Number.isFinite(boxSize) || boxSize < headerSize || offset + boxSize > totalSize + 16) {
        break;
      }
      // First box of any MP4/MOV/M4V must be a known ISO BMFF top-level box
      if (boxes.length === 0 && !VALID_TOP_LEVEL_MP4_TYPES.has(type)) {
        return empty;
      }

      boxes.push({
        type,
        offset,
        size: Math.min(boxSize, totalSize - offset),
        headerSize,
      });
      offset += boxSize;
    }

    const ftyp = boxes.find((b) => b.type === "ftyp") || null;
    const moov = boxes.find((b) => b.type === "moov") || null;
    const mdatBoxes = boxes.filter((b) => b.type === "mdat");
    const firstMdat = mdatBoxes[0] || null;
    const isMp4 = Boolean(ftyp || moov || (boxes.length > 0 && firstMdat));
    const moovAtEnd = Boolean(moov && firstMdat && moov.offset > firstMdat.offset);

    return { isMp4, boxes, ftyp, moov, mdatBoxes, moovAtEnd, bytesScanned };
  }

  /**
   * Feeds a non-Fast-Start MP4 (`moov` after `mdat`) to MP4Box without loading `mdat` into RAM first:
   *  1. Feeds non-mdat boxes before `moov` + ONLY the 8/16-byte header of each `mdat` before `moov`.
   *  2. Feeds `moov` in bounded `chunkSize` slices -> `onReady` fires immediately!
   *  3. Streams `mdat` payload slices (`mdat.offset + mdat.headerSize .. mdat.offset + mdat.size`)
   *     so 100% of samples are extracted even on multi-GB Premiere exports.
   */
  async function feedMp4MoovAtEndInChunks({
    fileOrBlob,
    mp4box,
    scan,
    chunkSize = 4 * 1024 * 1024,
    signal = null,
    onProgress = null,
    shouldStop = null,
  }) {
    const safeChunk = Math.max(256 * 1024, Math.min(4 * 1024 * 1024, Number(chunkSize) || 4 * 1024 * 1024));
    const totalSize = Math.max(1, Number(fileOrBlob.size || 1));
    let bytesFed = 0;
    let chunksRead = 0;

    const feedRange = async (start, len) => {
      let pos = 0;
      while (pos < len) {
        if (signal && signal.aborted) return;
        if (shouldStop && shouldStop()) return;
        const step = Math.min(safeChunk, len - pos);
        let buf = await fileOrBlob.slice(start + pos, start + pos + step).arrayBuffer();
        buf.fileStart = start + pos;
        mp4box.appendBuffer(buf);
        buf = null;
        pos += step;
        bytesFed += step;
        chunksRead += 1;
        if (onProgress) onProgress(Math.min(1, bytesFed / totalSize));
      }
    };

    // 1. Pre-moov boxes: full non-mdat boxes + tiny header-only of pre-moov mdat boxes
    for (const box of scan.boxes) {
      if (box.offset >= scan.moov.offset) break;
      if (shouldStop && shouldStop()) return { chunksRead };
      if (box.type === "mdat") {
        await feedRange(box.offset, box.headerSize);
      } else {
        await feedRange(box.offset, box.size);
      }
    }

    // 2. Feed moov so MP4Box fires onReady with complete sample tables immediately
    await feedRange(scan.moov.offset, scan.moov.size);
    if (shouldStop && shouldStop()) return { chunksRead };

    // 3. Stream mdat payloads (skipping header already fed for pre-moov mdat boxes)
    for (const md of scan.mdatBoxes) {
      if (shouldStop && shouldStop()) break;
      const startOff = md.offset < scan.moov.offset ? (md.offset + md.headerSize) : md.offset;
      const remLen = Math.max(0, (md.offset + md.size) - startOff);
      if (remLen > 0) {
        await feedRange(startOff, remLen);
      }
    }

    return { chunksRead };
  }

  /* ---------- 7. Level 2: Pure-JS 7-Byte ADTS Header & Streaming decodeAudioData Fallback ---------- */
  /**
   * Builds a 7-byte MPEG-4 ADTS header (ISO/IEC 13818-7, protection_absent = 1, no CRC)
   * for a single raw AAC Access Unit.
   */
  function buildAdtsHeader(frameByteLength, { profile = 2, sampleRate = 48000, channels = 2 } = {}) {
    const payloadLen = Math.max(0, Math.round(Number(frameByteLength) || 0));
    const fullFrameLen = Math.min(8191, payloadLen + 7);
    const profileIndex = Math.max(0, Math.min(3, (Number(profile) || 2) - 1)); // AAC-LC = 2 -> index 1
    const freqIndex = findNearestAacFreqIndex(sampleRate);
    const chanCfg = channelCountToAacConfig(channels);

    const hdr = new Uint8Array(7);
    hdr[0] = 0xff;
    hdr[1] = 0xf1; // 1111 (syncword) | 0 (MPEG-4) | 00 (layer) | 1 (no CRC)
    hdr[2] = ((profileIndex & 0x03) << 6) | ((freqIndex & 0x0f) << 2) | ((chanCfg >> 2) & 0x01);
    hdr[3] = ((chanCfg & 0x03) << 6) | ((fullFrameLen >> 11) & 0x03);
    hdr[4] = (fullFrameLen >> 3) & 0xff;
    hdr[5] = ((fullFrameLen & 0x07) << 5) | 0x1f;
    hdr[6] = 0xfc;
    return hdr;
  }

  function hasAdtsSyncword(frameBytes) {
    return Boolean(
      frameBytes
      && frameBytes.byteLength >= 7
      && frameBytes[0] === 0xff
      && (frameBytes[1] & 0xf0) === 0xf0,
    );
  }

  /**
   * Groups raw AAC samples into bounded time blocks (default 90s each, ~1-2 MB) wrapped with
   * 7-byte ADTS headers so Web Audio `decodeAudioData()` can decode multi-GB Premiere exports
   * block-by-block with flat memory and ZERO 120 MB whole-file limit!
   */
  function wrapAacSamplesToAdtsBlocks(samples, {
    timescale = 48000,
    sampleRate = 48000,
    channels = 2,
    profile = 2,
    blockDurationSeconds = 90,
  } = {}) {
    if (!Array.isArray(samples) || samples.length === 0) return [];
    const ts = Math.max(1, Number(timescale) || Number(sampleRate) || 48000);
    const maxBlockDur = Math.max(10, Number(blockDurationSeconds) || 90);
    const blocks = [];

    let cursor = 0;
    while (cursor < samples.length) {
      const blockStartIdx = cursor;
      let blockDurSec = 0;
      let totalBytes = 0;
      const firstStartSec = (Number(samples[cursor]?.cts) || 0) / ts;
      let lastEndSec = firstStartSec;

      while (cursor < samples.length) {
        const s = samples[cursor];
        const raw = toValidByteView(s?.data);
        const durSec = Math.max(0, (Number(s?.duration) || 1024) / ts);
        if (raw && raw.byteLength > 0) {
          const alreadyAdts = hasAdtsSyncword(raw);
          totalBytes += alreadyAdts ? raw.byteLength : (raw.byteLength + 7);
        }
        blockDurSec += durSec;
        lastEndSec = ((Number(s?.cts) || 0) / ts) + durSec;
        cursor += 1;
        if (blockDurSec >= maxBlockDur || totalBytes >= 3 * 1024 * 1024) break;
      }

      if (totalBytes <= 0) continue;
      const out = new Uint8Array(totalBytes);
      let writeOff = 0;
      let count = 0;
      for (let i = blockStartIdx; i < cursor; i += 1) {
        const s = samples[i];
        const raw = toValidByteView(s?.data);
        if (!raw || raw.byteLength <= 0) continue;
        if (!hasAdtsSyncword(raw)) {
          const hdr = buildAdtsHeader(raw.byteLength, { profile, sampleRate, channels });
          out.set(hdr, writeOff);
          writeOff += 7;
        }
        out.set(raw, writeOff);
        writeOff += raw.byteLength;
        count += 1;
      }

      blocks.push({
        bytes: writeOff === out.byteLength ? out : out.subarray(0, writeOff),
        startSec: firstStartSec,
        endSec: lastEndSec,
        sampleCount: count,
      });
    }

    return blocks;
  }

  /**
   * Streams raw AAC samples through 7-byte ADTS blocks -> `OfflineAudioContext.decodeAudioData()`,
   * invoking `onBlockDecoded(audioBuffer, meta)` and immediately freeing each block from memory.
   * When `sample.data` is absent but `sample.offset`/`sample.size` are valid, transparently reads
   * sample bytes in bounded chunks directly from `fileOrBlob`!
   */
  async function decodeAacSamplesViaAdtsStreaming({
    samples,
    fileOrBlob = null,
    timescale = 48000,
    sampleRate = 48000,
    channels = 2,
    profile = 2,
    blockDurationSeconds = 90,
    onBlockDecoded,
    signal = null,
    onProgress = null,
  }) {
    const OfflineCtx = (typeof window !== "undefined" && (window.OfflineAudioContext || window.webkitOfflineAudioContext)) || null;
    const AudioCtx = (typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext)) || null;
    if (!OfflineCtx && !AudioCtx) {
      throw new Error("Web Audio API decodeAudioData non disponibile nel browser.");
    }
    if (!Array.isArray(samples) || samples.length === 0) {
      throw new Error("Nessun sample AAC valido da incapsulare in ADTS.");
    }

    // Partition sample indices into bounded ~90 s time windows (flat RAM even when reading from File)
    const ts = Math.max(1, Number(timescale) || Number(sampleRate) || 48000);
    const maxBlockDur = Math.max(10, Number(blockDurationSeconds) || 90);
    const windows = [];
    let cursor = 0;
    while (cursor < samples.length) {
      const startIdx = cursor;
      let durSec = 0;
      let estBytes = 0;
      const startSec = (Number(samples[cursor]?.cts) || 0) / ts;
      let endSec = startSec;
      while (cursor < samples.length) {
        const s = samples[cursor];
        const d = Math.max(0, (Number(s?.duration) || 1024) / ts);
        const sz = Number(s?.data?.byteLength || s?.size || 0);
        durSec += d;
        estBytes += sz + 7;
        endSec = ((Number(s?.cts) || 0) / ts) + d;
        cursor += 1;
        if (durSec >= maxBlockDur || estBytes >= 3 * 1024 * 1024) break;
      }
      windows.push({ startIdx, count: cursor - startIdx, startSec, endSec });
    }

    const decodeCtx = OfflineCtx
      ? new OfflineCtx(Math.max(1, Math.min(2, Number(channels) || 2)), 1, Math.max(8000, Number(sampleRate) || 48000))
      : new AudioCtx();

    let decodedBlocks = 0;
    try {
      for (let i = 0; i < windows.length; i += 1) {
        if (signal && signal.aborted) {
          const abortErr = new Error("Aborted");
          abortErr.aborted = true;
          throw abortErr;
        }
        const win = windows[i];
        const resolvedBytes = await resolveSampleBytesRange(fileOrBlob, samples, win.startIdx, win.count, { signal });
        let totalAdtsBytes = 0;
        for (let j = 0; j < resolvedBytes.length; j += 1) {
          const raw = resolvedBytes[j];
          if (!raw || raw.byteLength <= 0) continue;
          totalAdtsBytes += hasAdtsSyncword(raw) ? raw.byteLength : (raw.byteLength + 7);
        }
        if (totalAdtsBytes <= 0) continue;

        const out = new Uint8Array(totalAdtsBytes);
        let writeOff = 0;
        for (let j = 0; j < resolvedBytes.length; j += 1) {
          const raw = resolvedBytes[j];
          if (!raw || raw.byteLength <= 0) continue;
          if (!hasAdtsSyncword(raw)) {
            const hdr = buildAdtsHeader(raw.byteLength, { profile, sampleRate, channels });
            out.set(hdr, writeOff);
            writeOff += 7;
          }
          out.set(raw, writeOff);
          writeOff += raw.byteLength;
          resolvedBytes[j] = null;
        }

        const adtsBuf = out.buffer.slice(out.byteOffset, out.byteOffset + writeOff);
        let audioBuffer = await decodeCtx.decodeAudioData(adtsBuf);
        decodedBlocks += 1;
        if (typeof onBlockDecoded === "function") {
          await onBlockDecoded(audioBuffer, {
            blockIndex: i,
            totalBlocks: windows.length,
            startSec: win.startSec,
            endSec: win.endSec,
          });
        }
        audioBuffer = null;
        if (onProgress) onProgress((i + 1) / windows.length);
      }
      if (decodedBlocks === 0) {
        throw new Error(`Nessun sample AAC con byte validi (${describeInvalidSample(samples[0], 0)}).`);
      }
    } finally {
      if (!OfflineCtx && decodeCtx && typeof decodeCtx.close === "function") {
        try { await decodeCtx.close(); } catch { /* ignore */ }
      }
    }
  }

  /* ---------- 8. Multi-Channel WebCodecs AudioData Downmixers (Mono & Stereo, up to 7.1) ---------- */
  function readAudioDataPlanes(audioData) {
    const frames = audioData.numberOfFrames;
    const channels = Math.max(1, audioData.numberOfChannels || 1);
    const fmt = String(audioData.format || "f32-planar");
    const Ctor = fmt.startsWith("s16") ? Int16Array
      : fmt.startsWith("s32") ? Int32Array
        : fmt.startsWith("u8") ? Uint8Array
          : Float32Array;
    const scale = fmt.startsWith("s16") ? 1 / 32768
      : fmt.startsWith("s32") ? 1 / 2147483648
        : fmt.startsWith("u8") ? 1 / 128
          : 1;
    const bias = fmt.startsWith("u8") ? -128 : 0;
    const planes = Array.from({ length: channels }, () => new Float32Array(frames));

    if (fmt.endsWith("-planar")) {
      const tmp = new Ctor(frames);
      for (let ch = 0; ch < channels; ch += 1) {
        audioData.copyTo(tmp, { planeIndex: ch });
        const dst = planes[ch];
        for (let i = 0; i < frames; i += 1) dst[i] = (tmp[i] + bias) * scale;
      }
    } else {
      const inter = new Ctor(frames * channels);
      audioData.copyTo(inter, { planeIndex: 0 });
      for (let i = 0; i < frames; i += 1) {
        const base = i * channels;
        for (let ch = 0; ch < channels; ch += 1) {
          planes[ch][i] = (inter[base + ch] + bias) * scale;
        }
      }
    }
    return { planes, frames, channels };
  }

  function downmixAudioDataToMono(audioData) {
    const { planes, frames, channels } = readAudioDataPlanes(audioData);
    if (channels === 1) return planes[0];
    const mono = new Float32Array(frames);
    if (channels >= 6) {
      // ITU-R 5.1 / 7.1 mono speech-weighted downmix (skip LFE ch=3 to keep speech crisp)
      const fl = planes[0];
      const fr = planes[1];
      const c = planes[2];
      const bl = planes[4];
      const br = planes[5];
      const norm = 1 / (1 + 1 + 1.414 + 0.707 + 0.707);
      for (let i = 0; i < frames; i += 1) {
        mono[i] = (fl[i] + fr[i] + 1.414 * c[i] + 0.707 * (bl[i] + br[i])) * norm;
      }
      return mono;
    }
    const inv = 1 / channels;
    for (let i = 0; i < frames; i += 1) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch += 1) sum += planes[ch][i];
      mono[i] = sum * inv;
    }
    return mono;
  }

  function downmixAudioDataToStereo(audioData) {
    const { planes, frames, channels } = readAudioDataPlanes(audioData);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    if (channels === 1) {
      left.set(planes[0]);
      right.set(planes[0]);
      return { left, right, frames };
    }
    if (channels === 2) {
      left.set(planes[0]);
      right.set(planes[1]);
      return { left, right, frames };
    }
    if (channels === 4) {
      // Quad: FL, FR, BL, BR
      for (let i = 0; i < frames; i += 1) {
        left[i] = 0.5 * (planes[0][i] + planes[2][i]);
        right[i] = 0.5 * (planes[1][i] + planes[3][i]);
      }
      return { left, right, frames };
    }
    if (channels >= 6) {
      // 5.1 / 7.1 ITU-R BS.775 downmix: L = FL + 0.707*C + 0.707*BL, R = FR + 0.707*C + 0.707*BR
      const norm = 1 / (1 + 0.707 + 0.707);
      const fl = planes[0];
      const fr = planes[1];
      const c = planes[2];
      const bl = planes[4];
      const br = planes[5];
      for (let i = 0; i < frames; i += 1) {
        left[i] = (fl[i] + 0.707 * c[i] + 0.707 * bl[i]) * norm;
        right[i] = (fr[i] + 0.707 * c[i] + 0.707 * br[i]) * norm;
      }
      return { left, right, frames };
    }
    // 3-ch or 5-ch generic fallback
    for (let i = 0; i < frames; i += 1) {
      let l = planes[0][i];
      let r = planes[1][i];
      if (channels >= 3) {
        l += 0.707 * planes[2][i];
        r += 0.707 * planes[2][i];
      }
      left[i] = l / 1.707;
      right[i] = r / 1.707;
    }
    return { left, right, frames };
  }

  window.ClipFlowMp4Audio = {
    AAC_SAMPLE_RATES,
    CHANNEL_CONFIG_TO_COUNT,
    toValidByteView,
    toOwnedUint8Array,
    detachMp4Sample,
    describeInvalidSample,
    canHydrateSampleFromFile,
    resolveSampleBytesRange,
    bytesToHex,
    isAacCodec,
    parseEsdsBufferForDsi,
    findAudioDecoderSpecificInfo,
    extractAudioCodecDescription,
    parseAudioSpecificConfig,
    buildAacLcAudioSpecificConfig,
    isNonAudioOrIgnoredTrack,
    selectBestAudioTrack,
    probeAudioDecoderConfig,
    formatAudioDiagnosticSummary,
    scanMp4TopLevelBoxes,
    feedMp4MoovAtEndInChunks,
    buildAdtsHeader,
    hasAdtsSyncword,
    wrapAacSamplesToAdtsBlocks,
    decodeAacSamplesViaAdtsStreaming,
    downmixAudioDataToMono,
    downmixAudioDataToStereo,
  };
})();
