import { resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import QRCode from "qrcode";
import { RTCPeerConnection, type RTCDataChannel, useOPUS } from "werift";
import {
  InboundVadPipeline,
  OutboundAudioStream,
  type RecentSpokenEntry,
  type UtterancePayload,
  isSelfEchoTranscript,
} from "./audio";
import { ConfigStore, HEYGEN_VOICES, getLocalLanIp } from "./config";
import { SileroNeuralVad } from "./neuralVad";
import {
  type BridgeCallTurn,
  type BridgeSessionContext,
  OrchestratorManager,
  fallbackSpeakableText,
  isLikelySttHallucination,
  isTrivialNoiseTranscript,
  mergeBridgeSessionContext,
  sanitizeBridgeSessionContext,
} from "./orchestrator";
import { SpeechService, pcm16ToWavBytes } from "./speech";

const PORT = Number(process.env.PORT || 8765);
const PUBLIC_DIR = resolve(import.meta.dir, "../public");

const config = new ConfigStore();
const speech = new SpeechService(config);
const neuralVad = new SileroNeuralVad();
void neuralVad.init();

const wsClients = new Set<ServerWebSocket<unknown>>();
const transcriptHistory: Array<Record<string, unknown>> = [];

function broadcast(event: Record<string, unknown>): void {
  if (event.type === "transcript") {
    transcriptHistory.push(event);
    if (transcriptHistory.length > 60) transcriptHistory.shift();
  }
  const msg = JSON.stringify(event);
  for (const ws of wsClients) {
    try {
      ws.send(msg);
    } catch {
      wsClients.delete(ws);
    }
  }
}

type PeerMode = "orchestrator" | "client_bridge";

interface PeerSession {
  peerId: string;
  mode: PeerMode;
  voiceOverride?: string;
  bridgeSessionContext?: BridgeSessionContext;
  bridgeTurns: BridgeCallTurn[];
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  outbound: OutboundAudioStream;
  inbound: InboundVadPipeline | null;
  ttsAbort: AbortController | null;
  speakQueue: Array<{ text: string; sourceId: string; voice?: string }>;
  recentSpoken: RecentSpokenEntry[];
  activeSpeakToken: symbol | null;
  generation: number;
  bargeInGen: number;
  utteranceChain: Promise<void>;
}

function recordBridgeTurn(
  session: PeerSession,
  role: "user" | "assistant",
  text: string,
): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  session.bridgeTurns.push({ role, text: trimmed });
  if (session.bridgeTurns.length > 8) {
    session.bridgeTurns.shift();
  }
}

const peers = new Map<string, PeerSession>();

function sendPeerEvent(session: PeerSession, payload: Record<string, unknown>): void {
  const dc = session.dc;
  if (!dc || dc.readyState !== "open") return;
  try {
    dc.send(JSON.stringify(payload));
  } catch {
    // ignore closed channel
  }
}

const orchestrator = new OrchestratorManager(
  config,
  (ev) => broadcast(ev),
  async (text, sourceId) => {
    broadcast({
      type: "transcript",
      role: "assistant",
      text,
      sourceId,
      timestamp: Date.now(),
    });
    for (const session of peers.values()) {
      if (session.mode === "orchestrator") {
        enqueueSpeech(session, text, sourceId);
      }
    }
  },
);

function enqueueSpeech(
  session: PeerSession,
  text: string,
  sourceId: string,
  voice?: string,
  replaceExisting = false,
): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (replaceExisting) {
    interruptPlaybackOnly(session);
  }
  const now = Date.now();
  session.recentSpoken.push({ text: trimmed, at: now });
  session.recentSpoken = session.recentSpoken.filter((e) => now - e.at <= 15000);
  session.speakQueue.push({ text: trimmed, sourceId, voice: voice || session.voiceOverride });
  if (!session.activeSpeakToken) {
    void runSpeakLoop(session);
  }
}

