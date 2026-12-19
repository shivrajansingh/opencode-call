import OpusScript from "opusscript";
import { MediaStreamTrack, RtpHeader, RtpPacket } from "werift";
import type { ConfigStore } from "./config";
import { pcm16ToWavBytes } from "./speech";

export const OUT_SAMPLE_RATE = 48000;
export const FRAME_SAMPLES_48K = 960; // 20 ms @ 48 kHz
export const IN_SAMPLE_RATE = 16000;
export const FRAME_SAMPLES_16K = 320; // 20 ms @ 16 kHz

/**
 * Stateful streaming linear resampler converting 44.1 kHz mono Int16 PCM chunks
 * into exact 960-sample 48 kHz mono Int16 frames without boundary clicks.
 */
export class StreamingResampler44to48 {
  private readonly ratio = 44100 / 48000; // ~0.91875 input samples per output sample
  private byteRemainder = Buffer.alloc(0);
  private prevSample = 0;
  private hasPrev = false;
  private srcPos = 0; // fractional position within [prevSample, input[0], ...]
  private outAcc = new Int16Array(FRAME_SAMPLES_48K);
  private outCount = 0;

  public reset(): void {
    this.byteRemainder = Buffer.alloc(0);
    this.prevSample = 0;
    this.hasPrev = false;
    this.srcPos = 0;
    this.outCount = 0;
  }

  public push(chunk: Uint8Array): Int16Array[] {
    const combined =
      this.byteRemainder.length > 0
        ? Buffer.concat([this.byteRemainder, Buffer.from(chunk)])
        : Buffer.from(chunk);
    const usableBytes = Math.floor(combined.length / 2) * 2;
    this.byteRemainder = combined.subarray(usableBytes);
    if (usableBytes === 0) return [];

    const inCount = usableBytes / 2;
    const input = new Int16Array(inCount);
    for (let i = 0; i < inCount; i++) {
      input[i] = combined.readInt16LE(i * 2);
    }

    const frames: Int16Array[] = [];
    // Index -1 corresponds to this.prevSample when hasPrev is true
    let pos = this.hasPrev ? this.srcPos : 0;

    while (pos < inCount - 1) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx < 0 ? this.prevSample : input[idx]!;
      const s1 = input[idx + 1]!;
      const interpolated = Math.round(s0 + (s1 - s0) * frac);
      this.outAcc[this.outCount++] = Math.max(-32768, Math.min(32767, interpolated));

      if (this.outCount === FRAME_SAMPLES_48K) {
        frames.push(this.outAcc.slice());
        this.outCount = 0;
      }
      pos += this.ratio;
    }

    this.prevSample = input[inCount - 1]!;
    this.hasPrev = true;
    // Next chunk starts at index 0 == old index inCount, so shift pos by inCount (rel to -1..0)
    this.srcPos = pos - inCount;
    return frames;
  }
}

export function downsample48to16(pcm48: Int16Array): Int16Array {
  const outLen = Math.floor(pcm48.length / 3);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const base = i * 3;
    out[i] = Math.round((pcm48[base]! + pcm48[base + 1]! + pcm48[base + 2]!) / 3);
  }
  return out;
}

export function computeRms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * 1st-order 85 Hz high-pass filter at 16 kHz to strip DC bias, AC hum, and room rumble.
 */
export class HighPassFilter16k {
  private readonly alpha = 0.967;
  private prevIn = 0;
  private prevOut = 0;

  public reset(): void {
    this.prevIn = 0;
    this.prevOut = 0;
  }

  public process(samples: Int16Array): Int16Array {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i]!;
      const y = this.alpha * (this.prevOut + x - this.prevIn);
      this.prevIn = x;
      this.prevOut = y;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(y)));
    }
    return out;
  }
}

/**
 * Gently attenuates pure background-noise gaps while preserving soft consonants,
 * word beginnings, and trailing syllables via lookahead + hangover ramps.
 */
