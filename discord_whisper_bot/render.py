from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable, Sequence

from .audio import format_ts


def load_events(jsonl_path: Path) -> list[dict]:
    events: list[dict] = []
    if not jsonl_path.exists():
        return events
    for line in jsonl_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        item = json.loads(line)
        if item.get("type") == "transcript" and item.get("text"):
            events.append(item)
    return sorted(events, key=lambda x: (float(x.get("begin_s", 0)), float(x.get("end_s", 0))))


def overlap_seconds(a: dict, b: dict) -> float:
    return max(0.0, min(float(a["end_s"]), float(b["end_s"])) - max(float(a["begin_s"]), float(b["begin_s"])))


def overlap_peers(event: dict, events: Sequence[dict], threshold_s: float = 0.35) -> list[dict]:
    peers = []
    for other in events:
        if other is event:
            continue
        if other.get("user_id") == event.get("user_id"):
            continue
        if overlap_seconds(event, other) >= threshold_s:
            peers.append(other)
    return peers


def render_markdown(events: Sequence[dict], title: str = "Discord transcript") -> str:
    lines = [f"# {title}", ""]
    lines.append(
        "Format: `[begin-end] Speaker: text`. Lines are sorted by timestamp; overlapping speech is marked so an LLM can reason about parallel talk without losing speaker attribution."
    )
    lines.append("")
    for event in events:
        begin = format_ts(float(event.get("begin_s", 0)))
        end = format_ts(float(event.get("end_s", 0)))
        speaker = event.get("username") or event.get("user_id") or "unknown"
        text = " ".join(str(event.get("text", "")).split())
        peers = overlap_peers(event, events)
        if peers:
            peer_labels = ", ".join(
                f"{p.get('username') or p.get('user_id')} {format_ts(float(p['begin_s']))}-{format_ts(float(p['end_s']))}"
                for p in peers[:5]
            )
            lines.append(f"[OVERLAP with {peer_labels}]")
        lines.append(f"[{begin}-{end}] {speaker}: {text}")
    lines.append("")
    return "\n".join(lines)


def render_session(session_dir: Path) -> Path:
    events = load_events(session_dir / "transcript.jsonl")
    out = session_dir / "transcript.md"
    out.write_text(render_markdown(events, title=session_dir.name), encoding="utf-8")
    return out
