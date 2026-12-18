package com.opencode.call.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.Send
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.VolumeOff
import androidx.compose.material.icons.filled.VolumeUp
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.opencode.call.data.BackgroundTask
import com.opencode.call.data.CallUiState
import com.opencode.call.data.ServerSettings
import com.opencode.call.data.TranscriptMessage

@Composable
fun CallScreen(
    viewModel: CallViewModel,
    hasAudioPermission: Boolean,
    onRequestPermission: () -> Unit,
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    var showSettings by remember { mutableStateOf(false) }
    var promptDraft by remember { mutableStateOf("") }

    Scaffold(
        containerColor = Color(0xFF0B101B),
        bottomBar = {
            CallControlBar(
                state = state,
                hasPermission = hasAudioPermission,
                onStartCall = {
                    if (!hasAudioPermission) onRequestPermission() else viewModel.startCall()
                },
                onHangUp = { viewModel.hangUp() },
                onToggleMute = { viewModel.toggleMute() },
                onToggleSpeaker = { viewModel.toggleSpeaker() },
            )
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            HeaderAndConnectionBar(
                state = state,
                onUrlChange = viewModel::updateServerUrlInput,
                onConnect = { viewModel.connectServer() },
                onOpenSettings = { showSettings = true },
            )

            if (state.statusMessage != null) {
                Text(
                    text = state.statusMessage!!,
                    color = Color(0xFF38BDF8),
                    fontSize = 12.sp,
                )
            }

            CurrentlyWorkingPanel(
                tasks = state.tasks,
                activeCount = state.activeTaskCount,
                onStopTask = viewModel::stopTask,
            )

            TranscriptPanel(
                messages = state.transcript,
                modifier = Modifier.weight(1f),
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = promptDraft,
                    onValueChange = { promptDraft = it },
                    placeholder = { Text("Type test prompt...", color = Color(0xFF8FA3C4)) },
                    singleLine = true,
                    modifier = Modifier.weight(1f),
                )
                IconButton(
                    onClick = {
                        viewModel.sendTextPrompt(promptDraft)
                        promptDraft = ""
                    },
                ) {
                    Icon(Icons.Default.Send, contentDescription = "Send", tint = Color(0xFF38BDF8))
                }
            }
        }
    }

    if (showSettings) {
        SettingsDialog(
            settings = state.settings,
            onDismiss = { showSettings = false },
            onSaveSettings = {
                viewModel.saveSettings(it)
                showSettings = false
            },
            onAddVocab = viewModel::addVocabulary,
            onDeleteVocab = viewModel::deleteVocabulary,
        )
    }
}

@Composable
private fun HeaderAndConnectionBar(
    state: CallUiState,
    onUrlChange: (String) -> Unit,
    onConnect: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color(0xFF131B2C)),
        shape = RoundedCornerShape(14.dp),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "opencode-call",
                        color = Color(0xFFE6EDF7),
                        fontWeight = FontWeight.Bold,
                        fontSize = 18.sp,
                    )
                    Surface(
                        color = if (state.wsConnected) Color(0x2622C55E) else Color(0x26EF4444),
                        shape = RoundedCornerShape(999.dp),
                    ) {
                        Text(
                            text = if (state.wsConnected) state.callState.uppercase() else "OFFLINE",
                            color = if (state.wsConnected) Color(0xFF22C55E) else Color(0xFFEF4444),
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                        )
                    }
                }
                IconButton(onClick = onOpenSettings) {
                    Icon(Icons.Default.Settings, contentDescription = "Settings", tint = Color(0xFFE6EDF7))
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = state.serverUrl,
                    onValueChange = onUrlChange,
                    label = { Text("Desktop Server URL", fontSize = 11.sp) },
                    singleLine = true,
                    modifier = Modifier.weight(1f),
                )
                Button(onClick = onConnect) {
                    Text("Connect")
                }
            }
        }
    }
}

