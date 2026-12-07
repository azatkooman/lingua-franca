const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SETTINGS, RETIRED_SETTINGS, adminSettings, dropRetiredSettings } = require('./settings.cjs');

test('dropRetiredSettings removes the text-fallback settings, including a stored Gemini key', () => {
    const settings = dropRetiredSettings({
        languages: [], aiProvider: 'gemini', glossary: 'names',
        geminiApiKey: 'plain', geminiApiKeyEncrypted: 'cipher', openaiApiKeyEncrypted: 'keep',
    });
    for (const key of RETIRED_SETTINGS) assert.equal(key in settings, false, `${key} should be gone`);
    assert.equal(settings.openaiApiKeyEncrypted, 'keep');
});

test('new installs carry no retired settings', () => {
    for (const key of RETIRED_SETTINGS) assert.equal(key in DEFAULT_SETTINGS, false, `${key} in defaults`);
});

test('the retired text-fallback provider, Gemini key and glossary do not come back', () => {
    // 1.12 brought Gemini back as a voice service with its own key (geminiKeyEncrypted); a key
    // left from the old text fallback must not count as one.
    const payload = adminSettings({ languages: [], glossary: 'names', aiProvider: 'gemini', geminiApiKeyEncrypted: 'x' }, new Map());
    for (const key of ['aiProvider', 'glossary']) assert.equal(key in payload, false, key);
    assert.equal(payload.geminiConfigured, false);
});
