# opencode-call

Real-time, phone-call-style WebRTC voice server and OpenCode orchestrator bridge powered by Bun, TypeScript, and OpenRouter STT/TTS.

## Quick Start (Standalone Server)

1. Copy `.env.example` to `.env` and fill in your `OPENROUTER_KEY`:
   ```bash
   cp .env.example .env
   ```
2. Install dependencies and start the server:
   ```bash
   cd server
   bun install
   bun run start
   ```
3. Connect from **opencode-android** (**Settings → Voice → Voice Provider → Speech Server**) using `http://<your-lan-ip>:8765`, or open `http://localhost:8765` in a browser for the monitoring and Settings UI.

## Tests

```bash
cd server
bun run typecheck
bun test
```
