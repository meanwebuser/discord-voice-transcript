# CHANGELOG

## Unreleased — public release hardening

- Preserve project-specific Craig runtime patches across clean TypeScript builds.
- Add realtime cross-speaker timeline tests and Python transcript renderer tests.
- Add CI, root license/attribution, privacy, security, contributing, and release checklist documentation.
- Change public environment examples to safe direct-network and empty-secret defaults.
- Harden example systemd services to use an unprivileged account.

## v0.5.0 — 2026-06-24 — xray-only tunnel + per-user SOCKS5 UDP + transcript download

### Changed
- **Tunnel: removed sing-box + TUN + gvisor** (was ~340 MB RSS, now xray ~50 MB).
  - `infra/systemd/discord-whisper-lecture-tunnel.service` changed to oneshot
    (just sets up iptables, no sing-box daemon).
  - xray has two new inbounds on `:1082`: `in-doko-tcp` (`tproxy: redirect`,
    uses `SO_ORIGINAL_DST` for TCP) and `in-doko-udp` (`tproxy: tproxy`,
    uses `IP_RECVORIGDSTADDR` for UDP). Both routes → `vpn-xudp`.
  - iptables: `nat OUTPUT` REDIRECT for UID 996 TCP (excl LOCAL);
    `mangle OUTPUT` MARK 0x1 + `nat OUTPUT` REDIRECT for UID 996 UDP
    (excl LOCAL+DNS) to `:1082`.
  - sing-box config kept as `infra/network/sing-box-discord-tunnel.json.bak`.
- **DAVE voice UDP goes through SOCKS5** (not transparent proxy). Patched
  `node_modules/eris/lib/voice/VoiceConnection.js` to use SOCKS5 UDP
  ASSOCIATE via `<PRIVATE_IP>:1081` (xray `in-socks-discord-udp`).
  - Added `node_modules/eris/lib/voice/Socks5UdpSocket.js`: wraps send/recv
    with SOCKS5 UDP framing (RSV/FRAG/ATYP/ADDR/PORT).
  - Reason: xray's `followRedirect` doesn't determine original destination
    for UDP packets from iptables REDIRECT (`SO_ORIGINAL_DST` and
    `IP_RECVORIGDSTADDR` both fail in this setup), so the packet would
    be tunneled to `<PRIVATE_IP>:1082` instead of the Discord voice server.
- `craig-selfhost/config/default.js`: download links now use the configured
  local download host by default; deployments can override the domain.
