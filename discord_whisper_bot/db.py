from __future__ import annotations

import hashlib
import os
import secrets
import sqlite3
import threading
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Optional

DB_PATH = Path(__file__).resolve().parents[1] / "var" / "db.sqlite"
DB_PATH.parent.mkdir(parents=True, exist_ok=True)

_local = threading.local()


def get_conn() -> sqlite3.Connection:
    conn: sqlite3.Connection | None = getattr(_local, "conn", None)
    if conn is None:
        conn = sqlite3.connect(str(DB_PATH))
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        _local.conn = conn
    return conn


@contextmanager
def cursor() -> Generator[sqlite3.Cursor, None, None]:
    conn = get_conn()
    cur = conn.cursor()
    try:
        yield cur
    except Exception:
        conn.rollback()
        raise
    else:
        conn.commit()


def init_db() -> None:
    with cursor() as cur:
        cur.executescript("""
            CREATE TABLE IF NOT EXISTS users (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                username    TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                created_at  TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id          TEXT PRIMARY KEY,
                user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at  TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS guilds (
                id              INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                guild_id        TEXT NOT NULL,
                guild_name      TEXT NOT NULL DEFAULT '',
                auto_voice_channel_id TEXT NOT NULL DEFAULT '',
                auto_text_channel_id  TEXT NOT NULL DEFAULT '',
                auto_scribe_enabled    INTEGER NOT NULL DEFAULT 0,
                send_chunk_messages    INTEGER NOT NULL DEFAULT 1,
                send_chunks_in_thread  INTEGER NOT NULL DEFAULT 1,
                send_transcript_file    INTEGER NOT NULL DEFAULT 1,
                created_at      TEXT NOT NULL DEFAULT (datetime('now')),
                UNIQUE(user_id, guild_id)
            );
        """)


def hash_password(password: str) -> str:
    salt = os.urandom(32)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100_000)
    return salt.hex() + ":" + key.hex()


def verify_password(password: str, stored: str) -> bool:
    try:
        salt_hex, key_hex = stored.split(":", 1)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(key_hex)
        key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100_000)
        return secrets.compare_digest(key, expected)
    except (ValueError, TypeError):
        return False


def create_user(username: str, password: str) -> int | None:
    try:
        with cursor() as cur:
            cur.execute(
                "INSERT INTO users (username, password_hash) VALUES (?, ?)",
                (username, hash_password(password)),
            )
            return cur.lastrowid
    except sqlite3.IntegrityError:
        return None


def get_user_by_username(username: str) -> dict[str, Any] | None:
    with cursor() as cur:
        cur.execute("SELECT * FROM users WHERE username = ?", (username,))
        row = cur.fetchone()
        if row is None:
            return None
        return dict(row)


def get_user_by_id(user_id: int) -> dict[str, Any] | None:
    with cursor() as cur:
        cur.execute("SELECT * FROM users WHERE id = ?", (user_id,))
        row = cur.fetchone()
        if row is None:
            return None
        return dict(row)


def authenticate(username: str, password: str) -> int | None:
    user = get_user_by_username(username)
    if user is None:
        return None
    if not verify_password(password, user["password_hash"]):
        return None
    return user["id"]


def create_session(user_id: int) -> str:
    session_id = secrets.token_hex(32)
    with cursor() as cur:
        cur.execute(
            "INSERT INTO sessions (id, user_id) VALUES (?, ?)",
            (session_id, user_id),
        )
    return session_id


def get_session(session_id: str) -> dict[str, Any] | None:
    with cursor() as cur:
        cur.execute(
            "SELECT s.*, u.username FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.id = ?",
            (session_id,),
        )
        row = cur.fetchone()
        if row is None:
            return None
        return dict(row)


def delete_session(session_id: str) -> None:
    with cursor() as cur:
        cur.execute("DELETE FROM sessions WHERE id = ?", (session_id,))


def delete_user_sessions(user_id: int) -> None:
    with cursor() as cur:
        cur.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))


def list_users() -> list[dict[str, Any]]:
    with cursor() as cur:
        cur.execute("SELECT id, username, created_at FROM users ORDER BY id")
        return [dict(r) for r in cur.fetchall()]


def list_user_guilds(user_id: int) -> list[dict[str, Any]]:
    with cursor() as cur:
        cur.execute(
            "SELECT * FROM guilds WHERE user_id = ? ORDER BY guild_name",
            (user_id,),
        )
        return [dict(r) for r in cur.fetchall()]


def get_guild(user_id: int, guild_id: str) -> dict[str, Any] | None:
    with cursor() as cur:
        cur.execute(
            "SELECT * FROM guilds WHERE user_id = ? AND guild_id = ?",
            (user_id, guild_id),
        )
        row = cur.fetchone()
        return dict(row) if row else None


def upsert_guild(
    user_id: int,
    guild_id: str,
    guild_name: str = "",
    auto_voice_channel_id: str = "",
    auto_text_channel_id: str = "",
    auto_scribe_enabled: bool = False,
    send_chunk_messages: bool = True,
    send_chunks_in_thread: bool = True,
    send_transcript_file: bool = True,
) -> None:
    with cursor() as cur:
        cur.execute(
            """INSERT INTO guilds (user_id, guild_id, guild_name, auto_voice_channel_id, auto_text_channel_id,
               auto_scribe_enabled, send_chunk_messages, send_chunks_in_thread, send_transcript_file)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(user_id, guild_id) DO UPDATE SET
               guild_name=excluded.guild_name,
               auto_voice_channel_id=excluded.auto_voice_channel_id,
               auto_text_channel_id=excluded.auto_text_channel_id,
               auto_scribe_enabled=excluded.auto_scribe_enabled,
               send_chunk_messages=excluded.send_chunk_messages,
               send_chunks_in_thread=excluded.send_chunks_in_thread,
               send_transcript_file=excluded.send_transcript_file""",
            (user_id, guild_id, guild_name, auto_voice_channel_id, auto_text_channel_id,
             int(auto_scribe_enabled), int(send_chunk_messages), int(send_chunks_in_thread), int(send_transcript_file)),
        )


def delete_guild(user_id: int, guild_id: str) -> None:
    with cursor() as cur:
        cur.execute(
            "DELETE FROM guilds WHERE user_id = ? AND guild_id = ?",
            (user_id, guild_id),
        )