function interruptPlaybackOnly(session: PeerSession): void {
  session.generation += 1;
  session.speakQueue.length = 0;
  session.activeSpeakToken = null;
  if (session.ttsAbort) {
    session.ttsAbort.abort();
    session.ttsAbort = null;
  }
  session.outbound.flush();
}

async function runSpeakLoop(session: PeerSession): Promise<void> {
  const myToken = Symbol("speak-loop");
  session.activeSpeakToken = myToken;
  const startGen = session.generation;
  try {
    while (
      session.speakQueue.length > 0 &&
      session.generation === startGen &&
      session.activeSpeakToken === myToken
    ) {
      const next = session.speakQueue.shift();
      if (!next) break;
      await streamOneUtterance(session, next.text, startGen, next.voice);
    }
    while (
      session.generation === startGen &&
      session.activeSpeakToken === myToken &&
      session.outbound.queuedFrames > 0
    ) {
      await Bun.sleep(25);
    }
  } finally {
    if (session.activeSpeakToken === myToken) {
      session.activeSpeakToken = null;
    }
    if (session.generation === startGen) {
      session.outbound.setTtsActive(false);
      broadcast({ type: "call_state", state: peers.size > 0 ? "listening" : "idle" });
      sendPeerEvent(session, { type: "tts_done" });
    }
  }
}

async function streamOneUtterance(
  session: PeerSession,
  text: string,
  expectedGen: number,
  voiceOverride?: string,
): Promise<void> {
  const ac = new AbortController();
  session.ttsAbort = ac;
  session.outbound.setTtsActive(true);
  broadcast({ type: "call_state", state: "speaking" });

  try {
    for await (const pcmChunk of speech.streamTtsPcm(text, ac.signal, voiceOverride)) {
      if (ac.signal.aborted || session.generation !== expectedGen) break;
      session.outbound.pushPcm44k(pcmChunk);
    }
  } catch (err) {
    if (!ac.signal.aborted) {
      broadcast({
        type: "error",
        message: err instanceof Error ? err.message : "TTS stream failed",
      });
    }
  } finally {
    if (session.ttsAbort === ac) {
      session.ttsAbort = null;
    }
  }
}

function triggerBargeIn(session: PeerSession, source = "vad"): void {
  const wasPlaying = session.outbound.isPlaying || session.activeSpeakToken !== null;
  if (wasPlaying) {
    console.log(`[barge-in] peer=${session.peerId} source=${source} aborting TTS & flushing audio`);
  }
  session.bargeInGen += 1;
  interruptPlaybackOnly(session);
  broadcast({ type: "call_state", state: "barge_in" });
  if (wasPlaying) {
    sendPeerEvent(session, { type: "barge_in" });
  }
}

