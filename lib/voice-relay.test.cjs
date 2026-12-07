const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocketServer } = require('ws');
const { DeepLRelay, GeminiRelay, deeplGlossary } = require('./voice-relay.cjs');

/** A local WebSocket server standing in for Gemini or DeepL. */
async function fakeService(onConnection) {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => server.once('listening', resolve));
    const connections = [];
    server.on('connection', (socket, request) => {
        const entry = { socket, url: request.url, received: [] };
        connections.push(entry);
        socket.on('message', (data) => entry.received.push(JSON.parse(String(data))));
        onConnection(entry, connections.length);
    });
    return { url: `ws://127.0.0.1:${server.address().port}`, connections, close: () => new Promise((resolve) => server.close(resolve)) };
}

const next = (emitter, event) => new Promise((resolve) => emitter.once(event, (...values) => resolve(values)));
const until = async (check, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
};
const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);

test('Gemini: setup with the key, speech out, translation and captions back', async () => {
    const service = await fakeService(({ socket, received }) => {
        socket.on('message', () => {
            const last = received.at(-1);
            if (last.setup) socket.send(JSON.stringify({ setupComplete: {} }));
            if (last.realtimeInput) {
                // Binary frames holding JSON, as Gemini sometimes sends them.
                socket.send(Buffer.from(JSON.stringify({ serverContent: {
                    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm.toString('base64') } }] },
                    outputTranscription: { text: 'Сәлем' },
                } })));
                socket.send(JSON.stringify({ serverContent: { inputTranscription: { text: 'Привет' } } }));
            }
        });
    });
    const relay = new GeminiRelay({ apiKey: 'g-key', url: service.url, setupFor: (resume, extended) => ({ setup: { model: 'm', resume, extended } }) });
    const ready = next(relay, 'ready');
    relay.start();
    await ready;
    assert.match(service.connections[0].url, /\?key=g-key$/);
    assert.deepEqual(service.connections[0].received[0], { setup: { model: 'm', resume: '', extended: true } });
    const audio = next(relay, 'audio');
    const captions = [];
    relay.on('transcript', (update) => captions.push(update));
    relay.sendAudio(pcm);
    const [sound, rate] = await audio;
    assert.deepEqual([sound, rate], [pcm, 24000]);
    assert.deepEqual(service.connections[0].received[1], { realtimeInput: { audio: { data: pcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
    await until(() => captions.length === 2);
    assert.deepEqual(captions, [
        { kind: 'output', concluded: 'Сәлем', tentative: '' },
        { kind: 'input', concluded: 'Привет', tentative: '' },
    ]);
    relay.close();
    await service.close();
});

test('Gemini: a connection that is going away is replaced, carrying the session on', async () => {
    const service = await fakeService(({ socket, received }, count) => {
        socket.on('message', () => {
            if (!received.at(-1).setup) return;
            socket.send(JSON.stringify({ setupComplete: {} }));
            if (count === 1) {
                socket.send(JSON.stringify({ sessionResumptionUpdate: { newHandle: 'h-1', resumable: true } }));
                socket.send(JSON.stringify({ goAway: { timeLeft: '5s' } }));
            }
        });
    });
    let ends = 0;
    const relay = new GeminiRelay({ apiKey: 'k', url: service.url, setupFor: (resume) => ({ setup: { resume } }) });
    relay.on('end', () => { ends += 1; });
    relay.start();
    await until(() => service.connections.length === 2 && service.connections[1].received.length === 1);
    assert.deepEqual(service.connections[1].received[0], { setup: { resume: 'h-1' } });
    assert.equal(ends, 0, 'the screen never saw the drop');
    relay.close();
    await service.close();
});

test('Gemini: a setup refused with session resumption is tried once without it', async () => {
    const service = await fakeService(({ socket, received }) => {
        socket.on('message', () => {
            const { setup } = received.at(-1);
            if (setup?.extended) socket.close(1007, 'Invalid argument: sessionResumption');
            else socket.send(JSON.stringify({ setupComplete: {} }));
        });
    });
    const relay = new GeminiRelay({ apiKey: 'k', url: service.url, setupFor: (resume, extended) => ({ setup: { extended } }) });
    const ready = next(relay, 'ready');
    relay.start();
    await ready;
    assert.equal(service.connections.length, 2);
    relay.close();
    await service.close();
});

test('Gemini: a refused key or used-up quota is reported, not retried for ever', async () => {
    for (const [reason, code] of [['API key not valid', 'failed'], ['Quota exceeded: RESOURCE_EXHAUSTED', 'out_of_credit']]) {
        const service = await fakeService(({ socket }) => socket.on('message', () => socket.close(1008, reason)));
        const relay = new GeminiRelay({ apiKey: 'bad', url: service.url, setupFor: () => ({ setup: {} }) });
        const failed = next(relay, 'error');
        relay.start();
        const [error] = await failed;
        assert.equal(error.code === 'out_of_credit' ? 'out_of_credit' : 'failed', code);
        assert.match(error.message, /Gemini/);
        assert.ok(service.connections.length <= 2);
        await service.close();
    }
});

/** A fetch that answers DeepL's REST calls; the streams go to the fake WebSocket server. */
function deeplFetch(streamUrl, calls, replies = {}) {
    return async (url, init = {}) => {
        const { pathname, search } = new URL(url);
        calls.push({ method: init.method, path: pathname + search, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
        const custom = replies[`${init.method} ${pathname}`];
        if (custom) return new Response(JSON.stringify(custom.body), { status: custom.status });
        const token = init.method === 'POST' ? 'token-1' : `token-${calls.length}`;
        return new Response(JSON.stringify({ session_id: 's', streaming_url: `${streamUrl}/connect`, token }), { status: 200 });
    };
}

test('DeepL: a session with the key, then a stream opened with its token', async () => {
    const service = await fakeService(({ socket, received }) => {
        socket.on('message', () => {
            if (!received.at(-1).source_media_chunk) return;
            socket.send(JSON.stringify({ target_transcript_update: { language: 'en', concluded: [{ text: 'Hello,' }], tentative: [{ text: ' every' }] } }));
            socket.send(JSON.stringify({ source_transcript_update: { concluded: [], tentative: [{ language: 'ru', text: 'Привет' }] } }));
            socket.send(JSON.stringify({ target_media_chunk: { language: 'en', content_type: 'audio/pcm;encoding=s16le;rate=24000', data: [pcm.subarray(0, 4).toString('base64'), pcm.subarray(4).toString('base64')], duration: 1 } }));
        });
    });
    const calls = [];
    const relay = new DeepLRelay({ apiKey: 'd-key', api: 'https://deepl.test', sessionBody: { target_languages: ['en'] }, fetchImpl: deeplFetch(service.url, calls) });
    const ready = next(relay, 'ready');
    await relay.start();
    await ready;
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].headers.Authorization, calls[0].body], ['POST', '/v3/voice/realtime', 'DeepL-Auth-Key d-key', { target_languages: ['en'] }]);
    assert.equal(service.connections[0].url, '/connect?token=token-1');
    const captions = [];
    relay.on('transcript', (update) => captions.push(update));
    const audio = next(relay, 'audio');
    relay.sendAudio(pcm);
    const [sound, rate] = await audio;
    assert.deepEqual([sound, rate], [pcm, 24000]);
    assert.deepEqual(service.connections[0].received[0], { source_media_chunk: { data: pcm.toString('base64') } });
    assert.deepEqual(captions, [
        { kind: 'output', concluded: 'Hello,', tentative: ' every' },
        { kind: 'input', concluded: '', tentative: 'Привет' },
    ]);
    relay.close();
    await until(() => service.connections[0].received.some((message) => message.end_of_source_media));
    await service.close();
});

test('DeepL: a dropped stream is reopened with the latest token', async () => {
    const service = await fakeService(({ socket }, count) => { if (count === 1) setTimeout(() => socket.close(), 20); });
    const calls = [];
    let ends = 0;
    const relay = new DeepLRelay({ apiKey: 'k', api: 'https://deepl.test', sessionBody: {}, fetchImpl: deeplFetch(service.url, calls) });
    relay.on('end', () => { ends += 1; });
    await relay.start();
    await until(() => service.connections.length === 2);
    assert.deepEqual([calls[1].method, calls[1].path], ['GET', '/v3/voice/realtime?token=token-1']);
    assert.equal(service.connections[1].url, '/connect?token=token-2');
    assert.equal(ends, 0);
    relay.close();
    await service.close();
});

test('DeepL: no credit and a refused key are told plainly; an error in the stream ends it', async () => {
    for (const [status, code] of [[456, 'out_of_credit'], [403, 'refused']]) {
        const relay = new DeepLRelay({ apiKey: 'k', api: 'https://deepl.test', sessionBody: {}, fetchImpl: deeplFetch('ws://unused', [], { 'POST /v3/voice/realtime': { status, body: { message: 'nope' } } }) });
        const failed = next(relay, 'error');
        await relay.start();
        const [error] = await failed;
        assert.equal(error.code, code);
        assert.match(error.message, /DeepL/);
    }
    const service = await fakeService(({ socket }) => {
        socket.send(JSON.stringify({ error: { request_type: 'source_media_chunk', error_code: 400, reason_code: 4000403, error_message: 'Audio format not supported' } }));
    });
    const relay = new DeepLRelay({ apiKey: 'k', api: 'https://deepl.test', sessionBody: {}, fetchImpl: deeplFetch(service.url, []) });
    const failed = next(relay, 'error');
    const ended = next(relay, 'end');
    await relay.start();
    assert.match((await failed)[0].message, /Audio format not supported/);
    await ended;
    assert.equal(service.connections.length, 1, 'not reopened');
    await service.close();
});

test('a DeepL glossary is made once per word list, and the old one is deleted', async () => {
    const calls = [];
    let made = 0;
    const fetchImpl = async (url, init = {}) => {
        const { pathname } = new URL(url);
        calls.push(`${init.method} ${pathname}`);
        if (init.method === 'GET') return new Response(JSON.stringify({ glossaries: [{ glossary_id: 'old', name: 'Lingua Franca · english' }, { glossary_id: 'other', name: 'Someone else' }] }));
        if (init.method === 'POST') { made += 1; return new Response(JSON.stringify({ glossary_id: `new-${made}` }), { status: 201 }); }
        return new Response(null, { status: 204 });
    };
    const cache = new Map();
    const options = { apiKey: 'k', api: 'https://deepl.test', fetchImpl, cache, channelId: 'english', sourceLang: 'ru', targetLang: 'en' };
    assert.equal(await deeplGlossary({ ...options, entries: '' }), '');
    assert.equal(await deeplGlossary({ ...options, entries: 'Иисус\tJesus' }), 'new-1');
    assert.equal(await deeplGlossary({ ...options, entries: 'Иисус\tJesus' }), 'new-1', 'reused');
    assert.deepEqual(calls, ['GET /v3/glossaries', 'DELETE /v3/glossaries/old', 'POST /v3/glossaries']);
    assert.equal(await deeplGlossary({ ...options, entries: 'Бог\tGod' }), 'new-2');
});
