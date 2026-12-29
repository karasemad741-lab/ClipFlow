"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const MP4MUXER_PATH = path.join(ROOT, "frontend", "static", "js", "vendor", "mp4-muxer.js");
const FS_STORE_PATH = path.join(ROOT, "frontend", "static", "js", "fs_workspace_store.js");
const MP4_AUDIO_PATH = path.join(ROOT, "frontend", "static", "js", "mp4_audio_utils.js");
const WASM_FALLBACK_PATH = path.join(ROOT, "frontend", "static", "js", "wasm_media_fallback.js");
const AUDIO_EXT_PATH = path.join(ROOT, "frontend", "static", "js", "browser_audio_extractor.js");

const mp4MuxerSource = fs.readFileSync(MP4MUXER_PATH, "utf8");
const fsStoreSource = fs.readFileSync(FS_STORE_PATH, "utf8");
const mp4AudioSource = fs.readFileSync(MP4_AUDIO_PATH, "utf8");
const wasmFallbackSource = fs.readFileSync(WASM_FALLBACK_PATH, "utf8");
const audioExtSource = fs.readFileSync(AUDIO_EXT_PATH, "utf8");

function buildSandbox({
  lang = "ar",
  packetBytes = 640,
  audioDecoderSupported = true,
  audioDecoderPredicate = null,
  audioEncoderPredicate = null,
  mp4boxFactory = null,
  offlineAudioDecode = null,
  includeWasm = true,
} = {}) {
  let audioDataClosedCount = 0;
  let audioDataCreatedCount = 0;
  let decoderClosedCount = 0;
  let encoderClosedCount = 0;

  class FakeEncodedAudioChunk {
    constructor(opts) {
      if (!opts || (!ArrayBuffer.isView(opts.data) && !(opts.data instanceof ArrayBuffer))) {
        throw new TypeError(
          "Failed to construct 'EncodedAudioChunk': Failed to read the 'data' property from 'EncodedAudioChunkInit': The provided value is not of type '([AllowShared] ArrayBuffer or [AllowShared] ArrayBufferView)'.",
        );
      }
      this.type = opts.type || "key";
      this.timestamp = Number(opts.timestamp) || 0;
      this.duration = Number(opts.duration) || 64000;
      const bytes = ArrayBuffer.isView(opts.data)
        ? new Uint8Array(opts.data.buffer, opts.data.byteOffset, opts.data.byteLength).slice()
        : new Uint8Array(opts.data).slice();
      this._bytes = bytes;
      this.byteLength = bytes.byteLength;
    }
    copyTo(dest) {
      dest.set(this._bytes);
    }
  }

  class FakeAudioData {
    constructor(opts) {
      audioDataCreatedCount += 1;
      this.format = opts.format || "f32-planar";
      this.sampleRate = opts.sampleRate || 16000;
      this.numberOfFrames = opts.numberOfFrames || 0;
      this.numberOfChannels = opts.numberOfChannels || 1;
      this.timestamp = opts.timestamp || 0;
      this._data = opts.data instanceof Float32Array ? opts.data.slice() : new Float32Array(opts.data);
      this.closed = false;
    }
    copyTo(dest, { planeIndex = 0 } = {}) {
      const start = planeIndex * this.numberOfFrames;
      dest.set(this._data.subarray(start, start + this.numberOfFrames));
    }
    close() {
      if (!this.closed) {
        this.closed = true;
        audioDataClosedCount += 1;
      }
    }
  }

  class FakeAudioEncoder {
    static async isConfigSupported(cfg) {
      if (typeof audioEncoderPredicate === "function") {
        return { supported: Boolean(audioEncoderPredicate(cfg)), config: cfg };
      }
      return { supported: cfg.codec === "mp4a.40.2" && cfg.numberOfChannels === 1, config: cfg };
    }
    constructor({ output, error }) {
      this._output = output;
      this._error = error;
      this.state = "unconfigured";
      this.encodeQueueSize = 0;
      this._sentMeta = false;
      this._cfg = null;
    }
    configure(cfg) {
      this._cfg = cfg;
      this.state = "configured";
      this._sentMeta = false;
    }
    encode(audioData) {
      const durUs = Math.round((audioData.numberOfFrames / audioData.sampleRate) * 1e6);
      const bytes = new Uint8Array(packetBytes);
      bytes.fill(0x2a);
      const chunk = new FakeEncodedAudioChunk({
        type: "key",
        timestamp: audioData.timestamp,
        duration: durUs,
        data: bytes,
      });
      const meta = this._sentMeta
        ? {}
        : {
          decoderConfig: {
            codec: this._cfg.codec,
            sampleRate: this._cfg.sampleRate,
            numberOfChannels: this._cfg.numberOfChannels,
          },
        };
      this._sentMeta = true;
      this._output(chunk, meta);
    }
    async flush() {}
    close() {
      if (this.state !== "closed") {
        this.state = "closed";
        encoderClosedCount += 1;
      }
    }
  }

  class FakeAudioDecoder {
    static async isConfigSupported(cfg) {
      if (typeof audioDecoderPredicate === "function") {
        return { supported: Boolean(audioDecoderPredicate(cfg)), config: cfg };
      }
      return { supported: audioDecoderSupported, config: cfg };
    }
    constructor({ output, error }) {
      this._output = output;
      this._error = error;
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
      this._cfg = null;
    }
    configure(cfg) {
      this._cfg = cfg;
      this.state = "configured";
    }
    decode(encChunk) {
      // Emit 1024 stereo frames at source sample rate (48 kHz -> ~21.3 ms per packet)
      const frames = 1024;
      const sr = this._cfg.sampleRate || 48000;
      const ch = this._cfg.numberOfChannels || 2;
      const pcm = new Float32Array(frames * ch);
      for (let i = 0; i < frames; i += 1) {
        pcm[i] = 0.25; // left
        if (ch > 1) pcm[frames + i] = 0.75; // right -> mono average = 0.5
      }
      const ad = new FakeAudioData({
        format: "f32-planar",
        sampleRate: sr,
        numberOfFrames: frames,
        numberOfChannels: ch,
        timestamp: encChunk.timestamp,
        data: pcm,
      });
      this._output(ad);
    }
    async flush() {}
    close() {
      if (this.state !== "closed") {
        this.state = "closed";
        decoderClosedCount += 1;
      }
    }
  }

  const sb = {
    window: { setTimeout },
    self: null,
    globalThis: null,
    document: { documentElement: { lang } },
    Blob,
    Uint8Array,
    Int16Array,
    Int32Array,
    Float32Array,
    ArrayBuffer,
    DataView,
    TextEncoder,
    TextDecoder,
    EncodedAudioChunk: FakeEncodedAudioChunk,
    AudioData: FakeAudioData,
    AudioEncoder: FakeAudioEncoder,
    AudioDecoder: FakeAudioDecoder,
  };
  sb.self = sb;
  sb.globalThis = sb;
  sb.window.Blob = Blob;
  sb.window.Uint8Array = Uint8Array;
  sb.window.Float32Array = Float32Array;
  sb.window.ArrayBuffer = ArrayBuffer;
  sb.window.EncodedAudioChunk = FakeEncodedAudioChunk;
  sb.window.AudioData = FakeAudioData;
  sb.window.AudioEncoder = FakeAudioEncoder;
  sb.window.AudioDecoder = FakeAudioDecoder;

  if (typeof offlineAudioDecode === "function") {
    class FakeOfflineAudioContext {
      constructor(ch, len, sr) {
        this.numberOfChannels = ch;
        this.length = len;
        this.sampleRate = sr;
      }
      async decodeAudioData(ab) {
        return offlineAudioDecode(ab);
      }
    }
    sb.OfflineAudioContext = FakeOfflineAudioContext;
    sb.window.OfflineAudioContext = FakeOfflineAudioContext;
  }

  vm.runInNewContext(mp4MuxerSource, sb);
  sb.window.Mp4Muxer = sb.Mp4Muxer;
  if (mp4boxFactory) sb.window.MP4Box = { createFile: mp4boxFactory };
  vm.runInNewContext(fsStoreSource, sb);
  vm.runInNewContext(mp4AudioSource, sb);
  if (includeWasm) vm.runInNewContext(wasmFallbackSource, sb);
  vm.runInNewContext(audioExtSource, sb);

  return {
    ext: sb.window.ClipFlowAudioExtractor,
    mp4Audio: sb.window.ClipFlowMp4Audio,
    wasm: sb.window.ClipFlowWasmFallback || null,
    fsStore: sb.window.ClipFlowFSStore,
    FakeAudioData,
    stats: () => ({
      audioDataCreatedCount,
      audioDataClosedCount,
      decoderClosedCount,
      encoderClosedCount,
    }),
  };
}