function handleUtterance(session: PeerSession, payload: UtterancePayload): void {
  const capturedBargeGen = session.bargeInGen;
  session.utteranceChain = session.utteranceChain.then(async () => {
    try {
      const vadRes = await neuralVad.analyzeAndTrim(payload.pcm16);
      if (!vadRes.isSpeech) {
        console.log(
          `[vad-neural-drop] peer=${session.peerId} maxProb=${vadRes.maxProb.toFixed(3)} speechFrames=${vadRes.speechFrameCount}/${vadRes.totalFrames} peakRms=${payload.peakRms} floor=${payload.noiseFloorRms}`,
        );
        broadcast({ type: "call_state", state: session.outbound.isPlaying ? "speaking" : "listening" });
        return;
      }

      if (session.bargeInGen !== capturedBargeGen) {
        console.log("[stt-stale] dropped utterance after barge-in before STT");
        return;
      }

      broadcast({ type: "call_state", state: "thinking" });
      const trimmedBytes = new Uint8Array(
        vadRes.trimmedPcm.buffer,
        vadRes.trimmedPcm.byteOffset,
        vadRes.trimmedPcm.byteLength,
      );
      const sttWav =
        vadRes.usedNeuralVad && vadRes.trimmedPcm.length < payload.pcm16.length
          ? pcm16ToWavBytes(trimmedBytes, 16000, 1)
          : payload.wav;
      const rawText = await speech.transcribeWav(sttWav);
      console.log(
        `[stt] peer=${session.peerId} mode=${session.mode} neural=${vadRes.usedNeuralVad ? vadRes.maxProb.toFixed(2) : "off"} dur=${payload.durationMs}ms voiced=${payload.voicedMs}ms peakRms=${payload.peakRms} text=${JSON.stringify(rawText)}`,
      );
      if (session.bargeInGen !== capturedBargeGen) {
        console.log(`[stt-stale] dropped pre-barge-in transcript: ${JSON.stringify(rawText)}`);
        return;
      }
      if (!rawText.trim() || isTrivialNoiseTranscript(rawText)) {
        broadcast({ type: "call_state", state: session.outbound.isPlaying ? "speaking" : "listening" });
        return;
      }
      if (
        isLikelySttHallucination(rawText, {
          voicedMs: payload.voicedMs,
          peakRms: payload.peakRms,
          noiseFloorRms: payload.noiseFloorRms,
          maxSpeechProb: vadRes.maxProb,
        })
      ) {
        console.log(`[stt-hallucination-drop] ignored noise hallucination: ${JSON.stringify(rawText)}`);
        broadcast({ type: "call_state", state: session.outbound.isPlaying ? "speaking" : "listening" });
        return;
      }
      if (isSelfEchoTranscript(rawText, session.recentSpoken, payload.nearTts)) {
        console.log(`[stt-self-echo] ignored agent speech echo: ${JSON.stringify(rawText)}`);
        broadcast({ type: "call_state", state: session.outbound.isPlaying ? "speaking" : "listening" });
        return;
      }

      if (session.mode === "client_bridge") {
        const decision = await orchestrator.evaluateBridgeUtterance(
          rawText,
          session.bridgeSessionContext,
          session.bridgeTurns,
        );
        const cleaned = decision.cleanedPrompt;
        if (session.bargeInGen !== capturedBargeGen) {
          console.log(`[bridge-stale] dropped pre-barge-in transcript: ${JSON.stringify(cleaned)}`);
          return;
        }
        if (isTrivialNoiseTranscript(cleaned)) {
          broadcast({ type: "call_state", state: session.outbound.isPlaying ? "speaking" : "listening" });
          return;
        }
        recordBridgeTurn(session, "user", cleaned);

        if (decision.mode === "direct_answer") {
          recordBridgeTurn(session, "assistant", decision.reply);
          console.log(
            `[bridge-direct] peer=${session.peerId} session=${session.bridgeSessionContext?.sessionId || "none"} cleaned=${JSON.stringify(cleaned)} reply=${JSON.stringify(decision.reply)}`,
          );
          broadcast({
            type: "transcript",
            role: "user",
            rawText,
            rewrittenPrompt: cleaned,
            action: "direct_answer",
            timestamp: Date.now(),
          });
          broadcast({
            type: "transcript",
            role: "assistant",
            text: decision.reply,
            sourceId: "orchestrator-direct",
            timestamp: Date.now(),
          });
          sendPeerEvent(session, {
            type: "bridge_direct_reply",
            rawText,
            cleanedText: cleaned,
            text: decision.reply,
          });
          enqueueSpeech(session, decision.reply, "orchestrator-direct", undefined, true);
          return;
        }

        console.log(
          `[bridge-delegate] peer=${session.peerId} session=${session.bridgeSessionContext?.sessionId || "none"} cleaned=${JSON.stringify(cleaned)} ack=${JSON.stringify(decision.reply)}`,
        );
        broadcast({
          type: "transcript",
          role: "user",
          rawText,
          rewrittenPrompt: cleaned,
          action: "delegate_main",
          timestamp: Date.now(),
        });
        if (decision.reply) {
          recordBridgeTurn(session, "assistant", decision.reply);
          sendPeerEvent(session, { type: "engagement_text", text: decision.reply });
          broadcast({
            type: "transcript",
            role: "assistant",
            text: decision.reply,
            sourceId: "orchestrator-ack",
            timestamp: Date.now(),
          });
          enqueueSpeech(session, decision.reply, "orchestrator-ack");
        }
        sendPeerEvent(session, {
          type: "user_transcript",
          text: cleaned,
          rawText,
          delegate: true,
        });
        broadcast({ type: "call_state", state: "listening" });
        return;
      }

      const res = await orchestrator.handleUserTranscript(rawText, {
        isStale: () => session.bargeInGen !== capturedBargeGen,
      });
      console.log(`[orchestrator] action=${res.action} rewritten=${JSON.stringify(res.rewrittenPrompt || "")} reply=${JSON.stringify(res.reply || "")}`);
    } catch (err) {
      console.error("[utterance-error]", err);
      broadcast({
        type: "error",
        message: err instanceof Error ? err.message : "STT or orchestration failed",
      });
      broadcast({ type: "call_state", state: peers.size > 0 ? "listening" : "idle" });
    }
  });
}

