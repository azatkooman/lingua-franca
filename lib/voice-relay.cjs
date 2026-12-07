// The connections to Google Gemini Live Translate and DeepL Voice, held by this app's server so
// their API keys never leave the computer. The operator's screen streams the speech here as
// 16 kHz 16-bit PCM and gets the translated speech and captions back in one simple form,
// whichever service is behind it.
//
// Both services drop connections on purpose: Gemini about every ten minutes, DeepL whenever it
// likes. Each relay reconnects on its own and carries the session on, so the screen only
// hears about a drop it cannot recover from.

const { EventEmitter } = require('events');
const WebSocket = require('ws');

const GEMINI_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const DEEPL_API = 'https://api.deepl.com';
// How long to wait for a service to accept a connection before giving up on it.
const CONNECT_TIMEOUT_MS = 15_000;
// Drops in a row before the relay stops trying and lets the screen start again from scratch.
const MAX_RECONNECTS = 4;
const RECONNECT_DELAYS_MS = [0, 1000, 3000, 6000];

const OUT_OF_CREDIT = /quota|exhausted|billing|credit|payment|prepay|456/i;

const text = (data) => (Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
const parse = (data) => { try { return JSON.parse(text(data)); } catch { return null; } };
const rateOf = (mime, fallback) => Number(/rate=(\d+)/.exec(String(mime || ''))?.[1]) || fallback;
const joined = (segments) => (Array.isArray(segments) ? segments.map((segment) => segment?.text || '').join('') : '');

/** What the relay emits: 'ready', 'audio' (pcm, rate), 'transcript' ({ kind, concluded, tentative }), 'error' ({ message, code }), 'end'. */
class Relay extends EventEmitter {
    constructor() {
        super();
        this.socket = null;
        this.closed = false;
        this.ready = false;
        this.reconnects = 0;
        this.timer = null;
    }

    fail(message, code = 'failed') {
        if (this.closed) return;
        this.emit('error', { message, code });
        this.close();
    }

    finish() {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.timer);
        try { this.socket?.terminate(); } catch { /* already gone */ }
        this.emit('end');
    }

    /** Opens a socket, failing it if the service does not answer in time. */
    open(url, options) {
        const socket = new WebSocket(url, options);
        const deadline = setTimeout(() => socket.terminate(), CONNECT_TIMEOUT_MS);
        socket.once('open', () => clearTimeout(deadline));
        socket.once('close', () => clearTimeout(deadline));
        socket.on('error', () => undefined);
        return socket;
    }

    /** Tries again after a drop, with growing pauses; gives up after a few in a row. */
    retry(reason) {
        if (this.closed) return;
        if (this.reconnects >= MAX_RECONNECTS) return this.fail(reason || 'The connection kept dropping.', 'dropped');
        const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnects, RECONNECT_DELAYS_MS.length - 1)];
        this.reconnects += 1;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { if (!this.closed) void this.reconnect(); }, delay);
    }
}

/**
 * Gemini Live Translate. `setupFor(resumeHandle, extended)` builds each connection's setup
 * message (lib/ai-services.cjs geminiSetup).
 */
class GeminiRelay extends Relay {
    constructor({ apiKey, setupFor, url = GEMINI_URL }) {
        super();
        this.apiKey = apiKey;
        this.setupFor = setupFor;
        this.url = url;
        this.handle = '';
        // Session resumption and the sliding context window keep a long service going. Gemini
        // does not say whether its translate model takes them, so a setup refused with them is
        // tried once more without, and the relay then simply reconnects every ten minutes.
        this.extended = true;
    }

    start() { this.connect(); return this; }

    reconnect() { this.connect(); }

