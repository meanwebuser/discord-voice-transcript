# Craig self-host

This directory contains the Craig-based Discord voice recorder. It is the
runtime that provides DAVE receive and per-speaker tracks.

There are exactly two supported installation paths.

## 1. Docker, recommended

The host only needs Docker and Docker Compose. PostgreSQL and Redis are started
by Compose. Node.js, Python, ffmpeg, and Craig dependencies stay inside the
image.

```bash
git clone https://github.com/meanwebuser/discord-voice-transcript.git && \
  cd discord-voice-transcript/craig-selfhost && \
  cp -n install.config.example install.config && \
  DISCORD_BOT_TOKEN='paste-token-here' DISCORD_APP_ID='paste-app-id-here' \
  docker compose up -d --build
```

Useful commands:

```bash
docker compose logs -f craig
docker compose ps
docker compose restart craig
```

The default image starts only the recorder. It does not start the optional web
apps or send audio to an STT server.

## 2. Linux native

Use this when Docker is not wanted. Linux and sudo are required; the installer
handles the runtime and system dependencies.

```bash
cp install.config.example install.config
$EDITOR install.config
./install.sh
```

Required values for recording:

```text
DISCORD_BOT_TOKEN
DISCORD_APP_ID
```

`CLIENT_ID` and `CLIENT_SECRET` are only needed for the optional Craig web UI.

## Optional components

Set these in `install.config` or the container environment, then restart Craig.

| Component | Setting |
| --- | --- |
| STT | `CRAIG_TRANSCRIBE_ENABLED=1` and `WHISPER_BASE_URL=http://stt:8000/v1` |
| Dashboard, downloads, cleanup | `CRAIG_ENABLE_WEB=1` |
| Browser recording client | `CRAIG_WEBAPP_ENABLED=1` |
| Discord HTTP CONNECT proxy | `DISCORD_PROXY_URL=http://proxy:3128` |

STT is external by design. Linux has no universal native speech-to-text server
for this use case. Faster-Whisper is the recommended separate service; the
default Craig image does not download a model or require CUDA.

If STT is not configured, `/privacy` disables its transcription button. Voice
recording still works.

## Discord setup

For the project-hosted bot, an administrator can [invite it directly](https://discord.com/oauth2/authorize?client_id=1517173518276628602&permissions=68242432&scope=bot%20applications.commands)
and use `/join`, `/stop`, and `/recordings` without the optional web UI.

Create a bot at the [Discord Developer Portal](https://discord.com/developers/applications),
copy its token and Application ID, and invite it with the `bot` and
`applications.commands` scopes. Use `/join` and `/stop` in a server where the
bot can see the target voice channel.

## Data and operations

Docker volumes:

- `craig_rec`: recordings;
- `craig_transcripts`: optional transcripts;
- `db_data`: Craig database.

Recordings are not uploaded anywhere by the base recorder. Configure retention
and participant consent before running a public instance. See
[`../docs/STT.md`](../docs/STT.md) and [`../docs/DAVE-RESEARCH.md`](../docs/DAVE-RESEARCH.md).
