# Privacy and recording notice

This software records Discord voice audio and sends audio fragments to the
Whisper endpoint configured by the server operator. Operators are responsible
for obtaining any consent required by their jurisdiction and Discord server
rules.

A public deployment should clearly announce when recording/transcription
starts, identify who started it, and provide a visible stop mechanism. Access
to recordings, transcripts, the admin interface, and deletion controls must be
restricted to authorized users.

By default, deployments should minimize retention. Operators must document:

- where audio and transcripts are stored;
- which Whisper service receives audio;
- who can access or delete data;
- retention periods and backup behavior;
- how users request deletion.

Do not expose the admin UI, recordings directory, API keys, bot token, or raw
session files without authentication and transport encryption.