export function denoisePcm16(pcm: Int16Array, noiseFloorRms: number): Int16Array {
  if (pcm.length === 0) return pcm;
  const blockSize = FRAME_SAMPLES_16K; // 20 ms @ 16 kHz
  const blockCount = Math.ceil(pcm.length / blockSize);
  const gateThreshold = Math.max(160, noiseFloorRms * 1.1);

  const active = new Uint8Array(blockCount);
  for (let b = 0; b < blockCount; b++) {
    const start = b * blockSize;
    const end = Math.min(pcm.length, start + blockSize);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = pcm[i]!;
      sumSq += s * s;
    }
    const blockRms = Math.sqrt(sumSq / (end - start));
    if (blockRms >= gateThreshold) {
      // 40 ms lookahead + 160 ms hangover so soft word starts/endings stay at full gain
      const from = Math.max(0, b - 2);
      const to = Math.min(blockCount - 1, b + 8);
      for (let k = from; k <= to; k++) active[k] = 1;
    }
  }

  const out = new Int16Array(pcm.length);
  let prevGain = 0.35;
  let peak = 0;
  for (let b = 0; b < blockCount; b++) {
    const start = b * blockSize;
    const end = Math.min(pcm.length, start + blockSize);
    const len = end - start;
    const targetGain = active[b] ? 1.0 : 0.35;
    for (let i = 0; i < len; i++) {
      const t = (i + 1) / len;
      const g = prevGain + (targetGain - prevGain) * t;
      const val = Math.round(pcm[start + i]! * g);
      out[start + i] = val;
      const abs = Math.abs(val);
      if (abs > peak) peak = abs;
    }
    prevGain = targetGain;
  }

  // Gentle gain boost for quiet mic input without clipping
  if (peak >= 600 && peak < 12000) {
    const gain = Math.min(3.5, 18000 / peak);
    for (let i = 0; i < out.length; i++) {
      out[i] = Math.max(-32768, Math.min(32767, Math.round(out[i]! * gain)));
    }
  }
  return out;
}

const REF_RING_SAMPLES = 64000;

/**
 * Paces 20 ms Opus RTP packets onto a werift MediaStreamTrack and supports instant flush for barge-in.
 * Keeps a rolling 16 kHz copy of everything emitted as an echo-cancellation reference.
 */
