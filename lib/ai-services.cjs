// The three AI services a channel can be translated by, and what is shared between them:
// their price, which languages they can speak, the channel's word list, and the setup each
// service is sent. Pure, so it is unit tested.

const { AI_SERVICES, MAX_AI_INSTRUCTIONS, MAX_AI_TERMS, normalizeLongText } = require('./settings.cjs');
const { aiLanguageName, canonicalCode, checkLanguage } = require('./languages.cjs');

// Rough prices per minute of translated audio, per target language, for the dashboard's cost
// estimate and the budget warning. The bills are the real figures.
// - OpenAI GPT-Live: $0.05 a minute of session time, billed per second.
// - Gemini Live Translate: $3.50 per million audio tokens in and $21.00 out, at 25 tokens a
//   second, which Google puts at about $0.0368 a minute.
// - DeepL Voice: about EUR 3.93 an hour for speech to speech on the paid API plans (DeepL's
//   pricing page, December 2026; its developer docs give no price), so about $0.07 a minute.
const SERVICE_PRICES = { openai: 0.05, gemini: 0.0368, deepl: 0.07 };

const SERVICE_NAMES = { openai: 'OpenAI', gemini: 'Google Gemini', deepl: 'DeepL' };

/** The price a minute for a service, falling back to OpenAI's for anything unknown. */
const servicePrice = (service) => SERVICE_PRICES[AI_SERVICES.includes(service) ? service : 'openai'];

// What each service can speak, from their docs (December 2026). OpenAI does not publish a list
// and has handled every language asked of it, so it is not checked.
// Gemini Live Translate: any of these, as the speaker's language and as the translation.
const GEMINI_LANGUAGES = new Set([
    'af', 'ak', 'sq', 'am', 'ar', 'hy', 'az', 'eu', 'be', 'bn', 'bg', 'my', 'ca', 'zh', 'hr', 'cs', 'da', 'nl',
    'en', 'et', 'fil', 'fi', 'fr', 'gl', 'ka', 'de', 'el', 'gu', 'ha', 'he', 'hi', 'hu', 'is', 'id', 'it',
    'ja', 'jv', 'kn', 'kk', 'km', 'rw', 'ko', 'lo', 'lv', 'lt', 'mk', 'ms', 'ml', 'mr', 'mn', 'ne', 'no', 'nb',
    'fa', 'pl', 'pt', 'pa', 'ro', 'ru', 'sr', 'sd', 'si', 'sk', 'sl', 'es', 'su', 'sw', 'sv', 'ta', 'te', 'th',
    'tr', 'uk', 'ur', 'uz', 'vi', 'zu',
]);
// DeepL Voice: languages it can hear, and languages it can speak (a smaller set). No Kazakh.
const DEEPL_SOURCE_LANGUAGES = new Set([
    'ar', 'bg', 'bn', 'ca', 'cs', 'da', 'de', 'el', 'en', 'es', 'et', 'fi', 'fr', 'ga', 'gl', 'he', 'hi', 'hr',
    'hu', 'id', 'it', 'ja', 'ko', 'lt', 'lv', 'ms', 'mt', 'nb', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv',
    'ta', 'th', 'tl', 'tr', 'uk', 'vi', 'zh',
]);
const DEEPL_SPEECH_LANGUAGES = new Set([...DEEPL_SOURCE_LANGUAGES].filter((code) => !['bn', 'et', 'ga', 'lt', 'lv', 'mt'].includes(code)));

/** A channel's language code as the app understands it, corrected by its name if they disagree. */
function channelCode(language) {
    const check = checkLanguage(language);
    return canonicalCode(check.suggestion || language?.code || '') || 'en';
}
const baseCode = (code) => String(code || '').toLowerCase().split('-')[0];

/**
 * Whether a service can translate from `source` (a channel, or null when it is not known yet)
 * into `target`. Returns null when it can, or which side it cannot do: 'source' or 'target'.
 */
function unsupportedSide(service, source, target) {
    if (service === 'gemini') {
        if (!GEMINI_LANGUAGES.has(baseCode(channelCode(target)))) return 'target';
        if (source && !GEMINI_LANGUAGES.has(baseCode(channelCode(source)))) return 'source';
    }
    if (service === 'deepl') {
        if (!DEEPL_SPEECH_LANGUAGES.has(baseCode(channelCode(target)))) return 'target';
        if (source && !DEEPL_SOURCE_LANGUAGES.has(baseCode(channelCode(source)))) return 'source';
    }
    return null;
}

// Gemini names Chinese by script and Portuguese by country.
function geminiCode(language) {
    const code = channelCode(language);
    if (code === 'zh-hant' || code === 'zh-tw' || code === 'zh-hk') return 'zh-Hant';
    if (baseCode(code) === 'zh') return 'zh-Hans';
    if (code === 'pt-pt') return 'pt-PT';
    if (baseCode(code) === 'pt') return 'pt-BR';
    return baseCode(code);
}