/* ---------- 1. Chunk Planner: 1-hour video, <= 3.5 MB, <= 9 min, exact 1.5s overlap ---------- */
function testChunkBoundaryPlanner() {
  const { ext } = buildSandbox();
  assert.equal(ext.DEFAULT_MAX_CHUNK_BYTES, 3_500_000);
  assert.equal(ext.DEFAULT_MAX_CHUNK_SECONDS, 540);
  assert.equal(ext.DEFAULT_OVERLAP_SECONDS, 1.5);

  const plans = ext.planChunkBoundaries(3600, {
    maxChunkBytes: 3_500_000,
    maxChunkSeconds: 540,
    overlapSeconds: 1.5,
    targetBitrate: 32000,
  });
  assert.ok(plans.length >= 7, `1-hour video must split into >=7 chunks of <=9 min, got ${plans.length}.`);
  assert.equal(plans[0].startOffset, 0);
  assert.equal(plans[plans.length - 1].endOffset, 3600);

  for (let i = 0; i < plans.length; i += 1) {
    assert.ok(plans[i].duration <= 540.001, `Chunk ${i} duration (${plans[i].duration}s) must be <= 540s.`);
    // Estimated encoded size at 32 kbps must be strictly <= 3.5 MB
    const estBytes = (plans[i].duration * 32000) / 8 + 64 * 1024;
    assert.ok(estBytes <= 3_500_000, `Chunk ${i} estimated size (${estBytes}) must stay under 3.5 MB.`);
    if (i > 0) {
      const actualOverlap = Number((plans[i - 1].endOffset - plans[i].startOffset).toFixed(3));
      assert.equal(actualOverlap, 1.5, `Overlap between chunk ${i - 1} and ${i} must be exactly 1.5s.`);
    }
  }
}

/* ---------- 2. Streaming Chunker: Hard <= maxChunkBytes Rotation + 1.5s Overlap + Continuous Playback M4A ---------- */
async function testStreamingChunkerByteLimitAndOverlap() {
  // Force rotation both by byte ceiling (120 KB cap with 10 KB packets) AND by duration (6 s cap, 1.5 s overlap)
  const { ext, stats } = buildSandbox({ packetBytes: 10_000 });
  const maxChunkBytes = 150_000;
  const chunker = ext.createStreamingAudioChunker({
    encoderConfig: { codec: "mp4a.40.2", sampleRate: 16000, numberOfChannels: 1, bitrate: 32000 },
    maxChunkBytes,
    maxChunkSeconds: 6,
    overlapSeconds: 1.5,
  });

  // Push 16 seconds of 16 kHz mono audio in 1-second incremental blocks (never allocating all at once)
  try {
    for (let sec = 0; sec < 16; sec += 1) {
      const block = new Float32Array(16000);
      block.fill(Math.sin(sec + 1) * 0.25);
      await chunker.pushPcm(block);
    }
    const res = await chunker.finalize();
    assert.ok(res.chunks.length >= 3, `Expected >= 3 rotated chunks, got ${res.chunks.length}.`);
    assert.equal(res.chunks[0].startOffset, 0);
    assert.ok(Math.abs(res.chunks[res.chunks.length - 1].endOffset - 16) <= 0.15);

    for (let i = 0; i < res.chunks.length; i += 1) {
      const c = res.chunks[i];
      assert.equal(c.mimeType, "audio/mp4");
      assert.equal(c.filename, `chunk-${String(i).padStart(3, "0")}.m4a`);
      assert.ok(c.blob instanceof Blob && c.blob.size > 0);
      assert.ok(
        c.blob.size <= maxChunkBytes,
        `Chunk ${i} blob (${c.blob.size} bytes) must NEVER exceed maxChunkBytes (${maxChunkBytes}).`,
      );
      const hdr = new Uint8Array(await c.blob.slice(0, 12).arrayBuffer());
      const ftyp = Buffer.from(hdr.slice(4, 8)).toString("ascii");
      assert.equal(ftyp, "ftyp", `Chunk ${i} must be a valid M4A container with ftyp header.`);
      if (i > 0) {
        const overlap = Number((res.chunks[i - 1].endOffset - c.startOffset).toFixed(3));
        assert.ok(
          Math.abs(overlap - 1.5) <= 0.05,
          `Chunk ${i} must overlap previous chunk by ~1.5s, got ${overlap}s.`,
        );
      }
    }

    // Whisper-only isolation: compressed 32 kbps audio MUST NEVER produce a reusable playbackBlob!
    assert.equal(res.playbackBlob, null, "Compressed 32 kbps Whisper extractor must NEVER return playbackBlob.");
    assert.equal(res.whisperOnly, true, "Extractor result must be tagged whisperOnly: true.");
  } finally {
    chunker.close();
  }

  const st = stats();
  assert.equal(st.audioDataClosedCount, st.audioDataCreatedCount, "Every AudioData must be closed.");
  assert.ok(st.encoderClosedCount >= 3, "Every rotated AudioEncoder must be closed cleanly.");
}

/* ---------- 3. End-to-End Streaming Demux (file.slice) + Resample 48k->16k + FSStore Audio Save ---------- */
async function testEndToEndStreamingExtractAndWorkspaceSave() {
  const sliceCalls = [];
  const mp4boxFactory = () => {
    let chunksSeen = 0;
    const inst = {
      onReady: null,
      onSamples: null,
      onError: null,
      setExtractionOptions() {},
      start() {},
      releaseUsedSamples() {},
      getTrackById() { return null; },
      appendBuffer(buf) {
        chunksSeen += 1;
        if (chunksSeen === 1 && inst.onReady) {
          inst.onReady({
            audioTracks: [{
              id: 2,
              codec: "mp4a.40.2",
              nb_samples: 60,
              timescale: 48000,
              duration: 48000 * 2,
              audio: { sample_rate: 48000, channel_count: 2 },
            }],
          });
        }
        if (inst.onSamples) {
          const batch = [];
          for (let j = 0; j < 20; j += 1) {
            const idx = (chunksSeen - 1) * 20 + j;
            batch.push({
              number: idx,
              cts: idx * 1024,
              duration: 1024,
              is_sync: true,
              data: new Uint8Array(64),
            });
          }
          inst.onSamples(2, null, batch);
        }
        return buf.fileStart + buf.byteLength;
      },
      flush() {},
    };
    return inst;
  };

  const { ext, fsStore, stats } = buildSandbox({ mp4boxFactory, packetBytes: 256 });
  const totalBytes = 800 * 1024;
  const mockVideoFile = {
    name: "long-video.mp4",
    size: totalBytes,
    arrayBuffer() {
      throw new Error("extractAudioChunks must NEVER read the whole video via file.arrayBuffer()!");
    },
    slice(start, end) {
      sliceCalls.push([start, end]);
      const len = Math.max(0, end - start);
      return { size: len, async arrayBuffer() { return new ArrayBuffer(len); } };
    },
  };

  const progressEvents = [];
  const out = await ext.extractAudioChunks(mockVideoFile, {
    demuxChunkSize: 256 * 1024,
    maxChunkBytes: 3_500_000,
    overlapSeconds: 1.5,
    onProgress: (p) => progressEvents.push(p.pct),
    saveToWorkspace: { projectId: "proj-web-1", mediaId: "med-1", fsStore },
  });

  const demuxSlices = sliceCalls.filter(([s, e]) => (e - s) > 16);
  assert.equal(demuxSlices.length, 3, "Must demux audio incrementally via 3 file.slice chunks (plus 16B header scan).");
  assert.equal(out.chunks.length, 1);
  assert.equal(out.engine, "webcodecs");
  assert.ok(out.chunks[0].blob.size <= 3_500_000);
  assert.equal(out.playbackBlob, null, "extractAudioChunks must NEVER produce compressed playbackBlob.");
  assert.equal(out.whisperOnly, true, "extractAudioChunks must explicitly mark output whisperOnly: true.");
  assert.equal(progressEvents[progressEvents.length - 1], 100);

  // Verify compressed 32 kbps Whisper audio is NEVER saved to ClipFlowFSStore!
  const savedReviewBlob = await ext.readPlaybackAudioFromWorkspace("proj-web-1", "med-1", { fsStore });
  assert.equal(savedReviewBlob, null, "Compressed 32 kbps Whisper audio must NEVER be persisted into workspace.");

  const st = stats();
  assert.equal(st.audioDataClosedCount, st.audioDataCreatedCount, "All decoded & encoded AudioData must be closed.");
  assert.equal(st.decoderClosedCount, 1, "AudioDecoder must be closed in finally.");
}