export class OutboundAudioStream implements EchoReferenceSource {
  public readonly track = new MediaStreamTrack({ kind: "audio" });
  private readonly encoder = new OpusScript(OUT_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
  private readonly resampler = new StreamingResampler44to48();
  private readonly frameQueue: Int16Array[] = [];
  private readonly silentOpusFrame: Buffer;
  private readonly refRing = new Float32Array(REF_RING_SAMPLES);
  private refTotalSamples = 0;
  private payloadType = 96;
  private seq = Math.floor(Math.random() * 10000);
  private timestamp = Math.floor(Math.random() * 100000);
  private readonly ssrc = (Math.random() * 0x7fffffff) >>> 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ttsActive = false;
  private nextMarker = false;

  constructor() {
    const silence = Buffer.alloc(FRAME_SAMPLES_48K * 2);
    this.silentOpusFrame = Buffer.from(this.encoder.encode(silence, FRAME_SAMPLES_48K));
  }

  public get refTotal(): number {
    return this.refTotalSamples;
  }

  public copyRef(absStart: number, out: Float32Array): boolean {
    const len = out.length;
    if (absStart < 0 || absStart + len > this.refTotalSamples) return false;
    if (absStart < this.refTotalSamples - REF_RING_SAMPLES) return false;
    let idx = absStart % REF_RING_SAMPLES;
    let written = 0;
    while (written < len) {
      const chunk = Math.min(len - written, REF_RING_SAMPLES - idx);
      out.set(this.refRing.subarray(idx, idx + chunk), written);
      written += chunk;
      idx = (idx + chunk) % REF_RING_SAMPLES;
    }
    return true;
  }

  public setPayloadType(pt: number): void {
    this.payloadType = pt;
  }

  public setTtsActive(active: boolean): void {
    if (active && !this.ttsActive) {
      this.nextMarker = true;
    }
    this.ttsActive = active;
  }

  public get isPlaying(): boolean {
    return this.ttsActive || this.frameQueue.length > 0;
  }

  public get queuedFrames(): number {
    return this.frameQueue.length;
  }

  public pushPcm44k(chunk: Uint8Array): void {
    const frames = this.resampler.push(chunk);
    for (const f of frames) {
      this.frameQueue.push(f);
    }
  }

  public flush(): void {
    this.frameQueue.length = 0;
    this.resampler.reset();
    this.ttsActive = false;
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.emitFrame();
    }, 20);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.flush();
    try {
      this.encoder.delete();
    } catch {
      // ignore cleanup errors
    }
  }

  private emitFrame(): void {
    let opusPayload: Buffer;
    let marker = false;
    const pcmFrame = this.frameQueue.shift();

    if (pcmFrame) {
      const pcmBuf = Buffer.from(pcmFrame.buffer, pcmFrame.byteOffset, pcmFrame.byteLength);
      opusPayload = Buffer.from(this.encoder.encode(pcmBuf, FRAME_SAMPLES_48K));
      if (this.nextMarker) {
        marker = true;
        this.nextMarker = false;
      }
    } else {
      opusPayload = this.silentOpusFrame;
    }

    const header = new RtpHeader({
      payloadType: this.payloadType,
      sequenceNumber: this.seq & 0xffff,
      timestamp: this.timestamp >>> 0,
      ssrc: this.ssrc,
      marker,
    });
    this.seq = (this.seq + 1) & 0xffff;
    this.timestamp = (this.timestamp + FRAME_SAMPLES_48K) >>> 0;

    try {
      this.track.writeRtp(new RtpPacket(header, opusPayload));
    } catch {
      // Track closed or peer disconnected
    }

    const refSamples = pcmFrame ? downsample48to16(pcmFrame) : null;
    for (let i = 0; i < FRAME_SAMPLES_16K; i++) {
      this.refRing[this.refTotalSamples % REF_RING_SAMPLES] = refSamples ? refSamples[i]! : 0;
      this.refTotalSamples += 1;
    }
  }
}

export interface EchoReferenceSource {
  readonly refTotal: number;
  copyRef(absStart: number, out: Float32Array): boolean;
}

const AEC_CORR_WINDOW = 2000;
const AEC_MAX_DELAY = 10000;
const AEC_FILTER_TAPS = 512;
const AEC_INBOUND_HISTORY = 2048;
const AEC_ESTIMATE_INTERVAL_FRAMES = 12;
const AEC_LOCK_CORR_THRESHOLD = 0.25;
const AEC_NLMS_MU = 0.7;

export interface EchoCancellationResult {
  residual: Int16Array;
  active: boolean;
}

/**
 * Server-side acoustic echo canceller: aligns inbound mic audio against the
 * outbound TTS reference via normalized cross-correlation, then removes the
 * echo with an NLMS adaptive FIR filter so user speech during TTS survives.
 */
export class ReferenceEchoCanceller {
  private readonly inboundRing = new Float32Array(AEC_INBOUND_HISTORY);
  private readonly corrIn = new Float32Array(AEC_CORR_WINDOW);
  private readonly refChunk = new Float32Array(AEC_CORR_WINDOW + AEC_MAX_DELAY);
  private readonly filterScratch = new Float32Array(AEC_FILTER_TAPS + 480);
  private weights = new Float32Array(AEC_FILTER_TAPS);
  private inTotal = 0;
  private locked = false;
  private offset = 0;
  private framesSinceEstimate = 0;
  private lowCorrStreak = 0;
  private framesSinceLock = 0;
  private consecutiveGoodFrames = 0;
  private converged = false;

  public get isLocked(): boolean {
    return this.locked;
  }

  public get isConverged(): boolean {
    return this.locked && this.converged;
  }

