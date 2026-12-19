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

/**
 * Paces 20 ms Opus RTP packets onto a werift MediaStreamTrack and supports instant flush for barge-in.
 */
export class OutboundAudioStream {
  public readonly track = new MediaStreamTrack({ kind: "audio" });
  private readonly encoder = new OpusScript(OUT_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
  private readonly resampler = new StreamingResampler44to48();
  private readonly frameQueue: Int16Array[] = [];
  private readonly silentOpusFrame: Buffer;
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
  durationMs: number;
  voicedMs: number;
  peakRms: number;
  nearTts: boolean;
}

export interface InboundVadCallbacks {
  onUtterance: (payload: UtterancePayload) => void | Promise<void>;
  onBargeIn: () => void | Promise<void>;
  onSpeechState?: (speaking: boolean) => void | Promise<void>;
}

/**
 * Decodes incoming WebRTC Opus RTP packets, detects barge-in immediately,
 * and slices speech turns via energy VAD into 16 kHz WAV utterances for STT.
 */
export class InboundVadPipeline {
  private readonly decoder = new OpusScript(OUT_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
  private readonly highPass = new HighPassFilter16k();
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

    const pcm16 = this.highPass.process(raw16);
    const frameMs = (pcm16.length / IN_SAMPLE_RATE) * 1000;
    const rms = computeRms(pcm16);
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

    if (s.echoGuardDuringTts && playing) {
      this.preroll.length = 0;
      this.bargeStreak = 0;
      return;
    }

    const adaptiveVadThreshold = Math.max(s.vadRmsThreshold, Math.round(this.noiseFloorRms * 2.0));
    const softOnsetThreshold = Math.max(340, Math.round(adaptiveVadThreshold * 0.55));
    const keepSpeechThreshold = Math.max(260, Math.round(adaptiveVadThreshold * 0.4));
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
      // Do not buffer speaker-bleed audio into pre-roll while TTS is actively playing
      if (!this.inSpeech && !bargedInNow) {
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

    if (!this.inSpeech && !bargedInNow && now < this.cooldownUntilMs) {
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

      if (this.voicedMs >= 160 && this.speechChunks.length > 0) {
        const totalLen = this.speechChunks.reduce((acc, c) => acc + c.length, 0);
        const combined = new Int16Array(totalLen);
        let offset = 0;
        for (const chunk of this.speechChunks) {
          combined.set(chunk, offset);
          offset += chunk.length;
        }
        const denoised = denoisePcm16(combined, this.noiseFloorRms);
        const wavBytes = new Uint8Array(denoised.buffer, denoised.byteOffset, denoised.byteLength);
        const wav = pcm16ToWavBytes(wavBytes, IN_SAMPLE_RATE, 1);
        void this.callbacks.onUtterance({
          wav,
          durationMs: Math.round(this.speechMs),
          voicedMs: Math.round(this.voicedMs),
          peakRms: Math.round(this.peakRms),
          nearTts: this.nearTts,
        });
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
