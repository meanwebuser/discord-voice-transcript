# DAVE voice receive

**DAVE receive test date: June 20, 2026.**

Craig with the Dysnomia Eris fork is the supported voice receive stack in
this project. It handles Discord's DAVE/MLS voice encryption and preserves
per-user Opus tracks for transcription. Stage channels do not use DAVE, while
regular voice channels may require it.

## What we tried before Craig

The investigation ran from June 18 to June 20, 2026. The Git history records
the following results before Craig+Dysnomia became the working path:

| Stack | DAVE result | Why it was rejected |
|---|---|---|
| `discord.py` + `discord-ext-voice-recv` | Handshake worked; receive was partial | Corrupted/DAVE packets were dropped, leaving unusable audio. |
| JDA 6.4.2 + `libdave-jvm` / native `libdave` | MLS handshake worked | Audio decoded as garbage. |
| DPP <PRIVATE_IP> | MLS group handshake worked | Zero audio chunks were delivered. |
| `discord.js` + `@discordjs/voice` + `@snazzah/davey` | Handshake and speaking events worked | Zero audio chunks were received. |
| Craig + Dysnomia (Eris DAVE fork) | Full per-user audio received | Working stack used by this project. |

The reference implementations for JDA, DPP, and discord.js were tested on
June 20, 2026. Those attempts are preserved in Git history even though their
temporary test files were later removed from the working tree.

## Data flow

```text
Discord voice (DAVE/MLS)
  -> Craig + Dysnomia per-user Opus tracks
  -> spec-compliant OGG reconstruction
  -> ffmpeg (16 kHz mono WAV)
  -> OpenAI-compatible /v1/audio/transcriptions
  -> per-user JSON + JSONL timeline
```

The OGG reconstruction is needed because Dysnomia's recorder format is an
internal stream container rather than a directly demuxable public OGG file.
The implementation lives in
`craig-selfhost/apps/bot/runtime-overrides/modules/transcribe.js` and is
applied after every clean Craig build.

## Proxy modes

Use `DISCORD_NETWORK_MODE=proxy` with `DISCORD_PROXY_URL` for Discord gateway,
REST, and voice WebSocket traffic. `DISCORD_NETWORK_MODE=direct` explicitly
disables ambient `HTTP_PROXY`/`HTTPS_PROXY` values. A remote Whisper endpoint
can use the separate `WHISPER_PROXY_URL`; local Whisper traffic stays direct
unless that variable is set.

## Validation

The supported checks are:

```bash
cd craig-selfhost
yarn workspace craig-bot lint
yarn workspace craig-bot test
yarn workspace craig-bot build
```

Do not commit recordings, transcripts, proxy credentials, or service logs.