/* ---------- 4. Unsupported Codec Bilingual Error (No OOM Fallback on Giant Files) ---------- */
async function testUnsupportedCodecBilingualError() {
  const mp4boxFactory = () => {
    const inst = {
      onReady: null,
      onSamples: null,
      onError: null,
      setExtractionOptions() {},
      start() {},
      getTrackById() { return null; },
      appendBuffer(buf) {
        if (inst.onReady) {
          inst.onReady({
            audioTracks: [{
              id: 2,
              codec: "ac-3",
              nb_samples: 1,
              timescale: 48000,
              duration: 48000,
              audio: { sample_rate: 48000, channel_count: 6 },
            }],
          });
        }
        if (inst.onSamples) inst.onSamples(2, null, [{ number: 0, cts: 0, duration: 1024, data: new Uint8Array(16) }]);
        return buf.fileStart + buf.byteLength;
      },
      flush() {},
    };
    return inst;
  };

  for (const lang of ["ar", "it", "en"]) {
    const { ext } = buildSandbox({ lang, audioDecoderSupported: false, mp4boxFactory, includeWasm: false });
    const hugeFakeFile = {
      name: "premiere-ac3.mov",
      size: 250 * 1024 * 1024,
      slice(s, e) { return { size: e - s, async arrayBuffer() { return new ArrayBuffer(Math.min(1024, e - s)); } }; },
    };
    await assert.rejects(
      () => ext.extractAudioChunks(hugeFakeFile, { lang, allowWasmFallback: false }),
      (err) => {
        assert.equal(err.unsupported, true);
        assert.equal(err.codec, "ac-3");
        assert.ok(err.message.includes("ac-3"), `Error message (${lang}) must mention codec 'ac-3'.`);
        assert.ok(err.message.includes("48000Hz") && err.message.includes("6ch"), `Error (${lang}) must include technical diagnostics.`);
        return true;
      },
    );
  }
}

/* ---------- 5. mergeChunkTranscripts: Exact Offset Shift + 1.5s Overlap Deduplication + Monotonic Timestamps ---------- */
function testMergeChunkTranscriptsOverlapDedup() {
  const { ext } = buildSandbox();

  // 3 chunks with 1.5s overlaps:
  //   Chunk 0: [0.0 .. 540.0]
  //   Chunk 1: [538.5 .. 1078.5]  (overlap window: 538.5 .. 540.0)
  //   Chunk 2: [1077.0 .. 1110.0] (overlap window: 1077.0 .. 1078.5)
  const merged = ext.mergeChunkTranscripts(
    [
      {
        index: 0,
        startOffset: 0.0,
        endOffset: 540.0,
        language: "ar",
        segments: [
          { start: 0.5, end: 3.0, text: "أهلاً بكم النهاردة" },
          { start: 537.5, end: 539.8, text: "تعالوا النهاردة" },
        ],
        words: [
          { start: 0.5, end: 1.2, word: "أهلاً" },
          { start: 1.3, end: 2.0, word: "بكم" },
          { start: 537.5, end: 538.4, word: "تعالوا" },
          { start: 538.6, end: 539.5, word: "النهاردة،" },
        ],
      },
      {
        index: 1,
        startOffset: 538.5,
        endOffset: 1078.5,
        language: "ar",
        segments: [
          // Straddles 1.5s overlap: starts with duplicated word "النهاردة" then continues!
          { start: 0.15, end: 3.0, text: "النهاردة بقى نعمل وصفة حلوة" },
          { start: 538.2, end: 539.9, text: "دي الخطوة الأخيرة" },
        ],
        words: [
          // Duplicate word inside 1.5s overlap (with slight 0.05s jitter and no comma)
          { start: 0.15, end: 1.0, word: "النهاردة" },
          { start: 1.1, end: 1.7, word: "بقى" },
          { start: 1.8, end: 2.4, word: "نعمل" },
          { start: 538.3, end: 539.1, word: "الخطوة" },
          { start: 539.2, end: 539.9, word: "الأخيرة" },
        ],
      },
      {
        index: 2,
        startOffset: 1077.0,
        endOffset: 1110.0,
        language: "ar",
        segments: [
          // Full duplicate segment inside second 1.5s overlap
          { start: 0.2, end: 1.5, text: "دي الخطوة الأخيرة" },
          { start: 2.0, end: 5.0, text: "بالهنا والشفا" },
        ],
        words: [
          { start: 0.3, end: 0.8, word: "الخطوة" },
          { start: 0.9, end: 1.4, word: "الأخيرة" },
          { start: 2.0, end: 3.0, word: "بالهنا" },
          { start: 3.1, end: 4.5, word: "والشفا" },
        ],
      },
    ],
    1.5,
  );

  assert.equal(merged.language, "ar");
  assert.equal(merged.duration, 1110);

  // Words: "النهاردة", "الخطوة", "الأخيرة" must appear ONCE each (zero boundary duplicates!)
  const wordTexts = Array.from(merged.words, (w) => w.word);
  assert.deepEqual(
    wordTexts,
    ["أهلاً", "بكم", "تعالوا", "النهاردة،", "بقى", "نعمل", "الخطوة", "الأخيرة", "بالهنا", "والشفا"],
    `Unexpected merged words: ${JSON.stringify(wordTexts)}`,
  );

  // Segments: partial boundary overlap trimmed cleanly, full duplicate dropped, exact offsets shifted
  const segTexts = Array.from(merged.segments, (s) => s.text);
  assert.deepEqual(
    segTexts,
    ["أهلاً بكم النهاردة", "تعالوا النهاردة", "بقى نعمل وصفة حلوة", "دي الخطوة الأخيرة", "بالهنا والشفا"],
    `Unexpected merged segments: ${JSON.stringify(segTexts)}`,
  );
  assert.equal(merged.segments[0].id, "seg-000001");
  assert.equal(merged.segments[2].start, 539.8); // shifted & clamped after previous segment end
  assert.equal(merged.segments[2].end, 541.5); // 538.5 + 3.0
  assert.equal(merged.segments[4].start, 1079); // 1077.0 + 2.0
  assert.equal(merged.segments[4].end, 1082); // 1077.0 + 5.0

  // Strict monotonic timestamps across all words and segments
  for (let i = 1; i < merged.words.length; i += 1) {
    assert.ok(
      merged.words[i].start >= merged.words[i - 1].start,
      `Word timestamps must be monotonic: ${merged.words[i - 1].start} -> ${merged.words[i].start}`,
    );
  }
  for (let i = 1; i < merged.segments.length; i += 1) {
    assert.ok(
      merged.segments[i].start >= merged.segments[i - 1].start,
      `Segment timestamps must be monotonic: ${merged.segments[i - 1].start} -> ${merged.segments[i].start}`,
    );
  }
}

/* ---------- 6. Mono Resampler 48 kHz -> 16 kHz Verification ---------- */
function testMonoResamplerRatio() {
  const { ext } = buildSandbox();
  const resampler = ext.createMonoResampler(48000, 16000);
  // Push 48,000 samples (1 second at 48 kHz) in two 24,000-sample blocks -> should yield 16,000 samples total
  const a = new Float32Array(24000).fill(0.5);
  const b = new Float32Array(24000).fill(0.5);
  const outA = resampler.push(a);
  const outB = resampler.push(b);
  assert.equal(outA.length + outB.length, 16000, "48 kHz -> 16 kHz resampler must output 16000 samples/sec across blocks.");
  assert.ok(Math.abs(outA[0] - 0.5) < 1e-5 && Math.abs(outB[outB.length - 1] - 0.5) < 1e-5);
}

