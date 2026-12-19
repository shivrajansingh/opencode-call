import { describe, expect, test } from "bun:test";
import { ConfigStore } from "./config";
import {
  OrchestratorManager,
  guardNormalizedTranscript,
  isTrivialNoiseTranscript,
  mergeBridgeSessionContext,
  sanitizeBridgeSessionContext,
} from "./orchestrator";

describe("bridge transcript guards", () => {
  test("ignores 1-char and punctuation-only STT noise while preserving short words", () => {
    expect(isTrivialNoiseTranscript("")).toBe(true);
    expect(isTrivialNoiseTranscript(".")).toBe(true);
    expect(isTrivialNoiseTranscript("I")).toBe(true);
    expect(isTrivialNoiseTranscript("hi")).toBe(false);
    expect(isTrivialNoiseTranscript("ok")).toBe(false);
    expect(isTrivialNoiseTranscript("हां")).toBe(false);
  });

  test("rejects runaway LLM answers disguised as cleaned transcripts", () => {
    const raw = "Tell me a short story";
    const runawayStory =
      "Once upon a time in a small quiet village nestled near the river, a curious young inventor built a tiny solar lantern that lit up the whole town square every evening while everyone gathered around to listen to music.";
    expect(guardNormalizedTranscript(raw, runawayStory)).toBe(raw);
    expect(guardNormalizedTranscript("Um check the folder name", "<raw_transcript>Check the folder name</raw_transcript>")).toBe(
      "Check the folder name",
    );
  });
});

describe("bridge session context", () => {
  test("sanitizes and bounds incoming session context payloads", () => {
    const ctx = sanitizeBridgeSessionContext({
      sessionId: "  ses_123  ",
      sessionTitle: "Fix voice call latency",
      directory: "/repo/app",
      isRunning: true,
      recentMessages: ["", "user: hi", "assistant: checking logs"],
      recentTurns: ["user: check status", "  "],
    });

    expect(ctx).toEqual({
      sessionId: "ses_123",
      sessionTitle: "Fix voice call latency",
      directory: "/repo/app",
      isRunning: true,
      recentMessages: ["user: hi", "assistant: checking logs"],
      recentTurns: ["user: check status"],
    });

    expect(sanitizeBridgeSessionContext(null)).toBeUndefined();
    expect(sanitizeBridgeSessionContext({})).toBeUndefined();
  });

  test("merges partial session updates without wiping unchanged fields", () => {
    const merged = mergeBridgeSessionContext(
      {
        sessionId: "ses_1",
        sessionTitle: "Initial",
        directory: "/workspace",
        recentMessages: ["user: hello"],
      },
      {
        isRunning: true,
        recentMessages: ["user: hello", "assistant: working on it"],
      },
    );

    expect(merged).toEqual({
      sessionId: "ses_1",
      sessionTitle: "Initial",
      directory: "/workspace",
      isRunning: true,
      recentMessages: ["user: hello", "assistant: working on it"],
      recentTurns: undefined,
    });
  });

  test("formats active OpenCode session details and recent call turns for prompts", () => {
    const manager = new OrchestratorManager(
      new ConfigStore(),
      () => {},
      async () => {},
    );

    const block = manager.formatBridgeContextBlock(
      {
        sessionId: "ses_abc",
        sessionTitle: "Voice Integration",
        directory: "opencode-android",
        isRunning: false,
        recentMessages: ["user: why is STT cut off?", "assistant: raised silence threshold"],
      },
      [
        { role: "user", text: "What did we change in LiveRTC?" },
        { role: "assistant", text: "Enabled auto gain and high pass filtering." },
      ],
    );

    expect(block).toContain("Active Session: Voice Integration (ses_abc)");
    expect(block).toContain("Project Directory: opencode-android");
    expect(block).toContain("Session State: idle");
    expect(block).toContain("Recent Session Messages:\nuser: why is STT cut off?");
    expect(block).toContain("Recent Call Turns:\nuser: What did we change in LiveRTC?");
  });
});
