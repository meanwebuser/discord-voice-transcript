// Persistent state for an in-progress recording.
//
// Craig can be restarted (crash, deploy, OOM, system reboot) at any time
// while a recording is in flight. Without persistence, the user loses the
// recording — there's nothing in memory after restart and Discord's voice
// gateway sessions are dropped.
//
// This module writes a small JSON file under `var/run/active-recording.json`
// the moment a recording is fully connected, and removes it on clean stop.
// On startup the recorder module reads the file (if any) and tries to
// reconnect to the same channel; if it succeeds it posts a short notice
// into the text channel that started the recording, so the user knows
// "fell at HH:MM, came back at HH:MM, continuing".
//
// The file is intentionally simple — one process writes, one process reads,
// atomic on POSIX thanks to writeFile+rename. fsync is NOT used; the worst
// case is "we have a state file but the recording is gone" and the recovery
// path handles that gracefully (logs and deletes the file).

const { promises: fsp } = require('fs');
const path = require('path');

// Pick a writable location for the state file. Resolution order:
//   1. CRAIG_ACTIVE_RECORDING_FILE (absolute path, including filename)
//   2. CRAIG_STATE_DIR / active-recording.json
//   3. <cwd>/var/run/active-recording.json  (writable)
//   4. <cwd>/../var/run/active-recording.json (writable; this is the
//      typical layout when the systemd unit sets
//      WorkingDirectory=<repo>/craig-selfhost and var/ lives at the
//      top-level repo root)
function candidatePaths() {
    if (process.env.CRAIG_ACTIVE_RECORDING_FILE) {
        return [process.env.CRAIG_ACTIVE_RECORDING_FILE];
    }
    if (process.env.CRAIG_STATE_DIR) {
        return [path.join(process.env.CRAIG_STATE_DIR, 'active-recording.json')];
    }
    const cwd = process.cwd();
    return [
        path.join(cwd, 'var', 'run', 'active-recording.json'),
        path.join(cwd, '..', 'var', 'run', 'active-recording.json'),
    ];
}

// The "primary" path (used by write/clear). It must be writable.
// We probe each candidate and pick the first one whose parent exists
// and is writable. If none of the parents exist we mkdir -p the
// first candidate and use that.
let _primaryPath = null;
function primaryPath() {
    if (_primaryPath) return _primaryPath;
    const { promises: fsp } = require('fs');
    for (const p of candidatePaths()) {
        const dir = path.dirname(p);
        try {
            // access throws if dir is missing or not writable
            fsp.accessSync(dir, require('fs').constants.W_OK);
            _primaryPath = p;
            return p;
        } catch (e) { /* try next */ }
    }
    // None of the parents exist. Use the first candidate; writeActiveState
    // will mkdir -p.
    _primaryPath = candidatePaths()[0];
    return _primaryPath;
}

function filePath() {
    return primaryPath();
}

async function readActiveState() {
    for (const fp of candidatePaths()) {
        try {
            const raw = await fsp.readFile(fp, 'utf8');
            // Found a file. Make sure subsequent writes go here.
            _primaryPath = fp;
            return JSON.parse(raw);
        } catch (e) {
            if (e.code !== 'ENOENT') throw e;
        }
    }
    return null;
}

async function writeActiveState(state) {
    const fp = filePath();
    await fsp.mkdir(path.dirname(fp), { recursive: true });
    // Atomic: write to .tmp then rename. Best-effort fsync on the directory
    // would be ideal but rename(2) on the same FS is atomic on Linux.
    const tmp = fp + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2));
    await fsp.rename(tmp, fp);
}

async function clearActiveState() {
    const fp = filePath();
    try { await fsp.unlink(fp); } catch (e) {
        if (e.code !== 'ENOENT') throw e;
    }
    // Also clean up the .tmp in case of a mid-write crash
    try { await fsp.unlink(fp + '.tmp'); } catch (e) {
        if (e.code !== 'ENOENT') throw e;
    }
}

module.exports = {
    writeActiveState,
    clearActiveState,
    readActiveState,
    filePath,
};