async function handleDataChannelMessage(session: PeerSession, rawMsg: string | Buffer): Promise<void> {
  try {
    const msg = JSON.parse(rawMsg.toString()) as {
      type?: string;
      text?: string;
      voice?: string;
      summarize?: boolean;
      sessionContext?: unknown;
      sessionId?: unknown;
      sessionTitle?: unknown;
      directory?: unknown;
      recentMessages?: unknown;
      recentTurns?: unknown;
      isRunning?: unknown;
    };
    const inlineCtx = sanitizeBridgeSessionContext(msg.sessionContext ?? (msg.type === "session_context" ? msg : undefined));
    if (inlineCtx) {
      session.bridgeSessionContext = mergeBridgeSessionContext(session.bridgeSessionContext, inlineCtx);
    }
    if (msg.type === "session_context") {
      console.log(
        `[bridge-context] peer=${session.peerId} session=${session.bridgeSessionContext?.sessionId || "none"} msgs=${session.bridgeSessionContext?.recentMessages?.length ?? 0}`,
      );
      return;
    }
    if (msg.type === "speak" && msg.text) {
      const rawSpoken =
        msg.summarize === false
          ? msg.text.trim()
          : await orchestrator.prepareTextForSpeech(
              msg.text,
              session.bridgeSessionContext,
              session.bridgeTurns,
            );
      const spoken = rawSpoken || fallbackSpeakableText(msg.text);
      console.log(`[bridge-speak] peer=${session.peerId} text=${JSON.stringify(spoken)}`);
      if (!spoken) return;
      recordBridgeTurn(session, "assistant", spoken);
      broadcast({
        type: "transcript",
        role: "assistant",
        text: spoken,
        sourceId: "opencode-android",
        timestamp: Date.now(),
      });
      enqueueSpeech(session, spoken, "opencode-android", msg.voice, true);
    } else if (msg.type === "engage" && msg.text) {
      const line = await orchestrator.generateEngagementLine(
        msg.text,
        session.bridgeSessionContext,
        session.bridgeTurns,
      );
      if (!line.trim()) return;
      console.log(`[bridge-engage] peer=${session.peerId} line=${JSON.stringify(line)}`);
      recordBridgeTurn(session, "assistant", line);
      sendPeerEvent(session, { type: "engagement_text", text: line });
      broadcast({
        type: "transcript",
        role: "assistant",
        text: line,
        sourceId: "opencode-android",
        timestamp: Date.now(),
      });
      enqueueSpeech(session, line, "opencode-android", msg.voice);
    } else if (msg.type === "stop_speaking") {
      triggerBargeIn(session, "stop_speaking");
    } else if (msg.type === "close") {
      sendPeerEvent(session, { type: "session.closed" });
      await cleanupPeer(session.peerId);
    }
  } catch (err) {
    console.error("[dc-message-error]", err);
  }
}

