import { useEffect, useState, type KeyboardEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, CalendarDays, CircleDot, Cpu, CreditCard, Edit2, Globe, Languages, LifeBuoy, LogOut, Mic, Monitor, Plus, Printer, QrCode, Radio, RotateCcw, Save, Settings, ShieldAlert, Sparkles, Trash2, X, type LucideIcon } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { OPENAI_BILLING_URL, settingsService, type AdminSettings, type ContactInfo, type EventInfo, type Language } from '../lib/SettingsService';
import { desktopBridge } from '../lib/desktop';
import { LOCALES, intlLocale, useTranslation, type Locale } from '../lib/i18n';
import { useGoBack } from '../lib/navigation';
import { codeFromName, describeLanguageCode, isListedLanguage, languageOptions } from '../lib/languages';
import { isInternationalNumber } from '../lib/phoneNumbers';
import { fetchAdminHealth, listenerUrl, readPhoneLink, savePhoneLink, usesPlainLink, type HealthInfo, type PhoneLink } from '../lib/listenerLinks';
import LiveDashboard from '../components/LiveDashboard';
import PreflightCard from '../components/PreflightCard';
import AiStyleCard from '../components/AiStyleCard';
import AiServicesCard from '../components/AiServicesCard';
import { serviceOf, serviceSpeaks } from '../lib/aiServices';
import { realtimeTranslationService } from '../lib/RealtimeTranslationService';
import RecordingsCard from '../components/RecordingsCard';
import './Admin.css';

// Operators paste whatever DuckDNS showed them, which may be a full URL. Reduce it to the
// bare label the server expects rather than rejecting it.
function normaliseDuckDomain(value: string) {
    return value
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '')
        .replace(/\.duckdns\.org$/i, '')
        .toLowerCase();
}

// Admin grew to 14 cards in one column, so it is split into tabs by when each is needed:
// every service, when the event changes, AI, after the service, and almost never.
const ADMIN_TABS = ['service', 'languages', 'ai', 'recordings', 'setup'] as const;
type AdminTab = typeof ADMIN_TABS[number];
const isAdminTab = (value: string): value is AdminTab => (ADMIN_TABS as readonly string[]).includes(value);

