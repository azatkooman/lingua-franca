const test = require('node:test');
const assert = require('node:assert/strict');
const {
    channelCode, deeplGlossaryTarget, deeplSessionRequest, geminiCode, geminiSetup, glossaryEntries, parseTerms, servicePrice,
    termsInstruction, unsupportedSide,
} = require('./ai-services.cjs');
const { buildLiveInstructions } = require('./ai-instructions.cjs');

const russian = { id: 'russian', name: 'Русский', code: 'ru' };
const kazakh = { id: 'kazakh', name: 'Қазақша', code: 'kk' };
const english = { id: 'english', name: 'English', code: 'en' };
const traditional = { id: 'chinese', name: '繁體中文', code: 'zh-hant' };

test('a word list is read one pair a line, with =, an arrow or a tab between', () => {
    const terms = parseTerms('Иисус = Jesus\nБог -> God\n  Пастор Иван  →  Pastor Ivan \nДух\tSpirit\nhalf line\n= no source\nиисус = again\n\n');
    assert.deepEqual(terms, [
        { source: 'Иисус', target: 'Jesus' },
        { source: 'Бог', target: 'God' },
        { source: 'Пастор Иван', target: 'Pastor Ivan' },
        { source: 'Дух', target: 'Spirit' },
    ]);
    assert.deepEqual(parseTerms(''), []);
});

test('the word list reaches OpenAI and Gemini as instructions and DeepL as glossary entries', () => {
    const terms = parseTerms('Иисус = Jesus');
    assert.equal(termsInstruction([]), '');
    assert.match(termsInstruction(terms), /"Иисус" → "Jesus"/);
    assert.match(buildLiveInstructions({ sourceLanguage: russian, targetLanguage: english, terms }), /"Иисус" → "Jesus"/);
    assert.equal(glossaryEntries(parseTerms('Иисус = Jesus\nБог = God')), 'Иисус\tJesus\nБог\tGod');
});

test('each service is priced at its own rate', () => {
    assert.equal(servicePrice('openai'), 0.05);
    assert.equal(servicePrice('gemini'), 0.0368);
    assert.equal(servicePrice('deepl'), 0.07);
    assert.equal(servicePrice('unknown'), 0.05);
});

test('DeepL cannot speak or hear Kazakh; Gemini and OpenAI can', () => {
    assert.equal(unsupportedSide('deepl', russian, kazakh), 'target');
    assert.equal(unsupportedSide('deepl', kazakh, russian), 'source');
    assert.equal(unsupportedSide('deepl', russian, english), null);
    assert.equal(unsupportedSide('gemini', russian, kazakh), null);
    assert.equal(unsupportedSide('openai', kazakh, { name: 'Klingon', code: 'tlh' }), null);
    // A channel whose code disagrees with its name is judged by its name.
    assert.equal(unsupportedSide('deepl', russian, { name: 'Қазақша', code: 'en' }), 'target');
});

test('language codes are spelled the way each service wants them', () => {
    assert.equal(channelCode(traditional), 'zh-hant');
    assert.equal(geminiCode(traditional), 'zh-Hant');
    assert.equal(geminiCode({ name: 'Chinese', code: 'zh' }), 'zh-Hans');
    assert.equal(geminiCode(kazakh), 'kk');
    assert.equal(deeplSessionRequest({ source: russian, target: traditional }).target_languages[0], 'zh-HANT');
    assert.equal(deeplGlossaryTarget(traditional), 'zh-Hant');
});

test('Gemini is set up to translate continuously, with captions and a long session', () => {
    const { setup } = geminiSetup({ target: kazakh, instructions: 'Formal register.', notes: 'x'.repeat(10_000), terms: parseTerms('Иисус = Иса') });
    assert.equal(setup.model, 'models/gemini-4-live-translate');
    assert.deepEqual(setup.generationConfig, { responseModalities: ['AUDIO'], translationConfig: { targetLanguageCode: 'kk', echoTargetLanguage: true } });
    assert.deepEqual([setup.inputAudioTranscription, setup.outputAudioTranscription], [{}, {}]);
    const text = setup.systemInstruction.parts[0].text;
    assert.match(text, /into Kazakh/);
    assert.match(text, /Formal register\./);
    assert.match(text, /"Иисус" → "Иса"/);
    // Only the start of long notes: Gemini's context is small and fills with audio.
    assert.ok(text.length < 4000);
    assert.deepEqual(setup.sessionResumption, {});
    assert.deepEqual(setup.contextWindowCompression, { slidingWindow: {} });
    assert.deepEqual(geminiSetup({ target: kazakh, resume: 'handle-1' }).setup.sessionResumption, { handle: 'handle-1' });
    const plain = geminiSetup({ target: kazakh, resume: 'handle-1', extended: false }).setup;
    assert.equal('sessionResumption' in plain || 'contextWindowCompression' in plain, false);
    // Gemini sets its own voice (the speaker's), so no voice is sent.
    assert.equal('speechConfig' in setup.generationConfig, false);
});

test('a DeepL session hears 16 kHz PCM and speaks 24 kHz PCM in one language', () => {
    assert.deepEqual(deeplSessionRequest({ source: russian, target: english, glossaryId: 'g-1' }), {
        source_media_content_type: 'audio/pcm;encoding=s16le;rate=16000',
        source_language: 'ru',
        source_language_mode: 'auto',
        target_languages: ['en'],
        target_media_languages: ['en'],
        target_media_content_type: 'audio/pcm;encoding=s16le;rate=24000',
        target_media_voice: 'match',
        message_format: 'json',
        glossary_ids: ['g-1'],
    });
    assert.equal('glossary_ids' in deeplSessionRequest({ source: russian, target: english }), false);
});