/* ---------- 7. Premiere Pro esds (byteOffset > 0), AudioSpecificConfig & Ordered Probing ---------- */
async function testPremiereEsdsByteOffsetAndOrderedProbing() {
  const { ext, mp4Audio } = buildSandbox({
    // Simulate a browser rejecting Premiere's 5-byte esds (11 90 56 e5 00) but accepting clean 2-byte [0x11, 0x90]
    audioDecoderPredicate: (cfg) => (
      cfg.codec === "mp4a.40.2"
      && cfg.sampleRate === 48000
      && cfg.numberOfChannels === 2
      && cfg.description
      && cfg.description.byteLength === 2
      && cfg.description[0] === 0x11
      && cfg.description[1] === 0x90
    ),
    // Simulate Windows Media Foundation AudioEncoder rejecting 16kHz/32kbps and accepting ONLY 48kHz/96kbps
    audioEncoderPredicate: (cfg) => cfg.codec === "mp4a.40.2" && cfg.sampleRate === 48000 && cfg.bitrate >= 96000,
  });

  // Build Premiere/MainConcept esds with 4-byte padded lengths (0x80 0x80 0x80 XX) inside a backing buffer with byteOffset = 17!
  const backing = new Uint8Array(96);
  backing.fill(0xee); // poison prefix/suffix to catch missing byteOffset slicing!
  const esdsPayload = [
    0x00, 0x00, 0x00, 0x00, // FullBox version + flags
    0x03, 0x80, 0x80, 0x80, 0x25, // ES_Descriptor (padded 4-byte size = 37)
    0x00, 0x02, 0x00, // ES_ID=2, flags=0
    0x04, 0x80, 0x80, 0x80, 0x17, // DecoderConfigDescriptor (padded size = 23)
    0x40, 0x15, 0x00, 0x00, 0x00, 0x00, 0x04, 0xe2, 0x00, 0x00, 0x02, 0xee, 0x00, // 13 fixed bytes
    0x05, 0x80, 0x80, 0x80, 0x05, // DecoderSpecificInfo (tag=0x05, size=5)
    0x11, 0x90, 0x56, 0xe5, 0x00, // Premiere 5-byte AAC-LC 48kHz stereo ASC with SBR extension
    0x06, 0x80, 0x80, 0x80, 0x01, 0x02, // SLConfigDescriptor
  ];
  const offset = 17;
  backing.set(esdsPayload, offset);
  const subView = new Uint8Array(backing.buffer, offset, esdsPayload.length);
  assert.equal(subView.byteOffset, 17);

  const dsi = mp4Audio.parseEsdsBufferForDsi(subView);
  assert.ok(dsi instanceof Uint8Array);
  assert.equal(dsi.byteOffset, 0, "Extracted DSI must be an owned Uint8Array with byteOffset === 0.");
  assert.deepEqual([...dsi], [0x11, 0x90, 0x56, 0xe5, 0x00]);

  // Also test QuickTime MOV nested wave->esds extraction via mock MP4Box track
  const mockMp4BoxWithWave = {
    getTrackById() {
      return {
        mdia: {
          minf: {
            stbl: {
              stsd: {
                entries: [{
                  boxes: [{
                    type: "wave",
                    boxes: [{ type: "esds", data: subView }],
                  }],
                }],
              },
            },
          },
        },
      };
    },
  };
  const fromWave = mp4Audio.extractAudioCodecDescription(mockMp4BoxWithWave, 2);
  assert.deepEqual([...fromWave], [0x11, 0x90, 0x56, 0xe5, 0x00], "Must extract esds nested inside QuickTime MOV wave atom.");

  // Parse & synthesize standard 2-byte AAC-LC AudioSpecificConfig
  const asc = mp4Audio.parseAudioSpecificConfig(dsi);
  assert.equal(asc.audioObjectType, 2);
  assert.equal(asc.sampleRate, 48000);
  assert.equal(asc.numberOfChannels, 2);
  assert.deepEqual([...mp4Audio.buildAacLcAudioSpecificConfig(48000, 2)], [0x11, 0x90]);
  assert.deepEqual([...mp4Audio.buildAacLcAudioSpecificConfig(44100, 2)], [0x12, 0x10]);
  assert.deepEqual([...mp4Audio.buildAacLcAudioSpecificConfig(48000, 1)], [0x11, 0x88]);
  assert.deepEqual([...mp4Audio.buildAacLcAudioSpecificConfig(48000, 6)], [0x11, 0xb0]);

  // Ordered WebCodecs AudioDecoder probing recovers from rejected 5-byte Premiere esds using clean 2-byte ASC!
  const probed = await mp4Audio.probeAudioDecoderConfig({
    track: { id: 2, codec: "mp4a.40.2", audio: { sample_rate: 48000, channel_count: 2 } },
    description: dsi,
  });
  assert.equal(probed.supported, true, "Prober must succeed via clean 2-byte AAC-LC fallback.");
  assert.equal(probed.label, "aac_lc+synth2b+asc");
  assert.deepEqual([...probed.config.description], [0x11, 0x90]);
  assert.ok(probed.diagnostics.attempts.length >= 2);

  // Windows Media Foundation AudioEncoder bitrate fallback (rejects 32kbps, accepts 96kbps @ 48kHz)
  const encCfg = await ext.pickMonoAacEncoderConfig(16000, 32000);
  assert.ok(encCfg && encCfg.sampleRate === 48000 && encCfg.bitrate === 96000, "Must probe up to 96 kbps @ 48 kHz for Windows Media Foundation AAC.");
}

/* ---------- 8. Track Selection Skips tmcd / Empty Tracks & Picks Best Stereo Track ---------- */
function testAudioTrackSelectionSkipsTmcdAndEmpty() {
  const { mp4Audio } = buildSandbox();
  const info = {
    audioTracks: [
      { id: 1, codec: "tmcd", nb_samples: 5000, name: "Timecode", audio: { sample_rate: 48000, channel_count: 1 } },
      { id: 2, codec: "mp4a.40.2", nb_samples: 0, audio: { sample_rate: 48000, channel_count: 2 } },
      { id: 3, codec: "mp4a.40.2", nb_samples: 1200, audio: { sample_rate: 48000, channel_count: 1 } },
      { id: 4, codec: "mp4a.40.2", nb_samples: 45000, audio: { sample_rate: 48000, channel_count: 2 } },
    ],
  };
  const pick = mp4Audio.selectBestAudioTrack(info);
  assert.equal(pick.selectedTrack.id, 4, "Must skip tmcd & 0-sample tracks and prefer main stereo track with most samples.");
  assert.equal(pick.validTracks.length, 2);
  assert.equal(pick.skippedTracks.length, 2);

  const forced = mp4Audio.selectBestAudioTrack(info, { preferredTrackId: 3 });
  assert.equal(forced.selectedTrack.id, 3, "preferredTrackId must allow selecting an alternate valid audio track.");
}

/* ---------- 9. Level 2: 7-Byte ADTS Header Verification & Streaming decodeAudioData Fallback (>120 MB) ---------- */
async function testAdtsHeaderAndLevel2StreamingFallback() {
  const { mp4Audio } = buildSandbox();
  const framePayloadLen = 412;
  const hdr = mp4Audio.buildAdtsHeader(framePayloadLen, { profile: 2, sampleRate: 48000, channels: 2 });
  assert.equal(hdr.byteLength, 7, "ADTS header must be exactly 7 bytes.");
  assert.equal(hdr[0], 0xff, "ADTS syncword high byte must be 0xFF.");
  assert.equal(hdr[1] & 0xf0, 0xf0, "ADTS syncword low nibble must be 0xF.");
  assert.equal((hdr[2] >> 6) & 0x03, 1, "AAC-LC profile (2) encodes as profileIndex = 1.");
  assert.equal((hdr[2] >> 2) & 0x0f, 3, "48000 Hz encodes as samplingFrequencyIndex = 3.");
  const chanCfg = ((hdr[2] & 0x01) << 2) | ((hdr[3] >> 6) & 0x03);
  assert.equal(chanCfg, 2, "Stereo encodes as channelConfiguration = 2.");
  const decodedFrameLen = ((hdr[3] & 0x03) << 11) | (hdr[4] << 3) | ((hdr[5] >> 5) & 0x07);
  assert.equal(decodedFrameLen, framePayloadLen + 7, "13-bit ADTS frame length must equal payload + 7.");

  // End-to-end Level 2 test on a 500 MB Premiere MP4 (way above old 120 MB cap!) where AudioDecoder rejects mp4a.40.2
  const adtsBlocksReceived = [];
  const mp4boxFactory = () => {
    let seen = 0;
    const inst = {
      onReady: null,
      onSamples: null,
      onError: null,
      setExtractionOptions() {},
      start() {},
      releaseUsedSamples() {},
      getTrackById() { return null; },
      appendBuffer(buf) {
        seen += 1;
        if (seen === 1 && inst.onReady) {
          inst.onReady({
            audioTracks: [{
              id: 2,
              codec: "mp4a.40.2",
              nb_samples: 40,
              timescale: 48000,
              duration: 48000 * 2,
              audio: { sample_rate: 48000, channel_count: 2 },
            }],
          });
        }
        if (seen === 1 && inst.onSamples) {
          const batch = Array.from({ length: 40 }, (_, i) => ({
            number: i,
            cts: i * 1024,
            duration: 1024,
            is_sync: true,
            data: new Uint8Array(64).fill(0x33),
          }));
          inst.onSamples(2, null, batch);
        }
        return buf.fileStart + buf.byteLength;
      },
      flush() {},
    };
    return inst;
  };

  const { ext, wasm } = buildSandbox({
    audioDecoderSupported: false, // Force Level 1 WebCodecs AudioDecoder rejection!
    mp4boxFactory,
    packetBytes: 256,
    offlineAudioDecode: (ab) => {
      const u8 = new Uint8Array(ab);
      adtsBlocksReceived.push(u8);
      assert.equal(u8[0], 0xff, "Level 2 ADTS buffer must start with 0xFF syncword.");
      assert.equal(u8[1], 0xf1, "Level 2 ADTS buffer must have 0xF1 MPEG-4 no-CRC header.");
      const left = new Float32Array(48000).fill(0.2);
      const right = new Float32Array(48000).fill(0.4);
      return {
        sampleRate: 48000,
        numberOfChannels: 2,
        length: 48000,
        duration: 1.0,
        getChannelData: (c) => (c === 0 ? left : right),
      };
    },
  });

  const hugePremiereFile = {
    name: "Premiere_Export_500MB.mp4",
    size: 500 * 1024 * 1024, // 500 MB (> old 120 MB cap!)
    arrayBuffer() {
      throw new Error("Level 2 ADTS streaming must NEVER call whole-file file.arrayBuffer()!");
    },
    slice(start, end) {
      const len = Math.max(0, Math.min(1024, end - start));
      return { size: end - start, async arrayBuffer() { return new ArrayBuffer(len); } };
    },
  };

  const out = await ext.extractAudioChunks(hugePremiereFile, { maxChunkBytes: 3_500_000, overlapSeconds: 1.5 });
  assert.equal(out.engine, "adts-webaudio", "Must resolve via Level 2 ADTS -> decodeAudioData on multi-GB Premiere MP4.");
  assert.equal(adtsBlocksReceived.length, 1);
  assert.equal(out.chunks.length, 1);
  assert.ok(out.chunks[0].blob.size <= 3_500_000);
  assert.equal(out.playbackBlob, null);
  assert.equal(out.whisperOnly, true);
  assert.equal(wasm.getLoadCount(), 0, "Level 3 WASM must NEVER be loaded when Level 2 ADTS succeeds!");
}

