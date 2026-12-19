import type { Subprocess } from "bun";
import type { ConfigStore } from "./config";

const URL_RE = /https?:\/\/\S+|www\.\S+/gi;
const ABS_PATH_RE = /(?:~|\/|[A-Za-z]:\\)(?:[\w.\-]+[/\\])+[\w.\-]*/g;
const REL_PATH_RE = /\b[\w\-]+(?:\/[\w.\-]+)+\b/g;
const HASH_RE = /\b[0-9a-fA-F]{7,}\b|\b[A-Za-z0-9_-]{20,}\b/g;
const MD_RE = /[`*_~#>\[\]]+/g;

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
          ? "OpenCode Go API key is not configured"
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
      max_tokens: jsonMode ? 450 : 140,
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
      choices?: Array<{ message?: { content?: string } }>;
    };
    return String(json.choices?.[0]?.message?.content || "").trim();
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
   - "spawn_task": DEFAULT for ANY question or request about files, folders, current directory, codebase, terminal commands, system info, debugging, or research (e.g. "what is the current folder name?", "check files", "run tests"). Every new task spawns an isolated subagent without disturbing running tasks.
   - "stop_task": ONLY when the user explicitly asks to stop, cancel, or abort a running task. Set \`target_task_id\` (or "all").
   - "redirect_task": ONLY when the user explicitly asks to change direction or give updated instructions to a running task. Set \`target_task_id\` and \`rewritten_prompt\`.
   - "status_check": ONLY when the user is asking about the progress or state of OpenCode's background tasks (e.g. "are you checking that?", "what is running right now?", "is it done?"). NEVER choose "status_check" for workspace, folder, or code questions!
   - "direct_chat": ONLY for pure greetings, thanks, or small talk that need no tools, files, or workspace info.
4. Write \`immediate_reply\`:
   - Plain natural spoken words ONLY (like a live phone call). Match English or Hinglish naturally.
   - STRICTLY 50 words or fewer (aim for 5 to 18 words on acknowledgements or casual greetings).
   - For "spawn_task": briefly confirm you started that task in the background.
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

  public async normalizeTranscriptForClient(rawTranscript: string): Promise<string> {
    const text = rawTranscript.trim();
    if (!text) return "";
    const vocab = this.vocabPromptBlock();
    const sysPrompt = `Clean up this raw speech transcript for an AI coding assistant.
CUSTOM VOCABULARY & PRONUNCIATION DICTIONARY:
${vocab}

RULES:
1. Apply the Custom Vocabulary mappings if any Hindi, Hinglish, or domain word was misheard.
2. Remove verbal fillers, stutters, and false starts while preserving the exact user intent and details.
3. Return ONLY the cleaned prompt text with no quotes or preamble.`;
    try {
      const cleaned = await this.chatCompletion(sysPrompt, text, false);
      return cleaned || text;
    } catch {
      return text;
    }
  }

  public async generateEngagementLine(userPrompt: string): Promise<string> {
    const sysPrompt = `You are on a live voice call.
- If the user message is only a short greeting, acknowledgement, or casual remark (like "hello", "hi", "thanks", "okay"), return exactly SKIP so the main assistant reply speaks once without a duplicate filler.
- Otherwise, produce ONE brief, specific spoken line (5 to 14 words) referencing the exact task or topic they asked about (or ask one short clarifying question if vague).
- NEVER say generic boilerplate like "I am checking on the request right now" or "Got it, checking that right now".
- Plain spoken words only, no markdown, no paths, no URLs.`;
    try {
      const line = await this.chatCompletion(sysPrompt, userPrompt, false);
      if (!line || line.trim().toUpperCase() === "SKIP") return "";
      return enforceSpeakableSummary(line, 20);
    } catch {
      return "";
    }
  }

  public async prepareTextForSpeech(rawAnswer: string): Promise<string> {
    const trimmed = rawAnswer.trim();
    if (!trimmed) return "";
    const hasFormatting =
      trimmed.split(/\s+/).length > 50 ||
      /https?:\/\/\S+|www\.\S+/i.test(trimmed) ||
      /(?:~|\/|[A-Za-z]:\\)(?:[\w.\-]+[/\\])+[\w.\-]*/.test(trimmed) ||
      /\b[\w\-]+(?:\/[\w.\-]+)+\b/.test(trimmed) ||
      /\b[0-9a-fA-F]{7,}\b|\b[A-Za-z0-9_-]{20,}\b/.test(trimmed) ||
      /[`*_~#>\[\]]/.test(trimmed);
    if (!hasFormatting) return trimmed;
    return this.summarizeForSpeech("Assistant reply", trimmed, false);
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
      return enforceSpeakableSummary(raw);
    } catch {
      return enforceSpeakableSummary(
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
