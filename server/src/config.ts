import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { dirname, resolve } from "node:path";

export const SERVER_ROOT = resolve(import.meta.dir, "..");
export const PROJECT_ROOT = resolve(SERVER_ROOT, "..");
export const DATA_DIR = resolve(SERVER_ROOT, "data");
export const SETTINGS_FILE = resolve(DATA_DIR, "settings.json");

export const HEYGEN_VOICES = [
  "nadine",
  "tabitha",
  "bram",
  "gareth",
  "noelle",
  "meredith",
  "sabrina",
  "lucian",
  "weston",
  "vincent",
] as const;

export type HeygenVoice = (typeof HEYGEN_VOICES)[number];
export type SttLanguage = "auto" | "hi" | "en";

export interface VocabEntry {
  id: string;
  word: string;
  pronunciation: string;
  variants: string;
  meaning: string;
}

export interface OrchestratorTarget {
  provider: "opencode-go" | "openrouter";
  chatUrl: string;
  model: string;
  apiKey: string;
}

export interface AppSettings {
  voice: HeygenVoice;
  sttLanguage: SttLanguage;
  orchestratorModel: string;
  workspaceDir: string;
  vadRmsThreshold: number;
  vadSilenceMs: number;
  bargeInRmsThreshold: number;
  bargeInMinFrames: number;
  echoGuardDuringTts: boolean;
  customVocabulary: VocabEntry[];
}

function loadEnvFromProjectRoot(): Record<string, string> {
  const out: Record<string, string> = {};
  const envPath = resolve(PROJECT_ROOT, ".env");
  if (!existsSync(envPath)) return out;
  const raw = readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const eq = trimmed.indexOf("=");
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function loadOpencodeGoAuthKey(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  const candidates = [
    xdgDataHome ? resolve(xdgDataHome, "opencode", "auth.json") : "",
    resolve(homedir(), ".local", "share", "opencode", "auth.json"),
  ].filter(Boolean);
  for (const authPath of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(authPath, "utf8"));
      const entry = parsed?.["opencode-go"];
      if (entry && typeof entry.key === "string" && entry.key.trim()) {
        return entry.key.trim();
      }
    } catch {}
  }
  return "";
}

export class ConfigStore {
  public readonly openrouterKey: string;
  public readonly opencodeGoKey: string;
  public readonly sttModel: string;
  public readonly ttsModel: string;
  public settings: AppSettings;

  constructor(private readonly settingsPath: string = SETTINGS_FILE) {
    const fileEnv = loadEnvFromProjectRoot();
    this.openrouterKey = (process.env.OPENROUTER_KEY || fileEnv.OPENROUTER_KEY || "").trim();
    this.opencodeGoKey = (
      process.env.OPENCODE_API ||
      fileEnv.OPENCODE_API ||
      process.env.OPENCODE_API_KEY ||
      fileEnv.OPENCODE_API_KEY ||
      loadOpencodeGoAuthKey()
    ).trim();
    this.sttModel = (
      process.env.OPENROUTER_STT_MODEL ||
      fileEnv.OPENROUTER_STT_MODEL ||
      "openai/whisper-large-v3-turbo"
    ).trim();
    this.ttsModel = (
      process.env.OPENROUTER_TTS_MODEL ||
      fileEnv.OPENROUTER_TTS_MODEL ||
      "heygen/heygen-voice-1-turbo:free"
    ).trim();
    const defaultModel = (
      process.env.OPENROUTER_LLM_MODEL ||
      fileEnv.OPENROUTER_LLM_MODEL ||
      "openai/gpt-4o-mini"
    ).trim();
    this.settings = this.loadSettings(defaultModel);
    const opencodeModel = (process.env.OPENCODE_MODEL || fileEnv.OPENCODE_MODEL || "").trim();
    if (opencodeModel) {
      const bareModel = opencodeModel.startsWith("opencode-go/")
        ? opencodeModel.slice("opencode-go/".length)
        : opencodeModel;
      this.settings.orchestratorModel = `opencode-go/${bareModel}`;
    }
  }