- `.env`: `CRAIG_TRANSCRIBE_CHANNEL_ID` disabled (was pointing to voice
  channel `bbbbb` which can't receive messages). Transcriber now uses
  `recording.messageChannelID` — the channel where the recording widget
  already lives.
- AutoRecord `postChannelId` set to a configured text channel placeholder.
  so the autorecord widget appears in a text channel.
- `.gitignore`: generated Craig `dist/` output is excluded; builds apply the
  runtime overrides from source.

### Added
- `discord_whisper_bot/admin_web.py`: new `/rec/{id}` route serves
  Craig recordings:
  - `?key=…&transcript=1` → text/plain download with formatted transcript.
  - `?key=…` (no transcript) → audio/ogg from `craig-selfhost/rec/{id}.ogg.data`.
- Recording widget: new `### Transcript` section below `### Activity`,
  updated in real-time with `transcriptPreview` from the realtime transcriber.
- DM download message: new "Download Transcription" button between
  "Download" and "Delete recording" (`util.js:makeDownloadMessage`).

### Fixed
- `realtime_transcribe._newBuf`: initialize `packets: []` (was `undefined`
  → `Cannot read properties of undefined (reading 'push')` on every tick).
- `realtime_transcribe.finalFlush`: now returns formatted message lines
  per user (was: didn't return, so the `🎙️ Расшифровал` summary posted
  `[object Map]`). Also saves transcript to `var/craig-transcripts/{id}.jsonl`
  and updates the recording widget with the final `transcriptPreview`.

## v0.4.2 — 2026-06-22 — Split user transcript into chunks by pause

- `realtime_transcribe._emitPartial`: split new utterance boundary by
  `pauseThresholdMs` (default 4s) so each user gets a separate line
  per speaking burst instead of one concatenated line.
- `commonPrefix` deduplication: case-insensitive, snapped to previous
  word boundary. User confirmed 3-5s silence threshold works.

## v0.4.1 — 2026-06-22 — Force flush after each OggEncoder write

- `apps/bot/dist/modules/recorder/ogg.js`: `this.stream.flush()` after
  every write so the real-time reader sees fresh bytes despite Node
  `fs.WriteStream` 16 KB highWaterMark.

## v0.4.0 — 2026-06-22 — Realtime per-user transcription

- `apps/bot/dist/modules/realtime_transcribe.js`: `RealtimeTranscriber`
  class tails the `.data` file every 500 ms, groups Opus packets by
  `stream_no` (one per Discord user), calls Whisper every ≥ 3 s per
  user, posts/edits one Discord message per user with accumulated text
  chunks separated by pauses. Common-prefix dedup. 500-char hard cap
  per chunk.
- Discord posting via the same bot token (no separate webhook).
- Patched `Recording.start()` to spawn transcriber, `Recording.stop()`
  to call `finalFlush()` + purge `.data`/`.ogg`/`.header*`/`.info`/`.users`/`.log`.

## v0.3.3 — 2026-06-21 — defer slash commands in preRun

- `slashCommand.preRun`: call `ctx.defer()` so all 13 commands ACK
  within Discord's 3s window before Prisma/Redis/REST work.
- Bulk-registered 13 Craig slash commands via `PUT /applications/{id}/guilds/{id}/commands`
  (deleted the old Python `/start`, `/pause`, `/status`, `/stop`, `/update`,
  `/unpause`, `/diag` via API).

## v0.3.0 — 2026-06-20 — In-Craig per-user transcriber

### Changed
- **Removed the Python `craig_transcriber` daemon entirely.** Transcription is now
  inside Craig itself, triggered by `Recording.stop()`.
- Per-user (not mono mix): Dysnomia writes one OGG stream per user track
  (different `stream_no` values in the same `.data` file). The new
  `transcribe.js` module splits by `stream_no`, so each Discord user gets
  their own transcript.

### Added
- `craig-selfhost/apps/bot/dist/modules/transcribe.js`: OggBuilder in JS
  (OGG CRC32 + correct segment table), `parseOggPacketsByStream`, ffmpeg
  → 16 kHz mono WAV, HTTP POST to `WHISPER_BASE_URL` with multipart,
  per-user JSON transcripts in `CRAIG_TRANSCRIBE_OUT_DIR`, optional
  Discord webhook. Survives Craig's CRC-broken OGG without depending on
  ffmpeg's strict demuxer.
- Patched `craig-selfhost/apps/bot/dist/modules/recorder/recording.js`:
  `await writer?.end()` is now followed by `transcribeRecording(this)`.
- Env vars: `WHISPER_BASE_URL`, `WHISPER_API_KEY`, `WHISPER_MODEL`,
  `WHISPER_LANGUAGE`, `CRAIG_REC_DIR`, `CRAIG_TRANSCRIBE_OUT_DIR`,
  `CRAIG_TRANSCRIBE_MIN_SECONDS` (default 1.0), `CRAIG_TRANSCRIBE_WEBHOOK`,
  `CRAIG_TRANSCRIBE_ENABLED=0` to disable.

### Removed
- `discord_whisper_bot/craig_transcriber/` (entire package, 596 lines).
- `infra/systemd/discord-whisper-lecture-craig-transcriber.service`.

## v0.2.0 — 2026-06-20 — DAVE receive via Craig+Dysnomia

### Added
- **Self-hosted Craig** (`craig-selfhost/`) with Dysnomia DAVE fork of Eris. First
  working DAVE voice receive in production (June 2026).
- **`discord_whisper_bot.craig_transcriber`** daemon: watches `craig-selfhost/rec/*.ogg.data`,
  rebuilds spec-compliant OGG (Dysnomia writes broken zlib CRC32 + over-allocated segment table),
  ffmpeg → 16 kHz mono WAV, POST to local Whisper. JSONL transcripts in `var/craig-transcripts/`.
- **`docs/DAVE-RESEARCH.md`** — full history of DAVE attempts (5 stacks tested, only Craig works).
- **`infra/systemd/discord-whisper-lecture-craig.service`** and **`-transcriber.service`**.
- Patches to Craig/Dysnomia:
  - `config/default.js`: token, app_id, redis, status from env
  - `apps/bot/dist/modules/autorecord.js`: skip `features.includes('auto')` reward gate
  - `apps/bot/dist/modules/recorder/index.js`: `onReady` triggers `autorecord.checkAutorecord` for
    our test channel so recording starts even if user was already in voice at bot startup
  - `apps/bot/dist/bot.js` + `node_modules/eris/lib/voice/VoiceConnection.js`: `socketOptions:
    { keepAlive: true, keepAliveInitialDelay: 30000 }` to stop TUN from dropping idle WS
  - System-level TCP keepalive: `60s time / 10s interval / 6 probes`
- Test recordings: `var/dave-output/craig-dysnomia-2026-06-20{,-2}.{wav,ogg,txt}`.
  User confirmed: *"пишет бот наши слова"*, *"два три четыре пять ты не записываешь я услышал ты подключился"*.

### Changed
- `AGENTS.md` — full project overview rewritten.
- `tunnel.log` truncated from 10 GB (was spamming all UDP).

### Removed
- `discord_whisper_bot/*.bak.*` and `sink.py.bak.*` (20 files)
- `infra/systemd/*.bak.*` (5 files)
- `dave-test/{recordings,target,tmp}/` — kept source/MANIFEST as reference

## v0.1.0 — 2026-06-19 — Initial DAVE investigation

- discord.py + discord-ext-voice-recv on DAVE channel `bbbbb`:
  - 44–47% Opus decode errors (`OpusError: corrupted stream`)
  - Added `SAVE_AUDIO_CHUNKS=1` and `decoder.decode(None, fec=False)` PLC fallback in `sink.py`
  - Reconstructed WAVs in `var/dave-output/cycle-{2,5,6}*.wav`
- `admin_web.py`: public `/files/<name>.wav` + authenticated `/sessions/<id>/audio/<file>.wav`
- `python-multipart>=0.0.9` dep
- Admin user `admin/admin` in `var/db.sqlite`
- `dave-test/MANIFEST.md` documenting 4 failed DAVE stacks
- Local admin web + Authentik SSO via nginx reverse proxy
