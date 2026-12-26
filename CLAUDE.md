# CLAUDE.md

Lingua Franca is an Electron app that broadcasts live interpretation over local Wi-Fi. One computer runs it, and listeners join on their phones. It is used in real services, so reliability comes before new features. `README.md` describes every feature in detail: read the part you are changing.

## Layout

- `main.cjs`: Electron main process, plus the Express, Socket.IO and mediasoup server.
- `lib/*.cjs`: server helpers (settings, security, recordings, AI services). Each `*.test.cjs` sits next to them.
- `src/`: React 19 and Vite screens. `pages/` has Home, Admin, Interpreter, Listener and Poster. `lib/` has the client services.
- `scripts/`: builds, server checks, load test, icons.
- Ports: 4173 HTTPS for all screens, 4174 plain HTTP on loopback only, 4175 plain HTTP for listeners only, 10000-10100 for audio.

## Checks

Run these before saying a change is done:

```bash
npm run lint
npm test
npm run build
npm run test:server
LINGUA_FRANCA_WORKER_BIN="$PWD/node_modules/mediasoup/worker/out/Release/mediasoup-worker" npm run test:server
```

- `test:server` binds the real ports, so the app must be closed. If the user has it open, ask before quitting it.
- The last command also checks the media engine. CI runs that version on Windows.
- `npm run electron:dev` runs the app with live reload.
- The tests use stand-ins for OpenAI, Gemini and DeepL. Never say a real service was tested unless it was.

## Rules

- **Screen text** lives in `src/lib/i18n.ts` in English, Russian and Kazakh. Add every new key to all three.
- **Keys and PINs** never reach a listener's browser. Services are called from the server, and API keys are stored encrypted.
- **Port 4175 is for listening only.** Never allow sign-in, broadcasting or admin requests on it.
- **Worklets and scripts** must be real files in `public/`, not blob URLs. The page's security policy blocks blobs.
- **Channel ids stay the same** when a channel is renamed, so a live broadcast is not cut off.
- **Saved settings** must survive an update. Give new settings a default in `lib/settings.cjs` and test old files.
- **New runtime files** outside `dist`, `lib` and `desktop` must be added to `build.files` in `package.json`, or the packaged app will not have them.
- **README:** update it in the same change when behavior changes.
- The app is offered for Windows and for Macs with an Apple chip. CI builds and tests only the Windows version, so test the Mac build by hand before a release.

## Git

- Work on a branch from fresh `main`: `feature/...`, `fix/...`, `docs/...`.
- Commit titles look like `feat: ...`, `fix: ...`, `chore: release X.Y.Z`.
- Do not push, merge or publish unless the user asks.

## Releasing

Only when the user asks, for example "merge it and publish v1.13.0 for mac and pc".

1. Run all the checks above. Then `npm version X.Y.Z --no-git-tag-version` and commit `chore: release X.Y.Z`.
2. Push the branch and open a pull request.
3. Run `npm run electron:build:mac`. Check that the user's own copy is closed, then open the built app, confirm the version and that `http://127.0.0.1:4174` answers, and quit it.
4. Wait for the pull request's **Windows build** check to pass, then merge with a merge commit.
5. Create a draft GitHub release `vX.Y.Z` on the merge commit, with the DMG from `release/`.
6. Wait for the **Windows build** run on `main`. Download its `lingua-franca-windows-x64` artifact and add the installer to the draft.
7. Add the SHA-256 of both files to the notes, then publish it as Latest.

Both files must be built from the code being released. If the branch changes after the Mac build, build it again.

Release notes follow the previous release: a short intro, "Before you install", "On a Mac", "Why", "What changed", "Verified", "Not verified", SHA-256. List what was not tested, such as a real Windows install or a real AI service.
