import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import {
  FRAME_SAMPLES_48K,
  HighPassFilter16k,
  StreamingResampler44to48,
  computeRms,
  denoisePcm16,
  downsample48to16,
  isSelfEchoTranscript,
} from "../src/audio";
import { ConfigStore } from "../src/config";
import { enforceSpeakableSummary } from "../src/orchestrator";

test("enforceSpeakableSummary enforces <= 50 words and strips forbidden tokens", () => {
  const dirty =
    "Check https://example.com/foo and /Users/nix/app/main.ts and commit deadbeef123456 `code` " +
    Array.from({ length: 65 }, (_, i) => `word${i}`).join(" ");
  const clean = enforceSpeakableSummary(dirty, 50);
  expect(clean).not.toContain("https://");
  expect(clean).not.toContain("/Users/nix");
  expect(clean).not.toContain("deadbeef123456");
  expect(clean).not.toContain("`");
  expect(clean.split(/\s+/).length).toBeLessThanOrEqual(50);
});

test("StreamingResampler44to48 emits 960-sample 48kHz frames across uneven chunks", () => {
  const resampler = new StreamingResampler44to48();
  // 44100 * 0.1s = 4410 samples -> 8820 bytes -> ~4800 samples @ 48kHz = 5 frames of 960
  const chunk = Buffer.alloc(8820);
  const framesA = resampler.push(chunk.subarray(0, 3001)); // odd byte boundary
  const framesB = resampler.push(chunk.subarray(3001));
  const all = [...framesA, ...framesB];
  expect(all.length).toBeGreaterThanOrEqual(4);
  expect(all[0]!.length).toBe(FRAME_SAMPLES_48K);

  const down = downsample48to16(all[0]!);
  expect(down.length).toBe(320);
});

test("ConfigStore manages settings and custom vocabulary CRUD", () => {
  const tmpFile = resolve(import.meta.dir, "tmp-settings.json");
  rmSync(tmpFile, { force: true });
  try {
    const store = new ConfigStore(tmpFile);
    const added = store.upsertVocab({
      word: "Docker",
      pronunciation: "daw-ker",
      variants: "talker, darker",
      meaning: "Container tool Docker",
    });
    expect(store.settings.customVocabulary.length).toBe(1);
    store.update({ voice: "weston", sttLanguage: "hi" });
    expect(store.settings.voice).toBe("weston");
    expect(store.settings.sttLanguage).toBe("hi");
    expect(store.deleteVocab(added.id)).toBe(true);
    expect(store.settings.customVocabulary.length).toBe(0);

    store.update({ orchestratorModel: "opencode-go/deepseek-v4.1-flash" });
    const target = store.resolveOrchestratorTarget();
    expect(target.provider).toBe("opencode-go");
    expect(target.model).toBe("deepseek-v4.1-flash");
    expect(target.chatUrl).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
  } finally {
    rmSync(tmpFile, { force: true });
  }
});

test("HighPassFilter16k strips DC offset and denoisePcm16 attenuates noise floor", () => {
  const hp = new HighPassFilter16k();
  const dcSignal = new Int16Array(640).fill(5000);
  const filtered = hp.process(dcSignal);
  expect(Math.abs(filtered[filtered.length - 1]!)).toBeLessThan(100);

  // 1600 quiet noise samples (100 ms) followed by 640 speech samples (40 ms)
  const mixed = new Int16Array(2240);
  for (let i = 0; i < 1600; i++) mixed[i] = i % 2 === 0 ? 200 : -200;
  for (let i = 1600; i < 2240; i++) mixed[i] = i % 2 === 0 ? 5000 : -5000;

  const denoised = denoisePcm16(mixed, 250);
  const noiseRms = computeRms(denoised.subarray(0, 640));
  const speechRms = computeRms(denoised.subarray(1600, 2240));
  expect(speechRms / Math.max(1, noiseRms)).toBeGreaterThan(60);
  expect(speechRms).toBeGreaterThan(15000);
});

test("isSelfEchoTranscript filters agent TTS echo near playback without blocking genuine user speech", () => {
  const now = 1_000_000;
  const recent = [{ text: "Hi! How can I help you today?", at: now - 500 }];
  expect(isSelfEchoTranscript("Hi, how can", recent, true, now)).toBe(true);
  expect(isSelfEchoTranscript("Check git status", recent, true, now)).toBe(false);
  expect(isSelfEchoTranscript("Hi, how can", recent, false, now)).toBe(false);
});

test("isSelfEchoTranscript filters single-word TTS echo near playback", () => {
  const now = 2_000_000;
  const recent = [{ text: "A story is a narrative that conveys events.", at: now - 400 }];
  expect(isSelfEchoTranscript("narrative.", recent, true, now)).toBe(true);
  expect(isSelfEchoTranscript("folders", recent, true, now)).toBe(false);
  expect(isSelfEchoTranscript("narrative.", recent, false, now)).toBe(false);
});

test("echo guard during TTS is enabled by default", () => {
  const tmpFile = resolve(import.meta.dir, "tmp-settings-default.json");
  rmSync(tmpFile, { force: true });
  try {
    const store = new ConfigStore(tmpFile);
    expect(store.settings.echoGuardDuringTts).toBe(true);
  } finally {
    rmSync(tmpFile, { force: true });
  }
});