  public appendInbound(frame: Int16Array | Float32Array): void {
    for (let i = 0; i < frame.length; i++) {
      this.inboundRing[this.inTotal % AEC_INBOUND_HISTORY] = frame[i]!;
      this.inTotal += 1;
    }
  }

  public process(frame: Int16Array, ref: EchoReferenceSource): EchoCancellationResult {
    const n = frame.length;
    const i0 = this.inTotal;
    this.appendInbound(frame);
    this.framesSinceEstimate += 1;
    const estimateDue = this.locked
      ? this.framesSinceEstimate >= AEC_ESTIMATE_INTERVAL_FRAMES
      : this.framesSinceEstimate >= 3;
    if (estimateDue) {
      this.framesSinceEstimate = 0;
      const est = this.estimateDelay(ref);
      if (est) {
        if (!this.locked) {
          this.locked = true;
          this.offset = est.offset;
          this.weights = new Float32Array(AEC_FILTER_TAPS);
          this.weights[0] = est.gain;
          this.lowCorrStreak = 0;
          this.framesSinceLock = 0;
          this.consecutiveGoodFrames = 0;
          this.converged = false;
          console.log(
            `[aec] locked delay=${Math.round(est.delay / 16)}ms corr=${est.corr.toFixed(2)} gain=${est.gain.toFixed(2)}`,
          );
        } else {
          const delta = est.offset - this.offset;
          if (delta !== 0) {
            this.offset = est.offset;
            if (Math.abs(delta) >= AEC_FILTER_TAPS) {
              this.weights = new Float32Array(AEC_FILTER_TAPS);
              this.weights[0] = est.gain;
            } else {
              const shifted = new Float32Array(AEC_FILTER_TAPS);
              for (let k = 0; k < AEC_FILTER_TAPS; k++) {
                const src = k - delta;
                if (src >= 0 && src < AEC_FILTER_TAPS) shifted[k] = this.weights[src]!;
              }
              this.weights = shifted;
            }
          }
          this.lowCorrStreak = 0;
        }
      } else if (this.locked) {
        this.lowCorrStreak += 1;
        if (this.lowCorrStreak >= 8) {
          this.locked = false;
          this.weights = new Float32Array(AEC_FILTER_TAPS);
          this.framesSinceLock = 0;
          this.consecutiveGoodFrames = 0;
          this.converged = false;
          console.log("[aec] unlocked");
        }
      }
    }

    if (!this.locked) {
      return { residual: frame, active: false };
    }

    const start = i0 + this.offset - (AEC_FILTER_TAPS - 1);
    if (start < 0 || start + n + AEC_FILTER_TAPS - 1 > ref.refTotal) {
      return { residual: frame, active: false };
    }
    const scratch = this.filterScratch.subarray(0, n + AEC_FILTER_TAPS - 1);
    if (!ref.copyRef(start, scratch)) {
      return { residual: frame, active: false };
    }

    const L = AEC_FILTER_TAPS;
    const residual = new Int16Array(n);
    const w = this.weights;

    // Pass 1: residual with frozen weights to detect double-talk (user speech over the echo).
    let inSq = 0;
    let preSq = 0;
    for (let j = 0; j < n; j++) {
      const head = j + L - 1;
      let dot = 0;
      for (let k = 0; k < L; k++) {
        dot += w[k]! * scratch[head - k]!;
      }
      const target = frame[j]!;
      const outSample = Math.max(-32768, Math.min(32767, Math.round(target - dot)));
      residual[j] = outSample;
      inSq += target * target;
      preSq += outSample * outSample;
    }
    const inFrameRms = Math.sqrt(inSq / n);
    const preRatio = inFrameRms > 60 ? Math.sqrt(preSq / n) / inFrameRms : 0;
    const allowAdapt = !this.converged || preRatio < 0.5;

    // Pass 2: NLMS update only when the mic signal is echo-dominated, so user speech is untouched.
    if (allowAdapt) {
      for (let j = 0; j < n; j++) {
        const head = j + L - 1;
        let dot = 0;
        let energy = 0;
        for (let k = 0; k < L; k++) {
          const x = scratch[head - k]!;
          dot += w[k]! * x;
          energy += x * x;
        }
        const err = frame[j]! - dot;
        residual[j] = Math.max(-32768, Math.min(32767, Math.round(err)));
        const norm = (AEC_NLMS_MU * err) / (energy + 1e-3);
        if (norm !== 0) {
          for (let k = 0; k < L; k++) {
            const next = w[k]! + norm * scratch[head - k]!;
            w[k] = next > 4 ? 4 : next < -4 ? -4 : next;
          }
        }
      }
    }
    this.framesSinceLock += 1;

    if (!this.converged) {
      if (inFrameRms > 100) {
        if (preRatio < 0.3) {
          this.consecutiveGoodFrames += 1;
          if (this.consecutiveGoodFrames >= 3) {
            this.converged = true;
            console.log(`[aec] converged after ${this.framesSinceLock} frames`);
          }
        } else {
          this.consecutiveGoodFrames = 0;
        }
      }
      return { residual: frame, active: false };
    }
    return { residual, active: true };
  }