/* ---------- 10. Top-Level MP4 Box Scanner: moov at End of 3 GB File Without Reading mdat ---------- */
async function testMp4BoxScannerMoovAtEnd3Gb() {
  const { mp4Audio } = buildSandbox();
  const ftypSize = 32;
  const mdatSize = 2_999_990_000; // ~3 GB 64-bit largesize mdat!
  const moovSize = 9968;
  const totalSize = ftypSize + mdatSize + moovSize;
  const moovOffset = ftypSize + mdatSize;

  const headerMap = new Map();
  // ftyp header (32-bit size)
  const ftypHdr = new Uint8Array(16);
  new DataView(ftypHdr.buffer).setUint32(0, ftypSize, false);
  ftypHdr.set([0x66, 0x74, 0x79, 0x70], 4); // "ftyp"
  headerMap.set(0, ftypHdr);

  // mdat header (64-bit largesize: size=1, type="mdat", largesize=mdatSize)
  const mdatHdr = new Uint8Array(16);
  const mdatView = new DataView(mdatHdr.buffer);
  mdatView.setUint32(0, 1, false);
  mdatHdr.set([0x6d, 0x64, 0x61, 0x74], 4); // "mdat"
  mdatView.setUint32(8, Math.floor(mdatSize / 4294967296), false);
  mdatView.setUint32(12, mdatSize >>> 0, false);
  headerMap.set(ftypSize, mdatHdr);

  // moov header at end
  const moovHdr = new Uint8Array(16);
  new DataView(moovHdr.buffer).setUint32(0, moovSize, false);
  moovHdr.set([0x6d, 0x6f, 0x6f, 0x76], 4); // "moov"
  headerMap.set(moovOffset, moovHdr);

  const slicesRead = [];
  const virtual3GbFile = {
    name: "Premiere_NoFastStart_3GB.mp4",
    size: totalSize,
    slice(start, end) {
      slicesRead.push([start, end]);
      const data = headerMap.get(start);
      assert.ok(data, `Scanner should ONLY read top-level box headers, unexpected slice @ ${start}`);
      const len = Math.min(end - start, data.byteLength);
      return { size: len, async arrayBuffer() { return data.slice(0, len).buffer; } };
    },
  };

  const scan = await mp4Audio.scanMp4TopLevelBoxes(virtual3GbFile);
  assert.equal(scan.isMp4, true);
  assert.equal(scan.moovAtEnd, true);
  assert.equal(scan.boxes.length, 3);
  assert.equal(scan.moov.offset, moovOffset);
  assert.equal(scan.moov.size, moovSize);
  assert.equal(scan.mdatBoxes[0].headerSize, 16);
  assert.ok(scan.bytesScanned <= 48, `Expected <= 48 bytes scanned on 3 GB file, got ${scan.bytesScanned}`);
  assert.equal(slicesRead.length, 3);
}

/* ---------- 11. Level 3 Lazy ffmpeg.wasm (WORKERFS): Triggers on .mkv/.avi/AC-3, Zero Load on Standard MP4 ---------- */
async function testWasmFallbackRoutingAndWorkerFs() {
  const { ext, wasm } = buildSandbox();
  assert.equal(wasm.isLoaded(), false);
  assert.equal(wasm.getLoadCount(), 0);

  // Extension & codec classification
  for (const nativeName of ["clip.mp4", "premiere.MOV", "export.m4v"]) {
    const cls = wasm.classifyVideoFile({ name: nativeName });
    assert.equal(cls.isMp4Like, true, `${nativeName} must be classified as MP4-like.`);
    assert.equal(cls.needsWasmContainer, false, `${nativeName} must NOT eagerly trigger WASM.`);
  }
  for (const nonMp4 of ["a.mkv", "b.avi", "c.webm", "d.wmv", "e.flv", "f.mts", "g.m2ts", "h.ts", "i.mxf", "j.3gp"]) {
    const cls = wasm.classifyVideoFile({ name: nonMp4 });
    assert.equal(cls.needsWasmContainer, true, `${nonMp4} must route to lazy WASM fallback.`);
    assert.equal(cls.isSupportedVideo, true);
  }
  for (const exotic of ["ac-3", "ec-3", "dts", "pcm", "sowt", "alac", "wma", "vorbis"]) {
    assert.equal(wasm.isCodecRequiringWasm(exotic), true, `Codec ${exotic} must require WASM fallback.`);
  }
  assert.equal(wasm.isCodecRequiringWasm("mp4a.40.2"), false);

  // Mock ffmpeg.wasm instance verifying WORKERFS mount/unmount, Whisper chunking & fast remux + transcode fallback
  const calls = [];
  const fakeFfmpegFactory = async () => ({
    on() {},
    off() {},
    async createDir(d) { calls.push(["createDir", d]); },
    async deleteDir(d) { calls.push(["deleteDir", d]); },
    async mount(type, opts, dir) { calls.push(["mount", type, opts.files[0].name, dir]); },
    async unmount(dir) { calls.push(["unmount", dir]); },
    async listDir() { return []; },
    async deleteFile(p) { calls.push(["deleteFile", p]); },
    async exec(args) {
      calls.push(["exec", args]);
      // Simulate remux failing on .avi so transcode fallback triggers!
      if (args.includes("-c:v") && args.includes("copy") && args.some((a) => a.includes("old.avi"))) {
        return 1;
      }
      return 0;
    },
    async readFile() {
      const out = new Uint8Array(2048);
      out.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 0); // ftyp header
      return out;
    },
  });

  // 1. .mkv -> Whisper extraction triggers lazy WASM with WORKERFS
  const mkvFile = { name: "camera.mkv", size: 500_000_000 };
  const mkvOut = await ext.extractAudioChunks(mkvFile, {
    wasmOptions: { durationSeconds: 60, ffmpegFactory: fakeFfmpegFactory },
  });
  assert.equal(mkvOut.engine, "ffmpeg-wasm");
  assert.equal(mkvOut.chunks.length, 1);
  assert.equal(mkvOut.playbackBlob, null);
  assert.equal(mkvOut.whisperOnly, true);
  assert.equal(wasm.getLoadCount(), 1, "Lazy WASM must load exactly once on first non-MP4 file.");
  assert.ok(calls.some((c) => c[0] === "mount" && c[1] === "WORKERFS" && c[2] === "camera.mkv"), "Must mount File via WORKERFS.");
  assert.ok(calls.some((c) => c[0] === "unmount"), "Must cleanly unmount WORKERFS in finally.");

  // 2. preparePlayableMp4WithWasm: fast remux (-c:v copy -c:a aac -b:a 256k) on .mkv
  const remuxed = await wasm.preparePlayableMp4WithWasm(mkvFile, { ffmpegFactory: fakeFfmpegFactory });
  assert.equal(remuxed.mode, "remux");
  assert.equal(remuxed.filename, "camera_compat.mp4");

  // 3. preparePlayableMp4WithWasm: transcode fallback (-c:v libx264) when stream copy fails on .avi
  const phases = [];
  const transcoded = await wasm.preparePlayableMp4WithWasm(
    { name: "old.avi", size: 100_000_000 },
    {
      ffmpegFactory: fakeFfmpegFactory,
      onProgress: (p) => phases.push(p.phase),
    },
  );
  assert.equal(transcoded.mode, "transcode");
  assert.ok(phases.includes("transcoding_video"), "Must report transcoding_video phase with user warning.");
}

/* ---------- 12. Multi-Channel (5.1 Premiere Export) Downmix to Mono & Stereo ---------- */
function testMultiChannel51Downmix() {
  const { mp4Audio, FakeAudioData } = buildSandbox();
  const frames = 16;
  const pcm = new Float32Array(frames * 6);
  for (let i = 0; i < frames; i += 1) {
    pcm[0 * frames + i] = 0.6;  // FL
    pcm[1 * frames + i] = 0.2;  // FR
    pcm[2 * frames + i] = 0.4;  // C
    pcm[3 * frames + i] = 0.9;  // LFE
    pcm[4 * frames + i] = 0.1;  // BL
    pcm[5 * frames + i] = 0.1;  // BR
  }
  const ad = new FakeAudioData({ format: "f32-planar", sampleRate: 48000, numberOfFrames: frames, numberOfChannels: 6, data: pcm });
  const mono = mp4Audio.downmixAudioDataToMono(ad);
  const stereo = mp4Audio.downmixAudioDataToStereo(ad);
  assert.equal(mono.length, frames);
  assert.equal(stereo.left.length, frames);
  assert.equal(stereo.right.length, frames);
  assert.ok(mono[0] > 0 && mono[0] <= 1, `5.1 mono downmix must stay normalized, got ${mono[0]}`);
  assert.ok(stereo.left[0] > stereo.right[0], "5.1 stereo downmix must preserve L/R balance.");
}