async function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 1000): Promise<void> {
  if (pc.iceGatheringState === "complete") return;
  await new Promise<void>((resolveWait) => {
    const timer = setTimeout(() => resolveWait(), timeoutMs);
    const sub = pc.iceGatheringStateChange.subscribe((state) => {
      if (state === "complete") {
        clearTimeout(timer);
        sub.unSubscribe();
        resolveWait();
      }
    });
  });
}

async function createWebRtcAnswer(
  offerSdp: string,
  offerType: string,
  mode: PeerMode = "orchestrator",
  voiceOverride?: string,
  sessionContext?: BridgeSessionContext,
) {
  const peerId = crypto.randomUUID().slice(0, 8);
  const pc = new RTCPeerConnection({
    iceServers: [], // Direct LAN peer-to-peer connection
    codecs: {
      audio: [useOPUS()],
    },
  });

  const dc = pc.createDataChannel("oai-events", {
    negotiated: true,
    id: 4,
    ordered: true,
  });

  const outbound = new OutboundAudioStream();
  const session: PeerSession = {
    peerId,
    mode,
    voiceOverride,
    bridgeSessionContext: sessionContext,
    bridgeTurns: [],
    pc,
    dc,
    outbound,
    inbound: null,
    ttsAbort: null,
    speakQueue: [],
    recentSpoken: [],
    activeSpeakToken: null,
    generation: 0,
    bargeInGen: 0,
    utteranceChain: Promise.resolve(),
  };
  peers.set(peerId, session);

  dc.stateChanged.subscribe((state) => {
    console.log(`[webrtc-dc] peer=${peerId} state=${state}`);
    if (state === "open") {
      sendPeerEvent(session, { type: "session.started", peerId, mode });
    }
  });
  dc.onMessage.subscribe((msg) => {
    void handleDataChannelMessage(session, msg);
  });

  pc.onDataChannel.subscribe((inDc) => {
    session.dc = inDc;
    inDc.stateChanged.subscribe((state) => {
      if (state === "open") {
        sendPeerEvent(session, { type: "session.started", peerId, mode });
      }
    });
    inDc.onMessage.subscribe((msg) => {
      void handleDataChannelMessage(session, msg);
    });
  });

  pc.onTrack.subscribe((remoteTrack) => {
    if (remoteTrack.kind !== "audio") return;
    const inbound = new InboundVadPipeline(config, outbound, {
      onUtterance: (payload) => handleUtterance(session, payload),
      onBargeIn: () => triggerBargeIn(session, "vad"),
      onSpeechState: (speaking) => {
        if (speaking && !outbound.isPlaying) {
          broadcast({ type: "call_state", state: "listening" });
        }
      },
    });
    session.inbound = inbound;
    remoteTrack.onReceiveRtp.subscribe((pkt) => inbound.handleRtp(pkt));
  });

  pc.connectionStateChange.subscribe((state) => {
    console.log(`[webrtc] peer=${peerId} state=${state}`);
    if (state === "connected") {
      broadcast({ type: "call_state", state: "listening", peerCount: peers.size });
    } else if (state === "closed" || state === "failed" || state === "disconnected") {
      void cleanupPeer(peerId);
    }
  });

  await pc.setRemoteDescription({
    type: (offerType || "offer") as "offer",
    sdp: offerSdp,
  });

  const audioTransceiver = pc.getTransceivers().find((t) => t.kind === "audio");
  if (audioTransceiver) {
    await audioTransceiver.sender.replaceTrack(outbound.track);
    audioTransceiver.direction = "sendrecv";
  } else {
    pc.addTrack(outbound.track);
  }

  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceGathering(pc, 900);

  const finalSdp = pc.localDescription?.sdp || answer.sdp;
  const ptMatch = finalSdp.match(/a=rtpmap:(\d+)\s+opus\/48000/i);
  if (ptMatch) {
    outbound.setPayloadType(Number(ptMatch[1]));
  }
  outbound.start();

  broadcast({ type: "call_state", state: "connecting", peerCount: peers.size });
  return {
    peerId,
    type: pc.localDescription?.type || "answer",
    sdp: finalSdp,
  };
}