  private estimateDelay(
    ref: EchoReferenceSource,
  ): { offset: number; delay: number; corr: number; gain: number } | null {
    const W = AEC_CORR_WINDOW;
    if (this.inTotal < W || ref.refTotal < W + AEC_MAX_DELAY) return null;

    const startAbs = this.inTotal - W;
    let inEnergy = 0;
    for (let j = 0; j < W; j++) {
      const s = this.inboundRing[(startAbs + j) % AEC_INBOUND_HISTORY]!;
      this.corrIn[j] = s;
      inEnergy += s * s;
    }
    if (inEnergy < W * 60 * 60) return null;

    const chunkStart = ref.refTotal - W - AEC_MAX_DELAY;
    if (!ref.copyRef(chunkStart, this.refChunk)) return null;

    let coarseInEnergy = 0;
    for (let j = 0; j < W; j += 2) {
      const s = this.corrIn[j]!;
      coarseInEnergy += s * s;
    }
    if (coarseInEnergy <= 0) return null;

    let bestCoarseDelay = -1;
    let bestCoarseScore = -1;
    for (let d = 0; d <= AEC_MAX_DELAY; d += 2) {
      const offsetInChunk = AEC_MAX_DELAY - d;
      let dot = 0;
      let refE = 0;
      for (let j = 0; j < W; j += 2) {
        const r = this.refChunk[j + offsetInChunk]!;
        dot += this.corrIn[j]! * r;
        refE += r * r;
      }
      if (dot <= 0 || refE <= 0) continue;
      const score = dot / Math.sqrt(coarseInEnergy * refE);
      if (score > bestCoarseScore) {
        bestCoarseScore = score;
        bestCoarseDelay = d;
      }
    }
    if (bestCoarseDelay < 0) return null;

    let bestDelay = bestCoarseDelay;
    let bestScore = -1;
    let bestDot = 0;
    let bestRefE = 0;
    const dMin = Math.max(0, bestCoarseDelay - 4);
    const dMax = Math.min(AEC_MAX_DELAY, bestCoarseDelay + 4);
    for (let d = dMin; d <= dMax; d++) {
      const offsetInChunk = AEC_MAX_DELAY - d;
      let dot = 0;
      let refE = 0;
      for (let j = 0; j < W; j++) {
        const r = this.refChunk[j + offsetInChunk]!;
        dot += this.corrIn[j]! * r;
        refE += r * r;
      }
      if (dot <= 0 || refE <= 0) continue;
      const score = dot / Math.sqrt(inEnergy * refE);
      if (score > bestScore) {
        bestScore = score;
        bestDelay = d;
        bestDot = dot;
        bestRefE = refE;
      }
    }
    if (bestScore < AEC_LOCK_CORR_THRESHOLD || bestRefE <= 0) return null;

    const gain = Math.max(-2, Math.min(2, bestDot / bestRefE));
    return {
      offset: ref.refTotal - this.inTotal - bestDelay,
      delay: bestDelay,
      corr: bestScore,
      gain,
    };
  }
}

