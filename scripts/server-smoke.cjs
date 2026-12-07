/**
 * End-to-end check of the HTTP surface in main.cjs.
 *
 * Electron is stubbed, so this runs headless with no window and no packaged build. It binds
 * the real ports (4173/4174) and generates an RSA key, so it is kept out of `npm test` and
 * run on demand:
 *
 *   npm run test:server
 *
 * The mediasoup worker is not required; the SFU simply reports itself unavailable, which is
 * itself worth asserting -- the API must stay up when the media engine cannot start. Point
 * LINGUA_FRANCA_WORKER_BIN at the worker binary to also run the media checks (CI does).
 */

const Module = require('module');
const assert = require('assert');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const dgram = require('dgram');
const mediasoup = require('mediasoup');
const { io } = require('socket.io-client');
const { zip } = require('./test-zip.cjs');

// OpenAI is never contacted: its calls are answered here and kept, so a check can see exactly
// what the app asked for.
const openaiCalls = [];
// Set to an OpenAI error body to make the next GPT-Live session request fail with it.
let openaiRefusal = null;
// Gemini and DeepL are not contacted either. Their REST calls are answered here; their
// streams go to a local WebSocket server (fakeStreams, below) that plays the service.
const serviceCalls = [];
let fakeStreamPort = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
    const address = String(url);
    const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (address.startsWith('https://gemini.smoke/') || address.startsWith('https://deepl.smoke/')) {
        const { host, pathname, search } = new URL(address);
        serviceCalls.push({ host, method: init.method || 'GET', path: pathname + search, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
        if (host === 'gemini.smoke') return answer({ name: 'models/gemini-4-live-translate' });
        if (pathname === '/v3/voice/realtime') return answer({ session_id: 's', streaming_url: `ws://127.0.0.1:${fakeStreamPort}/deepl`, token: 'deepl-token' });
        if (pathname === '/v3/glossaries' && init.method === 'POST') return answer({ glossary_id: 'glossary-smoke', ready: true }, 201);
        if (pathname === '/v3/glossaries') return answer({ glossaries: [] });
        return answer({ speech_to_speech_minutes_count: 1 });
    }
    if (!address.startsWith('https://api.openai.com/')) return realFetch(url, init);
    openaiCalls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    if (openaiRefusal && String(url).endsWith('/v1/live/sessions')) {
        const refusal = openaiRefusal;
        openaiRefusal = null;
        return new Response(JSON.stringify(refusal), { status: 429, headers: { 'Content-Type': 'application/json' } });
    }
    const reply = String(url).endsWith('/v1/live/sessions')
        ? { status: 201, body: { session: { id: 'live_smoke' }, transport: { type: 'webrtc', sdp: 'v=0 answer' } } }
        : { status: 200, body: { id: 'gpt-live-1.1', object: 'model' } };
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
};

process.env.LINGUA_FRANCA_SESSION_SWEEP_MS = '1000';
let microphoneStatus = 'granted';
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lingua-franca-smoke-'));
// A settings file from an older build that still has the retired text-fallback settings. It
// survives only as the backup: the main file is damaged, as after a power cut mid-write.
const settingsFile = path.join(userData, 'lingua-franca-settings.json');
fs.writeFileSync(`${settingsFile}.bak`, JSON.stringify({
    aiProvider: 'gemini', glossary: 'Pastor Ivanov', geminiApiKey: 'plain-gemini-key',
    event: { name: 'From the backup' },
}));
fs.writeFileSync(settingsFile, '{"languages": [{"name": "Eng');
let markReady;
const ready = new Promise((resolve) => { markReady = resolve; });

// main.cjs resolves the same mediasoup module, so its workers show up here and a test can
// kill one to exercise the restart path.
const workers = [];
const routers = [];
mediasoup.observer.on('newworker', (worker) => {
    workers.push(worker);
    worker.observer.on('newrouter', (router) => routers.push(router));
});

class FakeWindow {
    constructor() {
        this.webContents = {
            session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, setDisplayMediaRequestHandler() {} },
            setWindowOpenHandler() {}, on() {},
        };
    }
    static getAllWindows() { return []; }
    once() {} on() {} show() {} focus() {} restore() {}
    isMinimized() { return false; }
    isDestroyed() { return false; }
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
}

const electronStub = {
    app: {
        getPath: () => userData,
        requestSingleInstanceLock: () => true,
        whenReady: () => ready,
        on() {}, quit() {}, exit() {},
    },
    BrowserWindow: FakeWindow,
    desktopCapturer: { getSources: async () => [] },
    dialog: { showErrorBox: (title, detail) => console.error(`[dialog] ${title}: ${detail}`) },
    safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(`enc:${value}`),
        decryptString: (buffer) => buffer.toString().replace(/^enc:/, ''),
    },
    // Changeable, so the pre-service check can be tested against each permission state.
    systemPreferences: { getMediaAccessStatus: () => microphoneStatus },
    shell: { openPath: async () => '', showItemInFolder() {} },
    ipcMain: { handle() {} },
};

const stubPath = path.join(__dirname, '__electron_stub__');
require.cache[stubPath] = new Module(stubPath, null);
require.cache[stubPath].filename = stubPath;
require.cache[stubPath].loaded = true;
require.cache[stubPath].exports = electronStub;

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'electron') return stubPath;
    return resolveFilename.call(this, request, ...rest);
};

// Silence the expected "no mediasoup worker" restart noise and the deliberate worker kill;
// the SFU state is asserted below.
const realError = console.error;
console.error = (...args) => {
    const text = String(args[0] ?? '');
    if (text.includes('SFU initialization failed') || text.includes('mediasoup worker died')) return;
    realError(...args);
};

// The checks sign in with the default PIN and change settings (PIN, channel names, event,
// contact). If a real copy of Lingua Franca holds the ports, this server cannot start and every
// check would land on that app instead and change its settings. Refuse to run at all then.
const portFree = (port, host) => new Promise((resolve) => {
    const probe = require('net').createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
});
const started = (async () => {
    for (const [port, host] of [[4174, '127.0.0.1'], [4173, '0.0.0.0'], [4175, '0.0.0.0']]) {
        if (await portFree(port, host)) continue;
        console.error(`Port ${port} is already in use, probably by a running copy of Lingua Franca. Close it and run the smoke test again: it changes settings and must never run against a real app.`);
        process.exit(1);
    }
    // Stands in for Gemini's and DeepL's streams. Gemini answers the setup, then each chunk of
    // speech with a little translated audio and a caption; DeepL does the same in its own form.
    const { WebSocketServer } = require('ws');
    const fakeStreams = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => fakeStreams.once('listening', resolve));
    fakeStreamPort = fakeStreams.address().port;
    fakeStreams.on('connection', (socket, request) => {
        const entry = { url: request.url, received: [] };
        streamConnections.push(entry);
        socket.on('message', (data) => {
            const message = JSON.parse(String(data));
            entry.received.push(message);
            if (message.setup) socket.send(JSON.stringify({ setupComplete: {} }));
            if (message.realtimeInput) {
                socket.send(JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQACAA==' } }] }, outputTranscription: { text: 'Hello' } } }));
            }
            if (message.source_media_chunk) {
                socket.send(JSON.stringify({ target_transcript_update: { language: 'ru', concluded: [{ text: 'Привет' }], tentative: [] } }));
                socket.send(JSON.stringify({ target_media_chunk: { language: 'ru', content_type: 'audio/pcm;encoding=s16le;rate=24000', data: ['AQACAA=='], duration: 1 } }));
            }
        });
    });
    process.env.LINGUA_FRANCA_GEMINI_URL = `ws://127.0.0.1:${fakeStreamPort}/gemini`;
    process.env.LINGUA_FRANCA_GEMINI_REST = 'https://gemini.smoke';
    process.env.LINGUA_FRANCA_DEEPL_API = 'https://deepl.smoke';
    require(path.join(__dirname, '..', 'main.cjs'));
    markReady();
})();

const BASE = 'http://127.0.0.1:4174';
// The plain-HTTP, listening-only port that phones use without a certificate warning.
const LISTENER_BASE = 'http://127.0.0.1:4175';
const results = [];
const sockets = [];
// What the stand-in Gemini and DeepL streams received.
const streamConnections = [];
let failures = 0;

const check = async (name, fn) => {
    try {
        const detail = await fn();
        results.push(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
    } catch (error) {
        failures += 1;
        results.push(`  FAIL  ${name} — ${error.message}`);
    }
};

const rawGet = (hostHeader, requestPath = '/api/settings') => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: 4174, path: requestPath, headers: { Host: hostHeader } },
        (response) => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.end();
});

const json = async (requestPath, init) => {
    const response = await fetch(`${BASE}${requestPath}`, init);
    return { status: response.status, contentType: response.headers.get('content-type') || '', body: await response.json().catch(() => ({})) };
};
const authed = (token, extra = {}) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...extra });
const login = async (pin = '1234') => (await json('/api/admin/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }),
})).body.token;

/* ------------------------------------------------------------- signalling */