// DeepL's speech targets spell the Chinese scripts in capitals; glossaries in title case.
function deeplTargetCode(language) {
    const code = channelCode(language);
    if (code === 'zh-hant' || code === 'zh-tw' || code === 'zh-hk') return 'zh-HANT';
    if (code === 'zh-hans' || code === 'zh-cn') return 'zh-HANS';
    if (code === 'pt-pt') return 'pt-PT';
    if (code === 'pt-br') return 'pt-BR';
    return baseCode(code);
}
const deeplGlossaryTarget = (language) => deeplTargetCode(language).replace(/^zh-HAN([ST])$/, (_match, script) => `zh-Han${script.toLowerCase()}`);

// One term per line: "Иисус = Jesus". A tab, "=>", "->" or "→" between them works too, so a
// list pasted from a spreadsheet or typed with an arrow is read the same way.
const TERM_SEPARATOR = /\s*(?:\t|=>|->|→|=)\s*/;
const MAX_TERM_LENGTH = 200;

/** The pairs in a word list; blank lines, half lines and repeats are skipped. */
function parseTerms(text) {
    const seen = new Set();
    const terms = [];
    for (const line of normalizeLongText(text, MAX_AI_TERMS).split('\n')) {
        const [rawSource, ...rest] = line.split(TERM_SEPARATOR);
        const source = String(rawSource || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TERM_LENGTH);
        const target = rest.join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TERM_LENGTH);
        if (!source || !target || seen.has(source.toLowerCase())) continue;
        seen.add(source.toLowerCase());
        terms.push({ source, target });
    }
    return terms;
}

/** The word list as lines for a model's instructions. Empty when there are no terms. */
function termsInstruction(terms) {
    if (!terms?.length) return '';
    return [
        'Always translate these words and names exactly as given:',
        ...terms.map(({ source, target }) => `- "${source}" → "${target}"`),
    ].join('\n');
}

/** The word list as DeepL glossary entries: tab-separated, one pair per line. */
const glossaryEntries = (terms) => terms.map(({ source, target }) => `${source}\t${target}`).join('\n');

// Gemini Live Translate has a 16,384-token context, which the audio fills as it goes, and Google
// warns that instructions beyond translation can make it worse. So it gets the operator's
// instructions, the word list and only the start of the service notes.
const GEMINI_NOTES_LENGTH = 3000;
const GEMINI_MODEL = 'models/gemini-4-live-translate';

function geminiInstruction({ target, instructions, notes, terms }) {
    const name = aiLanguageName(target);
    const parts = [`Translate a live church service into ${name} for listeners on headphones. When you recognise a Bible verse, use the wording of a standard ${name} Bible translation.`];
    const extra = normalizeLongText(instructions, MAX_AI_INSTRUCTIONS);
    if (extra) parts.push(extra);
    const list = termsInstruction(terms);
    if (list) parts.push(list);
    const material = normalizeLongText(notes, GEMINI_NOTES_LENGTH);
    if (material) parts.push(`Names and terms that may come up (background only, never read out):\n${material}`);
    return parts.join('\n\n');
}

/**
 * The setup message for a Gemini Live Translate connection. `resume` is the handle from the
 * last connection, so the session carries on; `extended` asks for session resumption and a
 * sliding context window, which keep a two-hour service going past Gemini's 15-minute limit.
 */
function geminiSetup({ target, instructions = '', notes = '', terms = [], resume = '', extended = true }) {
    const setup = {
        model: GEMINI_MODEL,
        systemInstruction: { parts: [{ text: geminiInstruction({ target, instructions, notes, terms }) }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        generationConfig: {
            responseModalities: ['AUDIO'],
            // Speech already in the channel's language is repeated, not dropped, as GPT-Live does.
            translationConfig: { targetLanguageCode: geminiCode(target), echoTargetLanguage: true },
        },
    };
    if (extended) {
        setup.sessionResumption = resume ? { handle: resume } : {};
        setup.contextWindowCompression = { slidingWindow: {} };
    }
    return { setup };
}

/** The body of DeepL's "request session" call for one channel. */
function deeplSessionRequest({ source, target, glossaryId = '' }) {
    const sourceCode = baseCode(channelCode(source));
    const targetCode = deeplTargetCode(target);
    const body = {
        source_media_content_type: 'audio/pcm;encoding=s16le;rate=16000',
        // A hint, not a rule: a speaker who switches language is still heard.
        source_language: sourceCode,
        source_language_mode: 'auto',
        target_languages: [targetCode],
        target_media_languages: [targetCode],
        target_media_content_type: 'audio/pcm;encoding=s16le;rate=24000',
        // A voice close to the speaker's own; DeepL falls back to a preset where it cannot.
        target_media_voice: 'match',
        message_format: 'json',
    };
    if (glossaryId) body.glossary_ids = [glossaryId];
    return body;
}

module.exports = {
    DEEPL_SOURCE_LANGUAGES,
    DEEPL_SPEECH_LANGUAGES,
    GEMINI_LANGUAGES,
    GEMINI_MODEL,
    GEMINI_NOTES_LENGTH,
    MAX_TERM_LENGTH,
    SERVICE_NAMES,
    SERVICE_PRICES,
    channelCode,
    deeplGlossaryTarget,
    deeplSessionRequest,
    deeplTargetCode,
    geminiCode,
    geminiSetup,
    glossaryEntries,
    parseTerms,
    servicePrice,
    termsInstruction,
    unsupportedSide,
};
