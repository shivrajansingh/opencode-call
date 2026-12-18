# opencode-call

## Overview

`opencode-call` is a real-time, phone-call-style voice interface for OpenCode. A desktop application acts as the host server running a low-latency streaming WebRTC server, speech pipeline, and OpenCode orchestrator bridge. Web and Android mobile clients connect directly to the desktop server to hold natural, full-duplex voice conversations with instant interruption (barge-in) while OpenCode executes isolated tasks asynchronously in the background.

---

## Environment Configuration

The project uses `.env` for OpenRouter credentials and model configuration (never log or commit `.env` values):

- `OPENROUTER_KEY` — OpenRouter API key used for STT, TTS, and LLM calls as configured.
- `OPENROUTER_STT_MODEL` — Speech-to-Text model identifier on OpenRouter (e.g., `openai/whisper-large-v3-turbo`).
- `OPENROUTER_TTS_MODEL` — Text-to-Speech model identifier on OpenRouter (e.g., `heygen/heygen-voice-1-turbo:free`, which requires an explicit `voice` parameter and streams 44.1 kHz mono PCM).

---

## End-to-End Streaming Voice Call Pipeline

```text
Client (Web / Android)
  │
  ▼  WebRTC Audio In (full-duplex live Opus stream; mic stays on server-routed path)
Desktop Server
  │
  ├─► Fast VAD + Barge-In
  │     ├─► Detects user speech start -> immediately aborts active TTS stream & clears outbound queue
  │     └─► Detects end-of-utterance -> flushes speech audio to STT
  │
  ├─► STT (OPENROUTER_STT_MODEL) ──► Raw transcript
  │
  ├─► Custom Vocabulary Correction + Prompt Rewriter (OpenCode Main Orchestrator)
  │     ├─► Applies user-defined word/pronunciation/meaning dictionary (e.g., Hindi/Hinglish/jargon)
  │     ├─► Strips fillers, false starts, and verbosity -> compact, clear prompt
  │     ├─► Spawns an isolated Subagent (without disturbing active ones) OR sends stop/guidance if asked
  │     ├─► Replies immediately in <= 50 speakable words without waiting for background completion
  │     └─► Converts completed Subagent results into <= 50-word speakable summaries
  │
  ├─► Streaming TTS (OPENROUTER_TTS_MODEL, stream_format: "audio")
  │     └─► Resamples streamed 44.1 kHz mono PCM chunks on the fly to 48 kHz Opus frames
  │
  ▼  WebRTC Audio Out (20 ms streamed Opus speaker playback)
Client (Web / Android)
```

---

## Core Architectural Requirements

### 1. Desktop App, WebRTC Server & Low-Latency Streaming
- Runs as a desktop application hosting the WebRTC server (signaling + real-time full-duplex audio media transport).
- Accepts direct connections from Web and Android clients (including direct LAN/local-network connection from mobile devices to the desktop app; `OPENROUTER_KEY` remains strictly on the desktop server).
- Handles real-time call lifecycle: connect/call start, live audio streaming in/out, mute, hang-up, echo cancellation/noise suppression coordination, and fast Voice Activity Detection (VAD).
- **End-to-End Streaming for Minimum Latency**:
  - Stream microphone Opus frames continuously to the server VAD and immediately dispatch utterance audio to STT on speech pause.
  - Stream TTS audio (`stream_format: "audio"`), resampling incoming PCM chunks (e.g., 44.1 kHz mono PCM) on the fly to WebRTC-compatible Opus frames (20 ms packets) rather than buffering entire responses before playback.
- **Instant Interruption (Barge-In)**:
  - Because the WebRTC audio path is full-duplex and frame-streamed, detecting new speech from the user while playback is active immediately aborts the in-flight TTS HTTP stream and flushes the outbound WebRTC audio queue—halting playback within tens of milliseconds while leaving running background subagents undisturbed.

### 2. Smart OpenCode Orchestration (Non-Blocking, Isolated & Refined)
The OpenCode layer must calmly separate real-time conversation responsiveness from asynchronous task execution:

- **Main Orchestrator (Always Free, Calm & Responsive)**:
  - Never performs long-running implementation, research, or tool execution directly.
  - **Isolated Parallel Subagents**: Every new user task spawns a **separate, independent background subagent** with its own tracked task ID, leaving any already-running subagents completely undisturbed.
  - **Targeted Stop & Redirect Control**: Running subagents are only stopped or interrupted if the user explicitly asks to stop, cancel, or change direction on a task. When requested, the orchestrator sends an abort or updated guidance signal to that specific subagent and immediately confirms to the caller.
  - **Immediate Spoken Reply**: Upon delegating a task (or handling a control request), the orchestrator replies right away so the caller gets instant conversational feedback while background work runs.
