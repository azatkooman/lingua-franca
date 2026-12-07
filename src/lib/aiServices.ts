// The AI services a channel can be translated by, as the operator's screens need them: names,
// whether a key is saved, and which languages each one can speak (mirrors lib/ai-services.cjs).
import type { AdminSettings, AiService, Language } from './SettingsService';

export const AI_SERVICES: AiService[] = ['openai', 'gemini', 'deepl'];

export const SERVICE_LABELS: Record<AiService, string> = { openai: 'OpenAI', gemini: 'Google Gemini', deepl: 'DeepL' };

/** Rough price a minute per language, as in lib/ai-services.cjs. */
export const SERVICE_PRICES: Record<AiService, number> = { openai: 0.05, gemini: 0.0368, deepl: 0.07 };

export const serviceOf = (language: Pick<Language, 'aiService'>): AiService => language.aiService ?? 'openai';

export function serviceConfigured(admin: AdminSettings | null | undefined, service: AiService) {
    if (service === 'gemini') return Boolean(admin?.geminiConfigured);
    if (service === 'deepl') return Boolean(admin?.deeplConfigured);
    return Boolean(admin?.openaiConfigured);
}

const GEMINI_LANGUAGES = new Set([
    'af', 'ak', 'sq', 'am', 'ar', 'hy', 'az', 'eu', 'be', 'bn', 'bg', 'my', 'ca', 'zh', 'hr', 'cs', 'da', 'nl',
    'en', 'et', 'fil', 'fi', 'fr', 'gl', 'ka', 'de', 'el', 'gu', 'ha', 'he', 'hi', 'hu', 'is', 'id', 'it',
    'ja', 'jv', 'kn', 'kk', 'km', 'rw', 'ko', 'lo', 'lv', 'lt', 'mk', 'ms', 'ml', 'mr', 'mn', 'ne', 'no', 'nb',
    'fa', 'pl', 'pt', 'pa', 'ro', 'ru', 'sr', 'sd', 'si', 'sk', 'sl', 'es', 'su', 'sw', 'sv', 'ta', 'te', 'th',
    'tr', 'uk', 'ur', 'uz', 'vi', 'zu',
]);
const DEEPL_SPEECH_LANGUAGES = new Set([
    'ar', 'bg', 'ca', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'gl', 'he', 'hi', 'hr', 'hu', 'id', 'it',
    'ja', 'ko', 'ms', 'nb', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv', 'ta', 'th', 'tl', 'tr', 'uk', 'vi', 'zh',
]);

/** Whether a service can speak a channel's language. OpenAI publishes no list, so it always can. */
export function serviceSpeaks(service: AiService, language: Language, admin?: AdminSettings | null) {
    const code = (admin?.languageChecks?.[language.id]?.suggestion || language.code || '').toLowerCase().split('-')[0];
    if (service === 'gemini') return GEMINI_LANGUAGES.has(code);
    if (service === 'deepl') return DEEPL_SPEECH_LANGUAGES.has(code);
    return true;
}
