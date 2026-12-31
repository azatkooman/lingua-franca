<p align="center"><img src="docs/branding/banner.png" alt="Lingua Franca: real-time interpretation for any event" width="840"></p>

# Lingua Franca

Local-network simultaneous interpretation for any kind of event: conferences, meetings, services, seminars and more. One computer (Windows or Mac) takes the audio from the mixer or a microphone and has it interpreted live, by a human interpreter or by an AI service (OpenAI, Google Gemini or DeepL). Each language goes out as its own audio channel, and listeners join on their own phones by scanning a QR code. They install nothing.

## Download

Get the newest version for [Windows](https://azatkooman.org/download/lingua-franca/windows) or [Mac](https://azatkooman.org/download/lingua-franca/mac), or pick a file on the [Releases](https://github.com/azatkooman/lingua-franca/releases/latest) page. The Windows version needs 64-bit Windows. The Mac version needs an Apple chip (M1 or newer).

Neither file is signed with a paid certificate yet, so both systems warn you the first time:

- **Windows:** SmartScreen shows a warning. Click **More info**, then **Run anyway**.
- **Mac:** macOS says the app is damaged. It is not. Drag it to Applications, open Terminal and paste this line, then open the app as usual:

  ```bash
  xattr -dr com.apple.quarantine "/Applications/Lingua Franca.app"
  ```

Then follow [First service](#first-service). To install a newer version, install it over the old one; your settings are kept.

## Modes

- **Human:** publishes an interpreter's microphone directly over the local WebRTC SFU. On the operator's computer, **Also broadcast the original speech on its own channel** puts the speaker's voice from a second input (for example the cable from the sound desk) on the source channel, tagged **Original** for listeners. The interpreter's mute button leaves the original playing. If the interpreter uses a phone, simply start the computer on the original channel instead.
- **AI:** translates the source into each target channel with the AI service set for that channel (below): OpenAI GPT-Live, Google Gemini Live Translate or DeepL Voice. It republishes each translated audio track through the local SFU and sends synchronized captions. If a connection drops, the app rebuilds it on its own for about two minutes; listeners hear silence instead of being disconnected while it does.

In AI mode the operator can also broadcast the original speech, with captions in the original language, on the source language's channel (**Also broadcast the original speech** on the broadcast screen, on by default). Listeners who speak that language can then follow along on their phones too.

Human mode is the fallback if the internet or the AI service is unavailable. (An earlier text fallback built on browser speech recognition plus Gemini or MyMemory was removed: speech recognition does not work inside the desktop app, and it needed the internet anyway. Settings from it, including the Gemini key it saved, are deleted from the settings file on first launch. The Gemini key you add in Admin today is separate and is kept.)

## Listener screen

Listeners scan the QR code, see the event name and dates, pick a language and tap **Tap to listen**. While listening:

- **Live captions** (AI channels): a scrolling transcript that follows the newest line and highlights it. Scrolling up to reread pauses it, and **Jump to latest** brings it back. A phone that joins late gets the last few sentences straight away.
- **Original text**: on translation channels, a second box under the translation with the speaker's own words, shown from the start and filled in as they speak. The listener can hide it. When AI mode also broadcasts the original speech, that channel is tagged **Original** in the list and its captions are labelled **Original speech**.
- **Text size**: the **A** button cycles medium, large and small.
- **Full screen**: a reading view with large text and a small bar for status, text size, mute and exit.
- **Only live channels are listed** once the service is on air. The channel list holds every language the event may use (AI mode needs the source language as a channel), but in a human-interpreted service the source channel carries nothing, so it is hidden instead of offering silence. Before anything is on air all channels are shown, so people can choose early. With one channel on air it is already selected. A channel opened from a QR link, and the channel being listened to, always stay in the list.
- **Switch language** with the tabs at the top, without going back.
- **Status**: Live, Waiting for the speaker, Connecting, or Reconnecting.
- **Sound**: mute, a level meter and a volume control under **Sound**. On Android the volume goes up to 200%, to make quiet speech louder. iPhones only allow the hardware buttons, so the screen says so. Headphones take over automatically when plugged in.
- **Android playback**: Chrome on Android plays WebRTC audio from a media element through the phone's call path: quieter, following the call volume, and capped at 100%. Android listeners therefore hear the audio through Web Audio with a gain stage (up to 200%, with a limiter), while a muted element keeps Chrome decoding the stream (Chrome decodes received audio only while an element plays it). If that fails the page falls back to the normal player. Add `&playback=element` to a listener link to force the old way, or `&playback=direct` to try the new one on another browser.
- **Silent-stream recovery**: a phone that stops receiving audio for about five seconds while the speaker is not muted reconnects on its own.
- The screen is kept on while listening, on both links: the browser's wake lock on HTTPS, and on the plain link a tiny muted video that phones treat as playing ([NoSleep.js](https://github.com/richtr/NoSleep.js)). Text size, the original-text choice and the volume are remembered on each phone.

Every screen has a help button (a question mark) with the organiser's contacts (set in Admin, hidden when empty), the **RU / KK / EN** interface switch, and a light / dark / system theme switch. The Kazakh text has not yet been reviewed by a native speaker.

**Channel languages.** When adding a channel, choose its language from the list (names are shown in the interface language, with each language's own name), or under **Other** type a code. Typing a name such as "Chinese", "Китайский" or "中文" picks the language by itself. The AI translator is told which language to speak from the channel's code, so codes are checked: a made-up code is refused, a country code typed by mistake (`cn`, `jp`, `kz`) becomes its language (`zh`, `ja`, `kk`), and a code that means something other than the channel's name (`ch` is Chamorro, not Chinese) is flagged in the list with a one-click fix. When the code and the name disagree, the translator is told the language the name says.

## Operator tools

**Admin is split into five tabs** so a setting is easy to find: **Service** (Live now, the pre-service check, the listener QR code and poster, phone interpreter links), **Languages and event** (channels, event, contact, the phones' default language), **AI translation** (the service and word list for each channel, API keys, OpenAI credit, budget, silence pause, voice, instructions and notes), **Recordings**, and **Setup** (system status, link for listener phones, restart, PIN, trusted certificate, network adapter). A dot on a tab means something inside needs attention: orange for low OpenAI credit or a channel whose language looks wrong, red for credit used up or a system problem. The open tab is kept in the address (`/admin#ai`), so a refresh stays on it, and unsaved text in a tab is kept when switching to another.

**Live now** (the Service tab in Admin) refreshes every few seconds: each channel's state (off air, interpreter, AI translation or original, and for how long), whether it is muted or being recorded, how many phones are listening now and the most at once, and the total. When AI translation has run it also shows the time used and a rough cost, at each channel's own service price. The bill from each service has the exact amount.

**Sound quality.** Under each live channel, **Live now** shows how much sound the listening phones are losing on the Wi-Fi (**Phones (Wi-Fi)**: good, or the share lost and how many phones have poor reception), and for an AI channel how the internet link to OpenAI is doing (**Internet to OpenAI**). Phones report every ten seconds: the share of sound their player had to make up because data was lost on the way, not counting pauses in the speech. Up to 1% is inaudible; from 5% small gaps can be heard. When someone says the sound breaks up, this tells you whether to look at the Wi-Fi or the internet. To ride out short Wi-Fi stalls, phones also hold half a second of audio in reserve (browsers that do not allow this, such as older iPhones, keep their own). The AI's input is sent without the browser's noise filter, which could clip quiet word endings; phone interpreters' microphones keep it.

**Alerts.** When something needs the operator now, a red banner appears at the top of every screen, and the desktop app shows a silent system notification and, on Windows, flashes its taskbar button. It is silent on purpose: this computer's sound may feed the PA, or be the broadcast itself. Alerts fire when an AI channel gives up reconnecting, an audio input stops sending sound, two or more phones on a channel tap **Can't hear?** within two minutes, and the AI budget reaches 80% and 100%.

**Can't hear?** On a listener phone this button tells the operator (counted once per phone on **Live now**), reconnects straight away, and shows the listener what to check.

**Phone interpreters.** **Live now** shows when a phone interpreter's access ends, with **+2 h** to extend it; the phone warns its interpreter 15 minutes before. Two interpreters can take turns on one channel: the next one starts, is offered **Ask to take over**, and the one on air taps **Hand over now**. Listeners reconnect in about a second.

**AI service for each channel** (Admin, AI translation). Each channel picks who translates into it:

| | OpenAI GPT-Live | Google Gemini Live Translate | DeepL Voice |
|---|---|---|---|
| Rough price, per minute per channel | $0.05 | about $0.037 | about $0.07 (about EUR 3.93 an hour) |
| Kazakh | yes | yes | no, neither heard nor spoken |
| Instructions and notes | all of them | instructions, word list and the first 3,000 characters of the notes | word list only (as a DeepL glossary) |
| Voice | the one chosen in Admin | the speaker's own | one close to the speaker's |
| Key | OpenAI API key | Google AI Studio key, on a project with billing on | DeepL API key on a paid plan (Voice is not in the free plan) |

Each channel also has a **Word list**, one `term = translation` per line (`=`, `->`, `→` or a tab between). DeepL gets it as a glossary, made on its account when the list changes and replaced, never piled up; OpenAI and Gemini are told to follow it. Gemini and DeepL go through this app's server (`/api/realtime/relay`, a WebSocket for signed-in operators only): the screen sends the speech as 16 kHz PCM, the server holds the key and talks to the service (`lib/voice-relay.cjs`), and the translated speech and captions come back the same way. Both services drop connections on purpose (Gemini about every ten minutes, DeepL whenever it likes); the server reconnects and carries the session on (Gemini's session resumption, DeepL's reconnect token), so the screen only sees a drop it cannot recover from. A channel set to a service that cannot speak its language is flagged in Admin and the pre-service check, and refused when the broadcast starts. **Test** next to each key connects to the service without sending speech. The dashboard's cost and the budget warning price each channel at its own service's rate; only OpenAI channels come off the **OpenAI credit left** estimate. As of 1.12.0, Gemini and DeepL have not been tried against the real services, so do a short trial broadcast first.

**OpenAI translator** (in Admin). Channels set to OpenAI use `gpt-live-1.1` (1.10 and earlier used `gpt-live-1`), the voice model of the ChatGPT app, with OpenAI's interpreter prompt: it listens and speaks at the same time, in one fixed **Voice** for the whole service, and translates phrases as they arrive (about $0.05 a minute per language). On long nonstop speech it can fall several seconds behind. The screen's WebRTC offer goes through this app's server (`/api/realtime/live`), which starts the session with the API key, so the key never leaves the computer; a session OpenAI ends on its own is reconnected. It reads **Instructions for the translator** (names, terms, style) and **Notes for this service** (talk or sermon outline, slide text). **Load PowerPoint or Word** reads the text and speaker notes of a `.pptx`, or the text of a `.docx` or `.txt`, into the notes for the operator to check before saving; PDFs have to be pasted. Notes are capped at 20,000 characters. **Test OpenAI** in Admin starts a real session with the saved voice and notes (OpenAI bills 15 seconds for it); the pre-service check only looks the model up, which costs nothing. Up to 1.7 the app also offered `gpt-realtime-translate` and `gpt-realtime-2.1`; both were removed after real services, as too halting and too slow.

**OpenAI credit left** (in the OpenAI card). OpenAI has no way for an app to read the account balance, so the operator copies it from OpenAI's billing page after topping up, and the app subtracts the AI time it runs (at $0.05 a minute per language). **Live now** shows "OpenAI credit left: about $X", and an alert appears when it drops below a chosen amount ($5 by default) and when it is probably used up; an operator who opens Admin later is told on sign-in. Spending is saved to the settings file about once a minute while AI runs and on quit, so a crash loses at most a minute. It only counts this app's use, so re-enter the real figure now and then; an empty value turns it off. When OpenAI itself refuses a session for lack of credit (`insufficient_quota` and similar), the operator sees "OpenAI credit has run out" instead of a connection error. **Add credit on OpenAI** opens the billing page in the system browser.

**Pause translation** (on the broadcast screen, in AI mode) closes the AI connections for songs, announcements or a break, so nothing is billed, and **Resume translation** reopens them. Listeners stay connected and hear silence, with an orange note on the broadcast screen and **AI paused** on **Live now**. It stays paused until Resume is pressed, even if there is music or speech; press it a moment before the speaker starts, since reconnecting takes a second or two. Saved instructions and notes are read again on Resume, so changes made during a service apply after a pause.

**AI budget and silence pause** (in Admin, AI translation). A budget in dollars only warns, at 80% and when reached; the translation is never stopped for it. **Pause AI during silence** (off by default) closes the AI connections after 2, 5 or 10 minutes without speech, since they bill by the minute speech or not, and reopens them when someone speaks. That loses the first second or two of speech, so leave it off for a talk with long pauses. **Reset counters** on **Live now** starts the peaks and AI time from zero for a new event.

**Recordings and transcripts** (in Admin):

- **Record the audio of every live channel** saves each broadcast as an `.opus` file on this computer: phone and desktop interpreters, every AI translation, and in AI mode the original speech, even when it is not broadcast on its own channel. In Human mode the original speech is recorded only when it is also broadcast on its own channel; otherwise it does not go through the app. To record an unbroadcast original in AI mode, switch recording on before starting the broadcast. The server writes the audio as it arrives, so a crash or power cut loses at most a second, and a recording can be downloaded while it is still running. Pauses (a muted microphone) are kept as silence, so the file keeps real time. The exception is a paused AI translation (by **Pause translation** or the silence pause): its recordings, the translations and the original speech, skip that time, so each file plays straight through with no long silent parts, and **Live now** shows **Recording paused**. Other broadcasters' recordings are not affected. Expect about 10 to 30 MB per hour for each channel (about 11 MB for one hour of speech in testing). Off by default.
- **Save the captions as text** (on by default) writes every finished caption sentence to a text file per language per day, with the time of each sentence and the original under it.
- Files are listed by day with **Download** and **Delete**, and **Open folder** shows them in Explorer or Finder. They live in `%APPDATA%\lingua-franca\recordings` on Windows and `~/Library/Application Support/lingua-franca/recordings` on a Mac.

`.opus` files play in Windows Media Player, VLC, browsers, and on phones.

**Print a QR poster** (next to **Show listener QR**) makes one printable A4 page: the event name and dates, a heading in each language on the poster, an optional Wi-Fi QR code that joins the network when scanned, and a QR code for each language with "Scan to listen" in that language. The Wi-Fi name and password stay on the operator's device. In the desktop app, **Save as PDF** saves it straight to a file named after the event (for example `QR poster - Spring Forum.pdf`); **Print** opens the system print dialog. In a browser, choose **Save as PDF** in the print window.

## Building for Windows

This is for developers. To just use the app, see [Download](#download).

Install Node.js LTS x64 and Visual Studio Build Tools with **Desktop development with C++**. Keep the project in a local Windows directory; never copy `node_modules` or `release` from a Mac.

```powershell
npm ci
npm run electron:build:win
```

The build preflight rejects ARM builds and non-Windows `mediasoup-worker` binaries. The installer is written to `release` and adds private-network firewall rules: **TCP 4173** (the secure web UI) and **TCP 4175** (the plain listener link) for `Lingua Franca.exe`, and **UDP and TCP 10000-10100** (the audio) for `resources\bin\mediasoup-worker.exe`, the separate program that actually carries the audio. (Before 1.5.4 the audio rules named the wrong program, so on a fresh computer phones could open the page but hear nothing unless someone answered a Windows prompt.)

No local toolchain? Every push and pull request also builds the installer on GitHub Actions (see [Releases](#releases)).

For development:

```powershell
npm ci
npm run electron:dev
```

The Vite dev server proxies `/api` and `/socket.io` to the Electron process, so the app behaves the same as a packaged build.

## Building for Mac

Build on a Mac:

```bash
npm run electron:build:mac
```

This packages the app, signs it, and only then wraps it in a DMG, in that order on purpose.
The script does all the signing itself and turns off electron-builder's own certificate search,
which would also pick up a personal Apple Development certificate. An unsigned arm64 bundle will
not launch at all, so building the DMG in a single pass would seal an app that cannot run.

If a **Developer ID Application** identity is in the keychain the script uses it. Otherwise it
falls back to an ad-hoc signature, which runs fine locally but is neither trusted by Gatekeeper
nor notarised. An ad-hoc build that is emailed, AirDropped or downloaded picks up a quarantine
flag and macOS will refuse to open it until the recipient clears it (see [Download](#download)).

Copying the DMG onto a machine by hand (USB, local file share) does not set that flag. For
anything wider, a paid Apple Developer account for signing and notarisation is the real fix.

## Capacity

Every WebRTC transport needs an ICE port. Lingua Franca puts all transports on a single shared port (10000), so listener capacity is bounded by CPU and Wi-Fi rather than by a port range. If that port cannot be bound at startup, the app falls back to allocating a port per transport, which limits the room to roughly 45 phones. Admin shows a warning when this happens, and restarting usually clears it.

## First service

1. Connect the computer and listener phones to the same private Wi-Fi network.
2. Connect the mixer's line output to a USB audio interface on the computer. Send a speech-only mix (the speaker's microphone, not music or room sound).
3. Launch Lingua Franca and sign in as operator. The initial PIN is `1234`; change it immediately. A PIN may be 4 to 12 digits, and longer is meaningfully harder to guess. Repeated wrong entries lock the app out for progressively longer. Changing the PIN signs out every other operator session.
4. In Admin, select the physical network adapter if the automatic address is wrong, then press **Restart app**.
5. For AI translation, open the **AI translation** tab, choose a service for each channel and add its API key. A ChatGPT subscription does not include API usage. Put names and special terms in each channel's **Word list**, then check them by ear before the service.
6. Under **Default language for phones**, choose the language phones start in (English, Russian or Kazakh). Each phone can still switch with RU / KK / EN.
   Under **Event**, enter the event name and dates; they are shown at the top of the home and listener screens. Under **Contact for listeners**, enter a name, phone, WhatsApp, Telegram or email for people who have no sound or a question. Leave every contact field empty to hide the help button.
7. Optional: listener phones need no certificate (see step 8), but interpreter phones and Admin on other devices use HTTPS. To remove the warning there too, create a free subdomain at [DuckDNS](https://www.duckdns.org), then enter the subdomain, DuckDNS token, and contact email under **Trusted phone certificate**. The app obtains a free Let's Encrypt certificate and renews it automatically once it has fewer than 30 days remaining. A still-valid certificate is reused rather than reissued, which keeps you clear of the CA's weekly duplicate-certificate limit.
8. Print a poster with **Print a QR poster**, or pick a channel under **Listener QR channel** and show its QR. Each channel has its own link. Without a trusted certificate the QR carries the **plain listener link** (`http://<computer address>:4175/listener?...`), which phones open straight away with no certificate warning, no DuckDNS and no internet. Once the DuckDNS certificate is set up, QR codes use the HTTPS link instead, which also opens without a warning and is fully secure. See [Listener link](#listener-link).
9. On the home screen, choose **Be an Interpreter** and sign in with the operator PIN (an interpreter phone uses its QR code instead). Select the mixer's USB interface or a microphone input. If the chosen input is missing (unplugged, or renamed by the system), starting fails with a clear message instead of quietly using another microphone; if it stops mid-broadcast, the screen says so. The desktop app also offers **System output / loopback** to capture whatever Windows is currently playing. Choose **Human**, or **AI** with the source and target languages (Russian to English is preselected when those channels exist), then start the broadcast.
10. Press **Sign out** in Admin when the service is over, so the next person at the computer needs the PIN.

If a human interpreter will use a phone, choose the target channel under **Phone interpreter** and create an interpreter QR. The link is valid for eight hours, can be exchanged once, and authorizes that phone to publish only the selected channel. The interpreter opens it, chooses the phone microphone, and taps **Start broadcast**. No administrator PIN is shared with the interpreter. Repeated wrong codes are rate limited the same way the operator PIN is. **End all interpreter access** in Admin cuts every interpreter session and unused code at once, and disconnects any phone that is broadcasting.

A phone cannot start broadcasting on a channel that is already live, and cannot mute or end someone else's broadcast. The operator screen can take any channel over; the broadcaster it replaces is told and stops.

The API key and PIN are never returned to listener browsers. Listener devices receive only the channel list; network configuration and diagnostics require an operator session. API keys are encrypted with the operating system's secure storage and only short-lived operator sessions may publish media or captions.

Renaming a channel keeps its identity, so a rename mid-service will not interrupt a live broadcast. Deleting a channel stops its broadcast immediately.

## Listener link

A phone only trusts certificates for public domain names, and a `192.168.x.x` address cannot get one, so HTTPS links show a certificate warning on every phone. Listening does not need HTTPS: browsers require a secure page only for microphone access, which listeners never use. So listener phones get a plain-HTTP link on **TCP 4175**:

- It opens with no warning, needs no DuckDNS and works on Wi-Fi without internet.
- The audio is still encrypted: WebRTC always encrypts media (DTLS-SRTP). Only the page and the connection setup travel unencrypted on the venue Wi-Fi.
- It serves listening only. Every sign-in, interpreter-code and operator request is refused on that port, sockets from it can never broadcast, and `/admin` and `/interpreter` redirect to HTTPS before anything can be typed.
- New Android Chrome versions (Chrome 154, October 2026, "Always use secure connections") show a one-time "not secure" warning before opening a plain-HTTP page; listeners can tap to continue. iPhones show nothing. To avoid the warning, set up the DuckDNS certificate: QR codes then use the HTTPS link, which opens without any warning everywhere. The screen still stays on on the plain link, using a silent video instead of the wake lock.

Interpreter phones and Admin stay on HTTPS (they need the microphone or a PIN). They show the certificate warning once per phone unless the DuckDNS certificate in step 7 is set up. The plain link's page and connection setup are not authenticated, so someone on the same Wi-Fi with the right tools could tamper with them; for that reason QR codes switch to HTTPS automatically once a trusted certificate is set up. Admin can choose either link under **Link for listener phones**. If TCP 4175 is taken by another program, the app still starts and Admin says so, and QR codes fall back to HTTPS.

## Pre-service checks

**Pre-service check** in Admin tests this computer in one go: the media engine, the listener link, the network adapter, the certificate, microphone permission, key storage, disk space when recording, and the keys and languages of the AI services in use. Under it, **Play test tone** beeps once a second on a channel that is off air and shows its QR: if a phone on the venue Wi-Fi hears it, phones can reach this computer through the firewall and play sound. The tone is never recorded and stops by itself after three minutes.

Before people arrive, also check that:

- If you want the audio afterwards, **Record the audio of every live channel** is on, and **Live now** shows **Recording** next to each live channel once it starts.
- SFU status reads **ready** in Admin, with no capacity warning.
- The selected IP belongs to the venue Wi-Fi adapter, not VPN/VMware/Hyper-V.
- A listener phone can open the listener QR link on the venue Wi-Fi.
- The source meter moves without clipping.
- Translation quality has been checked for names, special terms, numbers, and quotations.
- A human interpreter is ready to take over.

## Tests

```powershell
npm test
```

Unit tests for the settings, credential and session helpers in `lib/`. They run with the Node test runner and need no extra dependencies.

```powershell
npm run test:server
```

An end-to-end check of the HTTP and signalling surface with Electron stubbed out. It binds ports 4173, 4174 and 4175, so close the app first. It covers the listener/operator data split, the host allowlist, PIN and interpreter-code rate limiting, ending interpreter access, signing out other sessions on a PIN change, and that renaming a channel preserves its identity. Set `LINGUA_FRANCA_WORKER_BIN` to `node_modules\mediasoup\worker\out\Release\mediasoup-worker.exe` to also check channel ownership, operator takeover, and recovery from a media-worker crash.

## Load test

With the desktop app running:

```powershell
$env:LINGUA_FRANCA_URL='https://127.0.0.1:4173'
$env:LINGUA_FRANCA_CLIENTS='60'
npm run test:load
```

Each simulated client connects and allocates a real listener transport, so this verifies both signalling concurrency and media-port capacity. It does not replace a real Wi-Fi test with 20–50 phones and live audio.

## Troubleshooting

- **Wi-Fi drops for a moment:** broadcasting phones and the operator's screen publish again, and listening phones reconnect, on their own once the link is back.
- **The app will not start:** it now reports the reason in the window and in an error dialog instead of failing silently. The usual cause is a second copy already running, or something else holding TCP 4173 or 4174. Only one instance can run at a time; launching again focuses the existing window.
- **Worker missing or wrong format:** remove only `node_modules`, then run `npm ci` again on the system you are building for.
- **Phones cannot connect:** confirm the phones are on the same Wi-Fi and the displayed IP is correct. On Windows, also confirm the network is Private and the firewall rules exist for TCP 4173 and 4175 (Lingua Franca.exe) and UDP/TCP 10000-10100 (mediasoup-worker.exe). On a Mac, if the macOS firewall is on, allow incoming connections for Lingua Franca.
- **Certificate warning on listener phones:** make sure **Link for listener phones** in Admin is set to the plain link, then show the QR again.
- **Certificate warning on interpreter phones or Admin:** the app is still using its self-signed fallback. Complete **Trusted phone certificate** setup in Admin; a public CA cannot issue a trusted certificate directly for a private `192.168.x.x`/`10.x.x.x` address. To rehearse the setup without consuming the CA's weekly issuance budget, start the app with `LINGUA_FRANCA_ACME_STAGING=1`; staging certificates still show a warning on phones.
- **Trusted hostname does not open:** confirm the phone is on the same Wi-Fi, DuckDNS resolves to the computer's current LAN address, and TCP 4173 is allowed through the firewall. The app re-points DuckDNS at every start and whenever the computer's address changes while it is running.
- **No microphone labels:** tap the refresh button next to the input selector and allow microphone access. Some phones expose only the system-default input.
- **A speaker or virtual-cable playback endpoint is missing:** Windows exposes playback and recording endpoints separately. Select **System output / loopback** for the current Windows playback mix, or select the virtual cable's recording endpoint (usually named "Output") as the microphone input.
- **Human interpreter cannot start:** create a new interpreter QR; links are single-use and expire after eight hours. Confirm the certificate status says **trusted** on phones and the SFU status says **ready**. If the phone says the channel is already being broadcast, stop the other broadcast first.
- **A listener hears nothing on iPhone:** the listener must tap **Connect** on the phone itself; iOS only permits audio playback that begins from a tap.
- **Media engine stopped:** the worker restarts automatically; broadcasters resume publishing and listeners reconnect on their own. If Admin keeps reporting the SFU as unavailable, restart the app.
- **AI service unavailable:** the app retries a dropped connection for about two minutes and shows each attempt. If it gives up, switch to Human mode immediately.

## Branding

The mark is two speech bubbles: the original speech (white or violet) and the interpreted audio (green, with sound bars). Colors come from the app: violet `#8b5cf6`, green `#10b981`, navy `#0d0f17`. The type is Outfit.

The SVG sources live in `branding/`:

- `app-icon.svg`: the app icon at 48 px and up.
- `app-icon-small.svg`: a simplified icon for 16 to 40 px, also the browser favicon.
- `logo-mark.svg`: the bubbles alone, for dark backgrounds (in-app header, startup screen, banners).

After changing one, run `npm run icons`. It redraws every size from the vector and rewrites the Windows `.ico`, the macOS `.icns`, the installer images in `build/`, the favicons and phone icons in `public/`, and the banner and social preview in `docs/branding/`. Commit the results.

`docs/branding/social-preview.png` is the image GitHub shows when the repository link is shared. GitHub has no API for it: upload it under **Settings > General > Social preview**.

## Releases

Installers are not committed to the repository. The **Windows build** GitHub Actions workflow runs lint, the unit tests and the server smoke test, then packages the installer on every push to `main`, every pull request, and on demand (**Actions → Windows build → Run workflow**). Download it from the run's **Artifacts** section (`lingua-franca-windows-x64`) and publish it to GitHub Releases. The CI installer is unsigned, so Windows SmartScreen shows a warning on first run. The Mac DMG is built on a Mac with `npm run electron:build:mac` and added to the same release.

Every release needs one `.exe` and one `.dmg`: the download buttons on azatkooman.org look for them in the latest release.

You can also build the Windows installer locally with `npm run electron:build:win` and publish the output from `release`.

## License

Lingua Franca is open source under the [MIT License](LICENSE). The Outfit typeface has its own license, the [SIL Open Font License](src/assets/fonts/OFL.txt).