    connect() {
        if (this.closed) return;
        const socket = this.open(`${this.url}?key=${encodeURIComponent(this.apiKey)}`);
        this.socket = socket;
        let setupDone = false;
        socket.on('open', () => socket.send(JSON.stringify(this.setupFor(this.extended ? this.handle : '', this.extended))));
        socket.on('message', (data) => {
            if (this.socket !== socket) return;
            const message = parse(data);
            if (!message) return;
            if (message.setupComplete) {
                setupDone = true;
                this.reconnects = 0;
                if (!this.ready) { this.ready = true; this.emit('ready'); }
            }
            const content = message.serverContent;
            if (content) {
                for (const part of content.modelTurn?.parts || []) {
                    const audio = part?.inlineData;
                    if (audio?.data) this.emit('audio', Buffer.from(audio.data, 'base64'), rateOf(audio.mimeType, 24000));
                }
                if (content.inputTranscription?.text) this.emit('transcript', { kind: 'input', concluded: content.inputTranscription.text, tentative: '' });
                if (content.outputTranscription?.text) this.emit('transcript', { kind: 'output', concluded: content.outputTranscription.text, tentative: '' });
            }
            const update = message.sessionResumptionUpdate;
            if (update?.resumable && update.newHandle) this.handle = update.newHandle;
            // The connection is about to end: move to a new one now rather than at the cut.
            if (message.goAway) { this.socket = null; socket.close(); this.retry(); }
        });
        socket.on('close', (code, reasonBuffer) => {
            if (this.socket !== socket || this.closed) return;
            this.socket = null;
            const reason = text(reasonBuffer);
            if (OUT_OF_CREDIT.test(reason)) return this.fail(`Google Gemini: ${reason || 'quota used up'}. Check billing at aistudio.google.com.`, 'out_of_credit');
            if (!setupDone) {
                if (this.extended) { this.extended = false; this.handle = ''; return this.connect(); }
                if (!this.ready) return this.fail(`Google Gemini refused the connection${reason ? `: ${reason}` : ` (code ${code})`}.`, code === 1008 ? 'refused' : 'failed');
            }
            this.retry(reason);
        });
    }

    sendAudio(pcm) {
        const socket = this.socket;
        if (!this.ready || socket?.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify({ realtimeInput: { audio: { data: pcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } }));
    }

    close() { this.finish(); }
}

/** DeepL's error text from a REST reply, which comes in two shapes. */
const deeplError = (status, body) => {
    const detail = body?.message || body?.error?.message || `HTTP ${status}`;
    if (status === 456) return { message: `DeepL: the quota or cost limit is reached (${detail}). Check your DeepL account.`, code: 'out_of_credit' };
    if (status === 401 || status === 403) return { message: `DeepL refused the API key (${detail}). Voice needs a paid DeepL API plan.`, code: 'refused' };
    return { message: `DeepL: ${detail}`, code: 'failed' };
};

/**
 * DeepL Voice. The session is requested with the key over HTTPS; the stream itself opens with
 * a one-time token, and a dropped stream is reopened with the latest token, which keeps the
 * session and its context.
 */
class DeepLRelay extends Relay {
    constructor({ apiKey, sessionBody, api = DEEPL_API, fetchImpl = fetch }) {
        super();
        this.apiKey = apiKey;
        this.sessionBody = sessionBody;
        this.api = api;
        this.fetch = fetchImpl;
        this.token = '';
        this.rate = 24000;
    }

