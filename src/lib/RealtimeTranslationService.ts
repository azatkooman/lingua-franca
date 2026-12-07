import { settingsService, type AiService, type Language } from './SettingsService';
import { SERVICE_LABELS, serviceConfigured, serviceOf } from './aiServices';
import { audioCounters, lostShare, voiceService, type AudioCounters } from './VoiceService';
import { translateNow as tr } from './i18n';
import { clearAlerts, raiseAlert } from './alerts';

export interface TranslationUpdate {
    /** Stable for one caption sentence on one target, so a screen updates it in place. */
    segmentId: string;
    targetId: string;
    targetName: string;
    translatedText: string;
    originalText: string;
    latencyMs?: number;
}

interface ActiveSession {
    /** The OpenAI leg (WebRTC); absent on Gemini and DeepL legs. */
    peer?: RTCPeerConnection;
    /** The Gemini or DeepL leg: a WebSocket to this app's server, which holds the key. */
    socket?: WebSocket;
    /** Ended for a reason a reconnect cannot fix (no key, language not offered, no credit). */
    fatal?: boolean;
    target: Language;
    sourceTrack: MediaStreamTrack;
    outputTrack?: MediaStreamTrack;
    /** Plays the translation, muted, so Chromium decodes it and it can be sent on (see ontrack). */
    player?: HTMLAudioElement;
    translatedText: string;
    originalText: string;
    // DeepL's provisional end of the sentence, replaced by each update until it is concluded.
    tentativeOut: string;
    tentativeIn: string;
    startedAt: number;
    firstOutputAt?: number;
    // Caption sentence ids: a key per OpenAI connection plus a running number, so listeners
    // update one line while it grows and start a new line after each finished sentence.
    segmentKey: string;
    segment: number;
    /** Finishes the current caption sentence now (sends it as final). */
    flush: () => void;
    /** Cancels the OpenAI connection setup if it is still in progress. */
    abort: AbortController;
    /** Clears this connection's own timers when it closes. */
    cleanup: (() => void)[];
}

interface StartContext {
    sourceLanguage: Language;
    onStatus: (message: string) => void;
    onUpdate: (update: TranslationUpdate) => void;
    onListeners: (count: number) => void;
    /** The OpenAI legs closed (paused) or opened again, and whether the operator did it. */
    onPaused: (paused: boolean, byOperator: boolean) => void;
}

// The OpenAI leg runs over the public internet, so it needs a reflexive candidate. Host
// candidates alone can leave the connection stuck in "checking" behind a symmetric NAT.
const ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];