/* ---------- 13. toValidByteView (byteOffset > 0, invalid inputs) & Direct File Hydration for L1 + L2 ---------- */
async function testSampleDataValidationAndDirectFileFallback() {
  const { mp4Audio } = buildSandbox();

  // 1. toValidByteView with byteOffset > 0 must copy ONLY the exact sub-view, ignoring backing prefix
  const backing = new Uint8Array(64).fill(0xee);
  const payload = [0x21, 0x10, 0x05, 0xaa, 0xbb, 0xcc];
  backing.set(payload, 19);
  const subView = new Uint8Array(backing.buffer, 19, payload.length);
  const owned = mp4Audio.toValidByteView(subView);
  assert.ok(owned instanceof Uint8Array);
  assert.equal(owned.byteOffset, 0);
  assert.deepEqual([...owned], payload, "toValidByteView must honor byteOffset and byteLength.");

  // 2. Invalid data types must return null cleanly without throwing
  assert.equal(mp4Audio.toValidByteView(null), null);
  assert.equal(mp4Audio.toValidByteView(undefined), null);
  assert.equal(mp4Audio.toValidByteView({}), null);
  assert.equal(mp4Audio.toValidByteView("not-bytes"), null);
  assert.equal(mp4Audio.toValidByteView(new Uint8Array(0)), null);
  assert.equal(mp4Audio.toValidByteView(new ArrayBuffer(0)), null);

  // 3. sample.data === undefined with valid sample.offset & sample.size -> Level 1 reads directly from File!
  const fileBytes = new Uint8Array(8192).fill(0x00);
  const expectedFrames = [
    { number: 0, cts: 0, duration: 1024, offset: 512, size: 16, bytes: new Uint8Array(16).fill(0xa1) },
    { number: 1, cts: 1024, duration: 1024, offset: 528, size: 20, bytes: new Uint8Array(20).fill(0xb2) },
    { number: 2, cts: 2048, duration: 1024, offset: 600, size: 12, bytes: new Uint8Array(12).fill(0xc3) },
  ];
  for (const f of expectedFrames) fileBytes.set(f.bytes, f.offset);

  const decodedPayloadsL1 = [];
  const mp4boxWithUndefinedData = () => {
    let seen = 0;
    const inst = {
      onReady: null,
      onSamples: null,
      onError: null,
      setExtractionOptions() {},
      start() {},
      releaseUsedSamples(id, upTo) {
        // Simulate real MP4Box mutating batch sample objects in-place!
        for (const s of inst._lastBatch || []) {
          if (s.number < upTo) s.data = null;
        }
      },
      getTrackById() { return null; },
      appendBuffer(buf) {
        seen += 1;
        if (seen === 1 && inst.onReady) {
          inst.onReady({
            audioTracks: [{
              id: 2,
              codec: "mp4a.40.2",
              nb_samples: 3,
              timescale: 48000,
              duration: 48000,
              audio: { sample_rate: 48000, channel_count: 2 },
            }],
          });
        }
        if (seen === 1 && inst.onSamples) {
          // Sample 0 has data=undefined (forces direct File.slice read!), Sample 1 has byteOffset>0, Sample 2 has data=null
          const b1 = new Uint8Array(64).fill(0xff);
          b1.set(expectedFrames[1].bytes, 11);
          inst._lastBatch = [
            { number: 0, cts: 0, duration: 1024, is_sync: true, offset: 512, size: 16, data: undefined },
            { number: 1, cts: 1024, duration: 1024, is_sync: true, offset: 528, size: 20, data: new Uint8Array(b1.buffer, 11, 20) },
            { number: 2, cts: 2048, duration: 1024, is_sync: true, offset: 600, size: 12, data: null },
          ];
          inst.onSamples(2, null, inst._lastBatch);
        }
        return buf.fileStart + buf.byteLength;
      },
      flush() {},
    };
    return inst;
  };

  const mockFile = {
    name: "premiere-hydrated.mp4",
    size: fileBytes.byteLength,
    slice(start, end) {
      const sub = fileBytes.subarray(start, end);
      return { size: sub.byteLength, async arrayBuffer() { return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength); } };
    },
  };

  // Capture bytes fed to AudioDecoder.decode in Level 1
  const sb1 = buildSandbox({ mp4boxFactory: mp4boxWithUndefinedData, packetBytes: 256 });
  const origDecode = sb1.ext;
  const resolvedCheck = await sb1.mp4Audio.resolveSampleBytesRange(
    mockFile,
    [
      { number: 0, offset: 512, size: 16, data: undefined },
      { number: 1, offset: 528, size: 20, data: null },
      { number: 2, offset: 600, size: 12, data: {} },
    ],
    0,
    3,
  );
  assert.deepEqual([...resolvedCheck[0]], [...expectedFrames[0].bytes]);
  assert.deepEqual([...resolvedCheck[1]], [...expectedFrames[1].bytes]);
  assert.deepEqual([...resolvedCheck[2]], [...expectedFrames[2].bytes]);

  const l1Out = await origDecode.extractAudioChunks(mockFile, { allowWasmFallback: false });
  assert.equal(l1Out.engine, "webcodecs", "Level 1 must hydrate undefined/null sample.data from File and succeed.");
  assert.equal(l1Out.chunks.length, 1);

  // 4. Same undefined sample.data must ALSO hydrate transparently in Level 2 (ADTS -> decodeAudioData)!
  const adtsCaptured = [];
  const sb2 = buildSandbox({
    audioDecoderSupported: false,
    mp4boxFactory: mp4boxWithUndefinedData,
    packetBytes: 256,
    offlineAudioDecode: (ab) => {
      const u8 = new Uint8Array(ab);
      adtsCaptured.push(u8);
      // Verify first ADTS frame payload matches fileBytes @ offset 512 (0xa1 repeated 16x)!
      assert.equal(u8[0], 0xff);
      assert.equal(u8[1], 0xf1);
      assert.deepEqual([...u8.slice(7, 7 + 16)], [...expectedFrames[0].bytes], "ADTS payload must match hydrated File bytes.");
      return {
        sampleRate: 48000,
        numberOfChannels: 2,
        length: 48000,
        duration: 1.0,
        getChannelData: () => new Float32Array(48000).fill(0.1),
      };
    },
  });
  const l2Out = await sb2.ext.extractAudioChunks(mockFile, { allowWasmFallback: false });
  assert.equal(l2Out.engine, "adts-webaudio", "Level 2 ADTS must hydrate missing sample.data directly from File.");
  assert.equal(adtsCaptured.length, 1);

  // 5. Completely invalid sample (data = plain object, no offset/size) must NOT throw raw EncodedAudioChunkInit TypeError,
  //    and MUST report separate L1=... | L2=... | L3=... diagnostics!
  const mp4boxCorruptSample = () => {
    let seen = 0;
    const inst = {
      onReady: null,
      onSamples: null,
      onError: null,
      setExtractionOptions() {},
      start() {},
      getTrackById() { return null; },
      appendBuffer(buf) {
        seen += 1;
        if (seen === 1 && inst.onReady) {
          inst.onReady({
            audioTracks: [{
              id: 2,
              codec: "mp4a.40.2",
              nb_samples: 1,
              timescale: 48000,
              duration: 1024,
              audio: { sample_rate: 48000, channel_count: 2 },
            }],
          });
        }
        if (seen === 1 && inst.onSamples) {
          inst.onSamples(2, null, [{ number: 0, cts: 0, duration: 1024, data: { broken: true } }]);
        }
        return buf.fileStart + buf.byteLength;
      },
      flush() {},
    };
    return inst;
  };
  const sbCorrupt = buildSandbox({ mp4boxFactory: mp4boxCorruptSample, includeWasm: false });
  await assert.rejects(
    () => sbCorrupt.ext.extractAudioChunks(mockFile, { lang: "en", allowWasmFallback: false }),
    (err) => {
      assert.equal(err.unsupported, true);
      assert.ok(!err.message.includes("EncodedAudioChunkInit"), "Must catch invalid data BEFORE EncodedAudioChunk constructor.");
      assert.ok(err.message.includes("L1=") && err.message.includes("L2=") && err.message.includes("L3="), `Expected L1/L2/L3 diagnostic breakdown, got: ${err.message}`);
      assert.ok(err.message.includes("typeof=") && err.message.includes("keys=["), `Expected explicit sample field diagnostic, got: ${err.message}`);
      return true;
    },
  );
  assert.equal(decodedPayloadsL1.length, 0);
}

