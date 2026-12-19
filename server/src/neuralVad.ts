import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const FRAME_SAMPLES = 512; // 32 ms @ 16 kHz (required by Silero VAD v5)
const STATE_SIZE = 2 * 1 * 128;

export interface NeuralVadResult {
  isSpeech: boolean;
  usedNeuralVad: boolean;
  maxProb: number;
  speechFrameCount: number;
  totalFrames: number;
  trimmedPcm: Int16Array;
}

export interface NeuralVadOptions {
  onsetThreshold?: number;
  frameThreshold?: number;
  minSpeechFrames?: number;
  padSamples?: number;
}

type OrtModule = typeof import("onnxruntime-web");

/**
 * Pure-WASM Silero VAD v5 wrapper for filtering environmental noise before Whisper STT.
 * Serializes inference calls so a single ONNX Runtime Web session is safe across concurrent turns.
 */
export class SileroNeuralVad {
  private ort: OrtModule | null = null;
  private session: Awaited<ReturnType<OrtModule["InferenceSession"]["create"]>> | null = null;
  private initPromise: Promise<boolean> | null = null;
  private runChain: Promise<void> = Promise.resolve();
  private initErrorLogged = false;

  public async init(): Promise<boolean> {
    if (this.session) return true;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const req = createRequire(import.meta.url);
        const ortPkgDir = dirname(req.resolve("onnxruntime-web/package.json"));
        const vadDistDir = resolve(dirname(req.resolve("@ricky0123/vad-web/package.json")), "dist");
        const modelPath = resolve(vadDistDir, "silero_vad_v5.onnx");
        const ortDistUrl = pathToFileURL(resolve(ortPkgDir, "dist") + "/").href;

        const ort = await import("onnxruntime-web");
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.wasmPaths = ortDistUrl;

        const modelBytes = readFileSync(modelPath);
        const session = await ort.InferenceSession.create(modelBytes, {
          executionProviders: ["wasm"],
        });

        this.ort = ort;
        this.session = session;
        console.log("[neural-vad] Silero VAD v5 initialized (WASM)");
        return true;
      } catch (err) {
        if (!this.initErrorLogged) {
          this.initErrorLogged = true;
          console.warn(
            "[neural-vad] Unavailable, falling back to spectral energy gate:",
            err instanceof Error ? err.message : String(err),
          );
        }
        return false;
      }
    })();

    return this.initPromise;
  }

  public async analyzeAndTrim(
    pcm16: Int16Array,
    options: NeuralVadOptions = {},
  ): Promise<NeuralVadResult> {
    const onsetThreshold = options.onsetThreshold ?? 0.48;
    const frameThreshold = options.frameThreshold ?? 0.35;
    const minSpeechFrames = options.minSpeechFrames ?? 3;
    const padSamples = options.padSamples ?? 3520; // ~220 ms @ 16 kHz

    const ready = await this.init();
    if (!ready || !this.ort || !this.session) {
      return {
        isSpeech: true,
        usedNeuralVad: false,
        maxProb: 1,
        speechFrameCount: Math.floor(pcm16.length / FRAME_SAMPLES),
        totalFrames: Math.floor(pcm16.length / FRAME_SAMPLES),
        trimmedPcm: pcm16,
      };
    }

    const ort = this.ort;
    const session = this.session;

    let result!: NeuralVadResult;
    const prev = this.runChain;
    let release!: () => void;
    this.runChain = new Promise<void>((r) => {
      release = r;
    });

    await prev;
    try {
      const totalFrames = Math.ceil(pcm16.length / FRAME_SAMPLES);
      let state: InstanceType<OrtModule["Tensor"]> = new ort.Tensor(
        "float32",
        new Float32Array(STATE_SIZE),
        [2, 1, 128],
      );
      const sr = new ort.Tensor("int64", BigInt64Array.from([16000n]), [1]);

      let maxProb = 0;
      let speechFrameCount = 0;
      let firstSpeechFrame = -1;
      let lastSpeechFrame = -1;

      for (let f = 0; f < totalFrames; f++) {
        const start = f * FRAME_SAMPLES;
        const floatFrame = new Float32Array(FRAME_SAMPLES);
        const copyLen = Math.min(FRAME_SAMPLES, pcm16.length - start);
        for (let i = 0; i < copyLen; i++) {
          floatFrame[i] = pcm16[start + i]! / 32768;
        }

        const input = new ort.Tensor("float32", floatFrame, [1, FRAME_SAMPLES]);
        const out = await session.run({ input, state, sr });
        if (out.stateN) {
          state = out.stateN;
        }
        const prob = Number(out.output?.data?.[0] ?? 0);
        if (prob > maxProb) maxProb = prob;
        if (prob >= frameThreshold) {
          speechFrameCount += 1;
          if (firstSpeechFrame < 0) firstSpeechFrame = f;
          lastSpeechFrame = f;
        }
      }

      const isSpeech = maxProb >= onsetThreshold && speechFrameCount >= minSpeechFrames;
      let trimmedPcm = pcm16;
      if (isSpeech && firstSpeechFrame >= 0 && lastSpeechFrame >= firstSpeechFrame) {
        const trimStart = Math.max(0, firstSpeechFrame * FRAME_SAMPLES - padSamples);
        const trimEnd = Math.min(pcm16.length, (lastSpeechFrame + 1) * FRAME_SAMPLES + padSamples);
        if (trimEnd > trimStart) {
          trimmedPcm = pcm16.subarray(trimStart, trimEnd);
        }
      }

      result = {
        isSpeech,
        usedNeuralVad: true,
        maxProb,
        speechFrameCount,
        totalFrames,
        trimmedPcm,
      };
    } catch (err) {
      console.warn(
        "[neural-vad] Inference failed, allowing utterance via energy gate:",
        err instanceof Error ? err.message : String(err),
      );
      result = {
        isSpeech: true,
        usedNeuralVad: false,
        maxProb: 1,
        speechFrameCount: Math.floor(pcm16.length / FRAME_SAMPLES),
        totalFrames: Math.floor(pcm16.length / FRAME_SAMPLES),
        trimmedPcm: pcm16,
      };
    } finally {
      release();
    }

    return result;
  }
}