// A dropped OpenAI leg used to stay silent until someone pressed Stop and Start. It is now
// rebuilt on its own, with growing pauses, for about two minutes before the operator is asked
// to switch to Human mode.
const RECONNECT_DELAYS_MS = [1000, 3000, 5000, 10_000, 20_000, 30_000, 30_000];
// "disconnected" often recovers by itself within a few seconds; only rebuild if it has not.
const DISCONNECT_GRACE_MS = 5000;
// GPT-Live sends transcript deltas but never says where a sentence ends. A
// caption line is finished after this much quiet, or early at a sentence end once it is long.
const SEGMENT_IDLE_MS = 1400;
const SEGMENT_MAX_CHARS = 280;
// The original speech is transcribed ahead of its translation. A line that has the original but
// no translation yet waits up to this long for it, so the two stay on one line.
const TRANSLATION_WAIT_MS = 8000;
// The OpenAI connection setup (the SDP exchange) gives up after this, so a stalled request
// cannot hold up the start or the reconnect sequence.
const SDP_TIMEOUT_MS = 20_000;
const SENTENCE_END = /[.!?…。！？]["»”')\]]*\s*$/;
// A sentence still growing is sent to phones at most this often. OpenAI sends a delta for every
// few characters, and each one used to go out with the whole sentence so far; finished
// sentences are still sent at once.
const PARTIAL_CAPTION_INTERVAL_MS = 250;
// Below this loudness (RMS of the input, roughly -50 dBFS) counts as silence for the pause.
const SILENCE_RMS = 0.003;
const SILENCE_CHECK_MS = 250;
// Sound this many checks in a row (half a second) reopens the OpenAI connections.
const RESUME_AFTER_CHECKS = 2;
// How often each OpenAI connection reports how its internet link is doing, for the dashboard.
const LINK_REPORT_MS = 10_000;
// How long a Gemini or DeepL leg may take to connect before the start is given up.
const RELAY_TIMEOUT_MS = 25_000;
// Errors from the relay that a reconnect cannot fix.
const PERMANENT_RELAY_ERRORS = new Set(['no_key', 'unsupported', 'refused', 'out_of_credit']);

// Turns the speech into 100 ms chunks of 16-bit PCM for Gemini and DeepL (public/pcm-chunker.js).
// Served as a file of its own: the page's security policy runs scripts only from this app.
const PCM_WORKLET_URL = '/pcm-chunker.js';

/** The address of this app's relay for one Gemini or DeepL leg. */
function relayUrl(service: AiService, source: Language, target: Language) {
    const url = new URL('/api/realtime/relay', window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = new URLSearchParams({
        service, source: source.id, sourceLanguage: source.code, target: target.id, token: settingsService.getAdminToken() || '',
    }).toString();
    return url.toString();
}

/** 16-bit PCM in base64, as the relay sends it, as samples between -1 and 1. */
function pcmSamples(base64: string) {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const pcm = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    const samples = new Float32Array(pcm.length);
    for (let index = 0; index < pcm.length; index += 1) samples[index] = pcm[index] / 0x8000;
    return samples;
}

class RealtimeTranslationService {
    private sessions = new Map<string, ActiveSession>();
    private sourceStream: MediaStream | null = null;
    private stopping = false;
    private muted = false;
    private context: StartContext | null = null;
    private targets = new Map<string, Language>();
    private reconnectAttempts = new Map<string, number>();
    private reconnectTimers = new Map<string, number>();
    private stopReplacedWatch: (() => void) | null = null;
    // When set, the speaker's own audio and original-language captions also go out on the
    // source language's channel, for people outside the room or who are hard of hearing.
    private floorChannel: Language | null = null;
    // The one target whose input transcript feeds those captions; every target hears the same
    // speech, so using them all would print each sentence once per language.
    private captionLead: string | null = null;
    // The optional silence pause: after a stretch with no speech the OpenAI connections are
    // closed (they bill by the minute, speech or not) and reopened as soon as someone speaks.
    // Listeners stay connected throughout; the channel just carries silence.
    private silenceWatch = 0;
    private silenceContext: AudioContext | null = null;
    private silencePauseMs = 0;
    private silentSince = 0;
    private loudChecks = 0;
    // True while the OpenAI legs are closed, whether for silence or by the operator.
    private pausedForSilence = false;
    // The operator pressed Pause (songs, a break). Speech does not wake it; only resume() does.
    private pausedByOperator = false;
    private silenceBusy = false;
    // Pausing and resuming run one after another, so quick presses cannot interleave them.
    private pauseQueue: Promise<void> = Promise.resolve();
    // What a channel carries while its OpenAI leg is closed (the silence pause) or
    // reconnecting. Detaching the track instead stopped all RTP, and every phone's
    // no-audio watchdog then tore down its stream and reconnected, all at once.
    private fillerContext: AudioContext | null = null;
    private fillerTrack: MediaStreamTrack | null = null;
    // Shared by the Gemini and DeepL legs: one context turns the speech into 16 kHz PCM, the
    // other plays each channel's translation into its own track.
    private relayAudio: { capture: AudioContext; playback: AudioContext; workletReady: Promise<void> } | null = null;

    async start(
        sourceLanguage: Language,
        targets: Language[],
        deviceId: string | undefined,
        onStatus: (message: string) => void,
        onUpdate: (update: TranslationUpdate) => void,
        onListeners: (count: number) => void,
        options: { floorChannel?: boolean; onPaused?: (paused: boolean, byOperator: boolean) => void } = {},
    ) {
        if (!targets.length) throw new Error('Select at least one target language.');
        // Each channel uses its own service (Admin, AI translation); each needs its key.
        const admin = settingsService.getAdminSettings();
        for (const service of new Set(targets.map(serviceOf))) {
            if (serviceConfigured(admin, service)) continue;
            const names = targets.filter((target) => serviceOf(target) === service).map((target) => target.name).join(', ');
            throw new Error(tr('ai_service_key_missing', { service: SERVICE_LABELS[service], channels: names }));
        }
        this.stopping = false;
        this.muted = false;
        this.pausedForSilence = false;
        this.pausedByOperator = false;
        this.pauseQueue = Promise.resolve();
        clearAlerts('ai_failed');
        this.context = { sourceLanguage, onStatus, onUpdate, onListeners, onPaused: options.onPaused ?? (() => undefined) };
        this.targets = new Map(targets.map((target) => [target.id, target]));
        // If the operator hands one of these channels to another broadcaster, stop paying for
        // its OpenAI leg, and stop it from reconnecting and taking the channel back.
        this.stopReplacedWatch?.();
        this.stopReplacedWatch = voiceService.onProducerReplaced((channelId) => {
            if (channelId === this.floorChannel?.id) this.floorChannel = null;
            else this.dropTarget(channelId);
        });
        this.floorChannel = options.floorChannel ? sourceLanguage : null;
        this.captionLead = targets[0]?.id ?? null;
        this.sourceStream = await voiceService.getInputStream(deviceId, { noiseSuppression: false });
        // Stopped (or the page left) while the input was opening: release it and go no further.
        if (this.stopping) {
            this.sourceStream.getTracks().forEach((track) => track.stop());
            this.sourceStream = null;
            throw new Error(tr('voice_stopped'));
        }
        if (this.floorChannel) {
            const [floorTrack] = this.sourceStream.getAudioTracks();
            // Published as 'ai' because the channel carries live captions, which tells phones
            // to show the transcript rather than the audio-only notice.
            if (floorTrack) await voiceService.publishTrack(this.floorChannel.id, floorTrack, 'ai', onStatus, onListeners, 'original');
        } else if (settingsService.getAdminSettings()?.recordingEnabled) {
            // Not broadcast, but still kept: the server records the original speech so the
            // translation can be checked against it afterwards.
            const [sourceTrack] = this.sourceStream.getAudioTracks();
            if (sourceTrack) await voiceService.publishRecordOnly(sourceLanguage.id, sourceTrack).catch((error) => {
                onStatus(`The original speech will not be recorded: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
        // Made now, while the click that started translation still counts as a user gesture,
        // so the audio context runs; a suspended one would send no packets either.
        this.silentTrack();
        if (targets.some((target) => serviceOf(target) !== 'openai')) this.relayContexts();
        await Promise.all(targets.map((target) => this.startTarget(target)));
        this.startSilenceWatch(settingsService.getAdminSettings()?.aiSilencePauseMinutes ?? 0);
    }

    /** A live track of digital silence, shared by every channel waiting on OpenAI. Null if audio is unavailable. */
    private silentTrack(): MediaStreamTrack | null {
        if (this.fillerTrack?.readyState === 'live') return this.fillerTrack;
        try {
            this.fillerContext ??= new AudioContext();
            void this.fillerContext.resume().catch(() => undefined);
            this.fillerTrack = this.fillerContext.createMediaStreamDestination().stream.getAudioTracks()[0] ?? null;
        } catch (error) {
            console.warn('Could not create the silence track:', error);
            this.fillerTrack = null;
        }
        return this.fillerTrack;
    }

    /** Watches the input's loudness for the silence pause; does nothing when it is off. */
    private startSilenceWatch(minutes: number) {
        this.stopSilenceWatch();
        if (!(minutes > 0) || !this.sourceStream) return;
        this.silencePauseMs = minutes * 60_000;
        try {
            const context = new AudioContext();
            const analyser = context.createAnalyser();
            analyser.fftSize = 2048;
            context.createMediaStreamSource(this.sourceStream).connect(analyser);
            const samples = new Float32Array(analyser.fftSize);
            this.silenceContext = context;
            this.silentSince = performance.now();
            this.silenceWatch = window.setInterval(() => {
                if (this.stopping || this.silenceBusy) return;
                analyser.getFloatTimeDomainData(samples);
                let sum = 0;
                for (const sample of samples) sum += sample * sample;
                const loud = Math.sqrt(sum / samples.length) > SILENCE_RMS;
                // Paused by the operator: speech (or the music it was paused for) does not wake it.
                if (this.pausedByOperator) return;
                if (this.pausedForSilence) {
                    this.loudChecks = loud ? this.loudChecks + 1 : 0;
                    if (this.loudChecks >= RESUME_AFTER_CHECKS) void this.resumeFromSilence();
                    return;
                }
                if (loud) this.silentSince = performance.now();
                else if (performance.now() - this.silentSince >= this.silencePauseMs) void this.pauseForSilence();
            }, SILENCE_CHECK_MS);
        } catch (error) {
            console.warn('The silence pause could not start:', error);
        }
    }

    private stopSilenceWatch() {
        window.clearInterval(this.silenceWatch);
        this.silenceWatch = 0;
        void this.silenceContext?.close().catch(() => undefined);
        this.silenceContext = null;
    }

    private queuePause(step: () => Promise<void>) {
        this.pauseQueue = this.pauseQueue.then(step, step);
        return this.pauseQueue;
    }

    /**
     * The operator's Pause, for songs, announcements or a break: OpenAI is closed, so nothing is
     * billed, and the recordings skip the time. Listeners stay connected and hear silence.
     */
    pause() {
        return this.queuePause(async () => {
            const context = this.context;
            if (this.pausedByOperator || this.stopping || !context) return;
            this.pausedByOperator = true;
            if (this.pausedForSilence) {
                // Already closed for silence; now it waits for Resume instead of for speech.
                context.onPaused(true, true);
                context.onStatus(tr('ai_paused_operator'));
                return;
            }
            await this.closeLegs(tr('ai_paused_operator'), true);
        });
    }

    /** Reopens OpenAI after pause(), or early from the silence pause, before anyone speaks. */
    resume() {
        return this.queuePause(async () => {
            if (!this.pausedForSilence) return;
            this.pausedByOperator = false;
            await this.openLegs(tr('ai_resuming_operator'));
        });
    }

    isPaused() { return this.pausedForSilence; }

    private pauseForSilence() {
        return this.queuePause(() => this.closeLegs(tr('ai_paused_silence', { minutes: Math.round(this.silencePauseMs / 60_000) }), false));
    }

    /** Someone is speaking again: reopen the OpenAI legs on the channels already published. */
    private resumeFromSilence() {
        return this.queuePause(async () => {
            if (this.pausedByOperator) return;
            await this.openLegs(tr('ai_resuming'));
        });
    }

    /** Closes every OpenAI leg but keeps the channels published, carrying silence. */
    private async closeLegs(message: string, byOperator: boolean) {
        const context = this.context;
        if (this.pausedForSilence || this.stopping || !context) return;
        this.silenceBusy = true;
        this.pausedForSilence = true;
        this.loudChecks = 0;
        try {
            for (const timer of this.reconnectTimers.values()) window.clearTimeout(timer);
            this.reconnectTimers.clear();
            this.reconnectAttempts.clear();
            const ids = [...this.targets.keys()];
            // Told first, so the recordings stop before the channels switch to silence.
            voiceService.setAiPaused(ids, true, true);
            context.onPaused(true, byOperator);
            for (const id of ids) {
                await voiceService.replaceTrack(id, this.silentTrack()).catch(() => false);
                const session = this.sessions.get(id);
                this.sessions.delete(id);
                if (session) this.closeSession(session);
            }
            context.onStatus(message);
        } finally {
            this.silenceBusy = false;
        }
    }

    /** Reopens the OpenAI legs on the channels already published. */
    private async openLegs(message: string) {
        const context = this.context;
        if (!this.pausedForSilence || this.stopping || !context) return;
        this.silenceBusy = true;
        this.pausedForSilence = false;
        this.silentSince = performance.now();
        try {
            const targets = [...this.targets.values()];
            voiceService.setAiPaused(targets.map((target) => target.id), false, true);
            context.onPaused(false, false);
            context.onStatus(message);
            await Promise.all(targets.map((target) => this.startTarget(target).catch(() => this.scheduleReconnect(target.id))));
            if (this.context === context && !this.stopping) context.onStatus(tr('openai_live'));
        } finally {
            this.silenceBusy = false;
        }
    }

    private async startTarget(target: Language) {
        const service = serviceOf(target);
        return service === 'openai' ? this.startOpenAiTarget(target) : this.startRelayTarget(target, service);
    }

    /** The audio contexts the Gemini and DeepL legs share, made once per broadcast. */
    private relayContexts() {
        if (this.relayAudio) return this.relayAudio;
        const capture = new AudioContext({ sampleRate: 16000 });
        const playback = new AudioContext();
        const workletReady = capture.audioWorklet.addModule(PCM_WORKLET_URL);
        this.relayAudio = { capture, playback, workletReady };
        return this.relayAudio;
    }

    /**
     * Turns a leg's transcript into caption lines on phones and the operator's screen. Each
     * update adds `concluded` text for good and replaces the provisional `tentative` end
     * (DeepL revises its last words as it goes; OpenAI and Gemini only add).
     */
    private captionFeed(session: ActiveSession, target: Language, context: StartContext, isCurrent: () => boolean) {
        const shownTranslation = () => session.translatedText + session.tentativeOut;
        const shownOriginal = () => session.originalText + session.tentativeIn;
        let lastPartialAt = 0;
        let partialTimer = 0;
        const sendCaptions = (final: boolean) => {
            window.clearTimeout(partialTimer);
            partialTimer = 0;
            if (!final) {
                const wait = lastPartialAt + PARTIAL_CAPTION_INTERVAL_MS - performance.now();
                // Too soon: send the newest text once the interval is up instead.
                if (wait > 0) {
                    partialTimer = window.setTimeout(() => { if (isCurrent()) sendCaptions(false); }, wait);
                    return;
                }
                lastPartialAt = performance.now();
            }
            const segmentId = `${session.segmentKey}-${session.segment}`;
            voiceService.sendTranslationText(target.id, {
                segmentId, text: shownTranslation(), originalText: shownOriginal(), final,
            });
            if (this.floorChannel && this.captionLead === target.id && shownOriginal()) {
                voiceService.sendTranslationText(this.floorChannel.id, {
                    segmentId: `${segmentId}-original`, text: shownOriginal(), originalText: '', final,
                });
            }
        };

        let idleTimer = 0;
        let segmentOpenedAt = 0;
        // Sends the current sentence as final (so phones close the line and the transcript file
        // gets it), then starts a new one.
        const finishSegment = () => {
            window.clearTimeout(idleTimer);
            idleTimer = 0;
            // A pending partial belongs to the sentence ending now; it must not fire into the next.
            window.clearTimeout(partialTimer);
            partialTimer = 0;
            segmentOpenedAt = 0;
            if (shownTranslation() || shownOriginal()) sendCaptions(true);
            session.translatedText = ''; session.originalText = '';
            session.tentativeOut = ''; session.tentativeIn = '';
            session.startedAt = performance.now(); session.firstOutputAt = undefined;
            session.segment += 1;
        };
        session.flush = finishSegment;

        return (kind: 'input' | 'output', concluded: string, tentative: string) => {
            if (kind === 'output') {
                session.translatedText += concluded;
                session.tentativeOut = tentative;
                // Translation is flowing again, so a later drop starts its backoff afresh.
                if (concluded || tentative) this.reconnectAttempts.delete(target.id);
            } else {
                session.originalText += concluded;
                session.tentativeIn = tentative;
            }
            context.onUpdate({
                segmentId: `${session.segmentKey}-${session.segment}`,
                targetId: target.id,
                targetName: target.name,
                translatedText: shownTranslation(),
                originalText: shownOriginal(),
                latencyMs: session.firstOutputAt ? Math.round(session.firstOutputAt - session.startedAt) : undefined,
            });
            sendCaptions(false);
            window.clearTimeout(idleTimer);
            segmentOpenedAt ||= performance.now();
            // Quiet for a moment: finish the line, unless the original is there but its
            // translation has not started yet (finishing then split them onto two lines), or
            // DeepL is still revising the end of the sentence.
            const onIdle = () => {
                if (!isCurrent()) return;
                const awaitingTranslation = session.originalText.trim() && !shownTranslation().trim();
                const unsettled = Boolean(session.tentativeOut.trim());
                if ((awaitingTranslation || unsettled) && performance.now() - segmentOpenedAt < TRANSLATION_WAIT_MS) {
                    idleTimer = window.setTimeout(onIdle, SEGMENT_IDLE_MS);
                    return;
                }
                finishSegment();
            };
            if (!session.tentativeOut && session.translatedText.length > SEGMENT_MAX_CHARS && SENTENCE_END.test(session.translatedText)) finishSegment();
            else idleTimer = window.setTimeout(onIdle, SEGMENT_IDLE_MS);
        };
    }

    /**
     * A Gemini or DeepL leg. The speech goes to this app's server as 16 kHz PCM over a
     * WebSocket; the translation comes back as PCM, played into a track of its own that is
     * published on the channel like the OpenAI one.
     */
    private async startRelayTarget(target: Language, service: Exclude<AiService, 'openai'>) {
        const context = this.context;
        if (!context) throw new Error('Translation is not running.');
        const label = SERVICE_LABELS[service];
        context.onStatus(`Connecting ${label} ${target.name}…`);
        const [inputTrack] = this.sourceStream?.getAudioTracks() ?? [];
        if (!inputTrack) throw new Error('The selected input produced no audio track.');
        const audio = this.relayContexts();
        void audio.capture.resume().catch(() => undefined);
        void audio.playback.resume().catch(() => undefined);
        await audio.workletReady;
        const sourceTrack = inputTrack.clone();
        sourceTrack.enabled = !this.muted;
        const session: ActiveSession = {
            target, sourceTrack, translatedText: '', originalText: '', tentativeOut: '', tentativeIn: '', startedAt: performance.now(),
            segmentKey: `${target.id}-${Date.now().toString(36)}`, segment: 1, flush: () => undefined,
            abort: new AbortController(), cleanup: [],
        };
        this.sessions.set(target.id, session);
        const isCurrent = () => !this.stopping && this.sessions.get(target.id) === session;
        const feed = this.captionFeed(session, target, context, isCurrent);

        // The speech, out: the worklet hands over 100 ms of PCM at a time. It runs into a muted
        // gain so the context keeps processing it.
        const input = audio.capture.createMediaStreamSource(new MediaStream([sourceTrack]));
        const chunker = new AudioWorkletNode(audio.capture, 'pcm-chunker');
        const sink = audio.capture.createGain();
        sink.gain.value = 0;
        input.connect(chunker).connect(sink).connect(audio.capture.destination);
        // The translation, in: each piece is scheduled straight after the one before.
        const output = audio.playback.createMediaStreamDestination();
        const [outputTrack] = output.stream.getAudioTracks();
        session.outputTrack = outputTrack;
        const playing = new Set<AudioBufferSourceNode>();
        let playhead = 0;
        const play = (base64: string, rate: number) => {
            const samples = pcmSamples(base64);
            if (!samples.length) return;
            const buffer = audio.playback.createBuffer(1, samples.length, rate);
            buffer.copyToChannel(samples, 0);
            const node = audio.playback.createBufferSource();
            node.buffer = buffer;
            node.connect(output);
            // A short lead absorbs network jitter; after a pause, start again just ahead of now.
            playhead = Math.max(playhead, audio.playback.currentTime + 0.08);
            node.start(playhead);
            playhead += buffer.duration;
            playing.add(node);
            node.onended = () => playing.delete(node);
            session.firstOutputAt ||= performance.now();
        };
        session.cleanup.push(() => {
            chunker.port.onmessage = null;
            input.disconnect(); chunker.disconnect(); sink.disconnect();
            playing.forEach((node) => { try { node.stop(); } catch { /* already ended */ } });
            output.disconnect();
        });

        const socket = new WebSocket(relayUrl(service, context.sourceLanguage, target));
        socket.binaryType = 'arraybuffer';
        session.socket = socket;
        chunker.port.onmessage = ({ data }) => { if (socket.readyState === WebSocket.OPEN && isCurrent()) socket.send(data as ArrayBuffer); };
        const publish = () => voiceService.replaceTrack(target.id, outputTrack).then((replaced) => {
            if (replaced) { context.onStatus(`${label} ${target.name} reconnected`); return; }
            return voiceService.publishTrack(target.id, outputTrack, 'ai', context.onStatus, context.onListeners, 'translation');
        }).catch((error) => {
            context.onStatus(`Could not publish ${target.name}: ${error instanceof Error ? error.message : String(error)}`);
        });

        try {
            await new Promise<void>((resolve, reject) => {
                let settled = false;
                const fail = (error: Error) => { if (!settled) { settled = true; window.clearTimeout(deadline); reject(error); } };
                const deadline = window.setTimeout(() => fail(new Error(`${label} ${target.name} did not answer in time.`)), RELAY_TIMEOUT_MS);
                session.abort.signal.addEventListener('abort', () => fail(new Error(tr('voice_stopped'))));
                socket.onmessage = ({ data }) => {
                    let message: { type?: string; data?: string; rate?: number; kind?: string; concluded?: string; tentative?: string; message?: string; code?: string };
                    try { message = JSON.parse(String(data)); } catch { return; }
                    if (message.type === 'ready') {
                        if (!settled) { settled = true; window.clearTimeout(deadline); resolve(); }
                        void publish();
                    }
                    if (message.type === 'audio' && typeof message.data === 'string') play(message.data, Number(message.rate) || 24000);
                    if (message.type === 'transcript') feed(message.kind === 'input' ? 'input' : 'output', String(message.concluded || ''), String(message.tentative || ''));
                    if (message.type === 'notice') context.onStatus(`${label} ${target.name}: ${message.message}`);
                    if (message.type === 'error') {
                        if (PERMANENT_RELAY_ERRORS.has(String(message.code))) session.fatal = true;
                        const error = Object.assign(new Error(String(message.message || `${label} failed.`)), { permanent: session.fatal });
                        if (!settled) fail(error);
                        else context.onStatus(`${label} ${target.name}: ${error.message}`);
                    }
                };
                socket.onclose = () => {
                    if (!settled) return fail(new Error(`${label} ${target.name} closed the connection.`));
                    if (!isCurrent()) return;
                    if (session.fatal) return this.giveUp(target);
                    this.scheduleReconnect(target.id);
                };
            });
        } catch (error) {
            // Leave nothing half-open behind if the connection fails.
            this.closeSession(session);
            if (this.sessions.get(target.id) === session) this.sessions.delete(target.id);
            throw error;
        }
    }

    private async startOpenAiTarget(target: Language) {
        const context = this.context;
        if (!context) throw new Error('Translation is not running.');
        context.onStatus(`Connecting OpenAI ${target.name}…`);
        const [inputTrack] = this.sourceStream?.getAudioTracks() ?? [];
        if (!inputTrack) throw new Error('The selected input produced no audio track.');
        const peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        const sourceTrack = inputTrack.clone();
        // A cloned track carries its own enabled flag, so a mute applied before this target
        // started has to be re-applied here or this leg would keep transmitting.
        sourceTrack.enabled = !this.muted;
        peer.addTrack(sourceTrack, new MediaStream([sourceTrack]));
        const session: ActiveSession = {
            peer, target, sourceTrack, translatedText: '', originalText: '', tentativeOut: '', tentativeIn: '', startedAt: performance.now(),
            segmentKey: `${target.id}-${Date.now().toString(36)}`, segment: 1, flush: () => undefined,
            abort: new AbortController(), cleanup: [],
        };
        this.sessions.set(target.id, session);
        const isCurrent = () => !this.stopping && this.sessions.get(target.id) === session;

        peer.ontrack = ({ track, streams }) => {
            if (!isCurrent()) return;
            session.outputTrack = track;
            // Chromium only decodes a received WebRTC audio track while something is playing
            // it. Sent on to the media server unplayed, the translation produced no packets at
            // all: phones showed the captions but heard nothing, and the translation recording
            // stayed empty. Playing it here, muted, keeps it flowing without any sound in the
            // room (and so without feeding back into the microphone).
            session.player?.pause();
            const player = new Audio();
            player.muted = true;
            player.srcObject = streams[0] ?? new MediaStream([track]);
            void player.play().catch((error) => console.warn('Could not start the translation player:', error));
            session.player = player;
            session.firstOutputAt ||= performance.now();
            // After a reconnect the channel is still published, so swap the audio in place and
            // keep every listener attached instead of making them all renegotiate.
            void voiceService.replaceTrack(target.id, track).then((replaced) => {
                if (replaced) { context.onStatus(`OpenAI ${target.name} reconnected`); return; }
                return voiceService.publishTrack(target.id, track, 'ai', context.onStatus, context.onListeners, 'translation');
            }).catch((error) => {
                context.onStatus(`Could not publish ${target.name}: ${error instanceof Error ? error.message : String(error)}`);
            });
        };
        peer.onconnectionstatechange = () => {
            if (!isCurrent()) return;
            if (peer.connectionState === 'failed') this.scheduleReconnect(target.id);
            if (peer.connectionState === 'disconnected') {
                context.onStatus(`OpenAI ${target.name} connection unstable…`);
                this.scheduleReconnect(target.id, DISCONNECT_GRACE_MS);
            }
        };

        const feed = this.captionFeed(session, target, context, isCurrent);

        // The internet link to OpenAI: sound lost coming back with the translation (what this
        // computer had to make up) and going out with the speech (as OpenAI reports it).
        let linkBefore: AudioCounters | null = null;
        const linkTimer = window.setInterval(() => {
            if (!isCurrent()) return;
            void peer.getStats().then((stats) => {
                const counters = audioCounters(stats);
                let sent: number | null = null;
                stats.forEach((entry) => {
                    if (entry.type === 'remote-inbound-rtp' && typeof entry.fractionLost === 'number') sent = entry.fractionLost;
                });
                const received = linkBefore ? lostShare(linkBefore, counters) : null;
                linkBefore = counters;
                if (received !== null || sent !== null) voiceService.reportAiLink(target.id, { received, sent });
            }).catch(() => undefined);
        }, LINK_REPORT_MS);
        session.cleanup.push(() => window.clearInterval(linkTimer));

        const events = peer.createDataChannel('oai-events');
        const send = (event: object) => { if (events.readyState === 'open') events.send(JSON.stringify(event)); };
        events.onmessage = ({ data }) => {
            try {
                const event = JSON.parse(String(data)) as { type?: string; delta?: string; reason?: string; error?: { message?: string } };
                if (event.type === 'session.output_transcript.delta') feed('output', event.delta || '', '');
                if (event.type === 'session.input_transcript.delta') feed('input', event.delta || '', '');
                // GPT-Live ends a session itself at its time limit, or when a safety filter
                // stops it. Anything but our own close is reconnected, like a dropped connection.
                if (event.type === 'session.closed') {
                    if (event.reason !== 'close_requested' && isCurrent()) {
                        context.onStatus(`OpenAI ${target.name} session ended (${event.reason || 'unknown'}). Reconnecting…`);
                        this.scheduleReconnect(target.id);
                    }
                    return;
                }
                if (event.type === 'error') context.onStatus(`OpenAI ${target.name}: ${event.error?.message || 'unknown error'}`);
            } catch (error) { console.error('Invalid OpenAI realtime event:', error); }
        };

        try {
            const offer = await peer.createOffer();
            await peer.setLocalDescription(offer);
            const deadline = window.setTimeout(() => session.abort.abort(new Error(`OpenAI ${target.name} did not answer in time.`)), SDP_TIMEOUT_MS);
            try {
                // The app's server starts the GPT-Live session with this offer and the API key.
                const { sdp } = await settingsService.createLiveSession(context.sourceLanguage, target, offer.sdp || '', session.abort.signal);
                // Ends the session on OpenAI's side too when this connection is closed.
                session.cleanup.push(() => send({ type: 'session.close' }));
                if (!isCurrent()) throw new Error(tr('voice_stopped'));
                await peer.setRemoteDescription({ type: 'answer', sdp });
            } finally {
                window.clearTimeout(deadline);
            }
        } catch (error) {
            // Leave nothing half-negotiated behind if the exchange fails.
            this.closeSession(session);
            if (this.sessions.get(target.id) === session) this.sessions.delete(target.id);
            throw error;
        }
    }

    private closeSession(session: ActiveSession) {
        // Whatever was being said is kept as a finished line rather than lost.
        session.flush();
        session.flush = () => undefined;
        session.cleanup.splice(0).forEach((cleanup) => cleanup());
        session.abort.abort();
        if (session.player) {
            session.player.pause();
            session.player.srcObject = null;
            session.player = undefined;
        }
        if (session.peer) {
            session.peer.ontrack = null;
            session.peer.onconnectionstatechange = null;
            session.peer.close();
        }
        if (session.socket) {
            session.socket.onmessage = null;
            session.socket.onclose = null;
            session.socket.close();
        }
        session.sourceTrack.stop();
    }

    private scheduleReconnect(targetId: string, minimumDelayMs = 0) {
        if (this.stopping || this.pausedForSilence || this.reconnectTimers.has(targetId) || !this.targets.has(targetId)) return;
        const attempts = this.reconnectAttempts.get(targetId) ?? 0;
        const backoff = attempts ? RECONNECT_DELAYS_MS[Math.min(attempts - 1, RECONNECT_DELAYS_MS.length - 1)] : 0;
        const timer = window.setTimeout(() => {
            this.reconnectTimers.delete(targetId);
            void this.reconnectTarget(targetId);
        }, Math.max(minimumDelayMs, backoff));
        this.reconnectTimers.set(targetId, timer);
    }

    private async reconnectTarget(targetId: string) {
        const target = this.targets.get(targetId);
        const context = this.context;
        if (this.stopping || this.pausedForSilence || !target || !context) return;
        const current = this.sessions.get(targetId);
        // A "disconnected" leg that recovered during the grace period needs nothing.
        if (current?.peer?.connectionState === 'connected') return;
        const label = SERVICE_LABELS[serviceOf(target)];
        const attempt = (this.reconnectAttempts.get(targetId) ?? 0) + 1;
        this.reconnectAttempts.set(targetId, attempt);
        if (attempt > RECONNECT_DELAYS_MS.length) {
            context.onStatus(`${label} ${target.name} could not reconnect. Switch to Human mode, or stop and start again.`);
            return this.giveUp(target);
        }
        context.onStatus(`${label} ${target.name} connection lost. Reconnecting (attempt ${attempt} of ${RECONNECT_DELAYS_MS.length})…`);
        // Swap in silence before closing the dying connection: listeners stay connected and
        // keep receiving packets, rather than the channel ending when that track does.
        await voiceService.replaceTrack(targetId, this.silentTrack()).catch(() => false);
        if (current) this.closeSession(current);
        this.sessions.delete(targetId);
        try {
            await this.startTarget(target);
        } catch (error) {
            context.onStatus(`${label} ${target.name} reconnect failed: ${error instanceof Error ? error.message : String(error)}`);
            // No key, a language the service does not offer, no credit: trying again cannot help.
            if (this.sessions.get(targetId)?.fatal || (error as { permanent?: boolean })?.permanent) return this.giveUp(target);
            this.scheduleReconnect(targetId);
        }
    }

    /**
     * Checks that a GPT-Live session starts with the saved settings (key, voice,
     * instructions), for the Test button in Admin. OpenAI bills 15 seconds for it.
     */
    async testLiveConnection(sourceCode: string, targetCode: string) {
        const peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        try {
            peer.addTransceiver('audio', { direction: 'sendrecv' });
            peer.createDataChannel('oai-events');
            await peer.setLocalDescription(await peer.createOffer());
            const { sdp } = await settingsService.createLiveSession({ code: sourceCode }, { code: targetCode }, peer.localDescription?.sdp || '');
            await peer.setRemoteDescription({ type: 'answer', sdp });
        } finally {
            peer.close();
        }
    }

    /** A channel whose AI leg cannot come back: it stays silent, and the operator is told. */
    private giveUp(target: Language) {
        // A status line is easy to miss mid-service.
        raiseAlert('ai_failed', tr('ai_failed_alert', { channel: target.name }), { channelId: target.id });
        // No leg is open any more, so the dashboard stops counting its cost.
        voiceService.setAiPaused([target.id], true);
    }

    /** Ends one target's OpenAI leg, e.g. after the operator handed its channel to someone else. */
    private dropTarget(targetId: string) {
        const timer = this.reconnectTimers.get(targetId);
        if (timer !== undefined) window.clearTimeout(timer);
        this.reconnectTimers.delete(targetId);
        this.reconnectAttempts.delete(targetId);
        this.targets.delete(targetId);
        if (this.captionLead === targetId) this.captionLead = [...this.targets.keys()][0] ?? null;
        const session = this.sessions.get(targetId);
        this.sessions.delete(targetId);
        if (session) this.closeSession(session);
    }

    /**
     * Mutes every leg of the AI path.
     *
     * Each target gets its own clone of the microphone track, and a clone's `enabled` flag is
     * independent of the original. Toggling only the source stream therefore left the audio
     * flowing to OpenAI and the translation playing to every listener while the UI reported
     * the source as muted.
     */
    setMuted(muted: boolean) {
        this.muted = muted;
        for (const track of this.sourceStream?.getAudioTracks() || []) track.enabled = !muted;
        for (const session of this.sessions.values()) session.sourceTrack.enabled = !muted;
        // Also pause the republished translation so anything already in flight stops.
        voiceService.setMuted(muted);
    }

    isMuted() { return this.muted; }

    stop() {
        this.stopping = true;
        this.stopSilenceWatch();
        this.pausedForSilence = false;
        this.pausedByOperator = false;
        this.stopReplacedWatch?.();
        this.stopReplacedWatch = null;
        for (const timer of this.reconnectTimers.values()) window.clearTimeout(timer);
        this.reconnectTimers.clear();
        this.reconnectAttempts.clear();
        // Finish the sentence being spoken first, while the original channel is still known, so
        // the last line reaches phones and the transcript files.
        for (const session of this.sessions.values()) session.flush();
        // A target that is between reconnect attempts has no session but is still published.
        const channelIds = new Set([...this.sessions.keys(), ...this.targets.keys()]);
        if (this.floorChannel) channelIds.add(this.floorChannel.id);
        this.floorChannel = null;
        this.captionLead = null;
        for (const targetId of channelIds) voiceService.stopChannel(targetId);
        voiceService.stopRecordOnly();
        for (const session of this.sessions.values()) this.closeSession(session);
        this.sessions.clear();
        this.targets.clear();
        this.context = null;
        this.sourceStream?.getTracks().forEach((track) => track.stop());
        this.sourceStream = null;
        this.fillerTrack?.stop();
        this.fillerTrack = null;
        void this.fillerContext?.close().catch(() => undefined);
        this.fillerContext = null;
        void this.relayAudio?.capture.close().catch(() => undefined);
        void this.relayAudio?.playback.close().catch(() => undefined);
        this.relayAudio = null;
        this.muted = false;
    }
}

export const realtimeTranslationService = new RealtimeTranslationService();
