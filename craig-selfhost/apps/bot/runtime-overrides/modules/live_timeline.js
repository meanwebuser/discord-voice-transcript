'use strict';

function renderLiveTimeline(entries, recordingId, maxLength = 1990) {
  const sorted = [...entries].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const lines = sorted.map((entry) => {
    const totalSeconds = Math.max(0, Math.floor(entry.startMs / 1000));
    const ts = `[${String(Math.floor(totalSeconds / 60)).padStart(2, '0')}:${String(totalSeconds % 60).padStart(2, '0')}]`;
    return entry.error
      ? `${ts} **${entry.mention}**: ⚠️ ${entry.error}`
      : `${ts} **${entry.mention}**: ${entry.text}`;
  });
  const header = `🎙️ Расшифровываю \`${String(recordingId).slice(0, 8)}\`…`;
  return `${header}\n${'─'.repeat(20)}\n${lines.join('\n') || '_Ожидаю первую реплику…_'}`.slice(0, maxLength);
}

module.exports = { renderLiveTimeline };
