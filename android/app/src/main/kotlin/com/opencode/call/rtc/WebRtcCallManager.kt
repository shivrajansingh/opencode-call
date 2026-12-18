package com.opencode.call.rtc

import android.content.Context
import android.media.AudioManager
import com.opencode.call.data.ServerClient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine

class WebRtcCallManager(
    private val context: Context,
    private val serverClient: ServerClient,
) {
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var factory: PeerConnectionFactory? = null
    private var adm: JavaAudioDeviceModule? = null
    private var peerConnection: PeerConnection? = null
    private var audioSource: AudioSource? = null
    private var localAudioTrack: AudioTrack? = null
    private var currentPeerId: String? = null
    private var currentBaseUrl: String? = null

    private fun ensureFactory() {
        if (factory != null) return
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                .createInitializationOptions()
        )
        val audioModule = JavaAudioDeviceModule.builder(context.applicationContext)
            .setUseHardwareAcousticEchoCanceler(true)
            .setUseHardwareNoiseSuppressor(true)
            .createAudioDeviceModule()
        adm = audioModule
        factory = PeerConnectionFactory.builder()
            .setAudioDeviceModule(audioModule)
            .createPeerConnectionFactory()
    }

    suspend fun startCall(
        baseUrl: String,
        speakerOn: Boolean,
        onDisconnected: (String?) -> Unit,
    ) {
        stopCall()
        ensureFactory()

        configureAudioMode(speakerOn)
        val iceComplete = CompletableDeferred<Unit>()
        val rtcConfig = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        }

        val pc = factory!!.createPeerConnection(rtcConfig, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                if (state == PeerConnection.IceConnectionState.FAILED ||
                    state == PeerConnection.IceConnectionState.DISCONNECTED ||
                    state == PeerConnection.IceConnectionState.CLOSED
                ) {
                    onDisconnected(state.name)
                }
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {
                if (state == PeerConnection.IceGatheringState.COMPLETE) {
                    iceComplete.complete(Unit)
                }
            }
            override fun onIceCandidate(candidate: IceCandidate?) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onDataChannel(dc: DataChannel?) {}
            override fun onRenegotiationNeeded() {}
            override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {}
            override fun onTrack(transceiver: RtpTransceiver?) {}
        }) ?: throw IllegalStateException("Failed to create PeerConnection")

        peerConnection = pc
        currentBaseUrl = baseUrl

        val audioConstraints = MediaConstraints().apply {
            mandatory.add(MediaConstraints.KeyValuePair("googEchoCancellation", "true"))
            mandatory.add(MediaConstraints.KeyValuePair("googNoiseSuppression", "true"))
            mandatory.add(MediaConstraints.KeyValuePair("googAutoGainControl", "true"))
        }
        val source = factory!!.createAudioSource(audioConstraints)
        val track = factory!!.createAudioTrack("ARDAMSa0", source)
        track.setEnabled(true)
        audioSource = source
        localAudioTrack = track

        pc.addTrack(track, listOf("opencode-call"))

        val offerConstraints = MediaConstraints().apply {
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "true"))
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
        }
        val offer = pc.createOfferSuspend(offerConstraints)
        pc.setLocalDescriptionSuspend(offer)

        // Wait briefly for LAN host ICE candidates to populate localDescription
        withTimeoutOrNull(800) { iceComplete.await() }
        val localSdp = pc.localDescription ?: offer

        val answer = serverClient.sendWebRtcOffer(
            rawBaseUrl = baseUrl,
            sdp = localSdp.description,
            type = localSdp.type.canonicalForm(),
        )
        currentPeerId = answer.peerId

        val remoteDesc = SessionDescription(
            SessionDescription.Type.fromCanonicalForm(answer.type),
            answer.sdp,
        )
        pc.setRemoteDescriptionSuspend(remoteDesc)
    }

    fun setMuted(muted: Boolean) {
        localAudioTrack?.setEnabled(!muted)
    }

    fun setSpeakerphone(speakerOn: Boolean) {
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        @Suppress("DEPRECATION")
        audioManager.isSpeakerphoneOn = speakerOn
    }

    private fun configureAudioMode(speakerOn: Boolean) {
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        @Suppress("DEPRECATION")
        audioManager.isSpeakerphoneOn = speakerOn
    }

    suspend fun stopCall() {
        val peerId = currentPeerId
        val url = currentBaseUrl
        currentPeerId = null
        currentBaseUrl = null

        if (peerId != null && url != null) {
            serverClient.hangup(url, peerId)
        }

        runCatching { peerConnection?.close() }
        peerConnection = null
        runCatching { localAudioTrack?.dispose() }
        localAudioTrack = null
        runCatching { audioSource?.dispose() }
        audioSource = null

        runCatching {
            audioManager.mode = AudioManager.MODE_NORMAL
            @Suppress("DEPRECATION")
            audioManager.isSpeakerphoneOn = false
        }
    }

    fun release() {
        runCatching { adm?.release() }
        adm = null
        runCatching { factory?.dispose() }
        factory = null
    }
}

private suspend fun PeerConnection.createOfferSuspend(constraints: MediaConstraints): SessionDescription =
    suspendCoroutine { cont ->
        createOffer(object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription) = cont.resume(desc)
            override fun onCreateFailure(error: String?) = cont.resumeWithException(IllegalStateException(error ?: "createOffer failed"))
            override fun onSetSuccess() {}
            override fun onSetFailure(error: String?) {}
        }, constraints)
    }

private suspend fun PeerConnection.setLocalDescriptionSuspend(desc: SessionDescription) =
    suspendCoroutine<Unit> { cont ->
        setLocalDescription(object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription?) {}
            override fun onCreateFailure(error: String?) {}
            override fun onSetSuccess() = cont.resume(Unit)
            override fun onSetFailure(error: String?) = cont.resumeWithException(IllegalStateException(error ?: "setLocalDescription failed"))
        }, desc)
    }

private suspend fun PeerConnection.setRemoteDescriptionSuspend(desc: SessionDescription) =
    suspendCoroutine<Unit> { cont ->
        setRemoteDescription(object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription?) {}
            override fun onCreateFailure(error: String?) {}
            override fun onSetSuccess() = cont.resume(Unit)
            override fun onSetFailure(error: String?) = cont.resumeWithException(IllegalStateException(error ?: "setRemoteDescription failed"))
        }, desc)
    }
