# Design: Discord per-user lecture transcription

## Goal

The bot joins a Discord voice channel, receives audio with Discord user attribution, sends short per-user chunks to a local or remote OpenAI-compatible Whisper server, and writes a durable text timeline.

## Privacy / audio retention

Default behavior is intentionally audio-minimal:

1. Incoming PCM stays in memory only until a speaker chunk is closed.
2. A temporary WAV is created under `TMP_AUDIO_DIR`, default `/dev/shm/discord-whisper-lecture-bot`.
3. The WAV is posted to WhisperServer `/v1/audio/transcriptions`.
4. The WAV is deleted after ASR. If ASR fails, it is still deleted unless `KEEP_FAILED_AUDIO=1`.
5. Durable output is `meta.json`, `transcript.jsonl`, and `transcript.md`; no audio is kept by default.

## Why per-user tracks instead of mixed audio

Discord already tells us which user produced each audio packet. We preserve that instead of doing diarization after the fact.

Pipeline:

```text
Discord voice receive
  -> Sink.write(data, user)
  -> per-user in-memory PCM buffer
  -> silence or max chunk close
  -> temporary wav
  -> OpenAI-compatible Whisper server
  -> transcript.jsonl record with user_id, username, begin_s, end_s, text
  -> transcript.md sorted by time
```

## Parallel speech

Mixed audio makes simultaneous speech nearly impossible for a later LLM to untangle. This bot does not mix.

For a 3-hour lecture the AI-friendly representation is interval-based:

```text
[00:10:02.100-00:10:09.400] Teacher: main explanation
[OVERLAP with Teacher 00:10:02.100-00:10:09.400]
[00:10:04.200-00:10:06.100] Student: question fragment
```

The JSONL keeps exact `begin_s` and `end_s`. The renderer computes overlap from intervals and marks it in Markdown. A summarizer can then treat the teacher line as the main track and student lines as interruptions/questions without losing chronology.

## Chunking strategy

Chunks close on either:

- `CHUNK_SOFT_SECONDS`, default 90s: after this, flush only on silence/word boundary;
- `CHUNK_HARD_SECONDS`, default 300s: force flush if a lecturer talks continuously with no silence;
- `SILENCE_FLUSH_SECONDS`, default 1.2s: silence duration treated as a word-boundary candidate.

This avoids the V.O.L.O problem where a very long utterance can stay in memory until a pause.

## Future improvements

- Add optional word-level timestamps if WhisperServer exposes them.
- Add per-channel glossary/prompt to stabilize names and terms.
- Add post-lecture LLM pass that compresses timeline into sections while preserving overlap/question markers.
- Add small web UI for browsing sessions.

## Product-folder deployment

The deployment is intentionally visible from the project folder for mobile-first maintenance: code, systemd units, logs, sessions, and generated state are grouped in the repo. `/etc/systemd/system/discord-whisper-lecture-{bot,web}.service` must remain symlinks to `infra/systemd/` files in the repo.

The UI exposes only two Discord network choices: direct, or proxy/tunnel with one URL. Internal code parses and normalizes the URL instead of showing low-level Xray/sing-box/redsocks modes to the user.

## Discord DAVE strategy

The preferred runtime base is the latest Pycord master with `davey` installed and pinned in project dependencies. If ordinary voice channels still produce corrupted Opus under DAVE, use a Discord Stage channel for capture; Stage channels are excluded from DAVE and should remain compatible with the existing PCM-to-Whisper pipeline.

## Voice receive backend

Voice receive is implemented with `discord.py` and `discord-ext-voice-recv`. The sink requests decoded PCM (`wants_opus() == False`) and feeds `VoiceData.pcm` into `TranscriptionSession`. The bot keeps audio receive metrics in `/status` and logs first PCM packet, per-user packet counts, bytes, and no-audio warnings.