    async request(method, path, body) {
        const response = await this.fetch(`${this.api}${path}`, {
            method,
            headers: { Authorization: `DeepL-Auth-Key ${this.apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
        });
        const reply = await response.json().catch(() => ({}));
        if (!response.ok || !reply?.streaming_url || !reply?.token) {
            const error = new Error(deeplError(response.status, reply).message);
            error.code = deeplError(response.status, reply).code;
            error.status = response.status;
            throw error;
        }
        return reply;
    }

    async start() {
        try { this.connect(await this.request('POST', '/v3/voice/realtime', this.sessionBody)); }
        catch (error) { this.fail(error.message, error.code); }
        return this;
    }

    async reconnect() {
        try {
            // Only the latest token reopens the session; if it is refused, start a new one.
            const reply = await this.request('GET', `/v3/voice/realtime?token=${encodeURIComponent(this.token)}`)
                .catch((error) => {
                    if (error.status >= 400 && error.status < 500 && error.code === 'failed') return this.request('POST', '/v3/voice/realtime', this.sessionBody);
                    throw error;
                });
            this.connect(reply);
        } catch (error) {
            if (error.code === 'out_of_credit' || error.code === 'refused') return this.fail(error.message, error.code);
            this.retry(error.message);
        }
    }

    connect({ streaming_url: streamingUrl, token }) {
        if (this.closed) return;
        this.token = token;
        const socket = this.open(`${streamingUrl}?token=${encodeURIComponent(token)}`);
        this.socket = socket;
        socket.on('open', () => {
            this.reconnects = 0;
            if (!this.ready) { this.ready = true; this.emit('ready'); }
        });
        socket.on('message', (data) => {
            if (this.socket !== socket) return;
            const message = parse(data);
            if (!message) return;
            const target = message.target_transcript_update;
            if (target) this.emit('transcript', { kind: 'output', concluded: joined(target.concluded), tentative: joined(target.tentative) });
            const source = message.source_transcript_update;
            if (source) this.emit('transcript', { kind: 'input', concluded: joined(source.concluded), tentative: joined(source.tentative) });
            const media = message.target_media_chunk;
            if (media && Array.isArray(media.data)) {
                if (media.content_type) this.rate = rateOf(media.content_type, this.rate);
                const pcm = Buffer.concat(media.data.map((packet) => Buffer.from(String(packet), 'base64')));
                if (pcm.length) this.emit('audio', pcm, this.rate);
            }
            // DeepL ends the session after an error; it cannot be reopened.
            if (message.error) {
                const { error_code: status, error_message: detail } = message.error;
                return this.fail(deeplError(Number(status) || 0, { message: detail }).message, Number(status) === 456 ? 'out_of_credit' : 'failed');
            }
            if (message.end_of_stream) this.finish();
        });
        socket.on('close', (_code, reasonBuffer) => {
            if (this.socket !== socket || this.closed) return;
            this.socket = null;
            this.retry(text(reasonBuffer));
        });
    }

    sendAudio(pcm) {
        const socket = this.socket;
        if (socket?.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify({ source_media_chunk: { data: pcm.toString('base64') } }));
    }

    close() {
        const socket = this.socket;
        // Lets DeepL finish the last sentence before the socket goes.
        if (socket?.readyState === WebSocket.OPEN) {
            try { socket.send(JSON.stringify({ end_of_source_media: {} })); } catch { /* closing anyway */ }
            this.socket = null;
            setTimeout(() => socket.terminate(), 2000).unref?.();
        }
        this.finish();
    }
}

/**
 * The id of a DeepL glossary holding a channel's word list, made fresh when the list changes.
 * Glossaries this app made earlier for the same channel are deleted, so they never pile up in
 * the DeepL account. Returns '' when there are no terms.
 */
async function deeplGlossary({ apiKey, api = DEEPL_API, fetchImpl = fetch, cache, channelId, sourceLang, targetLang, entries }) {
    if (!entries) return '';
    const key = `${channelId}|${sourceLang}|${targetLang}|${entries}`;
    if (cache.has(key)) return cache.get(key);
    const name = `Lingua Franca · ${channelId}`;
    const call = (method, path, body) => fetchImpl(`${api}${path}`, {
        method,
        headers: { Authorization: `DeepL-Auth-Key ${apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    });
    const listed = await call('GET', '/v3/glossaries').then((response) => (response.ok ? response.json() : {})).catch(() => ({}));
    for (const old of Array.isArray(listed?.glossaries) ? listed.glossaries : []) {
        if (old?.name === name && old.glossary_id) await call('DELETE', `/v3/glossaries/${encodeURIComponent(old.glossary_id)}`).catch(() => undefined);
    }
    for (const [cached] of cache) if (cached.startsWith(`${channelId}|`)) cache.delete(cached);
    const response = await call('POST', '/v3/glossaries', {
        name, dictionaries: [{ source_lang: sourceLang, target_lang: targetLang, entries, entries_format: 'tsv' }],
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body?.glossary_id) throw new Error(deeplError(response.status, body).message);
    cache.set(key, body.glossary_id);
    return body.glossary_id;
}

module.exports = { DEEPL_API, DeepLRelay, GEMINI_URL, GeminiRelay, deeplGlossary };