export interface RecentSpokenEntry {
  text: string;
  at: number;
}

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Detects when the server's own spoken TTS audio leaked back into the mic
 * during or right after playback so the agent never triggers itself in a loop.
 */
export function isSelfEchoTranscript(
  transcript: string,
  recentSpoken: RecentSpokenEntry[],
  nearTts: boolean,
  now = Date.now(),
): boolean {
  if (!nearTts) return false;
  const candWords = normalizeWords(transcript);
  if (candWords.length === 0) return false;
  const candJoined = candWords.join(" ");

  for (const entry of recentSpoken) {
    if (now - entry.at > 12000) continue;
    const spokenWords = normalizeWords(entry.text);
    if (spokenWords.length === 0) continue;
    const spokenJoined = spokenWords.join(" ");
    const spokenSet = new Set(spokenWords);

    if (candWords.length === 1) {
      const word = candWords[0]!;
      if (word.length >= 4 && spokenSet.has(word)) {
        return true;
      }
      continue;
    }

    if (candJoined.length >= 6 && spokenJoined.includes(candJoined)) {
      return true;
    }

    let matches = 0;
    for (const w of candWords) {
      if (spokenSet.has(w)) matches += 1;
    }
    if (matches >= 2 && matches / candWords.length >= 0.6) {
      return true;
    }
  }
  return false;
}

export interface UtterancePayload {
  wav: Uint8Array;
  pcm16: Int16Array;
  durationMs: number;
  voicedMs: number;
  peakRms: number;
  noiseFloorRms: number;
  nearTts: boolean;
}

export function computeZeroCrossingRate(samples: Int16Array): number {
  if (samples.length < 2) return 0;
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1]!;
    const curr = samples[i]!;
    if ((prev >= 0 && curr < 0) || (prev < 0 && curr >= 0)) {
      crossings += 1;
    }
  }
  return crossings / (samples.length - 1);
}

/**
 * Synchronous spectral/energy gate rejecting broadband hiss/rustles and weak noise bursts.
 */
export function hasVocalEnergy(
  pcm16: Int16Array,
  noiseFloorRms: number,
  minPeakRms = 420,
): boolean {
  if (pcm16.length < 1600) return false;
  const frameLen = 320;
  let vocalFrames = 0;
  let peakRms = 0;
  const frameThreshold = Math.max(minPeakRms, Math.round(noiseFloorRms * 1.9));
  for (let offset = 0; offset + frameLen <= pcm16.length; offset += frameLen) {
    const slice = pcm16.subarray(offset, offset + frameLen);
    const rms = computeRms(slice);
    if (rms > peakRms) peakRms = rms;
    if (rms >= frameThreshold) {
      const zcr = computeZeroCrossingRate(slice);
      if (zcr <= 0.45) {
        vocalFrames += 1;
      }
    }
  }
  return vocalFrames >= 3 && peakRms >= frameThreshold;
}

export interface InboundVadCallbacks {
  onUtterance: (payload: UtterancePayload) => void | Promise<void>;
  onBargeIn: () => void | Promise<void>;
  onSpeechState?: (speaking: boolean) => void | Promise<void>;
}

const ECHO_TAIL_MS = 900;

/**
 * Decodes incoming WebRTC Opus RTP packets, detects barge-in immediately,
 * and slices speech turns via energy VAD into 16 kHz WAV utterances for STT.
 */
