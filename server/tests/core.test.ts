import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  FRAME_SAMPLES_48K,
  HighPassFilter16k,
  ReferenceEchoCanceller,
  StreamingResampler44to48,
  computeRms,
  denoisePcm16,
  downsample48to16,
  hasVocalEnergy,
  isSelfEchoTranscript,
  type EchoReferenceSource,
} from "../src/audio";
import { ConfigStore } from "../src/config";
import { SileroNeuralVad } from "../src/neuralVad";
import { enforceSpeakableSummary, fallbackSpeakableText, isLikelySttHallucination } from "../src/orchestrator";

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

  // Alphabetic class/folder names >= 20 chars must NOT be stripped by HASH_RE
  const kept = enforceSpeakableSummary("Folders include LocalCallCoordinator and TechnicalHeist-Project.");
  expect(kept).toContain("LocalCallCoordinator");
  expect(kept).toContain("TechnicalHeist-Project");
});

test("fallbackSpeakableText recovers readable speech from slash-heavy directory outputs", () => {
  const raw = "- src/index.ts\n- src/orchestrator.ts";
  const recovered = fallbackSpeakableText(raw);
  expect(recovered.length).toBeGreaterThan(0);
  expect(recovered).toContain("index.ts");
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

test("OPENCODE_API and OPENCODE_MODEL configure the OpenCode Go LLM target", () => {
  const tmpFile = resolve(import.meta.dir, "tmp-settings-opencode.json");
  const prevApi = process.env.OPENCODE_API;
  const prevModel = process.env.OPENCODE_MODEL;
  rmSync(tmpFile, { force: true });
  try {
    writeFileSync(tmpFile, JSON.stringify({ orchestratorModel: "openai/gpt-4o-mini" }), "utf8");
    process.env.OPENCODE_API = "test-opencode-key";
    process.env.OPENCODE_MODEL = "deepseek-v4.1-flash";
    const store = new ConfigStore(tmpFile);
    expect(store.settings.orchestratorModel).toBe("opencode-go/deepseek-v4.1-flash");
    const target = store.resolveOrchestratorTarget();
    expect(target.provider).toBe("opencode-go");
    expect(target.model).toBe("deepseek-v4.1-flash");
    expect(target.apiKey).toBe("test-opencode-key");

    process.env.OPENCODE_MODEL = "opencode-go/mimo-v2.6-flash";
    const prefixed = new ConfigStore(tmpFile);
    expect(prefixed.settings.orchestratorModel).toBe("opencode-go/mimo-v2.6-flash");
    expect(prefixed.resolveOrchestratorTarget().model).toBe("mimo-v2.6-flash");
  } finally {
    if (prevApi === undefined) delete process.env.OPENCODE_API;
    else process.env.OPENCODE_API = prevApi;
    if (prevModel === undefined) delete process.env.OPENCODE_MODEL;
    else process.env.OPENCODE_MODEL = prevModel;
    rmSync(tmpFile, { force: true });
  }
});

test("ReferenceEchoCanceller removes delayed speaker echo while preserving user speech", () => {
  const sr = 16000;
  const frameLen = 320;
  const frames = 320; // 6.4 s
  const total = frames * frameLen;
  const ref = new Float32Array(total);
  let seed = 123456789;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed / 0x7fffffff) * 2 - 1;
  };
  let lp = 0;
  for (let i = 0; i < total; i++) {
    const env = 0.35 + 0.65 * Math.abs(Math.sin(i / 1400));
    lp = lp * 0.72 + rand() * 0.28;
    ref[i] = Math.round(Math.sin(i * 0.09) * 5000 * env + lp * 4500 * env);
  }

  const delay = 960;
  const taps = [0.45, 0.12, -0.08, 0.05, 0.03];
  const echoAt = (t: number) => {
    let v = 0;
    for (let k = 0; k < taps.length; k++) {
      const idx = t - delay - k * 12;
      if (idx >= 0) v += taps[k]! * ref[idx]!;
    }
    return v;
  };

  const userStart = 160 * frameLen; // 3.2 s
  const userEnd = 220 * frameLen; // 4.4 s
  const user = new Float32Array(total);
  let us = 424242;
  const urand = () => {
    us = (us * 1103515245 + 12345) & 0x7fffffff;
    return (us / 0x7fffffff) * 2 - 1;
  };
  let ulp = 0;
  for (let t = userStart; t < userEnd; t++) {
    ulp = ulp * 0.65 + urand() * 0.35;
    user[t] = Math.round((Math.sin(t * 0.13) * 3500 + ulp * 4000) * 0.9);
  }

  let emitted = 0;
  const source: EchoReferenceSource = {
    get refTotal() {
      return emitted;
    },
    copyRef(absStart: number, out: Float32Array): boolean {
      if (absStart < 0 || absStart + out.length > emitted) return false;
      for (let i = 0; i < out.length; i++) out[i] = ref[absStart + i]!;
      return true;
    },
  };

  const aec = new ReferenceEchoCanceller();
  const inputFrames: Int16Array[] = [];
  const residualFrames: Int16Array[] = [];
  for (let f = 0; f < frames; f++) {
    emitted = (f + 1) * frameLen;
    const frame = new Int16Array(frameLen);
    for (let j = 0; j < frameLen; j++) {
      const t = f * frameLen + j;
      const noise = rand() * 25;
      const sample = echoAt(t) + user[t]! + noise;
      frame[j] = Math.max(-32768, Math.min(32767, Math.round(sample)));
    }
    const res = aec.process(frame, source);
    inputFrames.push(frame);
    residualFrames.push(res.residual);
  }

  const windowRms = (arr: Int16Array[], from: number, to: number) => {
    const joined = new Int16Array((to - from) * frameLen);
    for (let f = from; f < to; f++) joined.set(arr[f]!, (f - from) * frameLen);
    return computeRms(joined);
  };

  expect(aec.isLocked).toBe(true);
  const echoOnlyIn = windowRms(inputFrames, 100, 140);
  const echoOnlyRes = windowRms(residualFrames, 100, 140);
  expect(echoOnlyRes).toBeLessThan(echoOnlyIn * 0.25);

  const userJoined = new Int16Array((userEnd - userStart));
  for (let t = userStart; t < userEnd; t++) {
    userJoined[t - userStart] = Math.round(user[t]!);
  }
  const userRms = computeRms(userJoined);
  const doubleTalkRes = windowRms(residualFrames, 172, 212);
  expect(doubleTalkRes).toBeGreaterThan(userRms * 0.5);

  const tailIn = windowRms(inputFrames, 250, 290);
  const tailRes = windowRms(residualFrames, 250, 290);
  expect(tailRes).toBeLessThan(tailIn * 0.35);
});