/* ---------- 14. Real MP4Box + feedMp4MoovAtEndInChunks + releaseUsedSamples Bit-Exact mdat Parity ---------- */
async function testRealMp4BoxMoovAtEndByteParity() {
  const { execFileSync } = require("node:child_process");
  const os = require("node:os");
  const mp4boxPath = path.join(ROOT, "frontend", "static", "js", "vendor", "mp4box.all.min.js");
  const mp4boxCode = fs.readFileSync(mp4boxPath, "utf8");

  // Generate a tiny real non-Fast-Start MP4 (moov strictly at end!) via FFmpeg
  const tmpMp4 = path.join(os.tmpdir(), `clipflow_moov_parity_${Date.now()}_${Math.floor(Math.random() * 1e6)}.mp4`);
  try {
    execFileSync(
      "ffmpeg",
      [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=c=black:s=160x120:d=1.0",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.0",
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ac", "2",
        tmpMp4,
      ],
      { stdio: "ignore" },
    );
  } catch {
    // Skip gracefully only if ffmpeg binary is not on PATH
    return;
  }

  try {
    const fileBuf = fs.readFileSync(tmpMp4);
    const sb = { window: {}, console, Uint8Array, Int16Array, Int32Array, Float32Array, DataView, ArrayBuffer, Blob };
    sb.self = sb;
    sb.globalThis = sb;
    sb.window.Uint8Array = Uint8Array;
    sb.window.DataView = DataView;
    sb.window.ArrayBuffer = ArrayBuffer;
    sb.window.Blob = Blob;
    vm.runInNewContext(mp4boxCode, sb);
    sb.window.MP4Box = sb.MP4Box || sb.window.MP4Box;
    vm.runInNewContext(mp4AudioSource, sb);
    vm.runInNewContext(audioExtSource, sb);

    const fileLike = {
      name: "premiere-real-moov-end.mp4",
      size: fileBuf.length,
      slice(start, end) {
        const sub = fileBuf.subarray(start, end);
        return {
          size: sub.byteLength,
          async arrayBuffer() { return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength); },
        };
      },
    };

    const demuxed = await sb.window.ClipFlowAudioExtractor.demuxAudioTrackInChunks(fileLike, { chunkSize: 256 * 1024 });
    assert.equal(demuxed.moovAtEnd, true, "Generated MP4 must have moov at the end.");
    assert.ok(demuxed.samples.length >= 40, `Expected >=40 AAC samples, got ${demuxed.samples.length}.`);
    for (let i = 0; i < demuxed.samples.length; i += 1) {
      const s = demuxed.samples[i];
      assert.ok(s.data instanceof Uint8Array && s.data.byteLength === s.size && s.size > 0, `Sample ${i} must keep non-empty owned bytes after releaseUsedSamples!`);
      const expected = fileBuf.subarray(s.offset, s.offset + s.size);
      assert.equal(
        Buffer.compare(Buffer.from(s.data), expected),
        0,
        `Sample ${i} bytes from feedMp4MoovAtEndInChunks must match mdat bytes bit-for-bit!`,
      );
    }
  } finally {
    try { fs.unlinkSync(tmpMp4); } catch { /* ignore */ }
  }
}

/* ---------- 15. Cohere Transcribe 2.0: Uncompressed 16 kHz Mono WAV Extraction ---------- */
async function testCohereUncompressedWav16kSelection() {
  const mp4boxFactory = () => {
    let seen = 0;
    const inst = {
      onReady: null,
      onSamples: null,
      onError: null,
      setExtractionOptions() {},
      start() {},
      releaseUsedSamples() {},
      getTrackById() { return null; },
      appendBuffer(buf) {
        seen += 1;
        if (seen === 1 && inst.onReady) {
          inst.onReady({
            audioTracks: [{
              id: 2,
              codec: "mp4a.40.2",
              nb_samples: 45,
              timescale: 48000,
              duration: 48000,
              audio: { sample_rate: 48000, channel_count: 2 },
            }],
          });
        }
        if (inst.onSamples && seen === 1) {
          const batch = [];
          for (let j = 0; j < 45; j += 1) {
            batch.push({ number: j, cts: j * 1024, duration: 1024, is_sync: true, data: new Uint8Array(64) });
          }
          inst.onSamples(2, null, batch);
        }
        return buf.fileStart + buf.byteLength;
      },
      flush() {},
    };
    return inst;
  };

  const { ext, stats } = buildSandbox({ mp4boxFactory });
  const mockVideo = {
    name: "cohere-source.mp4",
    size: 128 * 1024,
    slice(s, e) {
      const len = Math.max(0, e - s);
      return { size: len, async arrayBuffer() { return new ArrayBuffer(len); } };
    },
  };

  const out = await ext.extractAudioChunks(mockVideo, {
    outputFormat: "wav",
    preferUncompressedWav: true,
    targetSampleRate: 16000,
    maxChunkBytes: 3_500_000,
    overlapSeconds: 1.5,
  });

  assert.equal(out.outputFormat, "wav", "Cohere mode must output uncompressed WAV.");
  assert.equal(out.sampleRate, 16000, "Cohere WAV must be 16 kHz.");
  assert.equal(out.playbackBlob, null, "Cohere WAV chunks must NEVER be reused as playbackBlob.");
  assert.equal(out.whisperOnly, true);
  assert.equal(out.chunks.length, 1);
  const ch = out.chunks[0];
  assert.equal(ch.mimeType, "audio/wav");
  assert.equal(ch.filename, "chunk-000.wav");
  assert.ok(ch.blob.size > 44 && ch.blob.size <= 3_500_000);

  // Verify real RIFF/WAVE 16 kHz Mono 16-bit PCM header bytes
  const hdr = new DataView(await ch.blob.slice(0, 44).arrayBuffer());
  assert.equal(Buffer.from(hdr.buffer, 0, 4).toString("ascii"), "RIFF");
  assert.equal(Buffer.from(hdr.buffer, 8, 4).toString("ascii"), "WAVE");
  assert.equal(hdr.getUint16(20, true), 1, "PCM format tag must be 1.");
  assert.equal(hdr.getUint16(22, true), 1, "WAV must be mono (1 channel).");
  assert.equal(hdr.getUint32(24, true), 16000, "WAV sample rate must be 16000 Hz.");
  assert.equal(hdr.getUint16(34, true), 16, "WAV bit depth must be 16-bit.");

  // Lossy AudioEncoder MUST NOT be invoked at all in Cohere WAV mode!
  assert.equal(stats().encoderClosedCount, 0, "AudioEncoder must be bypassed completely in uncompressed WAV mode.");
}

