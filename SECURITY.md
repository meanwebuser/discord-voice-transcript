# Security policy

## Reporting

Please report vulnerabilities privately through GitHub Security Advisories for
this repository. Do not open a public issue containing tokens, private audio,
transcripts, credentials, or exploit details.

## Supported version

Until the first stable release, only the latest commit on the default branch is
supported. After v0.1.0, the latest tagged release will receive security fixes.

## Deployment baseline

- Run the bot and web UI as an unprivileged service account.
- Keep `.env`, recordings, transcripts, and database files non-public.
- Put the admin UI behind authentication and HTTPS.
- Use a scoped Whisper API key and rotate leaked credentials immediately.
- Review Discord permissions and avoid granting Administrator.
