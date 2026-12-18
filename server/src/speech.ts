import { HEYGEN_VOICES, type ConfigStore, type HeygenVoice } from "./config";

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

export function resolveHeygenVoice(requested: string | undefined, fallback: HeygenVoice): HeygenVoice {
  const clean = (requested || "").trim().toLowerCase();
  return (HEYGEN_VOICES as readonly string[]).includes(clean) ? (clean as HeygenVoice) : fallback;
}

export function resample44100to24000(pcm44kBytes: Uint8Array): Uint8Array {
  const inCount = Math.floor(pcm44kBytes.byteLength / 2);
  if (inCount < 2) return new Uint8Array(0);
  const view = new DataView(pcm44kBytes.buffer, pcm44kBytes.byteOffset, inCount * 2);
  const ratio = 44100 / 24000;
  const outCount = Math.floor((inCount - 1) / ratio);
  const out = new Uint8Array(outCount * 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < outCount; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = view.getInt16(idx * 2, true);
    const s1 = view.getInt16((idx + 1) * 2, true);
    const sample = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    outView.setInt16(i * 2, sample, true);
  }
  return out;
}

export function pcm16ToWavBytes(
  pcmBytes: Uint8Array,
  sampleRate = 16000,
  channels = 1,
): Uint8Array {
  const dataLen = pcmBytes.byteLength;
  const buffer = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // Linear PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataLen, true);

  new Uint8Array(buffer, 44).set(pcmBytes);
  return new Uint8Array(buffer);
}

export class SpeechService {
  constructor(private readonly config: ConfigStore) {}

  private authHeaders(): Record<string, string> {
    if (!this.config.openrouterKey) {
      throw new Error("OPENROUTER_KEY is not configured in .env");
    }
    return {
      Authorization: `Bearer ${this.config.openrouterKey}`,
      "Content-Type": "application/json",
    };
  }

  public async transcribeWav(wavBytes: Uint8Array): Promise<string> {
    const b64 = Buffer.from(wavBytes).toString("base64");
    const payload: Record<string, unknown> = {
      model: this.config.sttModel,
      input_audio: {
        data: b64,
        format: "wav",
      },
    };
    const lang = this.config.settings.sttLanguage;
    if (lang === "hi" || lang === "en") {
      payload.language = lang;
    }

    const resp = await fetch(`${OPENROUTER_BASE}/audio/transcriptions`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`OpenRouter STT error ${resp.status}: ${errText.slice(0, 240)}`);
    }
    const json = (await resp.json()) as { text?: string };
    return String(json.text || "").trim();
  }

  public async *streamTtsPcm(
    text: string,
    signal: AbortSignal,
    voiceOverride?: string,
  ): AsyncGenerator<Uint8Array, void, unknown> {
    const cleaned = text.trim();
    if (!cleaned) return;
    const voice = resolveHeygenVoice(voiceOverride, this.config.settings.voice);

    const resp = await fetch(`${OPENROUTER_BASE}/audio/speech`, {
      method: "POST",
      headers: this.authHeaders(),
      signal,
      body: JSON.stringify({
        model: this.config.ttsModel,
        input: cleaned,
        voice,
        response_format: "pcm",
        stream_format: "audio",
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`OpenRouter TTS error ${resp.status}: ${errText.slice(0, 240)}`);
    }
    if (!resp.body) return;

    const reader = resp.body.getReader();
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield value;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  public async synthesizeWav24k(text: string, voiceOverride?: string): Promise<Uint8Array> {
    const ac = new AbortController();
    const chunks: Uint8Array[] = [];
    for await (const chunk of this.streamTtsPcm(text, ac.signal, voiceOverride)) {
      chunks.push(chunk);
    }
    const pcm44k = Buffer.concat(chunks);
    const pcm24k = resample44100to24000(pcm44k);
    return pcm16ToWavBytes(pcm24k, 24000, 1);
  }
}