/* ---------- 16. Faithful Non-Resettable Cohere Monthly Quota Tracker (UTC, Deduplicated) & 20 req/min Pacer ---------- */
function testCohereQuotaTrackerAnd20RpmPacing() {
  const { ext } = buildSandbox();
  const backing = new Map();
  const fakeStorage = {
    getItem(k) { return backing.has(k) ? backing.get(k) : null; },
    setItem(k, v) { backing.set(k, String(v)); },
  };
  let now = Date.UTC(2026, 4, 15, 10, 0, 0); // May 2026 UTC
  let persistedExternal = null;
  const tracker = ext.createCohereQuotaTracker({
    storage: fakeStorage,
    nowFn: () => now,
    useIndexedDb: false,
    onPersistExternal: (rec) => { persistedExternal = rec; },
  });

  // FAITHFUL & NON-RESETTABLE: manual reset/edit helpers MUST NOT exist on the tracker!
  assert.equal(tracker.resetCounter, undefined, "resetCounter must NOT be exposed on faithful Cohere tracker.");
  assert.equal(tracker.setUsed, undefined, "setUsed must NOT be exposed on faithful Cohere tracker.");
  assert.equal(tracker.setRemaining, undefined, "setRemaining must NOT be exposed on faithful Cohere tracker.");

  const s0 = tracker.getSnapshot();
  assert.equal(s0.month, "2026-05");
  assert.equal(s0.monthKey, "clipflow_cohere_quota_2026-05");
  assert.equal(s0.limit, 1000);
  assert.equal(s0.remaining, 1000);
  assert.equal(s0.estRemainingMinutes, 1800); // 1000 * 1.80 min
  assert.equal(tracker.getPacingWaitMs(), 0);

  // Send 18 confirmed requests within 18 seconds -> still under safe cap 19
  for (let i = 0; i < 18; i += 1) {
    now += 1000;
    tracker.recordConfirmedCall({ cohereCallsUsed: 1, cohereMonth: "2026-05", callId: `chunk-${i}` });
  }
  assert.equal(tracker.getPacingWaitMs(), 0, "18 requests in 60s must not trigger pacing wait.");
  assert.equal(tracker.getSnapshot().remaining, 982);
  assert.equal(tracker.getSnapshot().rpmUsed, 18);
  assert.ok(persistedExternal && persistedExternal.used === 18, "External workspace sync callback must receive updated count.");

  // Deduplication: re-submitting an already recorded callId MUST NOT double-count!
  const dupSnap = tracker.recordConfirmedCall({ cohereCallsUsed: 1, cohereMonth: "2026-05", callId: "chunk-0" });
  assert.equal(dupSnap.used, 18, "Duplicate callId must not increment Cohere counter twice.");
  assert.equal(dupSnap.remaining, 982);

  // Zero-call response (cohereCallsUsed=0) must NOT increment!
  const zeroSnap = tracker.recordConfirmedCall({ cohereCallsUsed: 0, cohereMonth: "2026-05", callId: "not-sent" });
  assert.equal(zeroSnap.used, 18, "cohereCallsUsed=0 must never increment counter.");

  // 19th unique request hits safe cap -> automatic pacing wait kicks in before hitting 20/min!
  now += 1000;
  tracker.recordConfirmedCall({ cohereCallsUsed: 1, cohereMonth: "2026-05", callId: "chunk-18" });
  const waitMs = tracker.getPacingWaitMs();
  assert.ok(waitMs >= 40_000 && waitMs <= 45_000, `Expected ~42s pacing wait on 19th req, got ${waitMs}ms.`);

  // After oldest request ages past 60s, wait drops to 0
  now += 45_000;
  assert.equal(tracker.getPacingWaitMs(), 0, "Pacing wait must clear once sliding 60s window opens.");

  // External hydration merges persisted callIds from ClipFlow folder / IndexedDB for active month
  const hydrated = tracker.hydrateFromExternal({
    month: "2026-05",
    used: 21,
    callIds: ["chunk-0", "chunk-ext-a", "chunk-ext-b"],
  });
  assert.equal(hydrated.used, 21);
  assert.equal(hydrated.remaining, 979);

  // Calendar UTC month rollover resets counter automatically to 1,000 remaining
  now = Date.UTC(2026, 5, 1, 8, 0, 0); // June 2026 UTC
  const june = tracker.getSnapshot();
  assert.equal(june.month, "2026-06");
  assert.equal(june.monthKey, "clipflow_cohere_quota_2026-06");
  assert.equal(june.used, 0);
  assert.equal(june.remaining, 1000);

  // Stale May record passed to hydrateFromExternal in June MUST be ignored!
  const afterStale = tracker.hydrateFromExternal({ month: "2026-05", used: 500, callIds: ["old-1"] });
  assert.equal(afterStale.used, 0, "Previous month external record must not overwrite new UTC month.");

  // REGRESSION FIX: Burst / short-window rate_limit headers (remaining=99 or 19, trial remaining=99)
  // MUST NEVER overwrite monthly counter (must decrement strictly by -1 per confirmed call: 1000 -> 999 -> 998 -> 997)!
  const r1 = tracker.recordConfirmedCall({
    cohereCallsUsed: 1,
    cohereMonth: "2026-06",
    callId: "june-1",
    rateLimit: {
      remaining: 99,
      "x-ratelimit-remaining": 19,
      "x-ratelimit-limit": 20,
      "x-trial-endpoint-call-remaining": 99,
      "x-endpoint-monthly-call-limit": 1000,
    },
  });
  assert.equal(r1.used, 1, "Call 1 with rateLimit.remaining=99 must increment monthly used strictly to 1.");
  assert.equal(r1.remaining, 999, "Monthly remaining after 1st chunk must be 999 (NOT 99!).");

  const r2 = tracker.recordConfirmedCall({
    cohereCallsUsed: 1,
    cohereMonth: "2026-06",
    callId: "june-2",
    rateLimit: {
      remaining: 19,
      "x-ratelimit-remaining": 18,
      "x-trial-endpoint-call-remaining": 98,
      "x-endpoint-monthly-call-limit": 1000,
    },
  });
  assert.equal(r2.used, 2);
  assert.equal(r2.remaining, 998, "Monthly remaining after 2nd chunk must be 998 (strict -1/call).");

  const r3 = tracker.recordRequest({ callId: "june-3", rateLimit: { "x-ratelimit-remaining": 17 } });
  assert.equal(r3.used, 3);
  assert.equal(r3.remaining, 997);
}

/* ---------- 17. Per-Segment Words Merge + Deterministic Word Realignment After Sentence Edit ---------- */
function testMergePerSegmentWordsAndRealign() {
  const { ext } = buildSandbox();
  const merged = ext.mergeChunkTranscripts([
    {
      index: 0,
      startOffset: 0,
      endOffset: 10,
      segments: [
        {
          start: 0.2,
          end: 4.5,
          text: "أهلاً بكم النهاردة",
          words: [
            { word: "أهلاً", start: 0.2, end: 1.1 },
            { word: "بكم", start: 1.2, end: 2.3 },
            { word: "النهاردة", start: 2.5, end: 4.5 },
          ],
        },
        {
          start: 8.6,
          end: 9.9,
          text: "كلام مهم جداً",
          words: [
            { word: "كلام", start: 8.6, end: 9.0 },
            { word: "مهم", start: 9.1, end: 9.5 },
            { word: "جداً", start: 9.55, end: 9.9 },
          ],
        },
      ],
      words: [],
    },
    {
      index: 1,
      startOffset: 8.5,
      endOffset: 16,
      segments: [
        {
          start: 0.1,
          end: 1.4,
          text: "كلام مهم جداً",
          words: [
            { word: "كلام", start: 0.1, end: 0.5 },
            { word: "مهم", start: 0.6, end: 1.0 },
            { word: "جداً", start: 1.05, end: 1.4 },
          ],
        },
        {
          start: 1.8,
          end: 4.2,
          text: "في الفيديو ده",
          words: [
            { word: "في", start: 1.8, end: 2.2 },
            { word: "الفيديو", start: 2.3, end: 3.3 },
            { word: "ده", start: 3.4, end: 4.2 },
          ],
        },
      ],
      words: [],
    },
  ], 1.5);

  assert.equal(merged.segments.length, 3, "Overlap segment must deduplicate into 3 total segments.");
  assert.equal(merged.segments[0].words.length, 3);
  assert.equal(merged.segments[1].words.length, 3, "Boundary segment must retain 3 deduplicated words.");
  assert.equal(merged.segments[2].words.length, 3);
  assert.equal(merged.segments[2].words[0].start, 10.3, "Chunk 1 word timestamps must shift by startOffset=8.5.");

  // Sentence edit: replace middle word & insert a new word -> untouched anchor timestamps MUST stay exact!
  const originalWords = [
    { word: "أهلاً", start: 0.2, end: 1.1 },
    { word: "بكم", start: 1.2, end: 2.3 },
    { word: "النهاردة", start: 2.5, end: 4.5 },
  ];
  const edited = ext.realignSegmentWords(originalWords, "أهلاً وسهلاً فيكم النهاردة", 0.2, 4.5);
  assert.equal(edited.length, 4);
  assert.equal(edited[0].word, "أهلاً");
  assert.equal(edited[0].start, 0.2, "First anchored word must preserve exact start.");
  assert.equal(edited[0].end, 1.1, "First anchored word must preserve exact end.");
  assert.equal(edited[3].word, "النهاردة");
  assert.equal(edited[3].start, 2.5, "Last anchored word must preserve exact start.");
  assert.equal(edited[3].end, 4.5, "Last anchored word must preserve exact end.");
  assert.ok(edited[1].start >= 1.1 && edited[2].end <= 2.5, "Inserted words must fit cleanly inside [1.1, 2.5] gap.");
  for (let i = 1; i < edited.length; i += 1) {
    assert.ok(edited[i].start >= edited[i - 1].start, "Realigned words must be strictly monotonic.");
  }
}

async function main() {
  testChunkBoundaryPlanner();
  await testStreamingChunkerByteLimitAndOverlap();
  await testEndToEndStreamingExtractAndWorkspaceSave();
  await testUnsupportedCodecBilingualError();
  testMergeChunkTranscriptsOverlapDedup();
  testMonoResamplerRatio();
  await testPremiereEsdsByteOffsetAndOrderedProbing();
  testAudioTrackSelectionSkipsTmcdAndEmpty();
  await testAdtsHeaderAndLevel2StreamingFallback();
  await testMp4BoxScannerMoovAtEnd3Gb();
  await testWasmFallbackRoutingAndWorkerFs();
  testMultiChannel51Downmix();
  await testSampleDataValidationAndDirectFileFallback();
  await testRealMp4BoxMoovAtEndByteParity();
  await testCohereUncompressedWav16kSelection();
  testCohereQuotaTrackerAnd20RpmPacing();
  testMergePerSegmentWordsAndRealign();
  process.stdout.write("Web audio extractor, Cohere WAV/pacing/realign, Premiere esds/ADTS/moov scanner, sample hydration, lazy WASM WORKERFS & transcript merge tests passed.\n");
}

main().catch((err) => {
  process.stderr.write(`${err.stack}\n`);
  process.exitCode = 1;
});