export class InboundVadPipeline {
  private readonly decoder = new OpusScript(OUT_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
  private readonly highPass = new HighPassFilter16k();
  private readonly echo = new ReferenceEchoCanceller();
  private readonly preroll: Int16Array[] = [];
  private readonly speechChunks: Int16Array[] = [];
  private noiseFloorRms = 220;
  private inSpeech = false;
  private loudStreak = 0;
  private softStreak = 0;
  private bargeStreak = 0;
  private silenceMs = 0;
  private speechMs = 0;
  private voicedMs = 0;
  private peakRms = 0;
  private nearTts = false;
  private wasPlaying = false;
  private lastPlayingAtMs = 0;
  private cooldownUntilMs = 0;
  private closed = false;

  constructor(
    private readonly config: ConfigStore,
    private readonly outbound: OutboundAudioStream,
    private readonly callbacks: InboundVadCallbacks,
  ) {}

  public close(): void {
    this.closed = true;
    try {
      this.decoder.delete();
    } catch {
      // ignore cleanup errors
    }
  }

  public handleRtp(pkt: RtpPacket): void {
    if (this.closed || !pkt.payload || pkt.payload.length === 0) return;

    let decodedBuf: Buffer;
    try {
      decodedBuf = Buffer.from(this.decoder.decode(pkt.payload));
    } catch {
      return;
    }
    if (decodedBuf.length < 4) return;

    const pcm48 = new Int16Array(
      decodedBuf.buffer,
      decodedBuf.byteOffset,
      Math.floor(decodedBuf.byteLength / 2),
    );
    const raw16 = downsample48to16(pcm48);
    if (raw16.length === 0) return;

    const frameMs = (raw16.length / IN_SAMPLE_RATE) * 1000;
    const s = this.config.settings;
    const now = Date.now();
    const playing = this.outbound.isPlaying;
    if (playing) {
      this.lastPlayingAtMs = now;
    }

    if (this.wasPlaying && !playing) {
      this.cooldownUntilMs = now + 550;
    }
    this.wasPlaying = playing;

    const echoTail = s.echoGuardDuringTts && now - this.lastPlayingAtMs < ECHO_TAIL_MS;
    const echoPhase = s.echoGuardDuringTts && (playing || echoTail);
    let pcm16: Int16Array;
    let echoCancelled = false;
    if (echoPhase) {
      const aec = this.echo.process(raw16, this.outbound);
      if (!aec.active) {
        // Echo canceller has not locked onto the speaker echo yet: stay muted instead of self-triggering.
        this.preroll.length = 0;
        this.bargeStreak = 0;
        this.loudStreak = 0;
        this.softStreak = 0;
        return;
      }
      pcm16 = this.highPass.process(aec.residual);
      echoCancelled = true;
    } else {
      this.echo.appendInbound(raw16);
      pcm16 = this.highPass.process(raw16);
    }

    const rms = computeRms(pcm16);
    const adaptiveVadThreshold = Math.max(s.vadRmsThreshold, Math.round(this.noiseFloorRms * 2.1));
    const softOnsetThreshold = Math.max(420, Math.round(adaptiveVadThreshold * 0.68));
    const keepSpeechThreshold = Math.max(300, Math.round(adaptiveVadThreshold * 0.45));
    const adaptiveBargeThreshold = Math.max(
      s.bargeInRmsThreshold,
      Math.round(this.noiseFloorRms * 3.0),
    );

    // Instant barge-in while TTS is active
    let bargedInNow = false;
    if (playing) {
      if (rms >= adaptiveBargeThreshold) {
        this.bargeStreak += 1;
        if (this.bargeStreak >= s.bargeInMinFrames) {
          this.bargeStreak = 0;
          bargedInNow = true;
          void this.callbacks.onBargeIn();
        }
      } else {
        this.bargeStreak = 0;
      }
      if (!echoCancelled && !this.inSpeech && !bargedInNow) {
        // No echo reference available: do not buffer speaker-bleed audio into pre-roll.
        if (rms < adaptiveBargeThreshold) {
          this.preroll.length = 0;
          this.loudStreak = 0;
          this.softStreak = 0;
        } else {
          this.preroll.push(pcm16);
          if (this.preroll.length > 10) this.preroll.shift();
        }
        return;
      }
    } else {
      this.bargeStreak = 0;
    }

    if (!this.inSpeech && !bargedInNow && !echoCancelled && now < this.cooldownUntilMs) {
      this.preroll.length = 0;
      this.loudStreak = 0;
      this.softStreak = 0;
      return;
    }

    const isOnsetLoud = rms >= adaptiveVadThreshold;
    const isSoftLoud = rms >= softOnsetThreshold;
    const isKeepLoud = rms >= keepSpeechThreshold;

    if (!this.inSpeech) {
      // Adapt noise floor down quickly on quiet frames, and only very slowly upward on low ambient frames
      if (!playing && !isSoftLoud) {
        if (rms < this.noiseFloorRms) {
          this.noiseFloorRms = Math.max(110, this.noiseFloorRms * 0.94 + rms * 0.06);
        } else if (rms < Math.min(s.vadRmsThreshold * 0.7, this.noiseFloorRms * 1.5)) {
          this.noiseFloorRms = Math.min(1400, this.noiseFloorRms * 0.995 + rms * 0.005);
        }
      }
      this.preroll.push(pcm16);
      if (this.preroll.length > 50) this.preroll.shift(); // 1000 ms pre-roll to preserve quiet opening words

      if (isOnsetLoud) {
        this.loudStreak += 1;
      } else {
        this.loudStreak = 0;
      }
      if (isSoftLoud) {
        this.softStreak += 1;
      } else {
        this.softStreak = 0;
      }

      if (bargedInNow || this.loudStreak >= 3 || this.softStreak >= 6) {
        this.inSpeech = true;
        this.silenceMs = 0;
        this.speechMs = this.preroll.length * frameMs;
        this.voicedMs = Math.max(this.loudStreak, this.softStreak, 1) * frameMs;
        this.peakRms = rms;
        this.nearTts = playing || now - this.lastPlayingAtMs < 3500;
        this.speechChunks.length = 0;
        this.speechChunks.push(...this.preroll);
        this.preroll.length = 0;
        void this.callbacks.onSpeechState?.(true);
      }
      return;
    }

    this.speechChunks.push(pcm16);
    this.speechMs += frameMs;
    if (rms > this.peakRms) this.peakRms = rms;
    if (isKeepLoud) {
      this.voicedMs += frameMs;
      this.silenceMs = 0;
    } else {
      this.silenceMs += frameMs;
    }

    if (this.silenceMs >= s.vadSilenceMs || this.speechMs >= 45000) {
      this.inSpeech = false;
      this.loudStreak = 0;
      this.softStreak = 0;
      void this.callbacks.onSpeechState?.(false);

      const minPeakGate = Math.max(adaptiveVadThreshold * 0.85, this.noiseFloorRms * 2.2);
      if (this.voicedMs >= 200 && this.peakRms >= minPeakGate && this.speechChunks.length > 0) {
        const totalLen = this.speechChunks.reduce((acc, c) => acc + c.length, 0);
        const combined = new Int16Array(totalLen);
        let offset = 0;
        for (const chunk of this.speechChunks) {
          combined.set(chunk, offset);
          offset += chunk.length;
        }
        const denoised = denoisePcm16(combined, this.noiseFloorRms);
        if (hasVocalEnergy(denoised, this.noiseFloorRms, softOnsetThreshold)) {
          const wavBytes = new Uint8Array(denoised.buffer, denoised.byteOffset, denoised.byteLength);
          const wav = pcm16ToWavBytes(wavBytes, IN_SAMPLE_RATE, 1);
          void this.callbacks.onUtterance({
            wav,
            pcm16: denoised,
            durationMs: Math.round(this.speechMs),
            voicedMs: Math.round(this.voicedMs),
            peakRms: Math.round(this.peakRms),
            noiseFloorRms: Math.round(this.noiseFloorRms),
            nearTts: this.nearTts,
          });
        }
      }

      this.speechChunks.length = 0;
      this.silenceMs = 0;
      this.speechMs = 0;
      this.voicedMs = 0;
      this.peakRms = 0;
      this.nearTts = false;
    }
  }
}
