package com.opencode.call.data

data class VocabEntry(
    val id: String = "",
    val word: String = "",
    val pronunciation: String = "",
    val variants: String = "",
    val meaning: String = "",
)

data class ServerSettings(
    val voice: String = "nadine",
    val sttLanguage: String = "auto",
    val orchestratorModel: String = "openai/gpt-4o-mini",
    val vadRmsThreshold: Int = 550,
    val vadSilenceMs: Int = 650,
    val bargeInRmsThreshold: Int = 900,
    val echoGuardDuringTts: Boolean = false,
    val availableVoices: List<String> = listOf(
        "nadine", "tabitha", "bram", "gareth", "noelle",
        "meredith", "sabrina", "lucian", "weston", "vincent"
    ),
    val customVocabulary: List<VocabEntry> = emptyList(),
)

data class BackgroundTask(
    val taskId: String,
    val title: String,
    val rewrittenPrompt: String,
    val status: String,
    val progressText: String,
    val resultSummary: String = "",
)

data class TranscriptMessage(
    val role: String,
    val rawText: String,
    val rewrittenPrompt: String = "",
    val timestamp: Long = System.currentTimeMillis(),
)

data class CallUiState(
    val serverUrl: String = "http://192.168.1.17:8765",
    val wsConnected: Boolean = false,
    val callActive: Boolean = false,
    val callState: String = "idle",
    val muted: Boolean = false,
    val speakerOn: Boolean = true,
    val statusMessage: String? = null,
    val tasks: List<BackgroundTask> = emptyList(),
    val activeTaskCount: Int = 0,
    val transcript: List<TranscriptMessage> = emptyList(),
    val settings: ServerSettings = ServerSettings(),
)
