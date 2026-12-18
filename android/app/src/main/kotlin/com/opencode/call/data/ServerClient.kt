package com.opencode.call.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

sealed class ServerEvent {
    data class Init(
        val callState: String,
        val tasks: List<BackgroundTask>,
        val activeCount: Int,
        val transcript: List<TranscriptMessage>,
        val settings: ServerSettings,
    ) : ServerEvent()

    data class TasksUpdate(val tasks: List<BackgroundTask>, val activeCount: Int) : ServerEvent()
    data class Transcript(val message: TranscriptMessage) : ServerEvent()
    data class CallState(val state: String) : ServerEvent()
    data class SettingsUpdate(val settings: ServerSettings) : ServerEvent()
    data class Error(val message: String) : ServerEvent()
    data class ConnectionChanged(val connected: Boolean, val detail: String? = null) : ServerEvent()
}

data class SdpAnswer(val peerId: String, val type: String, val sdp: String)

class ServerClient {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val client = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .pingInterval(15, TimeUnit.SECONDS)
        .build()

    private var webSocket: WebSocket? = null

    fun normalizeBaseUrl(raw: String): String {
        var trimmed = raw.trim().trimEnd('/')
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            trimmed = "http://$trimmed"
        }
        return trimmed
    }

    fun connectWebSocket(rawBaseUrl: String, onEvent: (ServerEvent) -> Unit) {
        disconnectWebSocket()
        val baseUrl = normalizeBaseUrl(rawBaseUrl)
        val wsUrl = baseUrl
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://") + "/ws/events"

        val req = Request.Builder().url(wsUrl).build()
        webSocket = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                onEvent(ServerEvent.ConnectionChanged(true, "Connected"))
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                parseWsMessage(text)?.let(onEvent)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                onEvent(ServerEvent.ConnectionChanged(false, reason.ifBlank { "Disconnected" }))
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                onEvent(ServerEvent.ConnectionChanged(false, t.message ?: "Connection failed"))
            }
        })
    }

    fun disconnectWebSocket() {
        webSocket?.close(1000, "closing")
        webSocket = null
    }

    suspend fun sendWebRtcOffer(rawBaseUrl: String, sdp: String, type: String): SdpAnswer =
        withContext(Dispatchers.IO) {
            val baseUrl = normalizeBaseUrl(rawBaseUrl)
            val bodyJson = JSONObject().apply {
                put("sdp", sdp)
                put("type", type)
            }
            val req = Request.Builder()
                .url("$baseUrl/api/webrtc/offer")
                .post(bodyJson.toString().toRequestBody(jsonMedia))
                .build()
            client.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    throw IllegalStateException("Offer failed (${resp.code}): $raw")
                }
                val obj = JSONObject(raw)
                SdpAnswer(
                    peerId = obj.getString("peerId"),
                    type = obj.optString("type", "answer"),
                    sdp = obj.getString("sdp"),
                )
            }
        }

    suspend fun hangup(rawBaseUrl: String, peerId: String) = withContext(Dispatchers.IO) {
        val baseUrl = normalizeBaseUrl(rawBaseUrl)
        val req = Request.Builder()
            .url("$baseUrl/api/webrtc/hangup/$peerId")
            .post("{}".toRequestBody(jsonMedia))
            .build()
        runCatching { client.newCall(req).execute().close() }
    }

    suspend fun stopTask(rawBaseUrl: String, taskId: String) = withContext(Dispatchers.IO) {
        val baseUrl = normalizeBaseUrl(rawBaseUrl)
        val req = Request.Builder()
            .url("$baseUrl/api/tasks/$taskId/stop")
            .post("{}".toRequestBody(jsonMedia))
            .build()
        client.newCall(req).execute().close()
    }

    suspend fun sendTextPrompt(rawBaseUrl: String, text: String) = withContext(Dispatchers.IO) {
        val baseUrl = normalizeBaseUrl(rawBaseUrl)
        val body = JSONObject().put("text", text).toString()
        val req = Request.Builder()
            .url("$baseUrl/api/text-prompt")
            .post(body.toRequestBody(jsonMedia))
            .build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                throw IllegalStateException("Prompt failed (${resp.code})")
            }
        }
    }

    suspend fun updateSettings(rawBaseUrl: String, settings: ServerSettings): ServerSettings =
        withContext(Dispatchers.IO) {
            val baseUrl = normalizeBaseUrl(rawBaseUrl)
            val body = JSONObject().apply {
                put("voice", settings.voice)
                put("sttLanguage", settings.sttLanguage)
                put("orchestratorModel", settings.orchestratorModel)
                put("vadRmsThreshold", settings.vadRmsThreshold)
                put("vadSilenceMs", settings.vadSilenceMs)
                put("bargeInRmsThreshold", settings.bargeInRmsThreshold)
                put("echoGuardDuringTts", settings.echoGuardDuringTts)
            }.toString()
            val req = Request.Builder()
                .url("$baseUrl/api/settings")
                .put(body.toRequestBody(jsonMedia))
                .build()
            client.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw IllegalStateException("Save failed (${resp.code})")
                parseSettings(JSONObject(raw))
            }
        }

    suspend fun addVocabulary(rawBaseUrl: String, entry: VocabEntry) = withContext(Dispatchers.IO) {
        val baseUrl = normalizeBaseUrl(rawBaseUrl)
        val body = JSONObject().apply {
            put("word", entry.word)
            put("pronunciation", entry.pronunciation)
            put("variants", entry.variants)
            put("meaning", entry.meaning)
        }.toString()
        val req = Request.Builder()
            .url("$baseUrl/api/vocabulary")
            .post(body.toRequestBody(jsonMedia))
            .build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) throw IllegalStateException("Add vocabulary failed (${resp.code})")
        }
    }

    suspend fun deleteVocabulary(rawBaseUrl: String, id: String) = withContext(Dispatchers.IO) {
        val baseUrl = normalizeBaseUrl(rawBaseUrl)
        val req = Request.Builder()
            .url("$baseUrl/api/vocabulary/$id")
            .delete()
            .build()
        client.newCall(req).execute().close()
    }

    private fun parseWsMessage(text: String): ServerEvent? = runCatching {
        val obj = JSONObject(text)
        when (obj.optString("type")) {
            "init" -> ServerEvent.Init(
                callState = obj.optString("callState", "idle"),
                tasks = parseTasks(obj.optJSONArray("tasks")),
                activeCount = obj.optInt("activeCount", 0),
                transcript = parseTranscriptList(obj.optJSONArray("transcript")),
                settings = obj.optJSONObject("settings")?.let(::parseSettings) ?: ServerSettings(),
            )
            "tasks_update" -> ServerEvent.TasksUpdate(
                tasks = parseTasks(obj.optJSONArray("tasks")),
                activeCount = obj.optInt("activeCount", 0),
            )
            "transcript" -> ServerEvent.Transcript(parseTranscriptItem(obj))
            "call_state" -> ServerEvent.CallState(obj.optString("state", "idle"))
            "settings_update" -> ServerEvent.SettingsUpdate(
                obj.optJSONObject("settings")?.let(::parseSettings) ?: ServerSettings()
            )
            "error" -> ServerEvent.Error(obj.optString("message", "Unknown server error"))
            else -> null
        }
    }.getOrNull()

    private fun parseTasks(arr: JSONArray?): List<BackgroundTask> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val t = arr.optJSONObject(i) ?: continue
                add(
                    BackgroundTask(
                        taskId = t.optString("taskId"),
                        title = t.optString("title", "Task"),
                        rewrittenPrompt = t.optString("rewrittenPrompt"),
                        status = t.optString("status", "running"),
                        progressText = t.optString("progressText"),
                        resultSummary = t.optString("resultSummary"),
                    )
                )
            }
        }
    }

    private fun parseTranscriptList(arr: JSONArray?): List<TranscriptMessage> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                arr.optJSONObject(i)?.let { add(parseTranscriptItem(it)) }
            }
        }
    }

    private fun parseTranscriptItem(obj: JSONObject): TranscriptMessage {
        val role = obj.optString("role", "assistant")
        val rawText = if (role == "user") obj.optString("rawText", obj.optString("text")) else obj.optString("text")
        return TranscriptMessage(
            role = role,
            rawText = rawText,
            rewrittenPrompt = obj.optString("rewrittenPrompt"),
            timestamp = obj.optLong("timestamp", System.currentTimeMillis()),
        )
    }

    private fun parseSettings(obj: JSONObject): ServerSettings {
        val voicesArr = obj.optJSONArray("availableVoices")
        val voices = if (voicesArr != null && voicesArr.length() > 0) {
            List(voicesArr.length()) { idx -> voicesArr.optString(idx) }.filter { it.isNotBlank() }
        } else {
            ServerSettings().availableVoices
        }
        val vocabArr = obj.optJSONArray("customVocabulary")
        val vocab = buildList {
            if (vocabArr != null) {
                for (i in 0 until vocabArr.length()) {
                    val v = vocabArr.optJSONObject(i) ?: continue
                    add(
                        VocabEntry(
                            id = v.optString("id"),
                            word = v.optString("word"),
                            pronunciation = v.optString("pronunciation"),
                            variants = v.optString("variants"),
                            meaning = v.optString("meaning"),
                        )
                    )
                }
            }
        }
        return ServerSettings(
            voice = obj.optString("voice", "nadine"),
            sttLanguage = obj.optString("sttLanguage", "auto"),
            orchestratorModel = obj.optString("orchestratorModel", "openai/gpt-4o-mini"),
            vadRmsThreshold = obj.optInt("vadRmsThreshold", 550),
            vadSilenceMs = obj.optInt("vadSilenceMs", 650),
            bargeInRmsThreshold = obj.optInt("bargeInRmsThreshold", 900),
            echoGuardDuringTts = obj.optBoolean("echoGuardDuringTts", false),
            availableVoices = voices,
            customVocabulary = vocab,
        )
    }
}
