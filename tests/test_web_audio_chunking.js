"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const MP4MUXER_PATH = path.join(ROOT, "frontend", "static", "js", "vendor", "mp4-muxer.js");
const FS_STORE_PATH = path.join(ROOT, "frontend", "static", "js", "fs_workspace_store.js");
const AUDIO_EXT_PATH = path.join(ROOT, "frontend", "static", "js", "browser_audio_extractor.js");

const mp4MuxerSource = fs.readFileSync(MP4MUXER_PATH, "utf8");
const fsStoreSource = fs.readFileSync(FS_STORE_PATH, "utf8");
const audioExtSource = fs.readFileSync(AUDIO_EXT_PATH, "utf8");

function buildSandbox({ lang = "ar", packetBytes = 640, audioDecoderSupported = true, mp4boxFactory = null } = {}) {
  let audioDataClosedCount = 0;
  let audioDataCreatedCount = 0;
  let decoderClosedCount = 0;
  let encoderClosedCount = 0;

  class FakeEncodedAudioChunk {
    constructor(opts) {
      this.type = opts.type || "key";
      this.timestamp = Number(opts.timestamp) || 0;
      this.duration = Number(opts.duration) || 64000;
      const bytes = opts.data instanceof Uint8Array
        ? opts.data
        : new Uint8Array(opts.data || packetBytes);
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
      return { supported: cfg.codec === "mp4a.40.2" && cfg.numberOfChannels === 1 };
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
    static async isConfigSupported() {
      return { supported: audioDecoderSupported };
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

  vm.runInNewContext(mp4MuxerSource, sb);
  sb.window.Mp4Muxer = sb.Mp4Muxer;
  if (mp4boxFactory) sb.window.MP4Box = { createFile: mp4boxFactory };
  vm.runInNewContext(fsStoreSource, sb);
  vm.runInNewContext(audioExtSource, sb);

  return {
    ext: sb.window.ClipFlowAudioExtractor,
    fsStore: sb.window.ClipFlowFSStore,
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

  assert.equal(sliceCalls.length, 3, "Must demux audio incrementally via file.slice.");
  assert.equal(out.chunks.length, 1);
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

  for (const lang of ["ar", "it"]) {
    const { ext } = buildSandbox({ lang, audioDecoderSupported: false, mp4boxFactory });
    const hugeFakeFile = {
      size: 250 * 1024 * 1024, // 250 MB (> 120 MB safe fallback ceiling)
      slice(s, e) { return { size: e - s, async arrayBuffer() { return new ArrayBuffer(Math.min(1024, e - s)); } }; },
    };
    await assert.rejects(
      () => ext.extractAudioChunks(hugeFakeFile),
      (err) => {
        assert.equal(err.unsupported, true);
        assert.equal(err.codec, "ac-3");
        assert.ok(err.message.includes("ac-3"), `Error message (${lang}) must mention codec 'ac-3'.`);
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

async function main() {
  testChunkBoundaryPlanner();
  await testStreamingChunkerByteLimitAndOverlap();
  await testEndToEndStreamingExtractAndWorkspaceSave();
  await testUnsupportedCodecBilingualError();
  testMergeChunkTranscriptsOverlapDedup();
  testMonoResamplerRatio();
  process.stdout.write("Web audio extractor, <=3.5MB chunking, 1.5s overlap & transcript merge tests passed.\n");
}

main().catch((err) => {
  process.stderr.write(`${err.stack}\n`);
  process.exitCode = 1;
});