@Composable
private fun CurrentlyWorkingPanel(
    tasks: List<BackgroundTask>,
    activeCount: Int,
    onStopTask: (String) -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color(0xFF131B2C)),
        shape = RoundedCornerShape(14.dp),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "Currently Working",
                    color = Color(0xFFE6EDF7),
                    fontWeight = FontWeight.Bold,
                    fontSize = 14.sp,
                )
                Text(
                    text = "$activeCount active",
                    color = if (activeCount > 0) Color(0xFFF59E0B) else Color(0xFF8FA3C4),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }

            if (tasks.isEmpty()) {
                Text("No background subagents running.", color = Color(0xFF8FA3C4), fontSize = 12.sp)
            } else {
                tasks.take(3).forEach { task ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(Color(0xFF192338), RoundedCornerShape(10.dp))
                            .padding(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "${task.title} [${task.status}]",
                                color = Color(0xFFE6EDF7),
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = task.progressText.ifBlank { task.rewrittenPrompt },
                                color = Color(0xFF8FA3C4),
                                fontSize = 11.sp,
                            )
                        }
                        if (task.status == "running" || task.status == "queued") {
                            IconButton(onClick = { onStopTask(task.taskId) }) {
                                Icon(Icons.Default.Stop, contentDescription = "Stop", tint = Color(0xFFEF4444))
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TranscriptPanel(
    messages: List<TranscriptMessage>,
    modifier: Modifier = Modifier,
) {
    Card(
        modifier = modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = Color(0xFF131B2C)),
        shape = RoundedCornerShape(14.dp),
    ) {
        if (messages.isEmpty()) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("Tap Call to talk directly to OpenCode.", color = Color(0xFF8FA3C4), fontSize = 13.sp)
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(messages) { msg ->
                    val isUser = msg.role == "user"
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
                    ) {
                        Surface(
                            color = if (isUser) Color(0xFF1D3557) else Color(0xFF192338),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            Column(modifier = Modifier.padding(10.dp)) {
                                Text(msg.rawText, color = Color(0xFFE6EDF7), fontSize = 14.sp)
                                if (isUser && msg.rewrittenPrompt.isNotBlank() && msg.rewrittenPrompt != msg.rawText) {
                                    Spacer(Modifier.height(3.dp))
                                    Text(
                                        text = "Rewritten: ${msg.rewrittenPrompt}",
                                        color = Color(0xFF8FA3C4),
                                        fontSize = 11.sp,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CallControlBar(
    state: CallUiState,
    hasPermission: Boolean,
    onStartCall: () -> Unit,
    onHangUp: () -> Unit,
    onToggleMute: () -> Unit,
    onToggleSpeaker: () -> Unit,
) {
    Surface(color = Color(0xFF131B2C), tonalElevation = 6.dp) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 24.dp, vertical = 14.dp),
            horizontalArrangement = Arrangement.SpaceEvenly,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedButton(
                onClick = onToggleMute,
                enabled = state.callActive,
                shape = CircleShape,
            ) {
                Icon(
                    imageVector = if (state.muted) Icons.Default.MicOff else Icons.Default.Mic,
                    contentDescription = "Mute",
                )
                Spacer(Modifier.width(6.dp))
                Text(if (state.muted) "Unmute" else "Mute")
            }

            FloatingActionButton(
                onClick = { if (state.callActive) onHangUp() else onStartCall() },
                containerColor = if (state.callActive) Color(0xFFDC2626) else Color(0xFF16A34A),
                contentColor = Color.White,
                shape = CircleShape,
                modifier = Modifier.size(64.dp),
            ) {
                Icon(
                    imageVector = if (state.callActive) Icons.Default.CallEnd else Icons.Default.Call,
                    contentDescription = if (state.callActive) "Hang Up" else "Call",
                    modifier = Modifier.size(30.dp),
                )
            }

            OutlinedButton(
                onClick = onToggleSpeaker,
                shape = CircleShape,
            ) {
                Icon(
                    imageVector = if (state.speakerOn) Icons.Default.VolumeUp else Icons.Default.VolumeOff,
                    contentDescription = "Speaker",
                )
                Spacer(Modifier.width(6.dp))
                Text(if (state.speakerOn) "Speaker" else "Ear")
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SettingsDialog(
    settings: ServerSettings,
    onDismiss: () -> Unit,
    onSaveSettings: (ServerSettings) -> Unit,
    onAddVocab: (String, String, String, String) -> Unit,
    onDeleteVocab: (String) -> Unit,
) {
    var voice by remember(settings.voice) { mutableStateOf(settings.voice) }
    var sttLanguage by remember(settings.sttLanguage) { mutableStateOf(settings.sttLanguage) }
    var echoGuard by remember(settings.echoGuardDuringTts) { mutableStateOf(settings.echoGuardDuringTts) }
    var voiceMenuExpanded by remember { mutableStateOf(false) }

    var word by remember { mutableStateOf("") }
    var pronunciation by remember { mutableStateOf("") }
    var variants by remember { mutableStateOf("") }
    var meaning by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Settings & Custom Vocabulary") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                ExposedDropdownMenuBox(
                    expanded = voiceMenuExpanded,
                    onExpandedChange = { voiceMenuExpanded = !voiceMenuExpanded },
                ) {
                    OutlinedTextField(
                        value = voice,
                        onValueChange = {},
                        readOnly = true,
                        label = { Text("TTS Voice") },
                        trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = voiceMenuExpanded) },
                        modifier = Modifier
                            .menuAnchor()
                            .fillMaxWidth(),
                    )
                    ExposedDropdownMenu(
                        expanded = voiceMenuExpanded,
                        onDismissRequest = { voiceMenuExpanded = false },
                    ) {
                        settings.availableVoices.forEach { v ->
                            DropdownMenuItem(
                                text = { Text(v) },
                                onClick = {
                                    voice = v
                                    voiceMenuExpanded = false
                                },
                            )
                        }
                    }
                }

                Text("STT Language", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("auto", "hi", "en").forEach { lang ->
                        AssistChip(
                            onClick = { sttLanguage = lang },
                            label = { Text(lang.uppercase()) },
                            border = if (sttLanguage == lang) {
                                androidx.compose.foundation.BorderStroke(1.5.dp, MaterialTheme.colorScheme.primary)
                            } else null,
                        )
                    }
                }

                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = echoGuard, onCheckedChange = { echoGuard = it })
                    Text("Echo guard during TTS (mute mic while speaking)", fontSize = 12.sp)
                }

                HorizontalDivider()
                Text("Add Custom Vocabulary Word", fontWeight = FontWeight.Bold, fontSize = 14.sp)
                OutlinedTextField(value = word, onValueChange = { word = it }, label = { Text("Word / Hindi term") }, singleLine = true)
                OutlinedTextField(value = pronunciation, onValueChange = { pronunciation = it }, label = { Text("Pronunciation") }, singleLine = true)
                OutlinedTextField(value = variants, onValueChange = { variants = it }, label = { Text("Misheard variants") }, singleLine = true)
                OutlinedTextField(value = meaning, onValueChange = { meaning = it }, label = { Text("Meaning / Replacement") }, singleLine = true)
                Button(
                    onClick = {
                        onAddVocab(word, pronunciation, variants, meaning)
                        word = ""
                        pronunciation = ""
                        variants = ""
                        meaning = ""
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF16A34A)),
                ) {
                    Text("Add Vocabulary Word")
                }

                settings.customVocabulary.forEach { entry ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(Color(0xFF192338), RoundedCornerShape(8.dp))
                            .padding(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(entry.word, fontWeight = FontWeight.Bold, color = Color.White, fontSize = 13.sp)
                            Text(
                                "${entry.pronunciation} · ${entry.meaning}",
                                color = Color(0xFF8FA3C4),
                                fontSize = 11.sp,
                            )
                        }
                        IconButton(onClick = { onDeleteVocab(entry.id) }) {
                            Icon(Icons.Default.Delete, contentDescription = "Delete", tint = Color(0xFFEF4444))
                        }
                    }
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    onSaveSettings(
                        settings.copy(
                            voice = voice,
                            sttLanguage = sttLanguage,
                            echoGuardDuringTts = echoGuard,
                        )
                    )
                }
            ) {
                Text("Save")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Close") }
        },
    )
}