export default function Admin() {
    const goBack = useGoBack();
    const navigate = useNavigate();
    const location = useLocation();
    const { t, locale } = useTranslation();
    // The tab lives in the address (/admin#ai), so a refresh or coming back from the poster
    // keeps it.
    const hashTab = location.hash.slice(1);
    const tab: AdminTab = isAdminTab(hashTab) ? hashTab : 'service';
    const chooseTab = (next: AdminTab) => {
        navigate({ hash: next === 'service' ? '' : next }, { replace: true });
        window.scrollTo({ top: 0 });
    };
    const [settings, setSettings] = useState<AdminSettings | null>(settingsService.getAdminSettings());
    const [health, setHealth] = useState<HealthInfo | null>(null);
    const [qrChoice, setQrChannelId] = useState('');
    const [phoneLink, setPhoneLink] = useState<PhoneLink | null>(readPhoneLink);
    const [showQr, setShowQr] = useState(false);
    const [interpreterLink, setInterpreterLink] = useState<{ url: string; code: string; channelName: string } | null>(null);
    const [interpreterChoice, setInterpreterChannelId] = useState('');
    // null until edited, so the saved values show without being copied into state.
    const [duckDomainDraft, setDuckDomain] = useState<string | null>(null);
    const [duckToken, setDuckToken] = useState('');
    const [certificateEmailDraft, setCertificateEmail] = useState<string | null>(null);
    const [editingLang, setEditingLang] = useState<Language | null>(null);
    const [languageName, setLanguageName] = useState('');
    const [languageCode, setLanguageCode] = useState('');
    const [languageDescription, setLanguageDescription] = useState('');
    // The language was chosen by hand (or comes from the channel being edited), so typing the
    // name no longer picks it; and whether the code is typed under "Other".
    const [languageChosen, setLanguageChosen] = useState(false);
    const [otherCode, setOtherCode] = useState(false);
    // The server's reading of a code typed under "Other", for codes a browser cannot name.
    const [otherCheck, setOtherCheck] = useState<{ code: string; meaning: string } | null>(null);
    const [currentPin, setCurrentPin] = useState('');
    const [newPin, setNewPin] = useState('');
    const [confirmPin, setConfirmPin] = useState('');
    const [openaiKey, setOpenaiKey] = useState('');
    const [showKey, setShowKey] = useState(false);
    // Set after a change that only takes effect on restart, so the button sits right there
    // instead of a message telling the operator to go and find the window's close button.
    const [restartNeeded, setRestartNeeded] = useState(false);
    // Drafts until saved, so a settings push from the server does not wipe what is being typed.
    const [eventDraft, setEventDraft] = useState<EventInfo | null>(null);
    const [contactDraft, setContactDraft] = useState<ContactInfo | null>(null);
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);
    // The AI budget as typed, until saved.
    const [budgetDraft, setBudgetDraft] = useState<string | null>(null);
    // The OpenAI credit left and the warning amount, as typed, until saved.
    const [balanceDraft, setBalanceDraft] = useState<string | null>(null);
    const [balanceWarnDraft, setBalanceWarnDraft] = useState<string | null>(null);

    const refreshHealth = () => fetchAdminHealth(settingsService.getAdminToken()).then(setHealth);

    useEffect(() => settingsService.subscribeAdmin(setSettings), []);
    // On a phone the tabs are a row that scrolls sideways: keep the open one in view.
    const loaded = settings !== null;
    useEffect(() => {
        const button = document.getElementById(`admin-tab-${tab}`);
        const row = button?.parentElement;
        if (!button || !row || row.scrollWidth <= row.clientWidth) return;
        const buttonBox = button.getBoundingClientRect();
        const rowBox = row.getBoundingClientRect();
        row.scrollLeft += buttonBox.left - rowBox.left - (rowBox.width - buttonBox.width) / 2;
    }, [tab, loaded]);
    // Kept current while Admin is open: a changed network address, a media engine that restarted
    // or a failed renewal used to show only after reopening the page.
    useEffect(() => {
        void refreshHealth();
        const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void refreshHealth(); }, 15_000);
        return () => window.clearInterval(timer);
    }, []);

    // A choice for a channel that has since been removed falls back to the first channel.
    const existingChannel = (id: string) => (settings?.languages.some((language) => language.id === id) ? id : settings?.languages[0]?.id ?? '');
    const qrChannelId = existingChannel(qrChoice);
    const interpreterChannelId = existingChannel(interpreterChoice);
    const duckDomain = duckDomainDraft ?? settings?.certificateHostname ?? '';
    const certificateEmail = certificateEmailDraft ?? settings?.certificateEmail ?? '';

    const run = async (action: () => Promise<unknown>, success: string) => {
        setBusy(true); setMessage('');
        try { await action(); setMessage(success); }
        catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
        finally { setBusy(false); }
    };

    const resetLanguageForm = () => {
        setEditingLang(null); setLanguageName(''); setLanguageCode(''); setLanguageDescription('');
        setLanguageChosen(false); setOtherCode(false);
    };

    // Typing a channel name such as "Chinese" or "Китайский" picks its language, until the
    // operator chooses one themselves.
    const changeLanguageName = (name: string) => {
        setLanguageName(name);
        if (languageChosen) return;
        const found = codeFromName(name, LOCALES.map((option) => option.code));
        setLanguageCode(found);
        setOtherCode(false);
    };

    const chooseLanguage = (value: string) => {
        setLanguageChosen(true);
        if (value === '__other') { setOtherCode(true); setLanguageCode(''); return; }
        setOtherCode(false);
        setLanguageCode(value);
    };

    useEffect(() => {
        if (!otherCode || !languageCode.trim() || describeLanguageCode(languageCode, locale)) return;
        const timer = window.setTimeout(() => {
            void settingsService.checkLanguageCode(languageCode, languageName)
                .then((check) => setOtherCheck({ code: languageCode, meaning: check.meaning }))
                .catch(() => undefined);
        }, 300);
        return () => window.clearTimeout(timer);
    }, [otherCode, languageCode, languageName, locale]);

    // What the chosen code means, shown under the form so a wrong one is seen before saving.
    // Null while the server is still being asked about a code typed under "Other".
    const codeMeaning: string | null = describeLanguageCode(languageCode, locale)
        || (otherCheck?.code === languageCode ? otherCheck.meaning : null);

    const saveLanguage = async () => {
        if (!languageName.trim()) return;
        if (!languageCode.trim()) { setMessage(t('lang_choose_first')); return; }
        // A code the server does not know is refused there too, with the same explanation.
        if (codeMeaning === '') { setMessage(t('lang_code_unknown', { code: languageCode })); return; }
        await run(async () => {
            if (editingLang) await settingsService.updateLanguage(editingLang.id, languageName, languageDescription, languageCode);
            else await settingsService.addLanguage(languageName, languageDescription, languageCode);
            resetLanguageForm();
        }, t('language_saved'));
    };

    const editLanguage = (language: Language) => {
        setEditingLang(language); setLanguageName(language.name); setLanguageCode(language.code); setLanguageDescription(language.description);
        setLanguageChosen(true); setOtherCode(Boolean(language.code) && !isListedLanguage(language.code));
    };

    const host = health?.publicHost || health?.localAddress;
    const plainAvailable = Boolean(health?.ports.listener);
    const usePlainLink = usesPlainLink(health, phoneLink);
    const choosePhoneLink = (next: PhoneLink) => {
        setPhoneLink(next);
        savePhoneLink(next);
    };
    const qrLanguage = settings?.languages.find((language) => language.id === qrChannelId) || null;
    const qrUrl = listenerUrl(health, phoneLink, qrChannelId);

    const createInterpreterLink = async () => {
        await run(async () => {
            if (!host || !health) throw new Error(t('network_not_ready'));
            const access = await settingsService.createInterpreterLink(interpreterChannelId);
            setInterpreterLink({
                url: `https://${host}:${health.ports.https}/interpreter?code=${access.code}`,
                code: access.code,
                channelName: access.channelName,
            });
        }, t('interpreter_link_created'));
    };

    const revokeInterpreters = async () => {
        await run(async () => {
            await settingsService.revokeInterpreterSessions();
            setInterpreterLink(null);
        }, t('interpreter_access_ended'));
    };

    const changePin = async () => {
        if (newPin !== confirmPin) { setMessage(t('pins_mismatch')); return; }
        if (!/^\d{4,12}$/.test(newPin)) { setMessage(t('pin_length')); return; }
        if (newPin === '1234') { setMessage(t('pin_not_default')); return; }
        await run(async () => {
            // Still the factory PIN: the operator just typed it to get here, so it is not asked again.
            await settingsService.setAdminPin(settings?.pinIsDefault ? '1234' : currentPin, newPin);
            setCurrentPin(''); setNewPin(''); setConfirmPin('');
        }, t('pin_changed'));
    };

    // OpenAI's billing page: through the desktop app into the system browser, or a new tab
    // when Admin is open in a browser.
    const openBilling = async () => {
        if (desktopBridge?.openOpenAiBilling) {
            const result = await desktopBridge.openOpenAiBilling();
            if (result.error) setMessage(result.error);
        } else window.open(OPENAI_BILLING_URL, '_blank', 'noopener');
    };
    const formatUsd = (value: number) => new Intl.NumberFormat(intlLocale(locale), { style: 'currency', currency: 'USD' }).format(value);

    const restartApp = async () => {
        if (!window.confirm(t('restart_confirm'))) return;
        await run(() => settingsService.restartApp(), t('restarting'));
    };

    if (!settings) return <div className="page-container admin-page">{t('loading')}</div>;

    const event: EventInfo = eventDraft ?? settings.event ?? { name: '', startDate: '', endDate: '' };
    const contact: ContactInfo = contactDraft ?? settings.contact ?? { name: '', phone: '', whatsapp: '', telegram: '', email: '' };

    const sfuText = health ? (health.sfu === 'ready' ? t('status_ready') : t('status_unavailable')) : t('status_checking');

    // A dot on a tab when something inside it needs attention, so a warning is not hidden
    // behind a tab nobody opens.
    const setupProblem = Boolean(health && (health.sfu !== 'ready' || health.sfuError || health.portMode === 'range'
        || health.addressDrift || !health.secureStorageAvailable || health.certificate.error || health.listenerPortError));
    const languagesProblem = Object.values(settings.languageChecks ?? {}).some((check) => Boolean(check?.problem));
    // A channel set to an AI service that cannot speak its language would fail when it starts.
    const aiServiceProblem = settings.languages.some((language) => !serviceSpeaks(serviceOf(language), language, settings));
    const tabs: { id: AdminTab; icon: LucideIcon; label: string; alert: 'danger' | 'warning' | null }[] = [
        { id: 'service', icon: Radio, label: t('admin_tab_service'), alert: null },
        { id: 'languages', icon: Languages, label: t('admin_tab_languages'), alert: languagesProblem ? 'warning' : null },
        { id: 'ai', icon: Sparkles, label: t('admin_tab_ai'), alert: settings.aiBalance?.level === 'empty' || aiServiceProblem ? 'danger' : settings.aiBalance?.level === 'low' ? 'warning' : null },
        { id: 'recordings', icon: CircleDot, label: t('admin_tab_recordings'), alert: null },
        { id: 'setup', icon: Settings, label: t('admin_tab_setup'), alert: setupProblem ? 'danger' : null },
    ];
    // Arrow keys move between tabs, as in any tab list.
    const tabKeys = (keyEvent: KeyboardEvent<HTMLElement>) => {
        const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[keyEvent.key];
        if (!step) return;
        keyEvent.preventDefault();
        const next = ADMIN_TABS[(ADMIN_TABS.indexOf(tab) + step + ADMIN_TABS.length) % ADMIN_TABS.length];
        chooseTab(next);
        document.getElementById(`admin-tab-${next}`)?.focus();
    };
    const panel = (id: AdminTab) => ({ id: `admin-panel-${id}`, role: 'tabpanel', 'aria-labelledby': `admin-tab-${id}`, hidden: tab !== id, className: 'admin-panel' });
    // A channel whose code means nothing, or a different language from its name: the AI
    // translator is told the language from these, so the operator is shown how to fix it.
    const LanguageWarning = ({ language }: { language: Language }) => {
        const check = settings.languageChecks?.[language.id];
        if (!check?.problem) return null;
        const suggested = check.suggestion ? describeLanguageCode(check.suggestion, locale) : '';
        return (
            <div className="language-warning" role="alert">
                <span>
                    {check.problem === 'mismatch'
                        ? t('lang_mismatch', { code: language.code, language: describeLanguageCode(language.code, locale) || check.meaning, name: language.name })
                        : t('lang_unknown_warning', { code: language.code || '?' })}
                    {' '}{check.suggestion ? '' : t('lang_edit_hint')}
                </span>
                {check.suggestion && (
                    <button type="button" className="btn-secondary" disabled={busy} onClick={() => void run(
                        () => settingsService.updateLanguage(language.id, language.name, language.description, check.suggestion!), t('language_saved'))}>
                        {t('lang_use_suggestion', { language: suggested, code: check.suggestion })}
                    </button>
                )}
            </div>
        );
    };

    const pinFields = (
        <>
            {!settings.pinIsDefault && (<>
                <label>{t('current_pin')}</label>
                <input className="custom-input" type="password" inputMode="numeric" autoComplete="current-password" maxLength={12}
                    value={currentPin} onChange={(event) => setCurrentPin(event.target.value.replace(/\D/g, '').slice(0, 12))} />
            </>)}
            <label className="mt-4">{t('new_pin')}</label>
            <input className="custom-input" type="password" inputMode="numeric" autoComplete="new-password" maxLength={12}
                value={newPin} onChange={(event) => setNewPin(event.target.value.replace(/\D/g, '').slice(0, 12))} />
            <label className="mt-4">{t('confirm_pin')}</label>
            <input className="custom-input" type="password" inputMode="numeric" autoComplete="new-password" maxLength={12}
                value={confirmPin} onChange={(event) => setConfirmPin(event.target.value.replace(/\D/g, '').slice(0, 12))} />
            <button className="btn-primary mt-4" disabled={newPin.length < 4 || (!settings.pinIsDefault && currentPin.length < 4) || busy}
                onClick={() => void changePin()}>{t('save')}</button>
        </>
    );

    const showRestart = restartNeeded || health?.portMode === 'range' || Boolean(health?.addressDrift);

    return (
        <div className="page-container admin-page">
            <header className="page-header">
                <div className="admin-header-left">
                    <button className="btn-icon" onClick={goBack} title={t('back')}><ArrowLeft size={24} /></button>
                    <h2>{t('admin_title')}</h2>
                </div>
                {/* There was no way to sign out, so a shared computer at the venue stayed signed in. */}
                <button className="btn-secondary admin-sign-out" onClick={() => void settingsService.logout()}><LogOut size={18} /> {t('sign_out')}</button>
            </header>

            {message && <div className="glass-panel" style={{ padding: '0.8rem 1rem', marginBottom: '1rem' }}>{message}</div>}

            {settings.settingsRecovery && (
                <div className="glass-panel" role="alert" style={{ padding: '0.8rem 1rem', marginBottom: '1rem', color: 'var(--danger)' }}>
                    {t(settings.settingsRecovery === 'backup' ? 'settings_recovered_backup' : 'settings_recovered_defaults')}
                </div>
            )}

            {/* Anyone in the room could guess 1234, so nothing else is usable until it changes. */}
            {settings.pinIsDefault && (
                <div className="admin-blocker" role="dialog" aria-modal="true" aria-labelledby="default-pin-title">
                    <div className="card fade-in highlight-card admin-blocker-card">
                        <div className="card-header"><ShieldAlert size={20} /><h3 id="default-pin-title">{t('default_pin_title')}</h3></div>
                        <p className="text-muted">{t('default_pin_hint')}</p>
                        {message && <p style={{ color: 'var(--danger)' }}>{message}</p>}
                        {pinFields}
                        <button className="btn-secondary mt-4" onClick={() => void settingsService.logout()}><LogOut size={18} /> {t('sign_out')}</button>
                    </div>
                </div>
            )}

            {showRestart && (
                <div className="glass-panel" style={{ padding: '0.8rem 1rem', marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
                    <span style={{ flex: 1 }}>{restartNeeded ? t('restart_needed') : (health?.addressDrift || t('port_range_warning'))}</span>
                    <button className="btn-primary" disabled={busy} onClick={() => void restartApp()}><RotateCcw size={18} /> {t('restart_app')}</button>
                </div>
            )}

            {showQr && qrUrl && (
                <div className="card fade-in highlight-card" style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 1000, width: '90%', maxWidth: 400 }}>
                    <div className="card-header"><QrCode size={20} /><h3>{t('listener_qr_title', { channel: qrLanguage?.name || '' })}</h3><button className="btn-icon-small" onClick={() => setShowQr(false)} style={{ marginLeft: 'auto' }}><X size={18} /></button></div>
                    <div className="qr-container"><div className="qr-box"><QRCodeSVG value={qrUrl} size={250} level="H" /></div><p className="text-muted">{qrUrl}</p></div>
                </div>
            )}

            {interpreterLink && (
                <div className="card fade-in highlight-card" style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 1000, width: '90%', maxWidth: 420 }}>
                    <div className="card-header"><Mic size={20} /><h3>{t('interpreter_qr_title', { channel: interpreterLink.channelName })}</h3><button className="btn-icon-small" onClick={() => setInterpreterLink(null)} style={{ marginLeft: 'auto' }}><X size={18} /></button></div>
                    <div className="qr-container"><div className="qr-box"><QRCodeSVG value={interpreterLink.url} size={250} level="H" /></div>
                        <p><strong>{t('code_label', { code: interpreterLink.code })}</strong></p><p className="text-muted">{interpreterLink.url}</p></div>
                </div>
            )}

            <div className="admin-layout">
                <nav className="admin-tabs" role="tablist" aria-label={t('admin_sections')} aria-orientation="vertical" onKeyDown={tabKeys}>
                    {tabs.map(({ id, icon: Icon, label, alert }) => (
                        <button key={id} id={`admin-tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls={`admin-panel-${id}`}
                            tabIndex={tab === id ? 0 : -1} className={`admin-tab ${tab === id ? 'active' : ''}`} onClick={() => chooseTab(id)}>
                            <Icon size={18} aria-hidden="true" />
                            <span>{label}</span>
                            {alert && <span className={`admin-tab-dot ${alert}`} role="img" aria-label={t('admin_tab_attention')} />}
                        </button>
                    ))}
                </nav>

                {/* Every tab stays mounted and is only hidden, so a half-typed draft (notes, the
                    event, a PIN) is still there when the operator comes back to it. */}
                <div className="admin-panels">
                    <section {...panel('service')}>
                        <LiveDashboard />
                        <PreflightCard settings={settings} />

                        <div className="card fade-in highlight-card">
                            <div className="card-header"><QrCode size={20} /><h3>{t('listener_link_title')}</h3></div>
                            <div className="connection-info">
                                <label>{t('listener_qr_channel')}</label>
                                <select className="custom-select" value={qrChannelId} onChange={(event) => setQrChannelId(event.target.value)}>
                                    {settings.languages.map((language) => <option key={language.id} value={language.id}>{language.name}</option>)}
                                </select>
                                <p className="text-muted"><code>{qrUrl || t('detecting_network')}</code></p>
                                {usePlainLink && health && <p className="address-warning">{t('poster_ip_warning', { address: health.localAddress })}</p>}
                                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                                    <button className="btn-primary" disabled={!qrUrl} onClick={() => setShowQr(true)}><QrCode size={18} /> {t('show_listener_qr')}</button>
                                    <button className="btn-secondary" disabled={!qrUrl} onClick={() => navigate('/admin/poster')}><Printer size={18} /> {t('poster_button')}</button>
                                </div>
                            </div>
                        </div>

                        <div className="card fade-in">
                            <div className="card-header"><Mic size={20} /><h3>{t('phone_interpreter')}</h3></div>
                            <p className="text-muted">{t('phone_interpreter_hint')}</p>
                            <select className="custom-select" value={interpreterChannelId} onChange={(event) => setInterpreterChannelId(event.target.value)}>
                                {settings.languages.map((language) => <option key={language.id} value={language.id}>{language.name}</option>)}
                            </select>
                            <button className="btn-primary mt-4" disabled={busy || !health || !interpreterChannelId} onClick={() => void createInterpreterLink()}><QrCode size={18} /> {t('create_interpreter_qr')}</button>
                            <p className="text-muted mt-4">{t('end_access_hint')}</p>
                            <button className="btn-secondary" disabled={busy} onClick={() => void revokeInterpreters()}><X size={18} /> {t('end_interpreter_access')}</button>
                        </div>
                    </section>

                    <section {...panel('languages')}>
                        <div className="card fade-in">
                            <div className="card-header"><Languages size={20} /><h3>{t('languages_title')}</h3></div>
                            <div className="add-language-form">
                                <input value={languageName} onChange={(event) => changeLanguageName(event.target.value)} placeholder={t('lang_name')} className="custom-input" />
                                <button className="btn-primary-small" onClick={saveLanguage} disabled={busy || !languageName.trim()} title={t('save')}>{editingLang ? <Save size={18} /> : <Plus size={18} />}</button>
                            </div>
                            <select className="custom-select" aria-label={t('lang_choose')} value={otherCode ? '__other' : languageCode}
                                onChange={(event) => chooseLanguage(event.target.value)}>
                                <option value="">{t('lang_choose')}</option>
                                {languageOptions(locale).map((option) => (
                                    <option key={option.code} value={option.code}>
                                        {option.native && option.native !== option.name ? `${option.name} (${option.native})` : option.name}
                                    </option>
                                ))}
                                <option value="__other">{t('lang_other_code')}</option>
                            </select>
                            {otherCode && (
                                <input value={languageCode} onChange={(event) => setLanguageCode(event.target.value.trim().slice(0, 16))}
                                    placeholder={t('iso_code_placeholder')} className="custom-input mt-4" />
                            )}
                            {languageCode && codeMeaning !== null && (
                                <p className={`language-code-hint ${codeMeaning ? '' : 'problem'}`}>
                                    {codeMeaning ? t('lang_code_means', { code: languageCode, language: codeMeaning }) : t('lang_code_unknown', { code: languageCode })}
                                </p>
                            )}
                            <input value={languageDescription} onChange={(event) => setLanguageDescription(event.target.value)} placeholder={t('lang_desc')} className="custom-input" />
                            {editingLang && <button className="btn-secondary mt-4" onClick={resetLanguageForm}>{t('cancel')}</button>}
                            <div className="language-list mt-4">
                                {settings.languages.map((language) => (
                                    <div key={language.id} className="language-item">
                                        <div>
                                            <strong>{language.name}</strong> <code>{language.code}</code>
                                            {(describeLanguageCode(language.code, locale) || settings.languageChecks?.[language.id]?.meaning) && (
                                                <span className="text-muted"> · {describeLanguageCode(language.code, locale) || settings.languageChecks?.[language.id]?.meaning}</span>
                                            )}
                                            <p className="text-muted">{language.description}</p>
                                            <LanguageWarning language={language} />
                                        </div>
                                        <div className="language-actions">
                                            <button className="btn-icon-small" onClick={() => editLanguage(language)}><Edit2 size={16} /></button>
                                            <button className="btn-icon-small danger" disabled={settings.languages.length < 2} onClick={() => void run(() => settingsService.removeLanguage(language.id), t('language_removed'))}><Trash2 size={16} /></button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>

                        <div className="card fade-in">
                            <div className="card-header"><CalendarDays size={20} /><h3>{t('event_title')}</h3></div>
                            <p className="text-muted card-hint">{t('event_hint')}</p>
                            <label>{t('event_name')}</label>
                            <input className="custom-input" maxLength={120} value={event.name}
                                onChange={(change) => setEventDraft({ ...event, name: change.target.value })} />
                            <div className="form-row mt-4">
                                <div>
                                    <label>{t('event_start')}</label>
                                    <input className="custom-input" type="date" value={event.startDate}
                                        onChange={(change) => setEventDraft({ ...event, startDate: change.target.value })} />
                                </div>
                                <div>
                                    <label>{t('event_end')}</label>
                                    <input className="custom-input" type="date" value={event.endDate} min={event.startDate || undefined}
                                        onChange={(change) => setEventDraft({ ...event, endDate: change.target.value })} />
                                </div>
                            </div>
                            <button className="btn-primary mt-4" disabled={busy || eventDraft === null} onClick={() => void run(async () => {
                                await settingsService.setEvent(event);
                                setEventDraft(null);
                            }, t('event_saved'))}><Save size={18} /> {t('save')}</button>
                        </div>

                        <div className="card fade-in">
                            <div className="card-header"><LifeBuoy size={20} /><h3>{t('contact_title')}</h3></div>
                            <p className="text-muted card-hint">{t('contact_hint')}</p>
                            <label>{t('contact_name')}</label>
                            <input className="custom-input" maxLength={80} value={contact.name}
                                onChange={(change) => setContactDraft({ ...contact, name: change.target.value })} />
                            <div className="form-row mt-4">
                                <div>
                                    <label>{t('contact_phone')}</label>
                                    <input className="custom-input" type="tel" maxLength={32} placeholder="+7 700 000 00 00" value={contact.phone}
                                        onChange={(change) => setContactDraft({ ...contact, phone: change.target.value })} />
                                </div>
                                <div>
                                    <label>{t('contact_whatsapp')}</label>
                                    <input className="custom-input" type="tel" maxLength={32} placeholder="+7 700 000 00 00" value={contact.whatsapp}
                                        onChange={(change) => setContactDraft({ ...contact, whatsapp: change.target.value })} />
                                    {contact.whatsapp.trim() && !isInternationalNumber(contact.whatsapp) && (
                                        <p className="address-warning">{t('contact_whatsapp_international')}</p>
                                    )}
                                </div>
                            </div>
                            <div className="form-row mt-4">
                                <div>
                                    <label>{t('contact_telegram')}</label>
                                    <input className="custom-input" maxLength={64} placeholder="@username" value={contact.telegram}
                                        onChange={(change) => setContactDraft({ ...contact, telegram: change.target.value })} />
                                </div>
                                <div>
                                    <label>{t('contact_email')}</label>
                                    <input className="custom-input" type="email" maxLength={120} value={contact.email}
                                        onChange={(change) => setContactDraft({ ...contact, email: change.target.value })} />
                                </div>
                            </div>
                            <button className="btn-primary mt-4" disabled={busy || contactDraft === null} onClick={() => void run(async () => {
                                await settingsService.setContact(contact);
                                setContactDraft(null);
                            }, t('contact_saved'))}><Save size={18} /> {t('save')}</button>
                        </div>

                        {/* Phones fall back to this until they pick a language themselves. It existed on the
                            server but nothing could set it, so every phone started in English. */}
                        <div className="card fade-in">
                            <div className="card-header"><Globe size={20} /><h3>{t('phone_language')}</h3></div>
                            <p className="text-muted">{t('phone_language_hint')}</p>
                            <select className="custom-select" value={settings.interfaceLanguage || 'en'} disabled={busy}
                                onChange={(event) => void run(() => settingsService.setInterfaceLanguage(event.target.value as Locale), t('phone_language_saved'))}>
                                {LOCALES.map((option) => <option key={option.code} value={option.code}>{option.name}</option>)}
                            </select>
                        </div>
                    </section>

                    <section {...panel('ai')}>
                        <AiServicesCard settings={settings} />
                        <div className="card fade-in">
                            <div className="card-header"><Cpu size={20} /><h3>{t('openai_translation')}</h3></div>
                            <p className="text-muted">{t('openai_billing_hint')}</p>
                            <p className="text-muted">{t('openai_configured', { state: settings.openaiConfigured ? t('yes') : t('no') })}</p>
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                                <input type={showKey ? 'text' : 'password'} value={openaiKey} onChange={(event) => setOpenaiKey(event.target.value)} placeholder={t('openai_key_placeholder')} className="custom-input" />
                                <button className="btn-secondary" onClick={() => setShowKey(!showKey)}>{showKey ? t('hide') : t('show')}</button>
                            </div>
                            <button className="btn-primary mt-4" disabled={!openaiKey || busy} onClick={() => void run(async () => { await settingsService.setOpenAiApiKey(openaiKey); setOpenaiKey(''); }, t('openai_key_saved'))}>{t('save_openai_key')}</button>
                            {settings.openaiConfigured && (
                                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                                    <button className="btn-secondary mt-4" disabled={busy} onClick={() => void run(
                                        // A real GPT-Live session with the saved voice and notes; OpenAI bills 15 seconds.
                                        () => realtimeTranslationService.testLiveConnection('ru', 'en'), t('openai_test_passed'))}>{t('test_openai')}</button>
                                    <button className="btn-secondary mt-4" disabled={busy} onClick={() => void run(() => settingsService.clearOpenAiApiKey(), t('openai_key_removed'))}><Trash2 size={18} /> {t('remove_openai_key')}</button>
                                </div>
                            )}

                            <label className="mt-4">{t('ai_budget_label')}</label>
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                                <input className="custom-input" type="number" min="0" step="1" inputMode="decimal" placeholder="0"
                                    value={budgetDraft ?? (settings.aiBudgetUsd ? String(settings.aiBudgetUsd) : '')}
                                    onChange={(event) => setBudgetDraft(event.target.value)} />
                                <button className="btn-secondary" disabled={busy || budgetDraft === null} onClick={() => void run(async () => {
                                    await settingsService.setAiBudget(Number(budgetDraft) || 0);
                                    setBudgetDraft(null);
                                }, t('ai_budget_saved'))}>{t('save')}</button>
                            </div>
                            <p className="text-muted">{t('ai_budget_hint')}</p>

                            <label className="mt-4">{t('ai_balance_label')}</label>
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                                <input className="custom-input" type="number" min="0" step="0.01" inputMode="decimal" placeholder="0"
                                    value={balanceDraft ?? ''} onChange={(event) => setBalanceDraft(event.target.value)} />
                                <button className="btn-secondary" disabled={busy || balanceDraft === null} onClick={() => void run(async () => {
                                    await settingsService.setAiBalance(Number(balanceDraft) || 0);
                                    setBalanceDraft(null);
                                }, t('ai_balance_saved'))}>{t('save')}</button>
                            </div>
                            {settings.aiBalance && (
                                <p className={`ai-balance-now ${settings.aiBalance.level ?? ''}`}>
                                    {t('ai_balance_now', {
                                        remaining: formatUsd(Math.max(0, settings.aiBalance.remainingUsd)),
                                        amount: formatUsd(settings.aiBalance.amountUsd),
                                        date: new Date(settings.aiBalance.setAt).toLocaleDateString(locale),
                                    })}
                                </p>
                            )}
                            <p className="text-muted">{t('ai_balance_hint')}</p>
                            <label className="mt-4">{t('ai_balance_warn_label')}</label>
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                                <input className="custom-input" type="number" min="0" step="1" inputMode="decimal" placeholder="0"
                                    value={balanceWarnDraft ?? String(settings.aiBalanceWarnUsd ?? 0)} onChange={(event) => setBalanceWarnDraft(event.target.value)} />
                                <button className="btn-secondary" disabled={busy || balanceWarnDraft === null} onClick={() => void run(async () => {
                                    await settingsService.setAiBalanceWarning(Number(balanceWarnDraft) || 0);
                                    setBalanceWarnDraft(null);
                                }, t('ai_balance_saved'))}>{t('save')}</button>
                            </div>
                            <button className="btn-secondary mt-4" onClick={() => void openBilling()}><CreditCard size={18} /> {t('ai_add_credit')}</button>

                            <label className="mt-4">{t('ai_silence_label')}</label>
                            <select className="custom-select" value={settings.aiSilencePauseMinutes} disabled={busy}
                                onChange={(event) => void run(() => settingsService.setSilencePause(Number(event.target.value)), t('ai_silence_saved'))}>
                                <option value={0}>{t('ai_silence_off')}</option>
                                {[2, 5, 10].map((minutes) => <option key={minutes} value={minutes}>{t('ai_silence_minutes', { minutes })}</option>)}
                            </select>
                            <p className="text-muted">{t('ai_silence_hint')}</p>
                        </div>

                        <AiStyleCard settings={settings} />
                    </section>

                    <section {...panel('recordings')}>
                        <RecordingsCard settings={settings} />
                    </section>

                    <section {...panel('setup')}>
                        <div className="card fade-in">
                            <div className="card-header"><Monitor size={20} /><h3>{t('system_status')}</h3></div>
                            <div className="connection-info">
                                <p>{t('media_engine')} <strong>{sfuText}</strong></p>
                                {health?.sfuError && <p style={{ color: 'var(--danger)' }}>{health.sfuError}</p>}
                                {health?.portMode === 'range' && <p style={{ color: 'var(--danger)' }}>{t('port_range_warning')}</p>}
                                {health?.addressDrift && <p style={{ color: 'var(--danger)' }}>{health.addressDrift}</p>}
                                {health && !health.secureStorageAvailable && <p style={{ color: 'var(--danger)' }}>{t('secure_storage_missing')}</p>}
                                <p>{t('certificate_label')} <strong>{health?.certificate.type === 'trusted' ? t('certificate_trusted') : t('certificate_local')}</strong></p>
                                {health?.certificate.expiresAt && <p className="text-muted">{t('expires', { date: new Date(health.certificate.expiresAt).toLocaleDateString(locale) })}</p>}
                                {health?.certificate.error && <p style={{ color: 'var(--danger)' }}>{health.certificate.error}</p>}
                                <p className="text-muted">{t('firewall_hint', { https: health?.ports.https ?? 4173, listener: health?.ports.listener ?? 4175, rtc: health?.ports.rtc ?? '10000/udp+tcp' })}</p>

                                <label className="mt-4">{t('phone_link_type')}</label>
                                <select className="custom-select" value={usePlainLink ? 'plain' : 'secure'} onChange={(event) => choosePhoneLink(event.target.value as PhoneLink)}>
                                    <option value="plain" disabled={!plainAvailable}>{t('phone_link_plain')}</option>
                                    <option value="secure">{t('phone_link_secure')}</option>
                                </select>
                                <p className="text-muted">{usePlainLink ? t('phone_link_plain_hint') : t('phone_link_secure_hint')}</p>
                                {health?.listenerPortError && (
                                    <p style={{ color: 'var(--danger)' }}>{t('listener_port_unavailable', { error: health.listenerPortError })}</p>
                                )}

                                <button className="btn-secondary mt-4" disabled={busy} onClick={() => void restartApp()}><RotateCcw size={18} /> {t('restart_app')}</button>
                            </div>
                        </div>

                        <div className="card fade-in">
                            <div className="card-header"><Save size={20} /><h3>{t('security')}</h3></div>
                            <p className="text-muted">{t('security_hint')}</p>
                            {!settings.pinIsDefault && pinFields}
                        </div>

                        <div className="card fade-in">
                            <div className="card-header"><ShieldAlert size={20} /><h3>{t('trusted_certificate')}</h3></div>
                            <p className="text-muted">{t('trusted_certificate_hint')}</p>
                            <label>{t('duckdns_subdomain')}</label>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}><input className="custom-input" value={duckDomain} onChange={(event) => setDuckDomain(normaliseDuckDomain(event.target.value))} placeholder="my-event" /><span>.duckdns.org</span></div>
                            <label className="mt-4">{t('duckdns_token')} {settings.duckDnsConfigured && <span className="text-muted">{t('token_saved')}</span>}</label>
                            <input className="custom-input" type="password" value={duckToken} onChange={(event) => setDuckToken(event.target.value)} placeholder={t('duckdns_token_placeholder')} />
                            <label className="mt-4">{t('certificate_email')}</label>
                            <input className="custom-input" type="email" value={certificateEmail} onChange={(event) => setCertificateEmail(event.target.value)} placeholder="admin@example.com" />
                            <button className="btn-primary mt-4" disabled={busy || !duckDomain || !certificateEmail || (!duckToken && !settings.duckDnsConfigured)} onClick={() => void run(async () => {
                                await settingsService.configureCertificate(duckDomain, duckToken, certificateEmail);
                                setDuckToken('');
                                await refreshHealth();
                            }, t('certificate_ready'))}><ShieldAlert size={18} /> {t('install_certificate')}</button>
                            {health?.certificate.type === 'trusted' && (
                                <button className="btn-secondary mt-4" disabled={busy} onClick={() => void run(async () => {
                                    await settingsService.useSelfSignedCertificate();
                                    await refreshHealth();
                                    setRestartNeeded(true);
                                }, t('certificate_reverted'))}>
                                    {t('stop_trusted_certificate')}
                                </button>
                            )}
                        </div>

                        <div className="card fade-in">
                            <div className="card-header"><Monitor size={20} /><h3>{t('network_adapter')}</h3></div>
                            <select className="custom-select" value={settings.preferredAddress} onChange={(event) => void run(async () => {
                                await settingsService.setPreferredAddress(event.target.value);
                                setRestartNeeded(true);
                            }, t('network_saved'))}>
                                <option value="">{t('automatic')}</option>
                                {health?.addresses.map((entry) => <option key={`${entry.name}-${entry.address}`} value={entry.address}>{entry.name}: {entry.address}</option>)}
                            </select>
                        </div>
                    </section>
                </div>
            </div>
        </div>
    );
}
