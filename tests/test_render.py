import json
from pathlib import Path

from discord_whisper_bot.render import load_events, render_markdown


def test_load_events_sorts_speakers_by_timeline(tmp_path: Path):
    path = tmp_path / "transcript.jsonl"
    events = [
        {"type": "transcript", "begin_s": 11, "end_s": 12, "username": "A", "user_id": "1", "text": "third"},
        {"type": "transcript", "begin_s": 3, "end_s": 4, "username": "A", "user_id": "1", "text": "first"},
        {"type": "transcript", "begin_s": 7, "end_s": 8, "username": "B", "user_id": "2", "text": "second"},
    ]
    path.write_text("\n".join(json.dumps(e) for e in events), encoding="utf-8")

    loaded = load_events(path)

    assert [e["text"] for e in loaded] == ["first", "second", "third"]


def test_render_markdown_preserves_roles_and_marks_overlap():
    events = [
        {"begin_s": 1.0, "end_s": 3.0, "username": "A", "user_id": "1", "text": "hello"},
        {"begin_s": 2.0, "end_s": 4.0, "username": "B", "user_id": "2", "text": "world"},
    ]

    rendered = render_markdown(events)

    assert "A: hello" in rendered
    assert "B: world" in rendered
    assert "OVERLAP" in rendered
