# Optional speech-to-text

Craig is a recorder first. It can receive DAVE audio, write per-speaker
tracks, and stop cleanly without any speech-to-text service.

## Why STT is external

Linux has no general native speech-to-text server API that a Discord bot can
reliably call. A local model also adds large downloads, Python/PyTorch runtime
dependencies, GPU/CUDA decisions, and a separate memory budget. Those costs
should not be imposed on users who only need recording.

The integration therefore uses the small common denominator:

```text
POST /v1/audio/transcriptions
multipart/form-data: file, model, language, response_format
```

Any local or remote server implementing that OpenAI-compatible endpoint can be
used. Faster-Whisper is the default recommendation for a practical self-hosted
CPU/GPU service. Parakeet is a reasonable future adapter if a maintained
OpenAI-compatible server is selected, but it is not bundled into the Craig
image.

## Enable it

Set both values in `install.config` or the container environment, then restart
Craig:

```bash
CRAIG_TRANSCRIBE_ENABLED=1
WHISPER_BASE_URL=http://stt-host:8000/v1
WHISPER_MODEL=whisper-1
WHISPER_LANGUAGE=ru
```

When the pair is missing, `/privacy` shows transcription as unavailable and
disables its toggle. Recording remains available. This avoids silently queueing
failed HTTP requests to a nonexistent localhost service.

`WHISPER_API_KEY` is optional. `WHISPER_PROXY_URL` can be set when the STT
server is remote and only reachable through an HTTP proxy.
