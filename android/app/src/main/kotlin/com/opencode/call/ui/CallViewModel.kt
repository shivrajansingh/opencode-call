package com.opencode.call.ui

import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.opencode.call.data.CallUiState
import com.opencode.call.data.ServerClient
import com.opencode.call.data.ServerEvent
import com.opencode.call.data.ServerSettings
import com.opencode.call.data.VocabEntry
import com.opencode.call.rtc.WebRtcCallManager
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

class CallViewModel(app: Application) : AndroidViewModel(app) {
    private val prefs = app.getSharedPreferences("opencode_call", Context.MODE_PRIVATE)
    private val serverClient = ServerClient()
    private val rtcManager = WebRtcCallManager(app, serverClient)

    private val initialUrl = prefs.getString("server_url", "http://192.168.1.17:8765")
        ?: "http://192.168.1.17:8765"

    private val _uiState = MutableStateFlow(CallUiState(serverUrl = initialUrl))
    val uiState: StateFlow<CallUiState> = _uiState.asStateFlow()

    init {
        connectServer(initialUrl)
    }

    fun updateServerUrlInput(url: String) {
        _uiState.update { it.copy(serverUrl = url) }
    }

    fun connectServer(url: String = _uiState.value.serverUrl) {
        val normalized = serverClient.normalizeBaseUrl(url)
        prefs.edit().putString("server_url", normalized).apply()
        _uiState.update { it.copy(serverUrl = normalized, statusMessage = "Connecting to $normalized...") }
        serverClient.connectWebSocket(normalized) { event ->
            handleServerEvent(event)
        }
    }

    private fun handleServerEvent(event: ServerEvent) {
        when (event) {
            is ServerEvent.ConnectionChanged -> {
                _uiState.update {
                    it.copy(
                        wsConnected = event.connected,
                        statusMessage = if (event.connected) "Connected" else event.detail,
                    )
                }
            }
            is ServerEvent.Init -> {
                _uiState.update {
                    it.copy(
                        wsConnected = true,
                        callState = event.callState,
                        tasks = event.tasks,
                        activeTaskCount = event.activeCount,
                        transcript = event.transcript,
                        settings = event.settings,
                        statusMessage = null,
                    )
                }
            }
            is ServerEvent.TasksUpdate -> {
                _uiState.update {
                    it.copy(tasks = event.tasks, activeTaskCount = event.activeCount)
                }
            }
            is ServerEvent.Transcript -> {
                _uiState.update {
                    it.copy(transcript = (it.transcript + event.message).takeLast(60))
                }
            }
            is ServerEvent.CallState -> {
                _uiState.update { it.copy(callState = event.state) }
            }
            is ServerEvent.SettingsUpdate -> {
                _uiState.update { it.copy(settings = event.settings) }
            }
            is ServerEvent.Error -> {
                _uiState.update { it.copy(statusMessage = event.message) }
            }
        }
    }

    fun startCall() {
        val url = _uiState.value.serverUrl
        viewModelScope.launch {
            _uiState.update { it.copy(callState = "connecting", statusMessage = null) }
            try {
                if (!_uiState.value.wsConnected) {
                    connectServer(url)
                }
                rtcManager.startCall(
                    baseUrl = url,
                    speakerOn = _uiState.value.speakerOn,
                    onDisconnected = { reason ->
                        viewModelScope.launch {
                            rtcManager.stopCall()
                            _uiState.update {
                                it.copy(
                                    callActive = false,
                                    callState = "idle",
                                    muted = false,
                                    statusMessage = reason?.let { r -> "Call ended ($r)" },
                                )
                            }
                        }
                    },
                )
                _uiState.update { it.copy(callActive = true, callState = "listening", muted = false) }
            } catch (e: Exception) {
                rtcManager.stopCall()
                _uiState.update {
                    it.copy(
                        callActive = false,
                        callState = "idle",
                        statusMessage = e.message ?: "Could not start call",
                    )
                }
            }
        }
    }

    fun hangUp() {
        viewModelScope.launch {
            rtcManager.stopCall()
            _uiState.update {
                it.copy(callActive = false, callState = "idle", muted = false)
            }
        }
    }

    fun toggleMute() {
        val next = !_uiState.value.muted
        rtcManager.setMuted(next)
        _uiState.update { it.copy(muted = next) }
    }

    fun toggleSpeaker() {
        val next = !_uiState.value.speakerOn
        rtcManager.setSpeakerphone(next)
        _uiState.update { it.copy(speakerOn = next) }
    }

    fun stopTask(taskId: String) {
        viewModelScope.launch {
            runCatching { serverClient.stopTask(_uiState.value.serverUrl, taskId) }
        }
    }

    fun sendTextPrompt(text: String) {
        val cleaned = text.trim()
        if (cleaned.isEmpty()) return
        viewModelScope.launch {
            runCatching { serverClient.sendTextPrompt(_uiState.value.serverUrl, cleaned) }
                .onFailure { err -> _uiState.update { it.copy(statusMessage = err.message) } }
        }
    }

    fun saveSettings(settings: ServerSettings) {
        viewModelScope.launch {
            runCatching { serverClient.updateSettings(_uiState.value.serverUrl, settings) }
                .onSuccess { updated -> _uiState.update { it.copy(settings = updated, statusMessage = "Settings saved") } }
                .onFailure { err -> _uiState.update { it.copy(statusMessage = err.message) } }
        }
    }

    fun addVocabulary(word: String, pronunciation: String, variants: String, meaning: String) {
        if (word.isBlank()) return
        viewModelScope.launch {
            runCatching {
                serverClient.addVocabulary(
                    _uiState.value.serverUrl,
                    VocabEntry(
                        word = word.trim(),
                        pronunciation = pronunciation.trim(),
                        variants = variants.trim(),
                        meaning = meaning.trim(),
                    ),
                )
            }.onFailure { err -> _uiState.update { it.copy(statusMessage = err.message) } }
        }
    }

    fun deleteVocabulary(id: String) {
        viewModelScope.launch {
            runCatching { serverClient.deleteVocabulary(_uiState.value.serverUrl, id) }
        }
    }

    override fun onCleared() {
        super.onCleared()
        serverClient.disconnectWebSocket()
        rtcManager.release()
    }
}