test("hasVocalEnergy rejects high-frequency hiss and weak noise bursts", () => {
  const sr = 16000;
  // Alternating signs generate ~8 kHz hiss with ZCR ~1.0 (not speech)
  const hiss = new Int16Array(sr);
  for (let i = 0; i < hiss.length; i++) {
    hiss[i] = i % 2 === 0 ? 1800 : -1800;
  }
  expect(hasVocalEnergy(hiss, 220)).toBe(false);

  // Clear 220 Hz vowel-like tone above noise floor should pass energy/ZCR gate
  const vocal = new Int16Array(sr);
  for (let i = 0; i < vocal.length; i++) {
    vocal[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / sr) * 2400);
  }
  expect(hasVocalEnergy(vocal, 220)).toBe(true);
});

test("SileroNeuralVad initializes WASM model and rejects stationary white noise", async () => {
  const vad = new SileroNeuralVad();
  const ready = await vad.init();
  expect(ready).toBe(true);

  const noise = new Int16Array(16000);
  let seed = 987654321;
  for (let i = 0; i < noise.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    noise[i] = Math.round(((seed / 0x7fffffff) * 2 - 1) * 2000);
  }
  const res = await vad.analyzeAndTrim(noise);
  expect(res.usedNeuralVad).toBe(true);
  expect(res.isSpeech).toBe(false);
  expect(res.maxProb).toBeLessThan(0.4);
});

test("isLikelySttHallucination drops Whisper noise phrases on low confidence while keeping clear user thanks", () => {
  expect(isLikelySttHallucination("Thank you for watching!")).toBe(true);
  expect(
    isLikelySttHallucination("Thank you.", {
      voicedMs: 180,
      peakRms: 750,
      noiseFloorRms: 250,
      maxSpeechProb: 0.42,
    }),
  ).toBe(true);
  expect(
    isLikelySttHallucination("Thank you.", {
      voicedMs: 420,
      peakRms: 2200,
      noiseFloorRms: 240,
      maxSpeechProb: 0.92,
    }),
  ).toBe(false);
});
