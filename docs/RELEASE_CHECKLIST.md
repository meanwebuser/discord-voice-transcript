# Public release checklist

- [ ] Fresh clone installs without local files or secrets.
- [ ] `.env.example` contains safe defaults and all required variables.
- [ ] Python compile/tests, Node lint/tests/build, and secret scan pass.
- [ ] Runtime overrides survive a clean `yarn workspace craig-bot build`.
- [ ] Bot announces recording/transcription and provides stop/delete controls.
- [ ] Retention and cleanup policy is configured and documented.
- [ ] Admin UI is non-root, authenticated, and served through HTTPS.
- [ ] PostgreSQL, Redis, Whisper, Discord, and disk health are verified.
- [ ] Version, changelog, Git tag, and GitHub release agree.
- [ ] Upgrade and rollback have been tested on a clean host.