const connect = (token = '', base = BASE) => new Promise((resolve, reject) => {
    const socket = io(base, { transports: ['websocket'], auth: { token }, reconnection: false });
    sockets.push(socket);
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
});
const ask = (socket, event, payload) => new Promise((resolve) => {
    socket.timeout(5000).emit(event, payload, (error, response) => resolve(error ? { error: error.message } : (response ?? {})));
});
const waitFor = (socket, event, timeoutMs = 10_000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no '${event}' within ${timeoutMs} ms`)), timeoutMs);
    socket.once(event, (payload) => { clearTimeout(timer); resolve(payload); });
});
// Enough for the router to accept a producer without a real browser on the other end.
const opusRtp = (ssrc) => ({
    codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }],
    headerExtensions: [], encodings: [{ ssrc }], rtcp: { cname: `smoke-${ssrc}`, reducedSize: true },
});
const FAKE_DTLS = {
    role: 'client',
    fingerprints: [{ algorithm: 'sha-256', value: '82:5A:68:3D:36:C3:0A:DE:AF:E7:32:43:D2:88:83:57:AC:2D:65:E5:80:C4:B6:FB:AF:1A:A0:21:9F:6D:0C:AD' }],
};
const produce = async (socket, channelId, ssrc) => {
    const transport = await ask(socket, 'createWebRtcTransport', { type: 'producer' });
    if (transport.error) return transport;
    return ask(socket, 'produce', { transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(ssrc), appData: { channelId, mode: 'human' } });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rtpPacket = (sequence, timestamp, ssrc, payload) => {
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = 111;
    header.writeUInt16BE(sequence & 0xffff, 2);
    header.writeUInt32BE(timestamp >>> 0, 4);
    header.writeUInt32BE(ssrc, 8);
    return Buffer.concat([header, payload]);
};
const channelMode = async (channelId) =>
    (await json('/api/settings')).body.languages.find((language) => language.id === channelId)?.activePeerId;

async function run() {
    await check('listener settings carry channels but no operator data', async () => {
        const { status, body } = await json('/api/settings');
        assert.equal(status, 200);
        assert.ok(Array.isArray(body.languages) && body.languages.length);
        assert.equal('glossary' in body, false, 'the glossary must not reach listeners');
        assert.equal('preferredAddress' in body, false);
        return `${body.languages.length} channels`;
    });

    await check('public health omits file paths and adapter inventory', async () => {
        const { body } = await json('/api/health');
        assert.equal('certificatePath' in body, false);
        assert.equal('addresses' in body, false);
        return `keys=[${Object.keys(body).join(',')}]`;
    });

    // Passes either way on purpose: with LINGUA_FRANCA_WORKER_BIN set this confirms the SFU
    // really starts, and without it that the API stays up when the media engine cannot.
    let sfuReady = false;
    await check('the API serves health whatever state the media engine is in', async () => {
        const { status, body } = await json('/api/health');
        assert.equal(status, 200);
        assert.ok(['ready', 'unavailable'].includes(body.sfu), `unexpected sfu state: ${body.sfu}`);
        assert.equal(body.ok, body.sfu === 'ready');
        sfuReady = body.sfu === 'ready';
        return `sfu=${body.sfu}`;
    });

    await check('operator health requires a session', async () => {
        assert.equal((await json('/api/admin/health')).status, 401);
        return '401';
    });

    await check('diagnostics require a broadcaster session', async () => {
        assert.equal((await json('/api/diagnostics')).status, 401);
        return '401';
    });

    await check('a foreign Host header is refused (DNS rebinding)', async () => {
        assert.equal(await rawGet('evil.example.com'), 403);
        return '403';
    });

    await check('the machine’s own LAN address is accepted', async () => {
        const lan = Object.values(os.networkInterfaces()).flat()
            .find((entry) => entry && entry.family === 'IPv4' && !entry.internal);
        if (!lan) return 'skipped (no LAN adapter)';
        assert.equal(await rawGet(`${lan.address}:4173`), 200);
        return `200 for ${lan.address}`;
    });

    await check('localhost is accepted', async () => {
        assert.equal(await rawGet('localhost:4174'), 200);
        return '200';
    });

    await check('a malformed body returns JSON rather than an HTML error page', async () => {
        const { status, contentType } = await json('/api/admin/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops',
        });
        assert.equal(status, 400);
        assert.match(contentType, /json/);
        return '400 JSON';
    });

    let token;
    await check('the default PIN issues an operator token', async () => {
        const { status, body } = await json('/api/admin/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '1234' }),
        });
        assert.equal(status, 200);
        assert.ok(body.token);
        token = body.token;
        return 'token issued';
    });

    await check('operator settings expose configuration but never secrets', async () => {
        const { body } = await json('/api/admin/settings', { headers: authed(token) });
        assert.ok('openaiConfigured' in body);
        assert.equal('adminPinHash' in body, false);
        assert.equal('openaiApiKeyEncrypted' in body, false);
        assert.equal('duckDnsTokenEncrypted' in body, false);
        return 'secrets absent';
    });

    await check('a damaged settings file falls back to the backup and says so', async () => {
        const { body } = await json('/api/admin/settings', { headers: authed(token) });
        assert.equal(body.settingsRecovery, 'backup');
        assert.equal(body.event.name, 'From the backup');
        assert.ok(fs.readdirSync(userData).some((name) => name.startsWith('lingua-franca-settings.json.corrupt-')), 'the damaged file is kept');
        assert.doesNotThrow(() => JSON.parse(fs.readFileSync(settingsFile, 'utf8')), 'the main file is whole again');
        const { body: preflight } = await json('/api/admin/preflight', { headers: authed(token) });
        assert.equal(preflight.checks.find((entry) => entry.id === 'settings_file')?.status, 'warn');
        return 'backup loaded, damaged copy kept';
    });

    await check('the factory PIN is flagged until it is changed', async () => {
        const { body } = await json('/api/admin/settings', { headers: authed(token) });
        assert.equal(body.pinIsDefault, true);
        const { body: preflight } = await json('/api/admin/preflight', { headers: authed(token) });
        assert.equal(preflight.checks[0].id, 'admin_pin');
        assert.equal(preflight.checks[0].status, 'fail');
        return 'flagged in settings and the pre-service check';
    });

    await check('the plain listener port serves the channel list and health', async () => {
        const settings = await fetch(`${LISTENER_BASE}/api/settings`);
        assert.equal(settings.status, 200);
        assert.ok(Array.isArray((await settings.json()).languages));
        const health = await (await fetch(`${BASE}/api/health`)).json();
        assert.equal(health.ports.listener, 4175, 'public health advertises the listener port');
        assert.equal((await fetch(`${LISTENER_BASE}/api/health`)).status, 200);
        return 'settings 200, health 200';
    });

    await check('the plain listener port refuses sign-in, codes and every operator call', async () => {
        const refused = [
            ['POST', '/api/admin/login', { pin: '1234' }],
            ['POST', '/api/interpreter/login', { code: '123456' }],
            ['GET', '/api/admin/settings'],
            ['GET', '/api/admin/health'],
            ['GET', '/api/diagnostics'],
            ['POST', '/api/admin/restart'],
            ['POST', '/api/realtime/session', {}],
            ['POST', '/api/settings', {}],
        ];
        for (const [method, route, body] of refused) {
            const response = await fetch(`${LISTENER_BASE}${route}`, {
                method, headers: authed(token), body: body ? JSON.stringify(body) : undefined,
            });
            assert.equal(response.status, 403, `${method} ${route} returned ${response.status}`);
        }
        return `${refused.length} routes refused with a valid operator token`;
    });

    await check('the plain listener port sends sign-in pages to HTTPS before anything is typed', async () => {
        for (const page of ['/admin', '/interpreter?code=123456']) {
            const response = await fetch(`${LISTENER_BASE}${page}`, { redirect: 'manual' });
            assert.equal(response.status, 302, `${page} returned ${response.status}`);
            assert.equal(response.headers.get('location'), `https://127.0.0.1:4173${page}`);
        }
        return '302 to https://…:4173';
    });

    await check('the plain listener port refuses the API and sign-in pages in any letter case', async () => {
        for (const [method, route, body] of [['POST', '/API/admin/login', { pin: '1234' }], ['POST', '/Api/Admin/Login', { pin: '1234' }], ['GET', '/API/admin/settings']]) {
            const response = await fetch(`${LISTENER_BASE}${route}`, {
                method, headers: authed(token), body: body ? JSON.stringify(body) : undefined,
            });
            assert.equal(response.status, 403, `${method} ${route} returned ${response.status}`);
        }
        for (const page of ['/ADMIN', '/Interpreter?code=123456']) {
            const response = await fetch(`${LISTENER_BASE}${page}`, { redirect: 'manual' });
            assert.equal(response.status, 302, `${page} returned ${response.status}`);
        }
        // Routes are case-sensitive everywhere now, so the uppercase path reaches no handler.
        const { status, body } = await json('/API/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '1234' }) });
        assert.equal(status, 404);
        assert.equal(body.token, undefined);
        return 'uppercase refused, pages redirected';
    });

    await check('malformed signalling from any phone never throws inside the server', async () => {
        const phone = await connect('', LISTENER_BASE);
        // No acknowledgement, a null payload, a string payload, an array: each used to be able
        // to raise inside a handler, and a missing callback crashed the process.
        phone.emit('getRouterRtpCapabilities');
        phone.emit('consume', null);
        phone.emit('produce', 'not an object');
        phone.emit('createWebRtcTransport', [1, 2, 3]);
        phone.emit('closeTransport');
        phone.emit('getTranscript', null);
        await sleep(300);
        assert.equal((await json('/api/health')).status, 200, 'the server is still up');
        const reply = await ask(phone, 'getTranscript', { channelId: 'english' });
        assert.ok(Array.isArray(reply.segments), 'the same socket still works');
        return 'six malformed events, server and socket fine';
    });

    await check('a socket on the plain listener port can listen but never broadcast, even with a token', async () => {
        const socket = await connect(token, LISTENER_BASE);
        const producer = await ask(socket, 'createWebRtcTransport', { type: 'producer' });
        if (!sfuReady) {
            assert.ok(producer.error, 'expected a refusal');
            return 'skipped media half (no media worker)';
        }
        assert.match(producer.error || '', /Broadcaster login required/);
        const consumer = await ask(socket, 'createWebRtcTransport', { type: 'consumer' });
        assert.ok(consumer.id, consumer.error || 'no consumer transport');
        return 'producer refused, consumer allowed';
    });

    await check('the event, contact and Kazakh phone language reach listeners', async () => {
        const { status } = await json('/api/admin/settings', {
            method: 'PATCH', headers: authed(token), body: JSON.stringify({
                interfaceLanguage: 'kk',
                event: { name: 'Smoke Congress', startDate: '2026-10-06', endDate: '2026-10-05' },
                contact: { name: 'Help desk', phone: '+7 701 000 00 00', email: 'help@example.com', telegram: 'https://t.me/help_desk' },
            }),
        });
        assert.equal(status, 200);
        const listener = await (await fetch(`${LISTENER_BASE}/api/settings`)).json();
        assert.equal(listener.interfaceLanguage, 'kk');
        assert.deepEqual(listener.event, { name: 'Smoke Congress', startDate: '2026-10-05', endDate: '2026-10-06' });
        assert.equal(listener.contact.telegram, 'help_desk');
        assert.equal(listener.contact.phone, '+7 701 000 00 00');
        return 'event, contact and kk on the plain listener link';
    });

    await check('captions are relayed live and kept for phones that join late', async () => {
        const { body: settings } = await json('/api/settings');
        const english = settings.languages[0].id;
        const operator = await connect(token);
        const early = await connect('', LISTENER_BASE);
        await ask(early, 'watchCaptions', { channelId: english });
        const relayed = waitFor(early, 'translationText', 5000);
        assert.equal((await ask(operator, 'sendTranslationText', { channelId: english, segmentId: 'smoke-1', text: 'Good', originalText: 'Доброе' })).ok, true);
        assert.equal((await relayed).text, 'Good');
        await ask(operator, 'sendTranslationText', { channelId: english, segmentId: 'smoke-1', text: 'Good morning', originalText: 'Доброе утро', final: true });
        await ask(operator, 'sendTranslationText', { channelId: english, segmentId: 'smoke-2', text: 'Welcome', originalText: 'Добро пожаловать' });
        const late = await connect('', LISTENER_BASE);
        const { segments } = await ask(late, 'getTranscript', { channelId: english });
        assert.deepEqual(segments.map((segment) => [segment.id, segment.text, segment.final]),
            [['smoke-1', 'Good morning', true], ['smoke-2', 'Welcome', false]]);
        return `${segments.length} segments for a late joiner`;
    });

    await check('captions reach only the phones watching that channel', async () => {
        const { body: settings } = await json('/api/settings');
        const [first, second] = settings.languages.map((language) => language.id);
        const operator = await connect(token);
        const watcher = await connect('', LISTENER_BASE);
        const other = await connect('', LISTENER_BASE);
        const idle = await connect('', LISTENER_BASE);
        await ask(watcher, 'watchCaptions', { channelId: first });
        await ask(other, 'watchCaptions', { channelId: second });
        const seen = { other: 0, idle: 0 };
        other.on('translationText', () => { seen.other += 1; });
        idle.on('translationText', () => { seen.idle += 1; });
        const relayed = waitFor(watcher, 'translationText', 5000);
        await ask(operator, 'sendTranslationText', { channelId: first, segmentId: 'room-1', text: 'Only here' });
        assert.equal((await relayed).text, 'Only here');
        await sleep(300);
        assert.deepEqual(seen, { other: 0, idle: 0 }, 'phones on other channels, or none, receive nothing');
        // Switching channel moves the subscription rather than adding one.
        await ask(watcher, 'watchCaptions', { channelId: second });
        let stale = 0;
        watcher.on('translationText', ({ channelId }) => { if (channelId === first) stale += 1; });
        await ask(operator, 'sendTranslationText', { channelId: first, segmentId: 'room-2', text: 'Not any more' });
        await sleep(300);
        assert.equal(stale, 0);
        return 'delivered to 1 of 3, and moved on switch';
    });

    await check('signing in again swaps the token on the live connection', async () => {
        const { body: settings } = await json('/api/settings');
        const english = settings.languages[0].id;
        const device = await connect('');
        assert.match((await ask(device, 'sendTranslationText', { channelId: english, segmentId: 'auth-1', text: 'x' })).error || '', /Administrator/);
        let dropped = false;
        device.on('disconnect', () => { dropped = true; });
        assert.equal((await ask(device, 'setToken', { token })).ok, true);
        assert.equal((await ask(device, 'sendTranslationText', { channelId: english, segmentId: 'auth-2', text: 'y' })).ok, true, 'now an operator');
        assert.equal((await ask(device, 'setToken', { token: '' })).ok, true);
        assert.match((await ask(device, 'sendTranslationText', { channelId: english, segmentId: 'auth-3', text: 'z' })).error || '', /Administrator/, 'and back');
        assert.equal(dropped, false, 'the connection was never dropped');
        const plain = await connect('', LISTENER_BASE);
        assert.equal((await ask(plain, 'setToken', { token })).ignored, true);
        assert.match((await ask(plain, 'sendTranslationText', { channelId: english, segmentId: 'auth-4', text: 'w' })).error || '', /Administrator/, 'never on the plain port');
        return 'granted and revoked in place; refused on the plain port';
    });

    await check('a broadcast survives its operator signing in again', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[0].id;
        const operator = await connect(token);
        assert.ok((await produce(operator, channel, 7777)).id);
        assert.equal((await ask(operator, 'setToken', { token: await login() })).ok, true);
        await sleep(300);
        assert.equal(await channelMode(channel), 'sfu-active', 'still on air');
        assert.equal((await ask(operator, 'setProducerPaused', { channelId: channel, paused: true })).ok, true, 'and still controlled by its owner');
        await ask(operator, 'closeProducer', { channelId: channel });
        return 'on air and owned after the token change';
    });

    await check('one phone cannot hold an unbounded number of transports', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const phone = await connect('', LISTENER_BASE);
        const made = [];
        for (let index = 0; index < 10; index += 1) made.push((await ask(phone, 'createWebRtcTransport', { type: 'consumer' })).id);
        assert.ok(made.every(Boolean), 'a listener is never refused');
        const alive = [];
        for (const transportId of made) {
            const reply = await ask(phone, 'connectTransport', { transportId, dtlsParameters: FAKE_DTLS });
            if (!/not found/.test(reply.error || '')) alive.push(transportId);
        }
        assert.ok(alive.length <= 4, `${alive.length} still open`);
        assert.ok(alive.includes(made.at(-1)), 'the newest one is kept');
        return `${alive.length} of 10 kept, oldest closed`;
    });

    await check('the dashboard counters can be reset for a new event', async () => {
        const reset = await json('/api/admin/live/reset', { method: 'POST', headers: authed(token) });
        assert.equal(reset.status, 200);
        const { body } = await json('/api/admin/live', { headers: authed(token) });
        assert.equal(body.aiSeconds, 0);
        assert.ok(body.since >= Date.now() - 5000, 'counting starts now');
        assert.ok(body.channels.every((channel) => channel.peakListeners === channel.listeners), 'peaks restart from the current audience');
        assert.equal((await json('/api/admin/live/reset', { method: 'POST' })).status, 401, 'operator only');
        return 'AI time 0, peaks = current';
    });

    await check('"I can’t hear" is counted once per phone and pushed to the operator', async () => {
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[0].id;
        await json('/api/admin/live/reset', { method: 'POST', headers: authed(token) });
        const operator = await connect(token);
        const phone = await connect('', LISTENER_BASE);
        const other = await connect('', LISTENER_BASE);
        let leaked = 0;
        other.on('listenerReports', () => { leaked += 1; });
        const pushed = waitFor(operator, 'listenerReports', 5000);
        assert.equal((await ask(phone, 'listenerReport', { channelId: channel })).accepted, true);
        assert.equal((await pushed).count, 1);
        assert.equal((await ask(phone, 'listenerReport', { channelId: channel })).accepted, false, 'a repeat within a minute');
        assert.equal((await ask(other, 'listenerReport', { channelId: channel })).count, 2);
        assert.match((await ask(phone, 'listenerReport', { channelId: 'nope' })).error || '', /Unknown channel/);
        const row = (await json('/api/admin/live', { headers: authed(token) })).body.channels.find((entry) => entry.id === channel);
        assert.equal(row.reports, 2);
        await sleep(200);
        assert.equal(leaked, 0, 'listener phones never receive the operator push');
        phone.close();
        await sleep(300);
        assert.equal((await json('/api/admin/live', { headers: authed(token) })).body.channels.find((entry) => entry.id === channel).reports, 1, 'a phone that left stops counting');
        other.close();
        return '2 phones counted, 1 after one left';
    });

    await check('the pre-service check lists every item, for the operator only', async () => {
        assert.equal((await json('/api/admin/preflight')).status, 401);
        const { status, body } = await json('/api/admin/preflight', { headers: authed(token) });
        assert.equal(status, 200);
        const ids = body.checks.map((entry) => entry.id);
        for (const id of ['media', 'listener_port', 'network', 'certificate', 'microphone', 'secure_storage', 'openai']) assert.ok(ids.includes(id), id);
        assert.ok(body.checks.every((entry) => ['ok', 'warn', 'fail'].includes(entry.status)));
        assert.equal(body.checks.find((entry) => entry.id === 'openai').detail, 'not_configured', 'no key is a warning, not a call');
        return `${body.checks.length} checks`;
    });

    await check('the pre-service check tells "not asked yet" apart from "blocked"', async () => {
        const state = async (status) => {
            microphoneStatus = status;
            const { body } = await json('/api/admin/preflight', { headers: authed(token) });
            return body.checks.find((entry) => entry.id === 'microphone').status;
        };
        const seen = [await state('granted'), await state('not-determined'), await state('denied')];
        microphoneStatus = 'granted';
        // Only on Windows and macOS is the state read; elsewhere it is "unknown", which passes.
        if (!['win32', 'darwin'].includes(process.platform)) return 'skipped (no permission API here)';
        assert.deepEqual(seen, ['ok', 'warn', 'fail']);
        return 'granted ok, not asked warn, denied fail';
    });

    await check('the AI budget and silence pause are stored, normalised', async () => {
        const { body } = await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ aiBudgetUsd: '12.345', aiSilencePauseMinutes: 5 }) });
        assert.deepEqual([body.aiBudgetUsd, body.aiSilencePauseMinutes], [12.35, 5]);
        const odd = (await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ aiBudgetUsd: -3, aiSilencePauseMinutes: 7 }) })).body;
        assert.deepEqual([odd.aiBudgetUsd, odd.aiSilencePauseMinutes], [0, 0]);
        return 'rounded; invalid becomes off';
    });

    await check('the OpenAI credit left is estimated, warned about when low, and can be turned off', async () => {
        const patch = async (body) => (await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(body) })).body;
        const operator = await connect(token);
        try {
            const warned = waitFor(operator, 'aiBalance', 5000);
            const saved = await patch({ aiBalanceUsd: '3.456', aiBalanceWarnUsd: 5 });
            assert.equal(saved.aiBalanceWarnUsd, 5);
            assert.deepEqual([saved.aiBalance.amountUsd, saved.aiBalance.remainingUsd, saved.aiBalance.level], [3.46, 3.46, 'low']);
            assert.deepEqual(await warned, { level: 'low', remainingUsd: 3.46 }, 'the operator is warned below $5');
            const live = (await json('/api/admin/live', { headers: authed(token) })).body;
            assert.equal(live.balance.remainingUsd, 3.46);
            // An operator screen opened later is told as soon as it signs in.
            const later = io(BASE, { transports: ['websocket'], auth: { token: '' }, reconnection: false });
            sockets.push(later);
            const told = waitFor(later, 'aiBalance', 5000);
            await new Promise((resolve) => later.once('connect', resolve));
            await ask(later, 'setToken', { token });
            assert.equal((await told).level, 'low');
            later.close();
            const stored = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).aiBalance;
            assert.deepEqual([stored.amountUsd, stored.spentUsd], [3.46, 0], 'kept in the settings file');
            const off = await patch({ aiBalanceUsd: 0 });
            assert.equal(off.aiBalance, null);
            assert.equal((await json('/api/admin/live', { headers: authed(token) })).body.balance, null);
        } finally {
            operator.close();
        }
        return 'estimate shown, low warning sent, turned off';
    });

    await check('AI time is taken off the credit left and saved to the settings file', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const patch = (body) => json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(body) });
        assert.equal((await patch({ aiBalanceUsd: 10 })).status, 200);
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        const operator = await connect(token);
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        try {
            assert.ok((await ask(operator, 'produce', {
                transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(5151), appData: { channelId: channel, mode: 'ai', role: 'translation' },
            })).id);
            // The sweep (every second here) saves what has been spent while AI runs.
            await sleep(2500);
            const spent = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).aiBalance.spentUsd;
            // About $0.05 a minute: a second or two is a fraction of a cent, never nothing.
            assert.ok(spent > 0 && spent < 0.01, `spent ${spent}`);
        } finally {
            await ask(operator, 'closeProducer', { channelId: channel });
            operator.close();
            await patch({ aiBalanceUsd: 0 });
        }
        return 'spending counted and saved';
    });

    await check('OpenAI running out of credit is reported plainly to the operator', async () => {
        assert.equal((await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ openaiApiKey: 'sk-smoke' }) })).status, 200);
        const operator = await connect(token);
        try {
            const alerted = waitFor(operator, 'aiOutOfCredit', 5000);
            openaiRefusal = { error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' } };
            const { status, body } = await json('/api/realtime/live', {
                method: 'POST', headers: authed(token), body: JSON.stringify({ sourceLanguage: 'ru', targetLanguage: 'en', sdp: 'v=0 offer' }),
            });
            assert.equal(status, 402);
            assert.equal(body.code, 'out_of_credit');
            assert.match(body.error, /credit has run out/);
            await alerted;
        } finally {
            openaiRefusal = null;
            operator.close();
            await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ clearOpenaiApiKey: true }) });
        }
        return '402 out_of_credit, operator alerted';
    });

    await check('the translator voice and notes are stored, and notes are cut to the limit', async () => {
        const patch = async (body) => (await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(body) })).body;
        const saved = await patch({ aiVoice: 'gleam', aiInstructions: 'Say "Lord".', aiNotes: `Pastor Ivanov\r\n${'x'.repeat(25_000)}` });
        assert.deepEqual([saved.aiVoice, saved.aiInstructions], ['gleam', 'Say "Lord".']);
        assert.equal(saved.aiNotes.length, 20_000);
        assert.ok(saved.aiNotes.startsWith('Pastor Ivanov\n'));
        assert.equal((await patch({ aiVoice: 'robot' })).aiVoice, 'marin');
        assert.equal((await patch({ aiNotes: 'Slide 1: John 3:16' })).aiNotes, 'Slide 1: John 3:16');
        return 'stored, normalised, 20,000 characters at most';
    });

    await check('AI translation starts GPT-Live through this server, with the notes', async () => {
        const live = (body, headers = authed(token)) => json('/api/realtime/live', { method: 'POST', headers, body: JSON.stringify(body) });
        assert.equal((await live({ sourceLanguage: 'ru', targetLanguage: 'en', sdp: 'v=0 offer' })).status, 409, 'no key yet');
        assert.equal((await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ openaiApiKey: 'sk-smoke' }) })).status, 200);
        try {
            assert.equal((await live({ sourceLanguage: 'ru', targetLanguage: 'en' })).status, 400, 'an offer is required');
            const answered = await live({ sourceLanguage: 'ru', targetLanguage: 'en', sdp: 'v=0 offer' });
            assert.deepEqual([answered.status, answered.body.sdp, answered.body.sessionId], [200, 'v=0 answer', 'live_smoke']);
            const sent = openaiCalls.at(-1);
            assert.equal(sent.url, 'https://api.openai.com/v1/live/sessions');
            assert.deepEqual(sent.body.transport, { type: 'webrtc', sdp: 'v=0 offer' });
            assert.equal(sent.body.session.model, 'gpt-live-1.1');
            assert.equal(sent.body.session.audio.output.voice, 'marin', 'the voice saved last');
            assert.match(sent.body.session.instructions, /^ENGLISH ONLY\./);
            assert.match(sent.body.session.instructions, /Translate the speaker's Russian speech into English/);
            assert.match(sent.body.session.instructions, /Slide 1: John 3:16/);
            assert.equal((await live({ sdp: 'v=0' }, { 'Content-Type': 'application/json' })).status, 401);
            assert.equal((await json('/api/realtime/session', { method: 'POST', headers: authed(token), body: '{}' })).status, 404, 'the old models are gone');
            // The pre-service check looks the model up rather than opening a session.
            const { body: preflight } = await json('/api/admin/preflight', { headers: authed(token) });
            assert.equal(preflight.checks.find((entry) => entry.id === 'openai').status, 'ok');
            assert.equal(openaiCalls.at(-1).url, 'https://api.openai.com/v1/models/gpt-live-1.1');
        } finally {
            await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ clearOpenaiApiKey: true }) });
        }
        return 'live/sessions with the offer, voice and notes';
    });

    await check('Gemini and DeepL are reached through this server, which keeps their keys', async () => {
        const WebSocket = require('ws');
        const { body: before } = await json('/api/admin/settings', { headers: authed(token) });
        const [first, second] = before.languages;
        const patch = (body) => json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(body) });
        // Opens the relay and collects what comes back until it closes or `until` is met.
        const relay = (query, { auth = token, speak = false, until = () => false } = {}) => new Promise((resolve) => {
            const params = new URLSearchParams({ ...query, ...(auth ? { token: auth } : {}) });
            const socket = new WebSocket(`ws://127.0.0.1:4174/api/realtime/relay?${params}`);
            const messages = [];
            const done = (status) => { clearTimeout(timer); socket.terminate(); resolve({ status, messages }); };
            const timer = setTimeout(() => done('timeout'), 5000);
            socket.on('unexpected-response', (_request, response) => done(response.statusCode));
            socket.on('error', () => undefined);
            socket.on('message', (data) => {
                const message = JSON.parse(String(data));
                messages.push(message);
                if (message.type === 'ready' && speak) socket.send(Buffer.alloc(3200));
                if (until(messages)) done('done');
            });
            socket.on('close', () => done('closed'));
        });
        try {
            assert.equal((await relay({ service: 'gemini', target: first.id }, { auth: '' })).status, 401, 'operators only');
            assert.equal((await relay({ service: 'gemini', target: first.id }, { auth: 'wrong' })).status, 401);
            // The service and word list are the operator's, never sent to phones.
            const saved = await patch({ languages: [
                { ...first, aiService: 'gemini', aiTerms: 'Иисус = Jesus' },
                { ...second, aiService: 'deepl', aiTerms: 'Jesus = Иисус\nhalf a line' },
            ] });
            assert.deepEqual(saved.body.languages.map((language) => language.aiService), ['gemini', 'deepl']);
            const { body: phones } = await json('/api/settings');
            assert.equal(phones.languages.some((language) => 'aiService' in language || 'aiTerms' in language), false);
            const noKey = await relay({ service: 'gemini', source: second.id, target: first.id });
            assert.equal(noKey.messages[0]?.code, 'no_key');
            assert.equal((await patch({ geminiApiKey: 'gemini-smoke', deeplApiKey: 'deepl-smoke' })).status, 200);
            const { body: keys } = await json('/api/admin/settings', { headers: authed(token) });
            assert.deepEqual([keys.geminiConfigured, keys.deeplConfigured], [true, true]);
            assert.equal(JSON.stringify(keys).includes('gemini-smoke'), false, 'keys are never sent back');

            // Gemini: the key stays here, the setup names the language and the word list.
            const gemini = await relay({ service: 'gemini', source: second.id, target: first.id }, {
                speak: true, until: (messages) => messages.some((message) => message.type === 'audio') && messages.some((message) => message.type === 'transcript'),
            });
            assert.equal(gemini.status, 'done', JSON.stringify(gemini.messages));
            const geminiStream = streamConnections.find((entry) => entry.url.startsWith('/gemini'));
            assert.equal(geminiStream.url, '/gemini?key=gemini-smoke');
            const setup = geminiStream.received[0].setup;
            assert.equal(setup.generationConfig.translationConfig.targetLanguageCode, 'en');
            assert.match(setup.systemInstruction.parts[0].text, /"Иисус" → "Jesus"/);
            assert.equal(geminiStream.received[1].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
            assert.deepEqual(gemini.messages.find((message) => message.type === 'audio'), { type: 'audio', rate: 24000, data: 'AQACAA==' });
            assert.deepEqual(gemini.messages.find((message) => message.type === 'transcript'), { type: 'transcript', kind: 'output', concluded: 'Hello', tentative: '' });

            // DeepL: a glossary from the word list, then a session with it.
            const deepl = await relay({ service: 'deepl', source: first.id, target: second.id }, {
                speak: true, until: (messages) => messages.some((message) => message.type === 'audio'),
            });
            assert.equal(deepl.status, 'done', JSON.stringify(deepl.messages));
            const glossary = serviceCalls.find((call) => call.path === '/v3/glossaries' && call.method === 'POST');
            assert.deepEqual(glossary.body.dictionaries, [{ source_lang: 'en', target_lang: 'ru', entries: 'Jesus\tИисус', entries_format: 'tsv' }]);
            const session = serviceCalls.find((call) => call.path === '/v3/voice/realtime');
            assert.equal(session.headers.Authorization, 'DeepL-Auth-Key deepl-smoke');
            assert.deepEqual([session.body.source_language, session.body.target_media_languages, session.body.glossary_ids], ['en', ['ru'], ['glossary-smoke']]);
            assert.equal(streamConnections.find((entry) => entry.url.startsWith('/deepl')).url, '/deepl?token=deepl-token');
            assert.deepEqual(deepl.messages.find((message) => message.type === 'transcript'), { type: 'transcript', kind: 'output', concluded: 'Привет', tentative: '' });

            // Admin's Test button, and the pre-service check, which opens no session.
            const tested = await json('/api/admin/ai-test', { method: 'POST', headers: authed(token), body: JSON.stringify({ service: 'gemini' }) });
            assert.deepEqual([tested.status, tested.body.ok], [200, true]);
            const { body: preflight } = await json('/api/admin/preflight', { headers: authed(token) });
            const status = (id) => preflight.checks.find((entry) => entry.id === id)?.status;
            assert.deepEqual([status('gemini'), status('deepl'), status('ai_services')], ['ok', 'ok', undefined]);
            assert.ok(serviceCalls.some((call) => call.path === '/v1beta/models/gemini-4-live-translate' && call.headers['x-goog-api-key'] === 'gemini-smoke'));

            // A channel set to a service that cannot speak its language is refused, and flagged.
            await patch({ languages: [{ ...first, aiService: 'deepl', code: 'kk', name: 'Қазақша' }, { ...second, aiService: 'deepl' }] });
            const refused = await relay({ service: 'deepl', source: second.id, target: first.id });
            assert.equal(refused.messages[0]?.code, 'unsupported');
            assert.match(refused.messages[0]?.message, /DeepL cannot speak Қазақша/);
            const { body: flagged } = await json('/api/admin/preflight', { headers: authed(token) });
            assert.equal(flagged.checks.find((entry) => entry.id === 'ai_services')?.status, 'fail');
        } finally {
            await patch({ languages: before.languages.map(({ activePeerId: _a, liveRole: _r, ...language }) => language), clearGeminiApiKey: true, clearDeeplApiKey: true });
        }
        return 'keys kept here; setup, glossary, audio and captions relayed';
    });

    await check('slides and Word files become notes, for the operator only', async () => {
        const upload = (name, body, headers = authed(token), base = BASE) => fetch(`${base}/api/admin/ai-notes/extract?name=${encodeURIComponent(name)}`, {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body,
        });
        const deck = zip({
            'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Благодать на благодать</a:t></a:r></a:p></p:sld>',
            'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>John 1:16</a:t></a:r></a:p></p:sld>',
        });
        const read = await upload('Sermon.pptx', deck);
        assert.equal(read.status, 200);
        assert.equal((await read.json()).text, 'Slide 1:\nБлагодать на благодать\n\nSlide 2:\nJohn 1:16');
        const pdf = await upload('notes.pdf', Buffer.from('%PDF-1.7'));
        assert.equal(pdf.status, 422);
        assert.match((await pdf.json()).error, /paste/);
        assert.equal((await upload('Sermon.pptx', deck, {})).status, 401);
        assert.equal((await upload('Sermon.pptx', deck, authed(token), LISTENER_BASE)).status, 403);
        return 'pptx read; pdf explained; 401 without a session; 403 on the listener port';
    });

    await check('the dashboard shows sound lost on phones and on the AI link, from the right senders only', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        const operator = await connect(token);
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        assert.ok((await ask(operator, 'produce', {
            transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(4949), appData: { channelId: channel, mode: 'ai', role: 'translation' },
        })).id);
        const listening = await connect('', LISTENER_BASE);
        const elsewhere = await connect('', LISTENER_BASE);
        const quality = async () => (await json('/api/admin/live', { headers: authed(token) })).body.channels.find((entry) => entry.id === channel).quality;
        try {
            const capabilities = await new Promise((resolve) => listening.emit('getRouterRtpCapabilities', resolve));
            const receive = await ask(listening, 'createWebRtcTransport', { type: 'consumer' });
            assert.ok((await ask(listening, 'consume', { transportId: receive.id, rtpCapabilities: capabilities, channelId: channel })).id);
            assert.deepEqual(await quality(), { phones: 0, loss: 0, poor: 0, link: null });
            assert.equal((await ask(listening, 'listenerQuality', { channelId: channel, loss: 0.08 })).accepted, true);
            assert.equal((await ask(elsewhere, 'listenerQuality', { channelId: channel, loss: 0.9 })).ignored, true, 'a phone not on the channel');
            assert.equal((await ask(operator, 'aiLinkQuality', { channelId: channel, received: 0.012, sent: null })).accepted, true);
            assert.ok((await ask(listening, 'aiLinkQuality', { channelId: channel, received: 1, sent: 1 })).error, 'a phone cannot report the AI link');
            assert.deepEqual(await quality(), { phones: 1, loss: 0.08, poor: 1, link: { received: 0.012, sent: 0 } });
            // A phone that stops listening stops counting.
            assert.equal((await ask(listening, 'closeTransport', { transportId: receive.id })).ok, true);
            await sleep(200);
            assert.equal((await quality()).phones, 0);
        } finally {
            listening.close();
            elsewhere.close();
            await ask(operator, 'closeProducer', { channelId: channel });
        }
        assert.equal((await quality()).link, null, 'the AI link is forgotten when the broadcast ends');
        return 'phones and AI link shown; strangers ignored';
    });

    await check('AI time is costed by the minute, and not while paused for silence', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        const operator = await connect(token);
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        const live = async () => (await json('/api/admin/live', { headers: authed(token) })).body;
        const before = (await live()).aiCostUsd;
        assert.ok((await ask(operator, 'produce', {
            transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(4848), appData: { channelId: channel, mode: 'ai', role: 'translation' },
        })).id);
        try {
            // Long enough to show in the cost, which is rounded to a tenth of a cent.
            await sleep(2500);
            assert.equal((await live()).channels.find((entry) => entry.id === channel).aiPaused, false);
            // The silence pause stops the clock.
            assert.equal((await ask(operator, 'setAiPaused', { channelIds: [channel], paused: true })).ok, true);
            assert.equal((await live()).channels.find((entry) => entry.id === channel).aiPaused, true);
            const paused = (await live()).aiCostUsd;
            // About $0.05 a minute: two and a half seconds is about $0.002.
            assert.ok(paused - before >= 0.0015 && paused - before < 0.004, `cost rose by ${paused - before}`);
            await sleep(600);
            assert.equal((await live()).aiCostUsd, paused, 'nothing counted while paused');
        } finally {
            await ask(operator, 'closeProducer', { channelId: channel });
        }
        return 'per-minute rate; paused time not counted';
    });

    await check('each AI service is costed at its own rate, and only OpenAI comes off the OpenAI credit', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: before } = await json('/api/admin/settings', { headers: authed(token) });
        const channel = before.languages[1];
        const patch = (body) => json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(body) });
        await patch({ languages: before.languages.map((language) => (language.id === channel.id ? { ...language, aiService: 'deepl' } : language)), aiBalanceUsd: 10 });
        const operator = await connect(token);
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        const live = async () => (await json('/api/admin/live', { headers: authed(token) })).body;
        const start = (await live()).aiCostUsd;
        assert.deepEqual((await live()).aiPrices, { openai: 0.05, gemini: 0.0368, deepl: 0.07 });
        assert.ok((await ask(operator, 'produce', {
            transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(4949), appData: { channelId: channel.id, mode: 'ai', role: 'translation' },
        })).id);
        try {
            await sleep(2500);
            const now = await live();
            // DeepL at about $0.07 a minute: two and a half seconds is about $0.003.
            assert.ok(now.aiCostUsd - start >= 0.0022 && now.aiCostUsd - start < 0.005, `cost rose by ${now.aiCostUsd - start}`);
            assert.equal(now.balance.remainingUsd, 10, 'DeepL time is not taken off the OpenAI credit');
        } finally {
            await ask(operator, 'closeProducer', { channelId: channel.id });
            await patch({ languages: before.languages.map(({ activePeerId: _a, liveRole: _r, ...language }) => language), aiBalanceUsd: 0 });
        }
        return 'DeepL priced at its rate, OpenAI credit untouched';
    });

    await check('a test tone is never recorded', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ recordingEnabled: true }) });
        const operator = await connect(token);
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        const produced = await ask(operator, 'produce', { transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(8501), appData: { channelId: channel, mode: 'human', role: 'test' } });
        assert.ok(produced.id, produced.error);
        await sleep(300);
        const row = (await json('/api/admin/live', { headers: authed(token) })).body.channels.find((entry) => entry.id === channel);
        assert.deepEqual([row.live, row.role, row.recording], [true, 'test', false]);
        await ask(operator, 'closeProducer', { channelId: channel });
        await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ recordingEnabled: false }) });
        return 'on air as a test, not recorded';
    });

    await check('AI time stops counting while paused for silence, and the budget warns', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[0].id;
        await json('/api/admin/live/reset', { method: 'POST', headers: authed(token) });
        await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ aiBudgetUsd: 0.01 }) });
        const operator = await connect(token);
        const warned = waitFor(operator, 'aiBudget', 30_000);
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        assert.ok((await ask(operator, 'produce', { transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(8601), appData: { channelId: channel, mode: 'ai', role: 'translation' } })).id);
        // 0.01 dollars of AI time at about 0.05 a minute is about 12 seconds.
        const warning = await warned;
        assert.ok(warning.level >= 80 && warning.budgetUsd === 0.01, JSON.stringify(warning));
        assert.equal((await ask(operator, 'setAiPaused', { channelIds: [channel], paused: true })).ok, true);
        const paused = (await json('/api/admin/live', { headers: authed(token) })).body;
        assert.equal(paused.channels.find((entry) => entry.id === channel).aiPaused, true);
        await sleep(1500);
        assert.equal((await json('/api/admin/live', { headers: authed(token) })).body.aiSeconds, paused.aiSeconds, 'frozen while paused');
        await ask(operator, 'setAiPaused', { channelIds: [channel], paused: false });
        await sleep(1500);
        assert.ok((await json('/api/admin/live', { headers: authed(token) })).body.aiSeconds > paused.aiSeconds, 'counting again');
        const listener = await connect('', LISTENER_BASE);
        assert.match((await ask(listener, 'setAiPaused', { channelIds: [channel], paused: true })).error || '', /Administrator/);
        await ask(operator, 'closeProducer', { channelId: channel });
        await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ aiBudgetUsd: 0 }) });
        await json('/api/admin/live/reset', { method: 'POST', headers: authed(token) });
        return `warned at ${warning.level}%, paused and resumed`;
    });

    await check('only an operator can send captions, and never from the plain listener port', async () => {
        const { body: settings } = await json('/api/settings');
        const english = settings.languages[0].id;
        const anonymous = await connect('', LISTENER_BASE);
        assert.match((await ask(anonymous, 'sendTranslationText', { channelId: english, segmentId: 'x', text: 'spoof' })).error || '', /Administrator/);
        const tokenOnPlainPort = await connect(token, LISTENER_BASE);
        assert.match((await ask(tokenOnPlainPort, 'sendTranslationText', { channelId: english, segmentId: 'x', text: 'spoof' })).error || '', /Administrator/);
        const operator = await connect(token);
        assert.match((await ask(operator, 'sendTranslationText', { channelId: 'no-such-channel', segmentId: 'x', text: 'lost' })).error || '', /Unknown channel/);
        return 'refused, refused, unknown channel';
    });

    await check('the dashboard and recordings require an operator session', async () => {
        for (const route of ['/api/admin/live', '/api/admin/recordings', '/api/admin/recordings/file/x.txt']) {
            assert.equal((await json(route)).status, 401, route);
        }
        assert.equal((await json('/api/admin/recordings/open-folder', { method: 'POST' })).status, 401);
        const plain = await fetch(`${LISTENER_BASE}/api/admin/live`, { headers: authed(token) });
        assert.equal(plain.status, 403, 'never on the plain listener port');
        return '401 x4, 403 on the plain port';
    });

    await check('finished caption sentences are saved as a transcript to download', async () => {
        const { body } = await json('/api/admin/recordings', { headers: authed(token) });
        const transcript = body.items.find((item) => item.type === 'transcript');
        assert.ok(transcript, 'transcript listed');
        assert.equal(transcript.lines, 1, 'only the finished sentence');
        const response = await fetch(`${BASE}/api/admin/recordings/file/${transcript.name}`, { headers: authed(token) });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-disposition') || '', /attachment/);
        assert.match(await response.text(), /\] Good morning\n {11}Доброе утро\n/);
        return transcript.name;
    });

    await check('recording files cannot be read or deleted outside the recordings folder', async () => {
        for (const name of ['..%2Flingua-franca-settings.json', '..%5Clingua-franca-settings.json', 'lingua-franca-settings.json']) {
            assert.equal((await json(`/api/admin/recordings/file/${name}`, { headers: authed(token) })).status, 404, name);
            assert.equal((await json(`/api/admin/recordings/file/${name}`, { method: 'DELETE', headers: authed(token) })).status, 404, name);
        }
        assert.ok(fs.existsSync(settingsFile), 'the settings file is untouched');
        return 'refused';
    });

    await check('a channel’s language code is checked, corrected and explained', async () => {
        const settingsNow = async () => (await json('/api/admin/settings', { headers: authed(token) })).body;
        const save = (languages) => json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ languages }) });
        const original = (await settingsNow()).languages.map(({ id, name, code, description }) => ({ id, name, code, description }));
        try {
            const refused = await save([...original, { name: 'Klingon', code: 'xx' }]);
            assert.equal(refused.status, 400);
            assert.match(refused.body.error, /"xx" is not a language code/);
            assert.equal((await save([...original, { name: 'Chinese', code: 'cn' }])).status, 200);
            const chinese = (await settingsNow()).languages.find((language) => language.name === 'Chinese');
            assert.equal(chinese.code, 'zh', 'the country code became the language code');
            // "ch" is a real code (Chamorro): accepted, but flagged against the channel's name.
            assert.equal((await save([...original, { ...chinese, code: 'ch' }])).status, 200);
            const flagged = await settingsNow();
            assert.deepEqual(flagged.languageChecks[chinese.id], { meaning: 'Chamorro', problem: 'mismatch', suggestion: 'zh' });
            // The translator is still told Chinese, from the channel's name.
            assert.equal((await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ openaiApiKey: 'sk-smoke' }) })).status, 200);
            const live = await json('/api/realtime/live', {
                method: 'POST', headers: authed(token),
                body: JSON.stringify({ sourceChannel: original[1].id, targetChannel: chinese.id, sourceLanguage: 'ru', targetLanguage: 'ch', sdp: 'v=0 offer' }),
            });
            assert.equal(live.status, 200);
            assert.match(openaiCalls.at(-1).body.session.instructions, /^CHINESE ONLY\./);
            // The Admin form asks the server about codes a browser cannot name.
            const check = async (code, name, headers = authed(token)) => json(`/api/admin/language-check?code=${code}&name=${encodeURIComponent(name)}`, { headers });
            assert.deepEqual((await check('haw', 'Hawaiian')).body, { meaning: 'Hawaiian', problem: null, suggestion: null });
            assert.equal((await check('xx', 'Chinese')).body.problem, 'unknown');
            assert.equal((await check('xx', 'Chinese', {})).status, 401);
        } finally {
            await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify({ clearOpenaiApiKey: true }) });
            await save(original);
        }
        return 'made-up refused, cn -> zh, ch flagged, AI told Chinese';
    });

    await check('renaming a channel preserves its id, so a live broadcast survives', async () => {
        const { body: before } = await json('/api/admin/settings', { headers: authed(token) });
        const target = before.languages[0];
        const { body: after } = await json('/api/admin/settings', {
            method: 'PATCH', headers: authed(token),
            body: JSON.stringify({ languages: before.languages.map((language) => language.id === target.id ? { ...language, name: 'Renamed Channel' } : language) }),
        });
        const renamed = after.languages.find((language) => language.id === target.id);
        assert.ok(renamed, 'the id survived the rename');
        assert.equal(renamed.name, 'Renamed Channel');
        return `${target.id} kept`;
    });

    await check('the last channel cannot be deleted', async () => {
        const { status } = await json('/api/admin/settings', {
            method: 'PATCH', headers: authed(token), body: JSON.stringify({ languages: [] }),
        });
        assert.equal(status, 400);
        return '400';
    });

    await check('a refused settings change changes nothing at all', async () => {
        const before = (await json('/api/admin/settings', { headers: authed(token) })).body;
        const attempts = [
            { languages: [before.languages[0]], event: { name: 'Half applied' }, adminPin: '12', currentPin: '1234' },
            { languages: [before.languages[0]], event: { name: 'Half applied' }, adminPin: '5678', currentPin: '0000' },
        ];
        for (const attempt of attempts) {
            const { status } = await json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(attempt) });
            assert.ok([400, 403].includes(status), `refused with ${status}`);
        }
        const after = (await json('/api/admin/settings', { headers: authed(token) })).body;
        assert.equal(after.languages.length, before.languages.length, 'no channel was removed');
        assert.equal(after.event.name, before.event.name, 'the event was not edited');
        assert.equal(after.pinIsDefault, true, 'the PIN was not changed');
        // Clear the wrong-PIN attempt, so the lockout checks later start from zero.
        assert.ok(await login());
        return 'channels, event and PIN untouched';
    });

    await check('a PIN shorter than four digits is refused', async () => {
        const { status } = await json('/api/admin/settings', {
            method: 'PATCH', headers: authed(token), body: JSON.stringify({ adminPin: '12' }),
        });
        assert.equal(status, 400);
        return '400';
    });

    let interpreterToken;
    // A second interpreter, on the other channel, signed in before the lockout check below.
    let spareInterpreterToken;
    let channelId;
    await check('an interpreter link works once and only once', async () => {
        const { body: settings } = await json('/api/admin/settings', { headers: authed(token) });
        channelId = settings.languages[0].id;
        const { body: link } = await json('/api/admin/interpreter-link', {
            method: 'POST', headers: authed(token), body: JSON.stringify({ channelId }),
        });
        assert.match(link.code, /^\d{6}$/);
        const first = await json('/api/interpreter/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: link.code }),
        });
        assert.equal(first.status, 200);
        interpreterToken = first.body.token;
        const { body: spareLink } = await json('/api/admin/interpreter-link', {
            method: 'POST', headers: authed(token), body: JSON.stringify({ channelId: settings.languages[1].id }),
        });
        spareInterpreterToken = (await json('/api/interpreter/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: spareLink.code }),
        })).body.token;
        const replay = await json('/api/interpreter/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: link.code }),
        });
        assert.equal(replay.status, 401, 'a used code must not be exchangeable again');
        return 'first 200, replay 401';
    });

    // Two phone interpreters on one channel, signed in before the brute-force check below
    // locks this address out of further interpreter sign-ins.
    const interpreterLogin = async (forChannel) => {
        const { body: link } = await json('/api/admin/interpreter-link', { method: 'POST', headers: authed(token), body: JSON.stringify({ channelId: forChannel }) });
        return (await json('/api/interpreter/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: link.code }) })).body.token;
    };
    let turnA = '';
    let turnB = '';
    let turnC = '';
    await check('two interpreters can be signed in on one channel', async () => {
        turnA = await interpreterLogin(channelId);
        turnB = await interpreterLogin(channelId);
        turnC = await interpreterLogin(channelId);
        assert.ok(turnA && turnB && turnC);
        return '3 interpreter sessions';
    });

    await check('an interpreter hands a channel over to the next one, only when it agrees', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const first = await connect(turnA);
        const next = await connect(turnB);
        assert.ok((await produce(first, channelId, 8101)).id, 'the first interpreter is on air');
        const refused = await produce(next, channelId, 8102);
        assert.equal(refused.code, 'channel_taken');
        const asked = waitFor(first, 'handoverRequested', 5000);
        assert.equal((await ask(next, 'requestHandover', { channelId })).requested, true);
        assert.equal((await asked).channelId, channelId, 'the one on air is asked');
        assert.equal((await produce(next, channelId, 8103)).code, 'channel_taken', 'still refused before it agrees');
        const approved = waitFor(next, 'handoverApproved', 5000);
        const replaced = waitFor(first, 'producerReplaced', 5000);
        assert.equal((await ask(first, 'acceptHandover', { channelId })).ok, true);
        await approved;
        assert.ok((await produce(next, channelId, 8104)).id, 'the next one goes on air');
        assert.equal((await replaced).reason, 'handover', 'and the first is told it was a handover');
        assert.equal(await channelMode(channelId), 'sfu-active');
        await ask(next, 'closeProducer', { channelId });
        first.close(); next.close();
        return 'asked, approved, replaced';
    });

    await check('only the one on air can approve, and leaving cancels a request', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const onAir = await connect(turnA);
        const waiting = await connect(turnB);
        const bystander = await connect(turnC);
        assert.ok((await produce(onAir, channelId, 8201)).id);
        await ask(waiting, 'requestHandover', { channelId });
        assert.match((await ask(bystander, 'acceptHandover', { channelId })).error || '', /Only the broadcaster/);
        const cancelled = waitFor(onAir, 'handoverCancelled', 5000);
        waiting.close();
        assert.equal((await cancelled).channelId, channelId);
        assert.match((await ask(onAir, 'acceptHandover', { channelId })).error || '', /Nobody is waiting/);
        await ask(onAir, 'closeProducer', { channelId });
        onAir.close(); bystander.close();
        return 'bystander refused; departure cancels';
    });

    await check('a channel that comes free tells whoever was waiting for it', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const onAir = await connect(turnA);
        const waiting = await connect(turnB);
        assert.ok((await produce(onAir, channelId, 8301)).id);
        await ask(waiting, 'requestHandover', { channelId });
        const freed = waitFor(waiting, 'handoverApproved', 5000);
        await ask(onAir, 'closeProducer', { channelId });
        assert.equal((await freed).free, true);
        assert.ok((await produce(waiting, channelId, 8302)).id, 'and it can start');
        await ask(waiting, 'closeProducer', { channelId });
        onAir.close(); waiting.close();
        return 'freed channel offered';
    });

    await check('the operator can give a phone interpreter more time', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const phone = await connect(turnA);
        assert.ok((await produce(phone, channelId, 8401)).id);
        const before = (await json('/api/admin/live', { headers: authed(token) })).body.channels.find((entry) => entry.id === channelId).accessEndsAt;
        assert.ok(before > Date.now(), 'the dashboard shows when access ends');
        const told = waitFor(phone, 'sessionExtended', 5000);
        const { status, body } = await json('/api/admin/interpreter-sessions/extend', { method: 'POST', headers: authed(token), body: JSON.stringify({ channelId }) });
        assert.equal(status, 200);
        assert.ok(body.expiresAt >= before, 'later, or capped at a full session from now');
        assert.equal((await told).expiresAt, body.expiresAt, 'and the phone is told');
        assert.equal((await json('/api/admin/interpreter-sessions/extend', { method: 'POST', headers: authed(token), body: JSON.stringify({ channelId: 'nobody-here' }) })).status, 404);
        await ask(phone, 'closeProducer', { channelId });
        phone.close();
        return 'extended and announced';
    });

    await check('only the operator can play a test tone', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const phone = await connect(turnC);
        const transport = await ask(phone, 'createWebRtcTransport', { type: 'producer' });
        const refused = await ask(phone, 'produce', { transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(8701), appData: { channelId, mode: 'human', role: 'test' } });
        assert.match(refused.error || '', /Only the operator/);
        phone.close();
        return 'interpreter refused';
    });

    await check('interpreter codes cannot be brute forced', async () => {
        let lockedOut = false;
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const { status } = await json('/api/interpreter/login', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: String(100000 + attempt) }),
            });
            if (status === 429) { lockedOut = true; break; }
        }
        assert.ok(lockedOut, 'expected a 429 lockout');
        return 'locked out';
    });

    await check('phones are told which live channel carries the original speech', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        const operator = await connect(token);
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        const produced = await ask(operator, 'produce', {
            transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(9999), appData: { channelId: channel, mode: 'ai', role: 'original' },
        });
        assert.ok(produced.id, produced.error);
        const live = (await json('/api/settings')).body.languages.find((language) => language.id === channel);
        assert.deepEqual([live.activePeerId, live.liveRole], ['ai-active', 'original']);
        await ask(operator, 'closeProducer', { channelId: channel });
        const after = (await json('/api/settings')).body.languages.find((language) => language.id === channel);
        assert.equal(after.liveRole, undefined, 'cleared when the broadcast ends');
        return 'liveRole original, then cleared';
    });

    await check('a phone switching channels lowers the old channel listener count at once', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const [first, second] = settings.languages.map((language) => language.id);
        const operator = await connect(token);
        assert.ok((await produce(operator, first, 1212)).id);
        assert.ok((await produce(operator, second, 1313)).id);
        const phone = await connect('', LISTENER_BASE);
        const capabilities = await new Promise((resolve) => phone.emit('getRouterRtpCapabilities', resolve));
        const consume = async (channelId) => {
            const transport = await ask(phone, 'createWebRtcTransport', { type: 'consumer' });
            return ask(phone, 'consume', { transportId: transport.id, rtpCapabilities: capabilities, channelId });
        };
        // The latest count per channel: counts reach the broadcaster in no fixed order relative
        // to the phone's own replies.
        const latest = new Map();
        operator.on('listenerCount', ({ channelId, count }) => latest.set(channelId, count));
        // Other checks' listeners come and go in the background, so check what matters: after the
        // switch both channels are told, and what they are told matches the server's count.
        const listeners = async () => Object.fromEntries((await json('/api/admin/live', { headers: authed(token) })).body.channels.map((entry) => [entry.id, entry.listeners]));
        try {
            assert.ok((await consume(first)).id);
            await sleep(300);
            latest.clear();
            assert.ok((await consume(second)).id);
            await sleep(300);
            const now = await listeners();
            assert.ok(latest.has(first), 'the old channel was told');
            assert.equal(latest.get(first), now[first]);
            assert.equal(latest.get(second), now[second]);
        } finally {
            phone.close();
            await ask(operator, 'closeProducer', { channelId: first });
            await ask(operator, 'closeProducer', { channelId: second });
        }
        return 'both channels told their current count';
    });

    await check('listening to a channel with no broadcast leaves no transport behind', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const phone = await connect('', LISTENER_BASE);
        const capabilities = await new Promise((resolve) => phone.emit('getRouterRtpCapabilities', resolve));
        const { body: settings } = await json('/api/settings');
        const offline = settings.languages.find((language) => !language.activePeerId);
        assert.ok(offline, 'a channel that is off air');
        const transport = await ask(phone, 'createWebRtcTransport', { type: 'consumer' });
        const reply = await ask(phone, 'consume', { transportId: transport.id, rtpCapabilities: capabilities, channelId: offline.id });
        assert.match(reply.error || '', /Waiting/);
        assert.equal(reply.transportClosed, true);
        const reuse = await ask(phone, 'connectTransport', { transportId: transport.id, dtlsParameters: FAKE_DTLS });
        assert.match(reuse.error || '', /not found/, 'the server closed it');
        phone.close();
        return 'transport closed on the server';
    });

    await check('listener counts go to the broadcaster and operators, not to every phone', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        const operator = await connect(token);
        assert.ok((await produce(operator, channel, 4646)).id);
        const listener = await connect('', LISTENER_BASE);
        const bystander = await connect('', LISTENER_BASE);
        let bystanderCounts = 0;
        bystander.on('listenerCount', () => { bystanderCounts += 1; });
        try {
            const counted = waitFor(operator, 'listenerCount');
            const capabilities = await new Promise((resolve) => listener.emit('getRouterRtpCapabilities', resolve));
            const transport = await ask(listener, 'createWebRtcTransport', { type: 'consumer' });
            assert.ok((await ask(listener, 'consume', { transportId: transport.id, rtpCapabilities: capabilities, channelId: channel })).id);
            assert.equal((await counted).count, 1);
            await sleep(300);
            assert.equal(bystanderCounts, 0, 'a phone that is only listening is not sent counts');
        } finally {
            listener.close();
            bystander.close();
            await ask(operator, 'closeProducer', { channelId: channel });
        }
        return 'operator told, phones not';
    });

    await check('a phone that stops listening is no longer counted', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        const operator = await connect(token);
        assert.ok((await produce(operator, channel, 4545)).id);
        const phone = await connect('', LISTENER_BASE);
        const count = async () => (await json('/api/admin/live', { headers: authed(token) })).body.channels.find((entry) => entry.id === channel).listeners;
        try {
            const capabilities = await new Promise((resolve) => phone.emit('getRouterRtpCapabilities', resolve));
            const transport = await ask(phone, 'createWebRtcTransport', { type: 'consumer' });
            assert.ok((await ask(phone, 'consume', { transportId: transport.id, rtpCapabilities: capabilities, channelId: channel })).id);
            const listening = await count();
            // Stop, with the socket still connected (it carries settings and captions too).
            assert.equal((await ask(phone, 'closeTransport', { transportId: transport.id })).ok, true);
            await sleep(200);
            assert.equal(await count(), listening - 1, 'one fewer listener while the phone stays connected');
            assert.equal(phone.connected, true);
        } finally {
            phone.close();
            await ask(operator, 'closeProducer', { channelId: channel });
        }
        return 'counted, then not counted';
    });

    await check('the dashboard shows each live channel with its listeners and peak', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        const operator = await connect(token);
        assert.ok((await produce(operator, channel, 5555)).id);
        const listener = await connect('', LISTENER_BASE);
        const capabilities = await new Promise((resolve) => listener.emit('getRouterRtpCapabilities', resolve));
        const transport = await ask(listener, 'createWebRtcTransport', { type: 'consumer' });
        const consumed = await ask(listener, 'consume', { transportId: transport.id, rtpCapabilities: capabilities, channelId: channel });
        assert.ok(consumed.id, consumed.error);
        const { body } = await json('/api/admin/live', { headers: authed(token) });
        const row = body.channels.find((entry) => entry.id === channel);
        assert.deepEqual([row.live, row.role, row.listeners, row.peakListeners], [true, 'interpreter', 1, 1]);
        assert.ok(row.since <= Date.now());
        assert.equal(typeof body.aiPricePerMinute, 'number');
        listener.close();
        await sleep(300);
        await ask(operator, 'closeProducer', { channelId: channel });
        const after = (await json('/api/admin/live', { headers: authed(token) })).body.channels.find((entry) => entry.id === channel);
        assert.deepEqual([after.live, after.listeners, after.peakListeners], [false, 0, 1], 'the peak is kept');
        return '1 listener, peak kept';
    });

    await check('with recording on, every broadcast and the unbroadcast original are recorded', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const patch = (body) => json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(body) });
        const { body: settings } = await json('/api/settings');
        const channel = settings.languages[1].id;
        const source = settings.languages[0].id;
        const operator = await connect(token);
        assert.ok((await produce(operator, channel, 6666)).id, 'broadcast started before recording was switched on');
        assert.equal((await patch({ recordingEnabled: true })).body.recordingEnabled, true);
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        const original = await ask(operator, 'produce', {
            transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(7777), appData: { channelId: source, recordOnly: true },
        });
        assert.ok(original.id, original.error);
        assert.equal(await channelMode(source), undefined, 'the original is recorded, not broadcast');
        const phone = await connect(interpreterToken);
        const phoneTransport = await ask(phone, 'createWebRtcTransport', { type: 'producer' });
        const refused = await ask(phone, 'produce', {
            transportId: phoneTransport.id, kind: 'audio', rtpParameters: opusRtp(7778), appData: { channelId: source, recordOnly: true },
        });
        assert.match(refused.error || '', /Only the operator/);
        await sleep(500);
        const active = (await json('/api/admin/recordings', { headers: authed(token) })).body.items.filter((item) => item.active);
        assert.deepEqual(active.map((item) => item.role).sort(), ['interpreter', 'original']);
        assert.equal((await json('/api/admin/live', { headers: authed(token) })).body.channels.find((entry) => entry.id === channel).recording, true);
        assert.equal((await patch({ recordingEnabled: false })).status, 200);
        await sleep(300);
        const items = (await json('/api/admin/recordings', { headers: authed(token) })).body.items;
        assert.equal(items.filter((item) => item.active).length, 0, 'switching off stops every recording');
        assert.equal(items.filter((item) => item.type === 'audio').length, 0, 'recordings that never got audio leave no file');
        assert.equal((await ask(operator, 'closeRecordOnly', { producerId: original.id })).ok, true);
        await ask(operator, 'closeProducer', { channelId: channel });
        return 'interpreter + original recorded, both stopped';
    });

    await check('pausing AI translation pauses its recordings, not anyone else\'s', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const patch = (body) => json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(body) });
        const { body: settings } = await json('/api/settings');
        const original = settings.languages;
        // A third channel, for a human interpreter broadcasting at the same time.
        const added = (await patch({ languages: [...original, { id: 'pause-check', name: 'Kazakh', code: 'kk' }] })).body;
        const other = added.languages.find((language) => language.name === 'Kazakh')?.id;
        assert.ok(other, 'the third channel was added');
        const [source, target] = original.map((language) => language.id);
        assert.equal((await patch({ recordingEnabled: true })).status, 200);
        const operator = await connect(token);
        const human = await connect(await login());
        const transport = await ask(operator, 'createWebRtcTransport', { type: 'producer' });
        const live = async () => (await json('/api/admin/live', { headers: authed(token) })).body.channels;
        const state = async (id) => { const entry = (await live()).find((channel) => channel.id === id); return [entry.recording, entry.recordingPaused, entry.aiPaused]; };
        try {
            assert.ok((await ask(operator, 'produce', {
                transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(5252), appData: { channelId: target, mode: 'ai', role: 'translation' },
            })).id);
            assert.ok((await ask(operator, 'produce', {
                transportId: transport.id, kind: 'audio', rtpParameters: opusRtp(5353), appData: { channelId: source, recordOnly: true },
            })).id);
            assert.ok((await produce(human, other, 5454)).id, 'a human interpreter on another channel');
            await sleep(500);
            assert.deepEqual(await state(target), [true, false, false]);

            assert.equal((await ask(operator, 'setAiPaused', { channelIds: [target], paused: true, wholeBroadcast: true })).ok, true);
            assert.deepEqual(await state(target), [true, true, true], 'the translation recording pauses with it');
            assert.deepEqual(await state(source), [true, true, false], 'so does the original speech');
            assert.deepEqual((await state(other)).slice(0, 2), [true, false], 'another broadcaster keeps recording');

            // Recording switched on during the pause starts paused.
            await patch({ recordingEnabled: false });
            await sleep(300);
            await patch({ recordingEnabled: true });
            await sleep(500);
            assert.deepEqual(await state(target), [true, true, true], 'a recording started while paused is paused');

            assert.equal((await ask(operator, 'setAiPaused', { channelIds: [target], paused: false, wholeBroadcast: true })).ok, true);
            assert.deepEqual(await state(target), [true, false, false]);
            assert.deepEqual((await state(source)).slice(0, 2), [true, false]);

            // One channel failing on its own (no wholeBroadcast) stops its cost but keeps recording.
            await ask(operator, 'setAiPaused', { channelIds: [target], paused: true });
            assert.deepEqual(await state(target), [true, false, true]);
        } finally {
            await patch({ recordingEnabled: false });
            await ask(operator, 'closeProducer', { channelId: target });
            await ask(human, 'closeProducer', { channelId: other });
            operator.close();
            human.close();
            await patch({ languages: original });
        }
        return 'AI and original paused and resumed, the human channel untouched';
    });

    await check('a recording captures real Opus audio, with pauses kept as silence', async () => {
        if (!sfuReady || !routers.length) return 'skipped (no media worker)';
        const { startChannelRecording } = require('../lib/recorder.cjs');
        const router = routers.at(-1);
        const input = await router.createPlainTransport({ listenInfo: { protocol: 'udp', ip: '127.0.0.1' }, rtcpMux: true, comedia: true });
        const producer = await input.produce({ kind: 'audio', rtpParameters: opusRtp(8888) });
        const filePath = path.join(userData, 'smoke-recording.opus');
        const handle = await startChannelRecording({ router, producer, filePath, tags: { title: 'smoke' } });
        const sender = dgram.createSocket('udp4');
        const send = (packet) => new Promise((resolve) => sender.send(packet, input.tuple.localPort, '127.0.0.1', resolve));
        const voice = Buffer.from([0xfc, 0x10, 0x20, 0x30, 0x40]);
        let sequence = 0;
        // 2 s of audio, a 1 s pause (as when the speaker mutes), then 1 s more.
        for (let index = 0; index < 150; index += 1) {
            const frame = index < 100 ? index : index + 50;
            await send(rtpPacket(sequence++, 5000 + frame * 960, 8888, voice));
            if (index % 10 === 9) await sleep(15);
        }
        await sleep(500);
        const result = handle.stop();
        sender.close();
        producer.close();
        input.close();
        const bytes = fs.readFileSync(filePath);
        assert.equal(bytes.toString('ascii', 0, 4), 'OggS');
        assert.equal(bytes.toString('ascii', 28, 36), 'OpusHead');
        assert.equal(result.packets, 150, 'every packet arrived through the media server');
        assert.equal(result.durationMs, 4000, '2 s + 1 s of silence + 1 s');
        return `${result.packets} packets, ${result.durationMs} ms, ${bytes.length} bytes`;
    });

    await check('an interpreter cannot cut off, mute or end a live broadcast it does not own', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const operator = await connect(token);
        assert.ok((await produce(operator, channelId, 1111)).id, 'operator broadcast started');
        const phone = await connect(interpreterToken);
        const attempt = await produce(phone, channelId, 2222);
        assert.match(attempt.error || '', /already being broadcast/);
        assert.equal(attempt.code, 'channel_taken', 'coded, so the phone can show it in its own language');
        assert.match((await ask(phone, 'setProducerPaused', { channelId, paused: true })).error || '', /Another broadcaster/);
        assert.equal((await ask(phone, 'closeProducer', { channelId })).ignored, true);
        assert.equal(await channelMode(channelId), 'sfu-active', 'the operator broadcast is still live');
        return 'refused, refused, ignored';
    });

    await check('the operator can take a channel over, and the previous broadcaster is told', async () => {
        if (!sfuReady) return 'skipped (no media worker)';
        const first = await connect(token);
        assert.ok((await produce(first, channelId, 3333)).id);
        const second = await connect(await login());
        const replaced = waitFor(first, 'producerReplaced', 5000);
        assert.ok((await produce(second, channelId, 4444)).id, 'takeover accepted');
        assert.equal((await replaced).channelId, channelId);
        // The replaced broadcaster pressing Stop must not end the new broadcast.
        assert.equal((await ask(first, 'closeProducer', { channelId })).ignored, true);
        assert.equal(await channelMode(channelId), 'sfu-active');
        return 'producerReplaced received';
    });

    await check('a connected socket can still negotiate after the media worker restarts', async () => {
        if (!sfuReady || !workers.length) return 'skipped (no media worker)';
        const listener = await connect();
        const restarted = waitFor(listener, 'sfuReady', 15_000);
        process.kill(workers.at(-1).pid);
        await restarted;
        const transport = await ask(listener, 'createWebRtcTransport', { type: 'consumer' });
        assert.ok(transport.id, transport.error || 'no transport');
        const connected = await ask(listener, 'connectTransport', { transportId: transport.id, dtlsParameters: FAKE_DTLS });
        assert.equal(connected.error, undefined, `connectTransport failed: ${connected.error}`);
        return 'transport tracked after restart';
    });

    await check('ending interpreter access disconnects the phone and kills its session', async () => {
        const phone = await connect(interpreterToken);
        const notified = waitFor(phone, 'sessionRevoked', 5000);
        const disconnected = waitFor(phone, 'disconnect', 5000);
        // The spare interpreter is on air: ending access must take it off air too, not only
        // end its session.
        const spareChannel = (await json('/api/settings')).body.languages[1].id;
        let onAir = 'skipped (no media worker)';
        if (sfuReady) {
            const spare = await connect(spareInterpreterToken);
            const produced = await produce(spare, spareChannel, 5656);
            assert.ok(produced.id, `the spare interpreter is on air: ${produced.error}`);
            assert.equal(await channelMode(spareChannel), 'sfu-active');
        }
        const { status, body } = await json('/api/admin/interpreter-sessions/revoke', { method: 'POST', headers: authed(token) });
        assert.equal(status, 200);
        assert.ok(body.sessions >= 1, `revoked ${body.sessions}`);
        await notified;
        await disconnected;
        assert.equal((await json('/api/diagnostics', { headers: authed(interpreterToken) })).status, 401);
        if (sfuReady) {
            assert.ok(body.broadcasts >= 1, `broadcasts ended: ${body.broadcasts}`);
            await sleep(300);
            assert.equal(await channelMode(spareChannel), undefined, 'the interpreter broadcast is off air');
            onAir = 'broadcast off air';
        }
        return `${body.sessions} session(s) ended, ${onAir}`;
    });

    await check('ending interpreter access requires an operator session', async () => {
        assert.equal((await json('/api/admin/interpreter-sessions/revoke', { method: 'POST' })).status, 401);
        return '401';
    });

    await check('changing the PIN needs the current one, never accepts 1234, and signs out every other session', async () => {
        const patch = (body) => json('/api/admin/settings', { method: 'PATCH', headers: authed(token), body: JSON.stringify(body) });
        assert.equal((await patch({ adminPin: '246810' })).status, 403, 'no current PIN');
        assert.equal((await patch({ adminPin: '246810', currentPin: '1111' })).status, 403, 'wrong current PIN');
        assert.equal((await patch({ adminPin: '1234', currentPin: '1234' })).status, 400, 'the factory PIN again');
        const other = await login();
        assert.ok(other);
        const { status, body } = await patch({ adminPin: '246810', currentPin: '1234' });
        assert.equal(status, 200);
        assert.equal(body.pinIsDefault, false, 'no longer the factory PIN');
        assert.equal((await json('/api/admin/settings', { headers: authed(other) })).status, 401, 'the other session ended');
        assert.equal((await json('/api/admin/settings', { headers: authed(token) })).status, 200, 'the changing session stays');
        const { body: preflight } = await json('/api/admin/preflight', { headers: authed(token) });
        assert.equal(preflight.checks.find((entry) => entry.id === 'admin_pin').status, 'ok');
        assert.ok(await login('246810'), 'the new PIN signs in');
        return 'current PIN required; other 401, self 200';
    });

    await check('certificate mode can be reverted to self-signed', async () => {
        const { body } = await json('/api/admin/settings', {
            method: 'PATCH', headers: authed(token), body: JSON.stringify({ certificateMode: 'self-signed' }),
        });
        assert.ok(body, 'patch accepted');
        const health = await json('/api/admin/health', { headers: authed(token) });
        assert.equal(health.body.certificate.type, 'self-signed');
        return 'reverted';
    });

    await check('retired text-fallback settings and a stored Gemini key are dropped on load', async () => {
        const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        for (const key of ['aiProvider', 'glossary', 'geminiApiKey', 'geminiApiKeyEncrypted']) {
            assert.equal(key in saved, false, `${key} is still in the settings file`);
        }
        return 'removed from disk';
    });

    await check('the retired text-translation endpoint is gone', async () => {
        assert.equal((await json('/api/translate', { method: 'POST', headers: authed(token), body: '{}' })).status, 404);
        return '404';
    });

    // Only the refusal is checked: a successful call would relaunch the process under test.
    await check('restarting the app requires an operator session', async () => {
        assert.equal((await json('/api/admin/restart', { method: 'POST' })).status, 401);
        return '401';
    });

    await check('every save keeps the previous settings file as a backup', async () => {
        assert.doesNotThrow(() => JSON.parse(fs.readFileSync(`${settingsFile}.bak`, 'utf8')));
        return 'backup readable';
    });

    await check('an unknown API route returns JSON, not the SPA shell', async () => {
        const { status, contentType } = await json('/api/does-not-exist');
        assert.equal(status, 404);
        assert.match(contentType, /json/);
        return '404 JSON';
    });

    console.log(`\nServer smoke test (${results.length - failures}/${results.length} passed)\n`);
    console.log(results.join('\n'));
    sockets.forEach((socket) => socket.close());
    fs.rmSync(userData, { recursive: true, force: true });
    process.exit(failures ? 1 : 0);
}

// Give the HTTPS listener time to generate its self-signed certificate and bind.
void started.then(() => setTimeout(() => { void run(); }, 3500));
