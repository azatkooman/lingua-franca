import { useState } from 'react';
import { Eye, EyeOff, KeyRound, Layers, Save, Trash2, Zap } from 'lucide-react';
import { settingsService, type AdminSettings, type AiService } from '../lib/SettingsService';
import { AI_SERVICES, SERVICE_LABELS, SERVICE_PRICES, serviceConfigured, serviceOf, serviceSpeaks } from '../lib/aiServices';
import { useTranslation } from '../lib/i18n';

/** Lines of a word list that hold a pair ("term = translation"). */
const termCount = (text: string) => text.split('\n').filter((line) => /\S\s*(=|=>|->|→|\t)\s*\S/.test(line)).length;

/**
 * Which AI service translates into each channel (OpenAI, Google Gemini or DeepL), each
 * channel's word list, and the Gemini and DeepL keys.
 */
export default function AiServicesCard({ settings }: { settings: AdminSettings }) {
    const { t } = useTranslation();
    // Word lists as typed, until saved, so a settings push does not wipe them.
    const [termsDraft, setTermsDraft] = useState<Record<string, string>>({});
    const [openTerms, setOpenTerms] = useState<string | null>(null);
    const [keyDraft, setKeyDraft] = useState<Record<'gemini' | 'deepl', string>>({ gemini: '', deepl: '' });
    const [showKey, setShowKey] = useState(false);
    const [message, setMessage] = useState('');
    // Shown next to what was used: the channel list or the keys.
    const [messageAt, setMessageAt] = useState<'channels' | 'keys'>('channels');
    const [busy, setBusy] = useState(false);

    const run = async (action: () => Promise<unknown>, success: string | ((result: unknown) => string), at: 'channels' | 'keys' = 'channels') => {
        setBusy(true); setMessage(''); setMessageAt(at);
        try {
            const result = await action();
            setMessage(typeof success === 'function' ? success(result) : success);
        } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
        finally { setBusy(false); }
    };

    const price = (service: AiService) => `$${SERVICE_PRICES[service].toFixed(service === 'gemini' ? 3 : 2)}`;

    return (
        <div className="card fade-in">
            <div className="card-header"><Layers size={20} /><h3>{t('ai_services_title')}</h3></div>
            <p className="text-muted">{t('ai_services_hint')}</p>
            {message && messageAt === 'channels' && <p className="text-muted" role="status">{message}</p>}

            <div className="ai-service-list">
                {settings.languages.map((language) => {
                    const service = serviceOf(language);
                    const speaks = serviceSpeaks(service, language, settings);
                    const terms = termsDraft[language.id] ?? language.aiTerms ?? '';
                    const open = openTerms === language.id;
                    return (
                        <div key={language.id} className="ai-service-row">
                            <div className="ai-service-head">
                                <label htmlFor={`ai-service-${language.id}`}><strong>{language.name}</strong></label>
                                <select id={`ai-service-${language.id}`} className="custom-select" value={service} disabled={busy}
                                    onChange={(event) => {
                                        const next = event.target.value as AiService;
                                        void run(() => settingsService.setChannelAi(language.id, { aiService: next }),
                                            t('ai_service_saved', { channel: language.name, service: SERVICE_LABELS[next] }));
                                    }}>
                                    {AI_SERVICES.map((option) => (
                                        <option key={option} value={option} disabled={option !== service && !serviceSpeaks(option, language, settings)}>
                                            {SERVICE_LABELS[option]} · {t('ai_service_price', { price: price(option) })}
                                            {serviceSpeaks(option, language, settings) ? '' : ` · ${t('ai_service_no_language')}`}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            {!speaks && <p className="language-warning" role="alert">{t('ai_service_cannot_speak', { service: SERVICE_LABELS[service], channel: language.name })}</p>}
                            {speaks && !serviceConfigured(settings, service) && (
                                <p className="address-warning">{t('ai_service_needs_key', { service: SERVICE_LABELS[service] })}</p>
                            )}
                            <button type="button" className="ai-terms-toggle" aria-expanded={open} onClick={() => setOpenTerms(open ? null : language.id)}>
                                {t('ai_terms_toggle', { count: termCount(language.aiTerms ?? '') })}
                            </button>
                            {open && (
                                <div className="ai-terms">
                                    <textarea className="custom-input" rows={5} maxLength={5000} aria-label={t('ai_terms_label', { channel: language.name })}
                                        placeholder={t('ai_terms_placeholder')} value={terms}
                                        onChange={(event) => setTermsDraft((drafts) => ({ ...drafts, [language.id]: event.target.value }))} />
                                    <p className="text-muted">{t('ai_terms_hint')}</p>
                                    <button type="button" className="btn-secondary" disabled={busy || termsDraft[language.id] === undefined} onClick={() => void run(async () => {
                                        await settingsService.setChannelAi(language.id, { aiTerms: terms });
                                        setTermsDraft((drafts) => {
                                            const rest = { ...drafts };
                                            delete rest[language.id];
                                            return rest;
                                        });
                                    }, t('ai_terms_saved', { channel: language.name }))}><Save size={18} /> {t('save')}</button>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            <h4 className="ai-keys-title"><KeyRound size={18} /> {t('ai_service_keys')}</h4>
            {message && messageAt === 'keys' && <p className="text-muted" role="status">{message}</p>}
            {(['gemini', 'deepl'] as const).map((service) => {
                const saved = serviceConfigured(settings, service);
                return (
                    <div key={service} className="ai-key-row">
                        <label htmlFor={`ai-key-${service}`}>{SERVICE_LABELS[service]}: {t('ai_key_state', { state: saved ? t('yes') : t('no') })}</label>
                        <p className="text-muted">{t(service === 'gemini' ? 'gemini_key_hint' : 'deepl_key_hint')}</p>
                        <div className="ai-key-input">
                            <input id={`ai-key-${service}`} className="custom-input" type={showKey ? 'text' : 'password'} autoComplete="off"
                                placeholder={t('ai_key_placeholder')} value={keyDraft[service]}
                                onChange={(event) => setKeyDraft((drafts) => ({ ...drafts, [service]: event.target.value }))} />
                            <button type="button" className="btn-secondary ai-key-show" aria-label={showKey ? t('hide') : t('show')} onClick={() => setShowKey(!showKey)}>
                                {showKey ? <EyeOff size={18} /> : <Eye size={18} />}
                            </button>
                        </div>
                        <div className="ai-key-actions">
                            <button type="button" className="btn-primary" disabled={busy || !keyDraft[service].trim()} onClick={() => void run(async () => {
                                await settingsService.setServiceKey(service, keyDraft[service].trim());
                                setKeyDraft((drafts) => ({ ...drafts, [service]: '' }));
                            }, t('ai_key_saved', { service: SERVICE_LABELS[service] }), 'keys')}><Save size={18} /> {t('ai_key_save')}</button>
                            {saved && (<>
                                <button type="button" className="btn-secondary" disabled={busy} onClick={() => void run(
                                    () => settingsService.testAiService(service),
                                    (result) => t('ai_key_test_passed', { service: SERVICE_LABELS[service], channel: (result as { channel: string }).channel }), 'keys',
                                )}><Zap size={18} /> {t('ai_key_test')}</button>
                                <button type="button" className="btn-secondary" disabled={busy} onClick={() => void run(
                                    () => settingsService.clearServiceKey(service), t('ai_key_removed', { service: SERVICE_LABELS[service] }), 'keys',
                                )}><Trash2 size={18} /> {t('ai_key_remove')}</button>
                            </>)}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}
