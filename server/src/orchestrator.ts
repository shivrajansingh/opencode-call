import type { Subprocess } from "bun";
import type { ConfigStore } from "./config";

const URL_RE = /https?:\/\/\S+|www\.\S+/gi;
const ABS_PATH_RE = /(?:~|\/|[A-Za-z]:\\)(?:[\w.\-]+[/\\])+[\w.\-]*/g;
const REL_PATH_RE = /\b[\w\-]+(?:\/[\w.\-]+)+\b/g;
// Only strip hex/random IDs that contain at least one digit so normal English words >=20 chars survive.
const HASH_RE = /\b(?=[0-9a-fA-F]*[0-9])[0-9a-fA-F]{7,}\b|\b(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}\b/g;
const MD_RE = /[`*_~#>\[\]]+/g;

/**
 * Fallback speakable cleanup when an LLM summary returns empty/blank.
 */
export function fallbackSpeakableText(rawText: string, maxWords = 50): string {
  const direct = enforceSpeakableSummary(rawText, maxWords);
  if (/[\p{L}\p{N}]{2}/u.test(direct)) return direct;
  const relaxed = (rawText || "")
    .replace(/^\s*[-•]+\s*/gm, "")
    .replace(URL_RE, "")
    .replace(HASH_RE, "")
    .replace(/[/\\]+/g, " ")
    .replace(MD_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  const recovered = enforceSpeakableSummary(relaxed, maxWords);
  return /[\p{L}\p{N}]/u.test(recovered) ? recovered : "";
}

/**
 * Enforces the strict <= 50-word speakable rule: plain conversational words only,
 * with zero URLs, file paths, hashes, or markdown symbols.
 */
export function enforceSpeakableSummary(text: string, maxWords = 50): string {
  let cleaned = (text || "")
    .replace(URL_RE, "")
    .replace(ABS_PATH_RE, "")
    .replace(REL_PATH_RE, "")
    .replace(HASH_RE, "")
    .replace(MD_RE, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) {
    return "";
  }

  const words = cleaned.split(" ");
  if (words.length <= maxWords) return cleaned;

  const truncated = words.slice(0, maxWords).join(" ").replace(/[,;:-]+$/, "");
  const lastEnd = Math.max(
    truncated.lastIndexOf("."),
    truncated.lastIndexOf("!"),
    truncated.lastIndexOf("?"),
    truncated.lastIndexOf("।"),
  );
  if (lastEnd > Math.floor(truncated.length / 2)) {
    return truncated.slice(0, lastEnd + 1).trim();
  }
  return `${truncated}.`;
}

export interface BridgeSessionContext {
  sessionId?: string;
  sessionTitle?: string;
  directory?: string;
  recentMessages?: string[];
  recentTurns?: string[];
  isRunning?: boolean;
}

export interface BridgeCallTurn {
  role: "user" | "assistant";
  text: string;
}

export function sanitizeBridgeSessionContext(raw: unknown): BridgeSessionContext | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim().slice(0, 128) : undefined;
  const sessionTitle = typeof obj.sessionTitle === "string" ? obj.sessionTitle.trim().slice(0, 160) : undefined;
  const directory = typeof obj.directory === "string" ? obj.directory.trim().slice(0, 260) : undefined;
  const isRunning = typeof obj.isRunning === "boolean" ? obj.isRunning : undefined;
  const sanitizeList = (value: unknown, maxItems: number, maxLen: number): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const cleaned = value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(-maxItems)
      .map((item) => (item.length > maxLen ? `${item.slice(0, maxLen)}...` : item));
    return cleaned.length > 0 ? cleaned : [];
  };
  const recentMessages = sanitizeList(obj.recentMessages, 12, 1500);
  const recentTurns = sanitizeList(obj.recentTurns, 12, 800);

  if (
    !sessionId &&
    !sessionTitle &&
    !directory &&
    isRunning === undefined &&
    recentMessages === undefined &&
    recentTurns === undefined
  ) {
    return undefined;
  }
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(directory ? { directory } : {}),
    ...(isRunning !== undefined ? { isRunning } : {}),
    ...(recentMessages !== undefined ? { recentMessages } : {}),
    ...(recentTurns !== undefined ? { recentTurns } : {}),
  };
}

export function mergeBridgeSessionContext(
  prev: BridgeSessionContext | undefined,
  next: BridgeSessionContext | undefined,
): BridgeSessionContext | undefined {
  if (!next) return prev;
  if (!prev) return next;
  return {
    sessionId: next.sessionId ?? prev.sessionId,
    sessionTitle: next.sessionTitle ?? prev.sessionTitle,
    directory: next.directory ?? prev.directory,
    isRunning: next.isRunning ?? prev.isRunning,
    recentMessages: next.recentMessages ?? prev.recentMessages,
    recentTurns: next.recentTurns ?? prev.recentTurns,
  };
}

export type BridgeRouteMode = "direct_answer" | "delegate_main";

export interface BridgeRouteDecision {
  mode: BridgeRouteMode;
  cleanedPrompt: string;
  reply: string;
}

export const DEFAULT_HOLDING_ACK =
  "I'm checking on that now and will confirm once I have the reply.";

const HOLDING_ACK_RE =
  /\b(check|checking|confirm|ask|asking|wait|waiting|look|looking|work|working|main agent|get back|hold on|on it|one moment|passing|delegat)\b/i;

/**
 * Ensures Condition 2 holding acknowledgements never leak guessed answers or stories.
 */
export function guardHoldingAck(candidate: string): string {
  const cleaned = enforceSpeakableSummary(candidate, 18);
  if (!cleaned) return DEFAULT_HOLDING_ACK;
  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  if (wordCount > 16 || !HOLDING_ACK_RE.test(cleaned)) {
    return DEFAULT_HOLDING_ACK;
  }
  return cleaned;
}

export function parseBridgeDecision(rawTranscript: string, rawJson: string): BridgeRouteDecision {
  const raw = rawTranscript.trim();
  try {
    const parsed = JSON.parse(rawJson) as {
      mode?: unknown;
      cleaned_prompt?: unknown;
      reply?: unknown;
    };
    const cleanedPrompt = guardNormalizedTranscript(
      raw,
      typeof parsed.cleaned_prompt === "string" ? parsed.cleaned_prompt : raw,
    );
    const modeRaw = parsed.mode === "direct_answer" ? "direct_answer" : "delegate_main";
    const rawReply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";

    if (modeRaw === "direct_answer") {
      const spoken = enforceSpeakableSummary(rawReply, 50);
      if (spoken) {
        return { mode: "direct_answer", cleanedPrompt, reply: spoken };
      }
      // Never answer empty in direct mode; safely fall back to main agent.
      return { mode: "delegate_main", cleanedPrompt, reply: DEFAULT_HOLDING_ACK };
    }

    return {
      mode: "delegate_main",
      cleanedPrompt,
      reply: guardHoldingAck(rawReply),
    };
  } catch {
    return {
      mode: "delegate_main",
      cleanedPrompt: raw,
      reply: DEFAULT_HOLDING_ACK,
    };
  }
}

export function isTrivialNoiseTranscript(text: string): boolean {
  const trimmed = (text || "").trim();
  if (trimmed.length <= 1) return true;
  const wordChars = trimmed.replace(/[^\p{L}\p{N}\p{M}]/gu, "");
  return wordChars.length <= 1;
}

const ALWAYS_HALLUCINATION_PHRASES = new Set([
  "thanks for watching",
  "thank you for watching",
  "thank you very much for watching",
  "please subscribe",
  "subscribe to my channel",
  "subtitles by",
  "transcribed by",
  "amara org",
  "mbc",
]);

const BORDERLINE_HALLUCINATION_PHRASES = new Set([
  "thank you",
  "thanks",
  "thank you very much",
  "thanks a lot",
  "you",
  "bye",
  "bye bye",
  "okay",
  "ok",
  "hmm",
  "uh",
  "um",
  "shukriya",
  "dhanyawad",
]);

/**
 * Drops common Whisper non-speech hallucinations ("Thank you.", "Thanks for watching.", etc.)
 * emitted on environmental noise or borderline captures while preserving clear, high-confidence user speech.
 */
export function isLikelySttHallucination(
  transcript: string,
  stats?: {
    voicedMs?: number;
    peakRms?: number;
    noiseFloorRms?: number;
    maxSpeechProb?: number;
  },
): boolean {
  const normalized = (transcript || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return true;

  for (const phrase of ALWAYS_HALLUCINATION_PHRASES) {
    if (normalized === phrase || normalized.includes(phrase)) {
      return true;
    }
  }

  if (!BORDERLINE_HALLUCINATION_PHRASES.has(normalized)) {
    return false;
  }

  // Borderline noise hallucination phrases require high neural vocal confidence AND clear SNR to pass.
  const prob = stats?.maxSpeechProb ?? 1;
  const voicedMs = stats?.voicedMs ?? 0;
  const peakRms = stats?.peakRms ?? 0;
  const noiseFloor = stats?.noiseFloorRms ?? 220;
  const highConfidenceSpeech =
    prob >= 0.78 && voicedMs >= 320 && peakRms >= Math.max(1200, noiseFloor * 3.0);
  return !highConfidenceSpeech;
}

/**
 * Prevents the transcript cleaner LLM from answering/expanding an imperative
 * (e.g. turning "Tell me a short story" into a generated 500-char story).
 */
export function guardNormalizedTranscript(rawTranscript: string, candidate: string): string {
  const raw = rawTranscript.trim();
  if (!raw) return "";
  const cleaned = candidate
    .replace(/<\/?raw_transcript>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return raw;
  const rawWords = raw.split(/\s+/).filter(Boolean).length;
  const cleanedWords = cleaned.split(/\s+/).filter(Boolean).length;
  if (
    cleaned.length > Math.max(raw.length * 2 + 40, 140) ||
    cleanedWords > Math.max(rawWords * 2 + 8, 24)
  ) {
    return raw;
  }
  return cleaned;
}

export type TaskStatus = "queued" | "running" | "completed" | "cancelled" | "failed";

export interface TaskRecord {
  taskId: string;
  title: string;
  rawTranscript: string;
  rewrittenPrompt: string;
  status: TaskStatus;
  progressText: string;
  sessionId: string | null;
  resultSummary: string;
  rawResult: string;
  createdAt: number;
  updatedAt: number;
}

interface OrchestratorPlan {
  action: "spawn_task" | "stop_task" | "redirect_task" | "status_check" | "direct_chat";
  title: string;
  rewritten_prompt: string;
  target_task_id: string;
  immediate_reply: string;
}

export class OrchestratorManager {
  public readonly tasks = new Map<string, TaskRecord>();
  private readonly processes = new Map<string, Subprocess>();
  private readonly recentTurns: Array<{ role: "user" | "assistant"; text: string }> = [];
  private readonly opencodeSessionId = `ses_oc_call_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

  constructor(
    private readonly config: ConfigStore,
    private readonly onEvent: (event: Record<string, unknown>) => void,
    private readonly onSpeak: (text: string, sourceId: string) => Promise<void>,
  ) {}

  private recordTurn(role: "user" | "assistant", text: string): void {
    this.recentTurns.push({ role, text });
    if (this.recentTurns.length > 8) this.recentTurns.shift();
  }

  private recentTurnsBlock(): string {
    if (this.recentTurns.length === 0) return "None";
    return this.recentTurns.map((t) => `${t.role}: ${t.text}`).join("\n");
  }

  private recentTasksBlock(): string {
    const recent = this.listTasks().slice(0, 6);
    if (recent.length === 0) return "None";
    return recent
      .map(
        (t) =>
          `- taskId=${t.taskId} | title=${t.title} | status=${t.status} | progress=${t.progressText}${t.resultSummary ? ` | summary=${t.resultSummary}` : ""}`,
      )
      .join("\n");
  }

  public listTasks(): Omit<TaskRecord, "rawResult">[] {
    return [...this.tasks.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30)
      .map(({ rawResult: _ignored, ...pub }) => pub);
  }

  public activeTasks(): TaskRecord[] {
    return [...this.tasks.values()].filter(
      (t) => t.status === "queued" || t.status === "running",
    );
  }

  public async close(): Promise<void> {
    for (const id of [...this.processes.keys()]) {
      await this.stopTask(id, true);
    }
  }

  private emitTasksUpdate(): void {
    this.onEvent({
      type: "tasks_update",
      tasks: this.listTasks(),
      activeCount: this.activeTasks().length,
    });
  }

  private vocabPromptBlock(): string {
    const vocab = this.config.settings.customVocabulary;
    if (vocab.length === 0) return "No custom vocabulary entries configured.";
    return vocab
      .map(
        (v) =>
          `- Word: ${v.word} | Pronunciation/Misheard variants: ${v.variants || v.pronunciation || "N/A"} | Meaning/Replacement: ${v.meaning || v.word}`,
      )
      .join("\n");
  }

  private activeTasksBlock(): string {
    const active = this.activeTasks();
    if (active.length === 0) return "None";
    return active
      .map(
        (t) =>
          `- taskId=${t.taskId} | title=${t.title} | status=${t.status} | progress=${t.progressText}`,
      )
      .join("\n");
  }

  private async chatCompletion(
    systemPrompt: string,
    userPrompt: string,
    jsonMode: boolean,
  ): Promise<string> {
    const target = this.config.resolveOrchestratorTarget();
    if (!target.apiKey) {
      throw new Error(
        target.provider === "opencode-go"
          ? "OPENCODE_API is not configured for OpenCode Go"
          : "OPENROUTER_KEY is not configured",
      );
    }

    const body: Record<string, unknown> = {
      model: target.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: jsonMode ? 0.15 : 0.3,
      // Give reasoning models (e.g. deepseek-v4.1-flash) enough token budget to finish thinking AND emit content.
      max_tokens: jsonMode ? 600 : 450,
    };
    if (jsonMode) {
      body.response_format = { type: "json_object" };
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${target.apiKey}`,
      "Content-Type": "application/json",
    };
    if (target.provider === "opencode-go") {
      headers["User-Agent"] = "opencode/2.2.5";
      headers["x-opencode-session"] = this.opencodeSessionId;
    }

    const resp = await fetch(target.chatUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      const providerName = target.provider === "opencode-go" ? "OpenCode Go" : "OpenRouter";
      throw new Error(`${providerName} LLM error ${resp.status}: ${txt.slice(0, 200)}`);
    }
    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null } }>;
    };
    const content = String(json.choices?.[0]?.message?.content || "").trim();
    if (!content && json.choices?.[0]?.message?.reasoning_content) {
      console.warn(`[llm-empty-content] model=${target.model} exhausted max_tokens inside reasoning_content`);
    }
    return content;
  }

  public async handleUserTranscript(
    rawTranscript: string,
    options?: { isStale?: () => boolean },
  ) {
    const text = rawTranscript.trim();
    if (!text) return { action: "noop", reply: "" };

    const systemPrompt = `You are the calm, real-time Voice Orchestrator for OpenCode on a live phone call.
You DO NOT have direct access to files, folders, terminal, code, or workspace facts—ONLY background subagents do.

CUSTOM VOCABULARY & PRONUNCIATION DICTIONARY:
${this.vocabPromptBlock()}

RECENT CONVERSATION:
${this.recentTurnsBlock()}

BACKGROUND TASKS (ACTIVE & RECENT):
${this.recentTasksBlock()}

YOUR JOB:
1. Normalize the raw speech transcript using the Custom Vocabulary dictionary (fix misheard Hindi, Hinglish, or domain terms).
2. Strip ALL verbal fillers, stutters, hesitations, trailing sludge, and false starts, and condense long spoken descriptions into a short, crisp, unambiguous \`rewritten_prompt\`.
3. Choose ONE action carefully:
   - "spawn_task": DEFAULT for ANY question, creative/story/writing request, or task about files, folders, current directory, codebase, terminal commands, system info, debugging, or research (e.g. "what is the current folder name?", "tell me a story", "check files", "run tests"). Every new task spawns an isolated subagent without disturbing running tasks.
   - "stop_task": ONLY when the user explicitly asks to stop, cancel, or abort a running task. Set \`target_task_id\` (or "all").
   - "redirect_task": ONLY when the user explicitly asks to change direction or give updated instructions to a running task. Set \`target_task_id\` and \`rewritten_prompt\`.
   - "status_check": ONLY when the user is asking about the progress or state of OpenCode's background tasks (e.g. "are you checking that?", "what is running right now?", "is it done?"). NEVER choose "status_check" for workspace, folder, or code questions!
   - "direct_chat": ONLY for pure greetings, thanks, or small talk that need no tools, generation, files, or workspace info.
4. Write \`immediate_reply\`:
   - STRICT RULE: You are NOT allowed to answer the request, create a story, guess facts, or prepare the final reply yourself—you MUST wait for the main agent / subagent's actual reply.
   - Plain natural spoken words ONLY (like a live phone call). Match English or Hinglish naturally.
   - STRICTLY 50 words or fewer (aim for 5 to 18 words on acknowledgements or casual greetings).
   - For "spawn_task": ONLY briefly confirm that you handed the request to the main agent and are waiting for its reply (never start answering it yourself).
   - For "status_check": directly state what is currently running or finished from BACKGROUND TASKS above. If no tasks are running, say so plainly (NEVER say "Let me check" because status_check does not run a subagent).
   - Do NOT repeat robotic phrases like "How can I assist you today?" on short acknowledgements or thanks.
   - NEVER include URLs, file paths, hashes, commit IDs, code snippets, or markdown.

Return valid JSON:
{
  "action": "spawn_task" | "stop_task" | "redirect_task" | "status_check" | "direct_chat",
  "title": "3 to 6 word task label",
  "rewritten_prompt": "clean concise high-signal prompt",
  "target_task_id": "taskId or 'all' or ''",
  "immediate_reply": "speakable reply under 50 words"
}`;

    let plan: OrchestratorPlan;
    try {
      const rawJson = await this.chatCompletion(systemPrompt, `Raw user speech:\n${text}`, true);
      plan = JSON.parse(rawJson) as OrchestratorPlan;
    } catch {
      plan = {
        action: "spawn_task",
        title: "Voice request",
        rewritten_prompt: text,
        target_task_id: "",
        immediate_reply: "",
      };
    }

    if (options?.isStale?.()) {
      return { action: "superseded", reply: "" };
    }

    const action = plan.action || "spawn_task";
    const title = String(plan.title || "Background task").trim().slice(0, 64);
    const rewritten = String(plan.rewritten_prompt || text).trim();
    const targetId = String(plan.target_task_id || "").trim();
    const reply = plan.immediate_reply ? enforceSpeakableSummary(plan.immediate_reply) : "";

    this.recordTurn("user", text);

    this.onEvent({
      type: "transcript",
      role: "user",
      rawText: text,
      rewrittenPrompt: rewritten,
      action,
      timestamp: Date.now(),
    });

    if (action === "spawn_task") {
      const task = this.spawnSubagent(title, text, rewritten);
      if (reply) {
        this.recordTurn("assistant", reply);
        await this.onSpeak(reply, task.taskId);
      }
      return { action, taskId: task.taskId, rewrittenPrompt: rewritten, reply };
    }

    if (action === "stop_task") {
      const stopped = await this.stopMatching(targetId);
      if (reply) {
        this.recordTurn("assistant", reply);
        await this.onSpeak(reply, targetId || "orchestrator");
      }
      return { action, stopped, reply };
    }

    if (action === "redirect_task") {
      const task = await this.redirectMatching(targetId, title, rewritten, text);
      if (reply) {
        this.recordTurn("assistant", reply);
        await this.onSpeak(reply, task.taskId);
      }
      return { action, taskId: task.taskId, rewrittenPrompt: rewritten, reply };
    }

    if (reply) {
      this.recordTurn("assistant", reply);
      await this.onSpeak(reply, "orchestrator");
    }
    return { action, reply };
  }

  public spawnSubagent(
    title: string,
    rawTranscript: string,
    rewrittenPrompt: string,
    resumeSessionId: string | null = null,
  ): TaskRecord {
    const taskId = crypto.randomUUID().slice(0, 8);
    const now = Date.now();
    const record: TaskRecord = {
      taskId,
      title,
      rawTranscript,
      rewrittenPrompt,
      status: "running",
      progressText: "Starting isolated subagent...",
      sessionId: resumeSessionId,
      resultSummary: "",
      rawResult: "",
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(taskId, record);
    this.emitTasksUpdate();
    console.log(`[subagent-spawn] id=${taskId} title=${JSON.stringify(title)} cwd=${this.config.settings.workspaceDir} prompt=${JSON.stringify(rewrittenPrompt)}`);

    void this.runSubagentProcess(record, resumeSessionId);
    return record;
  }

  private async runSubagentProcess(
    record: TaskRecord,
    resumeSessionId: string | null,
  ): Promise<void> {
    const args = ["opencode", "run", "--format", "json", "--auto"];
    if (resumeSessionId) {
      args.push("--session", resumeSessionId);
    }
    args.push(record.rewrittenPrompt);

    const collectedText: string[] = [];
    try {
      const proc = Bun.spawn(args, {
        cwd: this.config.settings.workspaceDir,
        env: { ...process.env, PWD: this.config.settings.workspaceDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      this.processes.set(record.taskId, proc);
      record.progressText = "Subagent working...";
      record.updatedAt = Date.now();
      this.emitTasksUpdate();

      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nlIdx = buf.indexOf("\n");
        while (nlIdx >= 0) {
          const line = buf.slice(0, nlIdx).trim();
          buf = buf.slice(nlIdx + 1);
          if (line) {
            this.processNdjsonLine(record, line, collectedText);
          }
          nlIdx = buf.indexOf("\n");
        }
      }
      if (buf.trim()) {
        this.processNdjsonLine(record, buf.trim(), collectedText);
      }

      const rc = await proc.exited;
      const stderrTxt = await new Response(proc.stderr).text();

      if (record.status === "cancelled") return;

      const fullAnswer = collectedText.join("\n").trim();
      if (rc !== 0 && !fullAnswer) {
        record.status = "failed";
        record.progressText = "Task failed";
        record.rawResult = stderrTxt.trim() || `Exit code ${rc}`;
        const summary = await this.summarizeForSpeech(record.title, record.rawResult, true);
        record.resultSummary = summary;
      } else {
        record.status = "completed";
        record.progressText = "Completed";
        record.rawResult = fullAnswer || "Task finished.";
        const summary = await this.summarizeForSpeech(record.title, record.rawResult, false);
        record.resultSummary = summary;
      }

      record.updatedAt = Date.now();
      this.emitTasksUpdate();
      console.log(`[subagent-done] id=${record.taskId} status=${record.status} summary=${JSON.stringify(record.resultSummary)}`);
      this.recordTurn("assistant", record.resultSummary);
      await this.onSpeak(record.resultSummary, record.taskId);
    } catch (err) {
      if (record.status !== "cancelled") {
        record.status = "failed";
        record.progressText = "Error";
        record.rawResult = err instanceof Error ? err.message : String(err);
        record.resultSummary = enforceSpeakableSummary(
          `Sorry, the background task ${record.title} ran into an error.`,
        );
        record.updatedAt = Date.now();
        this.emitTasksUpdate();
        await this.onSpeak(record.resultSummary, record.taskId);
      }
    } finally {
      this.processes.delete(record.taskId);
    }
  }

  private processNdjsonLine(
    record: TaskRecord,
    line: string,
    collectedText: string[],
  ): void {
    try {
      const ev = JSON.parse(line) as {
        type?: string;
        sessionID?: string;
        part?: { tool?: string; name?: string; text?: string };
      };
      if (ev.sessionID && !record.sessionId) {
        record.sessionId = ev.sessionID;
      }
      if (ev.type === "tool_use") {
        const toolName = ev.part?.tool || ev.part?.name || "tool";
        record.progressText = `Using ${toolName}`;
        record.updatedAt = Date.now();
        this.emitTasksUpdate();
      } else if (ev.type === "step_start") {
        record.progressText = "Executing step...";
        record.updatedAt = Date.now();
        this.emitTasksUpdate();
      } else if (ev.type === "text" && ev.part?.text) {
        const chunk = ev.part.text.trim();
        if (chunk) collectedText.push(chunk);
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  public formatBridgeContextBlock(
    bridgeCtx?: BridgeSessionContext,
    recentTurns: BridgeCallTurn[] = [],
  ): string {
    const lines: string[] = [];
    if (bridgeCtx?.sessionTitle || bridgeCtx?.sessionId) {
      const label = bridgeCtx.sessionTitle
        ? bridgeCtx.sessionId
          ? `${bridgeCtx.sessionTitle} (${bridgeCtx.sessionId})`
          : bridgeCtx.sessionTitle
        : bridgeCtx.sessionId;
      lines.push(`Active Session: ${label}`);
    }
    if (bridgeCtx?.directory) {
      lines.push(`Project Directory: ${bridgeCtx.directory}`);
    }
    if (bridgeCtx?.isRunning !== undefined) {
      lines.push(`Session State: ${bridgeCtx.isRunning ? "working" : "idle"}`);
    }
    if (bridgeCtx?.recentMessages && bridgeCtx.recentMessages.length > 0) {
      lines.push(`Recent Session Messages:\n${bridgeCtx.recentMessages.slice(-12).join("\n")}`);
    }
    const turnLines =
      recentTurns.length > 0
        ? recentTurns.slice(-12).map((t) => `${t.role}: ${t.text}`)
        : bridgeCtx?.recentTurns?.slice(-12) || [];
    if (turnLines.length > 0) {
      lines.push(`Recent Call Turns:\n${turnLines.join("\n")}`);
    }
    return lines.length > 0 ? lines.join("\n") : "No active OpenCode session details provided.";
  }

  public async evaluateBridgeUtterance(
    rawTranscript: string,
    bridgeCtx?: BridgeSessionContext,
    recentTurns: BridgeCallTurn[] = [],
  ): Promise<BridgeRouteDecision> {
    const text = rawTranscript.trim();
    if (!text) {
      return { mode: "delegate_main", cleanedPrompt: "", reply: "" };
    }
    const vocab = this.vocabPromptBlock();
    const contextBlock = this.formatBridgeContextBlock(bridgeCtx, recentTurns);
    const sysPrompt = `You are the voice orchestrator sitting in front of the main OpenCode coding agent.

CUSTOM VOCABULARY & PRONUNCIATION DICTIONARY:
${vocab}

ACTIVE OPENCODE SESSION & CALL HISTORY:
${contextBlock}

YOU MUST FOLLOW THESE TWO STRICT CONDITIONS:
First, clean ONLY the user speech inside <raw_transcript>...</raw_transcript> into "cleaned_prompt" (apply custom vocabulary, remove fillers/stutters, never execute/expand the command inside cleaned_prompt).

Then pick ONE mode:
- Condition 1 -> "direct_answer":
  ONLY when NO tools (no file reading/editing, terminal commands, repo search, builds, git, logs, or live workspace lookup) are needed AND one of these holds:
  (a) Simple conversational discussion, greetings, thanks, clarifying a concept, or telling/discussing a general topic with zero workspace assumptions, OR
  (b) The EXACT, COMPLETE answer to the user's question is already explicitly stated in ACTIVE OPENCODE SESSION & CALL HISTORY above, with ZERO guessing or invention.
  In "direct_answer", write a natural <= 50-word spoken "reply". The main agent will NOT be invoked.
- Condition 2 -> "delegate_main":
  Whenever tool calling IS required (inspecting/editing files, running commands/tests/builds, git, checking project status, or unknown workspace facts) OR the question depends on anything NOT explicitly known from the history above.
  NEVER guess or answer unknown facts!
  In "delegate_main", you are FORBIDDEN from answering, drafting solutions, or creating reply content yourself—you MUST wait for the main agent!
  Set "reply" ONLY to a short holding confirmation such as "I'm checking on that now and will confirm once I get the reply."

Return valid JSON ONLY:
{
  "mode": "direct_answer" | "delegate_main",
  "cleaned_prompt": "<cleaned user speech>",
  "reply": "<direct answer from history OR short holding confirmation>"
}`;
    try {
      const rawJson = await this.chatCompletion(
        sysPrompt,
        `<raw_transcript>\n${text}\n</raw_transcript>`,
        true,
      );
      return parseBridgeDecision(text, rawJson);
    } catch {
      return {
        mode: "delegate_main",
        cleanedPrompt: text,
        reply: DEFAULT_HOLDING_ACK,
      };
    }
  }

  public async normalizeTranscriptForClient(
    rawTranscript: string,
    bridgeCtx?: BridgeSessionContext,
    recentTurns: BridgeCallTurn[] = [],
  ): Promise<string> {
    const text = rawTranscript.trim();
    if (!text) return "";
    const vocab = this.vocabPromptBlock();
    const contextBlock = this.formatBridgeContextBlock(bridgeCtx, recentTurns);
    const sysPrompt = `You are a literal speech-to-text cleanup utility. You MUST NEVER answer, fulfill, continue, or generate content for the user's request.

CUSTOM VOCABULARY & PRONUNCIATION DICTIONARY:
${vocab}

ACTIVE OPENCODE SESSION & CALL CONTEXT (disambiguation reference only):
${contextBlock}

RULES:
1. Edit ONLY the speech inside <raw_transcript>...</raw_transcript>.
2. If the user asks a question or gives a command (e.g. "Tell me a short story", "Explain this"), keep it as a user request—NEVER write a story or answer it!
3. Apply Custom Vocabulary fixes for misheard Hindi, Hinglish, or technical terms, and strip verbal fillers ("um", "uh", stutters).
4. Return valid JSON ONLY: {"cleaned": "<cleaned transcript>"}`;
    try {
      const rawJson = await this.chatCompletion(
        sysPrompt,
        `<raw_transcript>\n${text}\n</raw_transcript>`,
        true,
      );
      const parsed = JSON.parse(rawJson) as { cleaned?: unknown };
      const cleaned = typeof parsed.cleaned === "string" ? parsed.cleaned : "";
      return guardNormalizedTranscript(text, cleaned);
    } catch {
      return text;
    }
  }

  public async generateEngagementLine(
    userPrompt: string,
    bridgeCtx?: BridgeSessionContext,
    recentTurns: BridgeCallTurn[] = [],
  ): Promise<string> {
    const contextBlock = this.formatBridgeContextBlock(bridgeCtx, recentTurns);
    const sysPrompt = `You provide an optional brief waiting status while the main OpenCode agent prepares the actual reply.

ACTIVE SESSION & CALL CONTEXT:
${contextBlock}

CRITICAL RULES:
- You are STRICTLY FORBIDDEN from creating, guessing, or starting the actual answer yourself.
- NEVER tell stories, answer questions, explain code, or ask clarifying questions. You MUST wait for the main agent's actual reply.
- If you speak at all, ONLY output a short neutral waiting status referencing the task (4 to 10 words, e.g. "Waiting on the main agent for that story."). Otherwise return "SKIP".
- Return valid JSON ONLY: {"ack": "SKIP" | "<status acknowledgement only>"}`;
    try {
      const rawJson = await this.chatCompletion(
        sysPrompt,
        `<user_request>\n${userPrompt}\n</user_request>`,
        true,
      );
      const parsed = JSON.parse(rawJson) as { ack?: unknown };
      const line = typeof parsed.ack === "string" ? parsed.ack.trim() : "";
      if (!line || line.toUpperCase() === "SKIP") return "";
      return enforceSpeakableSummary(line, 14);
    } catch {
      return "";
    }
  }

  public async prepareTextForSpeech(
    rawAnswer: string,
    bridgeCtx?: BridgeSessionContext,
    recentTurns: BridgeCallTurn[] = [],
  ): Promise<string> {
    const trimmed = rawAnswer.trim();
    if (!trimmed) return "";
    const hasFormatting =
      trimmed.split(/\s+/).length > 50 ||
      /https?:\/\/\S+|www\.\S+/i.test(trimmed) ||
      /(?:~|\/|[A-Za-z]:\\)(?:[\w.\-]+[/\\])+[\w.\-]*/.test(trimmed) ||
      /\b[\w\-]+(?:\/[\w.\-]+)+\b/.test(trimmed) ||
      /\b(?=[0-9a-fA-F]*[0-9])[0-9a-fA-F]{7,}\b|\b(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}\b/.test(trimmed) ||
      /[`*_~#>\[\]]/.test(trimmed);
    if (!hasFormatting) return trimmed;
    const latestUserTurn = [...recentTurns].reverse().find((t) => t.role === "user")?.text;
    const topic = latestUserTurn || bridgeCtx?.sessionTitle || "Assistant reply";
    const summarized = await this.summarizeForSpeech(topic, trimmed, false);
    return summarized || fallbackSpeakableText(trimmed);
  }

  public async summarizeForSpeech(
    title: string,
    rawAnswer: string,
    failed: boolean,
  ): Promise<string> {
    const sysPrompt = `Convert the background OpenCode subagent output into a natural phone-call summary.
STRICT RULES:
1. Maximum 50 words. Aim for 15 to 40 words.
2. Plain, natural spoken words ONLY.
3. FORBIDDEN: URLs, file paths, slash-separated names, commit hashes, random IDs, code snippets, markdown, bullet symbols.
4. State the key result clearly as if speaking aloud on a phone call.`;
    const userMsg = `Task: ${title}\nFailed: ${failed}\nSubagent output:\n${rawAnswer.slice(0, 6000)}`;
    try {
      const raw = await this.chatCompletion(sysPrompt, userMsg, false);
      const clean = enforceSpeakableSummary(raw);
      if (clean) return clean;
      return fallbackSpeakableText(rawAnswer) || enforceSpeakableSummary(
        failed ? `The background task ${title} failed.` : `Finished ${title}.`,
      );
    } catch {
      return fallbackSpeakableText(rawAnswer) || enforceSpeakableSummary(
        failed ? `The background task ${title} failed.` : `Finished ${title}.`,
      );
    }
  }

  public async stopTask(taskId: string, silent = false): Promise<boolean> {
    const record = this.tasks.get(taskId);
    if (!record || (record.status !== "queued" && record.status !== "running")) {
      return false;
    }
    record.status = "cancelled";
    record.progressText = "Stopped by user";
    record.updatedAt = Date.now();

    const proc = this.processes.get(taskId);
    if (proc) {
      try {
        proc.kill();
      } catch {
        // ignore if already exited
      }
      this.processes.delete(taskId);
    }

    if (!silent) this.emitTasksUpdate();
    return true;
  }

  private async stopMatching(targetId: string): Promise<string[]> {
    const stopped: string[] = [];
    const active = this.activeTasks();
    if (targetId === "all") {
      for (const t of active) {
        if (await this.stopTask(t.taskId)) stopped.push(t.taskId);
      }
      return stopped;
    }
    if (targetId && this.tasks.has(targetId)) {
      if (await this.stopTask(targetId)) stopped.push(targetId);
      return stopped;
    }
    if (active.length > 0) {
      const newest = active.reduce((a, b) => (a.createdAt >= b.createdAt ? a : b));
      if (await this.stopTask(newest.taskId)) stopped.push(newest.taskId);
    }
    return stopped;
  }

  private async redirectMatching(
    targetId: string,
    title: string,
    rewrittenPrompt: string,
    rawTranscript: string,
  ): Promise<TaskRecord> {
    const active = this.activeTasks();
    const target =
      (targetId ? this.tasks.get(targetId) : undefined) ||
      (active.length > 0 ? active.reduce((a, b) => (a.createdAt >= b.createdAt ? a : b)) : undefined);
    const sessionId = target?.sessionId ?? null;
    if (target) {
      await this.stopTask(target.taskId);
    }
    return this.spawnSubagent(title, rawTranscript, rewrittenPrompt, sessionId);
  }
}