async function cleanupPeer(peerId: string): Promise<void> {
  const session = peers.get(peerId);
  if (!session) return;
  peers.delete(peerId);
  triggerBargeIn(session, "cleanup");
  session.inbound?.close();
  session.outbound.stop();
  try {
    await session.pc.close();
  } catch {
    // ignore close error
  }
  broadcast({
    type: "call_state",
    state: peers.size > 0 ? "listening" : "idle",
    peerCount: peers.size,
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  async fetch(req, bunServer) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "OPTIONS") {
      return jsonResponse({ ok: true });
    }

    if (path === "/ws/events") {
      const upgraded = bunServer.upgrade(req);
      if (upgraded) return undefined;
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (path === "/api/health") {
      return jsonResponse({ ok: true, runtime: "bun", version: Bun.version });
    }

    if (path === "/api/server-info") {
      const lanIp = getLocalLanIp();
      const connectUrl = `http://${lanIp}:${PORT}`;
      const qrDataUrl = await QRCode.toDataURL(connectUrl, { margin: 1, width: 180 });
      return jsonResponse({
        lanIp,
        port: PORT,
        connectUrl,
        qrDataUrl,
        activePeers: peers.size,
        activeTasks: orchestrator.activeTasks().length,
      });
    }

    if ((path === "/api/webrtc/offer" || path === "/v1/webrtc/offer") && req.method === "POST") {
      const body = await readJsonBody(req);
      const sdp = String(body.sdp || "");
      const type = String(body.type || "offer");
      const mode: PeerMode = body.mode === "client_bridge" ? "client_bridge" : "orchestrator";
      const voice = typeof body.voice === "string" ? body.voice : undefined;
      const sessionContext = sanitizeBridgeSessionContext(body.sessionContext);
      if (!sdp) return jsonResponse({ error: "Missing SDP" }, 400);
      const answer = await createWebRtcAnswer(sdp, type, mode, voice, sessionContext);
      return jsonResponse(answer);
    }

    if (path === "/v1/audio/voices" && req.method === "GET") {
      return jsonResponse({
        voices: HEYGEN_VOICES.map((id) => ({
          id,
          name: id.charAt(0).toUpperCase() + id.slice(1),
          language: "en/hi",
        })),
        default_voice: config.settings.voice,
      });
    }

    if (path === "/v1/audio/speech" && req.method === "POST") {
      const body = await readJsonBody(req);
      const input = String(body.input || "").trim();
      const voice = typeof body.voice === "string" ? body.voice : undefined;
      const newGeneration = Boolean(body.new_generation);
      if (!input) return jsonResponse({ error: "Missing input" }, 400);

      let textToSpeak = input;
      let generatedHeader: string | null = null;
      if (newGeneration) {
        const sessionContext = sanitizeBridgeSessionContext(body.sessionContext);
        textToSpeak = await orchestrator.generateEngagementLine(input, sessionContext);
        if (!textToSpeak) {
          return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*" } });
        }
        generatedHeader = Buffer.from(textToSpeak, "utf8").toString("base64");
      }
      const wavBytes = await speech.synthesizeWav24k(textToSpeak, voice);
      const headers: Record<string, string> = {
        "Content-Type": "audio/wav",
        "Access-Control-Allow-Origin": "*",
      };
      if (generatedHeader) {
        headers["X-Generated-Text"] = generatedHeader;
      }
      return new Response(Buffer.from(wavBytes), { status: 200, headers });
    }

    if (path.startsWith("/api/webrtc/hangup/") && req.method === "POST") {
      const peerId = path.slice("/api/webrtc/hangup/".length);
      await cleanupPeer(peerId);
      return jsonResponse({ ok: true });
    }

    if (path === "/api/tasks" && req.method === "GET") {
      return jsonResponse({
        tasks: orchestrator.listTasks(),
        activeCount: orchestrator.activeTasks().length,
      });
    }

    if (path.startsWith("/api/tasks/") && path.endsWith("/stop") && req.method === "POST") {
      const taskId = path.slice("/api/tasks/".length, -"/stop".length);
      const stopped = await orchestrator.stopTask(taskId);
      return jsonResponse({ ok: stopped, taskId }, stopped ? 200 : 404);
    }

    if (path === "/api/text-prompt" && req.method === "POST") {
      const body = await readJsonBody(req);
      const text = String(body.text || "").trim();
      if (!text) return jsonResponse({ error: "Missing text" }, 400);
      const result = await orchestrator.handleUserTranscript(text);
      return jsonResponse(result);
    }

    if (path === "/api/settings" && req.method === "GET") {
      return jsonResponse(config.toPublicJson());
    }

    if (path === "/api/settings" && req.method === "PUT") {
      const body = await readJsonBody(req);
      config.update(body);
      const payload = config.toPublicJson();
      broadcast({ type: "settings_update", settings: payload });
      return jsonResponse(payload);
    }

    if (path === "/api/vocabulary" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const entry = config.upsertVocab(body);
        const payload = config.toPublicJson();
        broadcast({ type: "settings_update", settings: payload });
        return jsonResponse({ entry, settings: payload });
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : "Invalid vocabulary entry" },
          400,
        );
      }
    }

    if (path.startsWith("/api/vocabulary/") && req.method === "PUT") {
      try {
        const id = path.slice("/api/vocabulary/".length);
        const body = await readJsonBody(req);
        const entry = config.upsertVocab({ ...body, id });
        const payload = config.toPublicJson();
        broadcast({ type: "settings_update", settings: payload });
        return jsonResponse({ entry, settings: payload });
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : "Invalid vocabulary entry" },
          400,
        );
      }
    }

    if (path.startsWith("/api/vocabulary/") && req.method === "DELETE") {
      const id = path.slice("/api/vocabulary/".length);
      const deleted = config.deleteVocab(id);
      const payload = config.toPublicJson();
      broadcast({ type: "settings_update", settings: payload });
      return jsonResponse({ ok: deleted, settings: payload }, deleted ? 200 : 404);
    }

    if (path === "/" || path === "/index.html") {
      const file = Bun.file(resolve(PUBLIC_DIR, "index.html"));
      return new Response(file, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
  websocket: {
    open(ws) {
      wsClients.add(ws);
      ws.send(
        JSON.stringify({
          type: "init",
          callState: peers.size > 0 ? "listening" : "idle",
          peerCount: peers.size,
          tasks: orchestrator.listTasks(),
          activeCount: orchestrator.activeTasks().length,
          settings: config.toPublicJson(),
          transcript: transcriptHistory,
        }),
      );
    },
    close(ws) {
      wsClients.delete(ws);
    },
    message(ws, msg) {
      try {
        const data = JSON.parse(String(msg)) as { type?: string };
        if (data.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // ignore malformed frames
      }
    },
  },
});

const lanIp = getLocalLanIp();
console.log(`opencode-call server listening on http://localhost:${server.port} (LAN: http://${lanIp}:${server.port})`);

if (process.argv.includes("--open-desktop")) {
  Bun.spawn(["open", `http://127.0.0.1:${server.port}`]);
}

process.on("SIGINT", async () => {
  for (const id of [...peers.keys()]) await cleanupPeer(id);
  await orchestrator.close();
  process.exit(0);
});
