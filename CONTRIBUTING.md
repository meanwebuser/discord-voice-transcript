# Contributing

1. Create a focused branch and keep secrets and recordings out of commits.
2. Run Python checks: `python -m py_compile discord_whisper_bot/*.py`.
3. Run Craig checks from `craig-selfhost`: `yarn workspace craig-bot lint`,
   `yarn workspace craig-bot test`, and `yarn workspace craig-bot build`.
4. Add tests for behavior changes, especially transcript ordering, Discord
   message limits, audio segmentation, and failure handling.
5. Describe operational and privacy impact in the pull request.