- **Prompt Rewriting & Filler Removal (Strict)**:
  - Before dispatching any prompt to a subagent, the orchestrator **must always rewrite** the user's raw spoken transcript:
    - Eliminate verbal fillers, stutters, hesitations, trailing sludge, and false starts.
    - Apply the user's Custom Vocabulary & Pronunciation dictionary mappings/meanings.
    - Condense long or rambling spoken descriptions into a **compact, high-signal, unambiguous prompt** preserving the exact intent.
- **Background Subagents**:
  - Execute delegated coding, file, terminal, or research work asynchronously without blocking the orchestrator or sibling subagents.
  - Return structured/detailed results to the main orchestrator upon completion (or report progress/blockers).
- **Speakable Summary Rule (Strict)**:
  - When a subagent finishes and returns an answer, or when the orchestrator acknowledges/guides a task, the spoken response **must** be rewritten into natural conversational speech.
  - **Maximum length**: **50 words or fewer**.
  - **Forbidden content**: No URLs, no hashes/commit IDs/random alphanumeric tokens, no file paths, no code snippets, and no markdown formatting.
  - **Output style**: Plain, natural, speakable words only (as if speaking to someone on a phone call).

### 3. Speech Accuracy & Custom Vocabulary Settings
Because live speech can include non-English terms (such as Hindi/Hinglish words), accents, or domain names that STT repeatedly misrecognizes:

- **Settings — Custom Vocabulary & Pronunciation Menu**:
  - Provide a dedicated **Custom Vocabulary** section inside the **Settings** menu (configurable via UI and persisted on the desktop server).
  - Allow the user to add, edit, and remove entries whenever they notice repeated STT misunderstandings.
  - Each entry stores:
    - **Target Word / Phrase**: The intended word or term (e.g., a Hindi word, Hinglish phrase, or project term).
    - **Pronunciation / Misheard Variants**: How the word is pronounced phonetically or how STT typically mistranscribes it.
    - **Meaning / Canonical Replacement**: Clear explanation/context and replacement text used by the orchestrator when normalizing transcripts.
- **Runtime Application**:
  - Automatically apply the dictionary during transcript normalization and orchestrator prompt rewriting so misheard words are resolved accurately before any subagent executes.

### 4. Background Activity Status API
- Provide an API endpoint (e.g., REST + WebSocket or Server-Sent Events) on the desktop server exposing live background execution state.
- Must report what subagents are currently doing in the background (e.g., active task IDs, rewritten concise task label, short human-readable status/progress label, queued/running/completed/cancelled/failed states).
- Consumed by both desktop and mobile/web clients to display a live **"Currently Working"** indicator while the user continues talking.

### 5. Simple UI & Settings (Desktop & Mobile)
- **Desktop UI**:
  - Server status and direct connection info (local IP/port, pairing/QR code or URL for mobile).
  - Call controls (start/stop server, active call indicator, mute, audio device selection).
  - **Settings Menu**: Voice selection (for TTS), VAD/barge-in sensitivity, and the **Custom Vocabulary & Pronunciation** manager (word, pronunciation/variants, meaning).
  - Live conversation/transcript log (showing raw vs. refined prompt when helpful) and a **"Currently Working"** panel fed by the Background Status API with optional stop/cancel controls.
- **Mobile & Web Client UI**:
  - **Web client** and **Android app** capable of connecting directly to the desktop server.
  - Phone-call-style interface: Call / Hang Up, Mute, Speaker toggle, connection target configuration, access to **Settings** (including Custom Vocabulary management), and a live **"Currently Working"** status banner showing background subagent activity.

---

## Agent Rules (When Working in This Repository)

1. Follow the non-blocking, multi-subagent orchestrator pattern: spawn isolated subagents per task, never disturb running subagents unless explicitly told to stop/redirect, rewrite raw voice transcripts to remove fillers and apply custom vocabulary, and keep every spoken turn strictly ≤ 50 words with no URLs, hashes, or file paths.
2. Never expose, print, or commit secrets from `.env` (`OPENROUTER_KEY`).
3. Keep desktop-to-mobile connectivity simple and direct (no mandatory cloud relay for local direct connections).
4. Ensure streaming audio and barge-in stay low-latency, and ensure background task state updates cleanly flow to the Status API so clients always reflect accurate real-time subagent progress.