  private defaultSettings(defaultModel: string): AppSettings {
    return {
      voice: "nadine",
      sttLanguage: "auto",
      orchestratorModel: defaultModel,
      workspaceDir: PROJECT_ROOT,
      vadRmsThreshold: 500,
      vadSilenceMs: 950,
      bargeInRmsThreshold: 2200,
      bargeInMinFrames: 5,
      echoGuardDuringTts: true,
      customVocabulary: [],
    };
  }

  private loadSettings(defaultModel: string): AppSettings {
    const defaults = this.defaultSettings(defaultModel);
    if (!existsSync(this.settingsPath)) {
      this.saveSettings(defaults);
      return defaults;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath, "utf8"));
      const vocabRaw = Array.isArray(parsed.customVocabulary) ? parsed.customVocabulary : [];
      const vocab: VocabEntry[] = vocabRaw
        .filter((v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null)
        .map((v: Record<string, unknown>): VocabEntry => ({
          id: String(v.id || crypto.randomUUID().slice(0, 8)),
          word: String(v.word || "").trim(),
          pronunciation: String(v.pronunciation || "").trim(),
          variants: String(v.variants || "").trim(),
          meaning: String(v.meaning || "").trim(),
        }))
        .filter((v: VocabEntry) => v.word.length > 0);

      const voice = HEYGEN_VOICES.includes(parsed.voice) ? parsed.voice : "nadine";
      const sttLanguage: SttLanguage =
        parsed.sttLanguage === "hi" || parsed.sttLanguage === "en" ? parsed.sttLanguage : "auto";

      return {
        voice,
        sttLanguage,
        orchestratorModel: String(parsed.orchestratorModel || defaultModel).trim(),
        workspaceDir:
          parsed.workspaceDir && existsSync(String(parsed.workspaceDir))
            ? String(parsed.workspaceDir)
            : PROJECT_ROOT,
        vadRmsThreshold: clampInt(parsed.vadRmsThreshold, 100, 8000, defaults.vadRmsThreshold),
        vadSilenceMs: clampInt(parsed.vadSilenceMs, 250, 3000, defaults.vadSilenceMs),
        bargeInRmsThreshold: clampInt(
          parsed.bargeInRmsThreshold,
          200,
          12000,
          defaults.bargeInRmsThreshold,
        ),
        bargeInMinFrames: clampInt(parsed.bargeInMinFrames, 1, 20, defaults.bargeInMinFrames),
        echoGuardDuringTts:
          typeof parsed.echoGuardDuringTts === "boolean"
            ? parsed.echoGuardDuringTts
            : defaults.echoGuardDuringTts,
        customVocabulary: vocab,
      };
    } catch {
      return defaults;
    }
  }

  private saveSettings(settings: AppSettings): void {
    mkdirSync(dirname(this.settingsPath), { recursive: true });
    writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2), "utf8");
  }

  public toPublicJson() {
    return {
      ...this.settings,
      availableVoices: [...HEYGEN_VOICES],
      sttModel: this.sttModel,
      ttsModel: this.ttsModel,
      apiKeyConfigured: this.openrouterKey.length > 0,
      opencodeGoKeyConfigured: this.opencodeGoKey.length > 0,
    };
  }

  public resolveOrchestratorTarget(): OrchestratorTarget {
    const configured = this.settings.orchestratorModel.trim();
    if (configured.startsWith("opencode-go/")) {
      return {
        provider: "opencode-go",
        chatUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions",
        model: configured.slice("opencode-go/".length),
        apiKey: this.opencodeGoKey,
      };
    }
    return {
      provider: "openrouter",
      chatUrl: "https://openrouter.ai/api/v1/chat/completions",
      model: configured,
      apiKey: this.openrouterKey,
    };
  }

  public update(patch: Record<string, unknown>): AppSettings {
    const s = this.settings;
    if (typeof patch.voice === "string" && HEYGEN_VOICES.includes(patch.voice as HeygenVoice)) {
      s.voice = patch.voice as HeygenVoice;
    }
    if (patch.sttLanguage === "auto" || patch.sttLanguage === "hi" || patch.sttLanguage === "en") {
      s.sttLanguage = patch.sttLanguage;
    }
    if (typeof patch.orchestratorModel === "string" && patch.orchestratorModel.trim()) {
      s.orchestratorModel = patch.orchestratorModel.trim();
    }
    if (typeof patch.workspaceDir === "string" && patch.workspaceDir.trim()) {
      const candidate = resolve(patch.workspaceDir.trim());
      if (existsSync(candidate)) {
        s.workspaceDir = candidate;
      }
    }
    if (patch.vadRmsThreshold !== undefined) {
      s.vadRmsThreshold = clampInt(patch.vadRmsThreshold, 100, 8000, s.vadRmsThreshold);
    }
    if (patch.vadSilenceMs !== undefined) {
      s.vadSilenceMs = clampInt(patch.vadSilenceMs, 250, 3000, s.vadSilenceMs);
    }
    if (patch.bargeInRmsThreshold !== undefined) {
      s.bargeInRmsThreshold = clampInt(
        patch.bargeInRmsThreshold,
        200,
        12000,
        s.bargeInRmsThreshold,
      );
    }
    if (patch.bargeInMinFrames !== undefined) {
      s.bargeInMinFrames = clampInt(patch.bargeInMinFrames, 1, 20, s.bargeInMinFrames);
    }
    if (typeof patch.echoGuardDuringTts === "boolean") {
      s.echoGuardDuringTts = patch.echoGuardDuringTts;
    }
    if (Array.isArray(patch.customVocabulary)) {
      s.customVocabulary = patch.customVocabulary
        .filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
        .map((v) => ({
          id: String(v.id || crypto.randomUUID().slice(0, 8)),
          word: String(v.word || "").trim(),
          pronunciation: String(v.pronunciation || "").trim(),
          variants: String(v.variants || "").trim(),
          meaning: String(v.meaning || "").trim(),
        }))
        .filter((v) => v.word.length > 0);
    }
    this.saveSettings(s);
    return s;
  }

  public upsertVocab(input: Record<string, unknown>): VocabEntry {
    const id = String(input.id || crypto.randomUUID().slice(0, 8));
    const entry: VocabEntry = {
      id,
      word: String(input.word || "").trim(),
      pronunciation: String(input.pronunciation || "").trim(),
      variants: String(input.variants || "").trim(),
      meaning: String(input.meaning || "").trim(),
    };
    if (!entry.word) {
      throw new Error("Vocabulary word is required");
    }
    const idx = this.settings.customVocabulary.findIndex((v) => v.id === id);
    if (idx >= 0) {
      this.settings.customVocabulary[idx] = entry;
    } else {
      this.settings.customVocabulary.push(entry);
    }
    this.saveSettings(this.settings);
    return entry;
  }

  public deleteVocab(id: string): boolean {
    const before = this.settings.customVocabulary.length;
    this.settings.customVocabulary = this.settings.customVocabulary.filter((v) => v.id !== id);
    const removed = this.settings.customVocabulary.length !== before;
    if (removed) this.saveSettings(this.settings);
    return removed;
  }
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function getLocalLanIp(): string {
  const ifaces = networkInterfaces();
  const preferred = ["en0", "en1", "wlan0", "eth0"];
  for (const name of preferred) {
    const list = ifaces[name];
    if (!list) continue;
    for (const addr of list) {
      if (addr.family === "IPv4" && !addr.internal) {
        return addr.address;
      }
    }
  }
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.family === "IPv4" && !addr.internal) {
        return addr.address;
      }
    }
  }
  return "127.0.0.1";
}
