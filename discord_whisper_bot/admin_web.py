from __future__ import annotations

import html
import json
import os
import shlex
import subprocess
import urllib.parse
from pathlib import Path
from typing import Any

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, PlainTextResponse, RedirectResponse
from starlette.middleware.sessions import SessionMiddleware

from .db import (
    authenticate,
    create_session,
    create_user,
    delete_guild,
    delete_session,
    get_session,
    get_user_by_id,
    init_db,
    list_user_guilds,
    list_users,
    upsert_guild,
)

PROJECT_ROOT = Path(os.getenv("DWBOT_PROJECT_ROOT", str(Path(__file__).resolve().parents[1])))
ENV_PATH = PROJECT_ROOT / ".env"
SESSION_ROOT = Path(os.getenv("SESSION_ROOT", str(PROJECT_ROOT / "sessions")))
BOT_SERVICE = os.getenv("DWBOT_BOT_SERVICE", "discord-whisper-lecture-bot.service")
WEB_SERVICE = os.getenv("DWBOT_WEB_SERVICE", "discord-whisper-lecture-web.service")
DEFAULT_PERMISSIONS = 309_274_455_056

init_db()

app = FastAPI(title="Discord Whisper Lecture Bot", docs_url=None, redoc_url=None)
app.add_middleware(SessionMiddleware, secret_key=os.getenv("SESSION_SECRET", "change-me-in-production-use-a-long-random-string"))


def load_env_file(path: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    if not path.exists():
        return result
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        result[key.strip()] = value.strip().strip('"').strip("'")
    return result


def get_current_user(request: Request) -> dict[str, Any]:
    user_id = request.session.get("user_id")
    if user_id is None:
        raise HTTPException(status_code=303, detail="Not logged in")
    user = get_user_by_id(user_id)
    if user is None:
        request.session.clear()
        raise HTTPException(status_code=303, detail="User not found")
    return user


def run(cmd: list[str], timeout: int = 8) -> dict[str, Any]:
    try:
        cp = subprocess.run(cmd, cwd=PROJECT_ROOT, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
        return {"rc": cp.returncode, "stdout": cp.stdout.strip(), "stderr": cp.stderr.strip(), "cmd": " ".join(map(shlex.quote, cmd))}
    except Exception as exc:
        return {"rc": 999, "stdout": "", "stderr": repr(exc), "cmd": " ".join(map(shlex.quote, cmd))}


def systemctl(*args: str, timeout: int = 8) -> dict[str, Any]:
    return run(["systemctl", *args], timeout=timeout)


def service_state(name: str) -> dict[str, str]:
    active = systemctl("is-active", name)
    enabled = systemctl("is-enabled", name)
    return {
        "active": active["stdout"] or active["stderr"] or "unknown",
        "enabled": enabled["stdout"] or enabled["stderr"] or "unknown",
    }


def file_tail(path: Path, lines: int = 200) -> str:
    if not path.exists():
        return ""
    data = path.read_text(encoding="utf-8", errors="replace").splitlines()[-lines:]
    return "\n".join(data)[-20000:]


def journal_tail(name: str, lines: int = 80) -> str:
    res = run(["journalctl", "-u", name, "-n", str(lines), "--no-pager"], timeout=10)
    text = (res["stdout"] + "\n" + res["stderr"]).strip()
    return text[-12000:]


def service_log_tail(which: str) -> str:
    local = file_tail(PROJECT_ROOT / "var" / "logs" / f"{which}.log")
    if local:
        return local
    if which == "bot":
        return journal_tail(BOT_SERVICE)
    if which == "web":
        return journal_tail(WEB_SERVICE)
    return "unknown log"


def list_all_sessions() -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    if not SESSION_ROOT.exists():
        return items
    for p in sorted([x for x in SESSION_ROOT.iterdir() if x.is_dir()], key=lambda x: x.stat().st_mtime, reverse=True)[:30]:
        meta_path = p / "meta.json"
        meta = {}
        if meta_path.exists():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except Exception:
                meta = {}
        jsonl = p / "transcript.jsonl"
        md = p / "transcript.md"
        lines = 0
        if jsonl.exists():
            try:
                lines = sum(1 for _ in jsonl.open("r", encoding="utf-8"))
            except Exception:
                lines = 0
        items.append({
            "id": p.name,
            "path": str(p),
            "mtime": p.stat().st_mtime,
            "started": meta.get("started_at_utc", ""),
            "lines": lines,
            "has_md": md.exists(),
            "md_size": md.stat().st_size if md.exists() else 0,
        })
    return items


def invite_url(client_id: str, guild_id: str = "") -> str:
    if not client_id:
        return ""
    params = {
        "client_id": client_id,
        "permissions": str(DEFAULT_PERMISSIONS),
        "scope": "bot applications.commands",
    }
    if guild_id:
        params["guild_id"] = guild_id
        params["disable_guild_select"] = "true"
    return "https://discord.com/oauth2/authorize?" + urllib.parse.urlencode(params)


def discord_proxy_for_httpx() -> str | None:
    env = load_env_file(ENV_PATH)
    if (env.get("DISCORD_NETWORK_MODE", "proxy") or "proxy").lower() == "direct":
        return None
    proxy = (env.get("DISCORD_PROXY_URL", "") or "").strip()
    if not proxy:
        return None
    if "://" not in proxy:
        proxy = "http://" + proxy
    if proxy.startswith(("http://", "https://")):
        return proxy
    return None


async def discord_request(method: str, url: str, **kwargs) -> httpx.Response:
    env = load_env_file(ENV_PATH)
    token = env.get("DISCORD_TOKEN", "").strip()
    headers = kwargs.pop("headers", {})
    headers["Authorization"] = f"Bot {token}"
    proxy = discord_proxy_for_httpx()
    async with httpx.AsyncClient(timeout=12, proxy=proxy) as client:
        return await client.request(method, url, headers=headers, **kwargs)


async def discord_token_info() -> tuple[str, str]:
    env = load_env_file(ENV_PATH)
    token = env.get("DISCORD_TOKEN", "").strip()
    if not token:
        return "missing", "DISCORD_TOKEN is empty"
    try:
        async with httpx.AsyncClient(timeout=8) as client:
            r = await client.get("https://discord.com/api/v10/users/@me", headers={"Authorization": f"Bot {token}"})
        if r.status_code == 200:
            data = r.json()
            return "ok", f"{data.get('username')}#{data.get('discriminator')} id={data.get('id')}"
        return "bad", f"Discord API HTTP {r.status_code}: {r.text[:250]}"
    except Exception as exc:
        return "error", repr(exc)


async def whisper_health() -> tuple[str, str]:
    env = load_env_file(ENV_PATH)
    base = env.get("WHISPER_BASE_URL", "http://<PRIVATE_IP>:7653/v1").rstrip("/")
    key = env.get("WHISPER_API_KEY", "")
    try:
        async with httpx.AsyncClient(timeout=8) as client:
            r = await client.get(f"{base}/models", headers={"Authorization": f"Bearer {key}"})
        return ("ok" if r.status_code == 200 else "bad", f"HTTP {r.status_code}: {r.text[:350]}")
    except Exception as exc:
        return "error", repr(exc)


async def create_stage_channel(guild_id: str, client_id: str) -> tuple[bool, str, dict[str, Any] | None]:
    env = load_env_file(ENV_PATH)
    token = env.get("DISCORD_TOKEN", "").strip()
    if not token:
        return False, "DISCORD_TOKEN пустой.", None
    if not guild_id:
        return False, "Guild ID не задан.", None
    channels_url = f"https://discord.com/api/v10/guilds/{guild_id}/channels"
    r = await discord_request("GET", channels_url)
    if r.status_code != 200:
        return False, f"Не смог прочитать каналы: HTTP {r.status_code} {r.text[:250]}", None
    channels = r.json()
    guild_r = await discord_request("GET", f"https://discord.com/api/v10/guilds/{guild_id}")
    if guild_r.status_code == 200 and "COMMUNITY" not in guild_r.json().get("features", []):
        return False, "Сервер не поддерживает Stage channels через API: у guild нет feature COMMUNITY.", None
    for ch in channels:
        if ch.get("type") == 13 and ch.get("name") == "transcription-stage":
            return True, "Stage-канал уже существует.", ch
    voice_category = next((ch.get("parent_id") or ch.get("id") for ch in channels if ch.get("type") == 2), None)
    payload: dict[str, Any] = {"name": "transcription-stage", "type": 13, "topic": "Stage channel for transcription bot."}
    if voice_category:
        payload["parent_id"] = voice_category
    r = await discord_request("POST", channels_url, headers={"Content-Type": "application/json"}, json=payload)
    if r.status_code == 400 and payload.get("parent_id"):
        payload.pop("parent_id", None)
        r = await discord_request("POST", channels_url, headers={"Content-Type": "application/json"}, json=payload)
    if r.status_code in {200, 201}:
        return True, "Stage-канал создан.", r.json()
    if r.status_code == 403:
        return False, "Discord вернул 403 Missing Permissions. Нажми install link и выдай Manage Channels.", None
    return False, f"Не смог создать Stage: HTTP {r.status_code} {r.text[:300]}", None


# --- CSS & Templates ---

def css() -> str:
    return """
    body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#101218;color:#e8eaf0;margin:0;padding:24px;}
    a{color:#8ab4ff}.wrap{max-width:1180px;margin:0 auto}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
    .card{background:#181b24;border:1px solid #303544;border-radius:14px;padding:18px;margin-bottom:16px;box-shadow:0 6px 20px #0003}
    h1,h2,h3{margin:0 0 12px}.muted{color:#9aa4b5}.ok{color:#7ee787}.bad{color:#ff7b72}.warn{color:#f2cc60}
    label{display:block;margin:8px 0 4px;color:#c9d1d9}input,select{width:100%;box-sizing:border-box;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:8px;padding:10px}
    button,.btn{background:#238636;color:#fff;border:0;border-radius:8px;padding:10px 14px;margin:4px 6px 4px 0;cursor:pointer;text-decoration:none;display:inline-block}.danger{background:#da3633}.secondary{background:#30363d}.blue{background:#1f6feb}
    pre{white-space:pre-wrap;background:#0d1117;border:1px solid #30363d;border-radius:10px;padding:12px;max-height:420px;overflow:auto}
    .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.pill{border-radius:999px;background:#30363d;padding:4px 9px}
    .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.small{font-size:13px}.full{grid-column:1/-1}
    @media(max-width:900px){.grid{grid-template-columns:1fr}}
    .login-box{max-width:400px;margin:60px auto}.login-box .card{padding:32px}.login-box h1{text-align:center;margin-bottom:24px}
    .error{color:#ff7b72;background:#2d1215;border:1px solid #da3633;border-radius:8px;padding:10px;margin-bottom:12px}
    """


def page(title: str, body: str, user: dict[str, Any] | None = None) -> HTMLResponse:
    nav = ""
    if user:
        nav = f"<div style='float:right'><span class='muted'>{html.escape(user['username'])}</span> <a href='/logout' class='btn secondary' style='padding:6px 10px;font-size:13px'>logout</a></div>"
    return HTMLResponse(
        "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
        f"<title>{html.escape(title)}</title><style>{css()}</style></head><body><div class='wrap'>{nav}{body}</div></body></html>"
    )


def card(title: str, body: str, css_class: str = "") -> str:
    return f"<div class='card {css_class}'><h2>{title}</h2>{body}</div>"


# --- Auth Routes ---

@app.get("/login", response_class=HTMLResponse)
async def login_page(request: Request):
    if request.session.get("user_id"):
        return RedirectResponse("/", status_code=303)
    error = request.query_params.get("error", "")
    error_html = f"<div class='error'>{html.escape(error)}</div>" if error else ""
    return page("Login — Whisper Bot", f"""
    <div class='login-box'>
    <div class='card'>
    <h1>🔐 Whisper Bot</h1>
    {error_html}
    <form method='post' action='/login'>
    <label>Username</label>
    <input name='username' required autofocus>
    <label>Password</label>
    <input type='password' name='password' required>
    <button style='width:100%;margin-top:16px'>Login</button>
    </form>
    <p class='muted' style='margin-top:16px;text-align:center;font-size:13px'>
    Нет аккаунта? <a href='/register'>Зарегистрироваться</a>
    </p>
    </div>
    </div>
    """)


@app.post("/login")
async def login_post(request: Request):
    form = await request.form()
    username = form.get("username", "").strip()
    password = form.get("password", "").strip()
    user_id = authenticate(username, password)
    if user_id is None:
        return RedirectResponse("/login?error=Invalid+username+or+password", status_code=303)
    session_id = create_session(user_id)
    request.session["user_id"] = user_id
    request.session["session_id"] = session_id
    return RedirectResponse("/", status_code=303)


@app.get("/register", response_class=HTMLResponse)
async def register_page(request: Request):
    if request.session.get("user_id"):
        return RedirectResponse("/", status_code=303)
    error = request.query_params.get("error", "")
    error_html = f"<div class='error'>{html.escape(error)}</div>" if error else ""
    return page("Register — Whisper Bot", f"""
    <div class='login-box'>
    <div class='card'>
    <h1>📝 Register</h1>
    {error_html}
    <form method='post' action='/register'>
    <label>Username</label>
    <input name='username' required autofocus>
    <label>Password</label>
    <input type='password' name='password' required minlength='4'>
    <button style='width:100%;margin-top:16px'>Register</button>
    </form>
    <p class='muted' style='margin-top:16px;text-align:center;font-size:13px'>
    Уже есть аккаунт? <a href='/login'>Login</a>
    </p>
    </div>
    </div>
    """)


@app.post("/register")
async def register_post(request: Request):
    form = await request.form()
    username = form.get("username", "").strip()
    password = form.get("password", "").strip()
    if not username or len(password) < 4:
        return RedirectResponse("/register?error=Username+required+and+password+min+4+chars", status_code=303)
    user_id = create_user(username, password)
    if user_id is None:
        return RedirectResponse("/register?error=Username+already+taken", status_code=303)
    session_id = create_session(user_id)
    request.session["user_id"] = user_id
    request.session["session_id"] = session_id
    return RedirectResponse("/", status_code=303)


@app.get("/logout")
async def logout(request: Request):
    session_id = request.session.pop("session_id", None)
    request.session.clear()
    if session_id:
        delete_session(session_id)
    return RedirectResponse("/login", status_code=303)


# --- Main Dashboard ---

@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    try:
        user = get_current_user(request)
    except HTTPException:
        return RedirectResponse("/login", status_code=303)

    env = load_env_file(ENV_PATH)
    bot_state = service_state(BOT_SERVICE)
    web_state = service_state(WEB_SERVICE)
    d_status, d_info = await discord_token_info()
    w_status, w_info = await whisper_health()
    inv = invite_url(env.get("DISCORD_CLIENT_ID", ""), env.get("DISCORD_INVITE_GUILD_ID", ""))
    sessions = list_all_sessions()
    git = run(["git", "log", "--oneline", "-1"], timeout=5)
    guilds = list_user_guilds(user["id"])
    all_users = list_users()

    bot_active = bot_state.get("active", "unknown")
    bot_enabled = bot_state.get("enabled", "unknown")
    can_start = d_status == "ok" and w_status == "ok"
    bot_actions = []
    if bot_active == "active":
        bot_actions.append("<form method='post' action='/service/bot/stop' style='display:inline'><button class='danger'>Остановить бота</button></form>")
        bot_actions.append("<form method='post' action='/service/bot/restart' style='display:inline'><button class='blue'>Перезапустить</button></form>")
    else:
        if can_start:
            bot_actions.append("<form method='post' action='/service/bot/start' style='display:inline'><button>Запустить бота</button></form>")
        else:
            bot_actions.append("<p class='warn'>Сначала настрой Discord token и Whisper в .env.</p>")
    if bot_enabled == "enabled":
        bot_actions.append("<form method='post' action='/service/bot/disable' style='display:inline'><button class='secondary'>Отключить автозапуск</button></form>")
    else:
        bot_actions.append("<form method='post' action='/service/bot/enable' style='display:inline'><button class='secondary'>Включить автозапуск</button></form>")

    guilds_html = ""
    for g in guilds:
        gname = html.escape(g.get("guild_name") or "") or f"Guild {g['guild_id']}"
        vch = g.get("auto_voice_channel_id") or "—"
        tch = g.get("auto_text_channel_id") or "—"
        auto_s = "✅" if g["auto_scribe_enabled"] else "❌"
        ch_s = "✅" if g["send_chunk_messages"] else "❌"
        fi_s = "✅" if g["send_transcript_file"] else "❌"
        guilds_html += f"""
        <div class='card' style='margin-bottom:8px'>
        <h3>{gname}</h3>
        <p class='muted small'>ID: {g['guild_id']}</p>
        <p class='small'>Voice: {vch} | Text: {tch}</p>
        <p class='small'>Auto: {auto_s} | Chunks: {ch_s} | File: {fi_s}</p>
        <a href='/guilds/{g['guild_id']}/edit' class='btn secondary' style='padding:4px 10px;font-size:13px'>Edit</a>
        </div>"""
    if not guilds_html:
        guilds_html = "<p class='muted'>Нет добавленных серверов. Добавьте первый.</p>"

    users_html = ""
    for u in all_users:
        is_self = u["id"] == user["id"]
        user_guilds = list_user_guilds(u["id"])
        users_html += f"<div class='card' style='margin-bottom:8px;padding:12px'><b>{html.escape(u['username'])}{' (you)' if is_self else ''}</b> <span class='muted small'>{len(user_guilds)} guilds</span></div>"

    d_class = "ok" if d_status == "ok" else "bad"
    w_class = "ok" if w_status == "ok" else "bad"
    sessions_html = "".join(
        f"<p><a href='/sessions/{html.escape(s['id'])}/transcript.md'>{html.escape(s['id'])}</a> <span class='muted'>{s['lines']} lines</span></p>"
        for s in sessions[:15]
    ) or '<p class="muted">No sessions yet.</p>'

    bot_status_card = card("Bot Status",
        f"<p>Discord: <b class='{d_class}'>{html.escape(d_status)}</b> <span class='muted'>{html.escape(d_info)}</span></p>"
        f"<p>Whisper: <b class='{w_class}'>{html.escape(w_status)}</b></p>"
        f"<p>Service: <span class='pill'>{html.escape(bot_state['active'])}</span> auto <span class='pill'>{html.escape(bot_state['enabled'])}</span></p>"
        f"<p class='mono small'>{html.escape(git.get('stdout') or '')}</p>"
    )

    actions_card = card("Actions",
        "".join(bot_actions)
        + "<div style='margin-top:12px'>"
        + "<a href='/env-settings' class='btn blue'>Global .env settings</a>"
        + " <a href='/add-guild' class='btn'>Add guild</a>"
        + "</div>"
    )

    invite_body = (f"<a class='btn blue' target='_blank' href='{html.escape(inv)}'>Invite bot</a>"
                   f"<pre class='small copy'>{html.escape(inv)}</pre>" if inv
                   else "<p class='warn'>Set Client ID in .env</p>")
    invite_body += "<a href='/discord/create-stage' class='btn secondary'>Create Stage channel</a>"

    body = (
        "<h1>Discord Whisper Lecture Bot</h1>"
        f"<p class='muted'>Welcome, {html.escape(user['username'])}.</p>"
        "<div class='grid'>"
        f"{bot_status_card}"
        f"{actions_card}"
        "</div>"
        "<h2 style='margin-top:20px'>Your Servers</h2>"
        f"{guilds_html}"
        "<h2 style='margin-top:20px'>Users</h2>"
        f"{users_html}"
        "<h2 style='margin-top:20px'>Recent Sessions</h2>"
        f"<div class='card'>{sessions_html}</div>"
        "<div class='grid' style='margin-top:16px'>"
        + card('Links', '<a href="/logs/bot">Bot logs</a><br><a href="/logs/web">Web logs</a><br><a href="/api/status">JSON status</a>')
        + card('Invite', invite_body)
        + "</div>"
    )
    return page("Admin — Whisper Bot", body, user=user)


# --- Guild management ---

@app.get("/add-guild", response_class=HTMLResponse)
async def add_guild_page(request: Request):
    user = get_current_user(request)
    return page("Add guild", f"""
    <h1>Add Discord Server</h1>
    <div class='card'>
    <form method='post' action='/add-guild'>
    <label>Guild ID (Server ID)</label>
    <input name='guild_id' placeholder='123456789012345678' required>
    <label>Guild name <span class='muted'>(optional, for display)</span></label>
    <input name='guild_name' placeholder='My Server'>
    <button style='margin-top:12px'>Add guild</button>
    <a href='/' class='btn secondary' style='margin-top:12px'>Cancel</a>
    </form>
    </div>
    """, user=user)


@app.post("/add-guild")
async def add_guild_post(request: Request):
    user = get_current_user(request)
    form = await request.form()
    guild_id = form.get("guild_id", "").strip()
    guild_name = form.get("guild_name", "").strip()
    if not guild_id:
        return RedirectResponse("/add-guild?error=Guild+ID+required", status_code=303)
    upsert_guild(user["id"], guild_id, guild_name=guild_name)
    return RedirectResponse("/", status_code=303)


@app.get("/guilds/{guild_id}/edit", response_class=HTMLResponse)
async def edit_guild_page(request: Request, guild_id: str):
    user = get_current_user(request)
    guild = next((g for g in list_user_guilds(user["id"]) if g["guild_id"] == guild_id), None)
    if guild is None:
        return HTMLResponse("<h1>404</h1><p>Guild not found</p>", status_code=404)

    auto_on = "checked" if guild["auto_scribe_enabled"] else ""
    chunks_on = "checked" if guild["send_chunk_messages"] else ""
    thread_on = "checked" if guild["send_chunks_in_thread"] else ""
    file_on = "checked" if guild["send_transcript_file"] else ""

    return page(f"Edit {guild.get('guild_name') or guild_id}", f"""
    <h1>Edit guild: {html.escape(guild.get('guild_name') or guild_id)}</h1>
    <div class='card'>
    <form method='post' action='/guilds/{guild_id}/save'>
    <label>Guild name</label>
    <input name='guild_name' value='{html.escape(guild.get('guild_name',''))}'>

    <label>Voice channel ID (for auto-join)</label>
    <input name='auto_voice_channel_id' value='{html.escape(str(guild.get('auto_voice_channel_id','')))}' placeholder='1234567890'>

    <label>Text channel ID (for live transcript)</label>
    <input name='auto_text_channel_id' value='{html.escape(str(guild.get('auto_text_channel_id','')))}' placeholder='1234567890'>

    <label class='inline' style='display:flex;gap:8px;align-items:center;margin-top:12px'>
    <input type='checkbox' name='auto_scribe_enabled' value='1' {auto_on}> Auto-start transcription
    </label>
    <label class='inline' style='display:flex;gap:8px;align-items:center'>
    <input type='checkbox' name='send_chunk_messages' value='1' {chunks_on}> Send chunk messages
    </label>
    <label class='inline' style='display:flex;gap:8px;align-items:center'>
    <input type='checkbox' name='send_chunks_in_thread' value='1' {thread_on}> Chunks in thread
    </label>
    <label class='inline' style='display:flex;gap:8px;align-items:center'>
    <input type='checkbox' name='send_transcript_file' value='1' {file_on}> Send final transcript file
    </label>

    <div style='margin-top:16px'>
    <button>Save</button>
    <a href='/' class='btn secondary'>Cancel</a>
    <button form='delete-form' class='danger' style='float:right'>Delete guild</button>
    </div>
    </form>
    <form id='delete-form' method='post' action='/guilds/{guild_id}/delete' onsubmit='return confirm(\"Delete this guild?\")'></form>
    </div>
    """, user=user)


@app.post("/guilds/{guild_id}/save")
async def save_guild(request: Request, guild_id: str):
    user = get_current_user(request)
    form = await request.form()
    upsert_guild(
        user_id=user["id"],
        guild_id=guild_id,
        guild_name=form.get("guild_name", "").strip(),
        auto_voice_channel_id=form.get("auto_voice_channel_id", "").strip(),
        auto_text_channel_id=form.get("auto_text_channel_id", "").strip(),
        auto_scribe_enabled=form.get("auto_scribe_enabled") == "1",
        send_chunk_messages=form.get("send_chunk_messages") != "0",
        send_chunks_in_thread=form.get("send_chunks_in_thread") == "1",
        send_transcript_file=form.get("send_transcript_file") == "1",
    )
    return RedirectResponse("/", status_code=303)


@app.post("/guilds/{guild_id}/delete")
async def delete_guild_route(request: Request, guild_id: str):
    user = get_current_user(request)
    delete_guild(user["id"], guild_id)
    return RedirectResponse("/", status_code=303)


# --- Global .env settings ---

@app.get("/env-settings", response_class=HTMLResponse)
async def env_settings_page(request: Request):
    user = get_current_user(request)
    env = load_env_file(ENV_PATH)

    direct_checked = "checked" if env.get("DISCORD_NETWORK_MODE", "proxy").lower() == "direct" else ""
    proxy_checked = "" if direct_checked else "checked"

    return page("Global settings", f"""
    <h1>Global .env settings</h1>
    <div class='card'>
    <form method='post' action='/env-settings'>
    <div class='grid'>
    <div><label>Discord bot token</label><input type='password' name='DISCORD_TOKEN' value='{html.escape(env.get('DISCORD_TOKEN',''))}'></div>
    <div><label>Discord Client ID</label><input name='DISCORD_CLIENT_ID' value='{html.escape(env.get('DISCORD_CLIENT_ID',''))}'></div>
    <div class='full'><label>Network mode</label>
      <label style='display:inline;margin-right:12px'><input type='radio' name='DISCORD_NETWORK_MODE' value='direct' {direct_checked}> Direct</label>
      <label style='display:inline'><input type='radio' name='DISCORD_NETWORK_MODE' value='proxy' {proxy_checked}> Proxy</label>
      <input name='DISCORD_PROXY_URL' value='{html.escape(env.get('DISCORD_PROXY_URL','http://<PRIVATE_IP>:3128'))}' placeholder='http://<PRIVATE_IP>:3128'>
    </div>
    <div><label>Invite Guild ID</label><input name='DISCORD_INVITE_GUILD_ID' value='{html.escape(env.get('DISCORD_INVITE_GUILD_ID',''))}'></div>
    <div><label>Whisper base URL</label><input name='WHISPER_BASE_URL' value='{html.escape(env.get('WHISPER_BASE_URL','http://<PRIVATE_IP>:7653/v1'))}'></div>
    <div><label>Whisper API key</label><input type='password' name='WHISPER_API_KEY' value='{html.escape(env.get('WHISPER_API_KEY',''))}'></div>
    <div><label>Whisper model</label><input name='WHISPER_MODEL' value='{html.escape(env.get('WHISPER_MODEL','whisper-1'))}'></div>
    <div><label>Language</label><input name='WHISPER_LANGUAGE' value='{html.escape(env.get('WHISPER_LANGUAGE','ru'))}'></div>
    <div><label>Public base URL</label><input name='PUBLIC_BASE_URL' value='{html.escape(env.get('PUBLIC_BASE_URL','https://example.invalid'))}'></div>
    <div class='full'><label style='display:flex;gap:8px;align-items:center'>
    <input type='checkbox' name='SAVE_AUDIO_CHUNKS' value='1' {"checked" if env.get('SAVE_AUDIO_CHUNKS','0') == '1' else ''}> Save audio chunk WAV files for debugging</label>
    <span class='muted small'>If enabled, each chunk's WAV is saved permanently in session_dir/audio/</span>
    </div>
    </div>
    <button style='margin-top:12px'>Save settings</button>
    <a href='/' class='btn secondary'>Back</a>
    </form>
    </div>
    """, user=user)


@app.post("/env-settings")
async def env_settings_save(request: Request):
    user = get_current_user(request)
    form = await request.form()
    env = load_env_file(ENV_PATH)
    keys = [
        "DISCORD_CLIENT_ID", "DISCORD_NETWORK_MODE", "DISCORD_PROXY_URL",
        "DISCORD_INVITE_GUILD_ID", "WHISPER_BASE_URL", "WHISPER_MODEL",
        "WHISPER_LANGUAGE", "PUBLIC_BASE_URL",
    ]
    updates: dict[str, str] = {}
    for key in keys:
        val = form.get(key, "").strip()
        if val:
            updates[key] = val
    token = form.get("DISCORD_TOKEN", "").strip()
    if token:
        updates["DISCORD_TOKEN"] = token
    whisper_key = form.get("WHISPER_API_KEY", "").strip()
    if whisper_key:
        updates["WHISPER_API_KEY"] = whisper_key
    updates["SAVE_AUDIO_CHUNKS"] = "1" if form.get("SAVE_AUDIO_CHUNKS") == "1" else "0"

    current = load_env_file(ENV_PATH)
    existing_lines = ENV_PATH.read_text(encoding="utf-8").splitlines() if ENV_PATH.exists() else []
    seen: set[str] = set()
    out: list[str] = []
    for raw in existing_lines:
        if not raw.strip() or raw.lstrip().startswith("#") or "=" not in raw:
            out.append(raw)
            continue
        key = raw.split("=", 1)[0].strip()
        if key in updates:
            out.append(f"{key}={updates[key]}")
            seen.add(key)
        else:
            out.append(raw)
    for key, value in updates.items():
        if key not in seen:
            out.append(f"{key}={value}")
    ENV_PATH.write_text("\n".join(out).rstrip() + "\n", encoding="utf-8")
    return RedirectResponse("/env-settings", status_code=303)


# --- Service, Stage, Logs, Sessions (mostly unchanged) ---

@app.post("/discord/create-stage")
async def create_stage(request: Request):
    user = get_current_user(request)
    env = load_env_file(ENV_PATH)
    guild_id = env.get("DISCORD_INVITE_GUILD_ID", "").strip()
    client_id = env.get("DISCORD_CLIENT_ID", "").strip()
    if not guild_id or not client_id:
        return HTMLResponse("<h1>Error</h1><p>Set DISCORD_INVITE_GUILD_ID and DISCORD_CLIENT_ID in .env first.</p><p><a href='/env-settings'>Settings</a></p>")
    ok, message, channel = await create_stage_channel(guild_id, client_id)
    if ok and channel:
        for g in list_user_guilds(user["id"]):
            if g["guild_id"] == guild_id:
                upsert_guild(user["id"], guild_id, auto_voice_channel_id=str(channel["id"]))
        run(["systemctl", "restart", BOT_SERVICE], timeout=20)
        return page("Stage ready", f"<h1>Stage готов</h1><p>{html.escape(message)}</p><p>ID: {channel['id']}. Бот перезапущен.</p><p><a href='/'>Back</a></p>", user=user)
    inv = invite_url(client_id, guild_id)
    link = f"<p><a class='btn blue' target='_blank' href='{html.escape(inv)}'>Дать права</a></p>" if inv else ""
    return page("Error", f"<h1>Ошибка</h1><p class='bad'>{html.escape(message)}</p>{link}<p><a href='/'>Back</a></p>", user=user)


@app.post("/service/bot/{action}")
async def service_action(request: Request, action: str):
    user = get_current_user(request)
    allowed = {"start", "stop", "restart", "enable", "disable"}
    if action not in allowed:
        raise HTTPException(status_code=400, detail="bad action")
    res = systemctl(action, BOT_SERVICE, timeout=20)
    return page("Service result", f"<h1>systemctl {html.escape(action)} bot</h1><pre>{html.escape(json.dumps(res, ensure_ascii=False, indent=2))}</pre><p><a href='/'>Back</a></p>", user=user)


@app.get("/logs/{which}", response_class=PlainTextResponse)
async def logs(request: Request, which: str):
    get_current_user(request)
    if which in {"bot", "web"}:
        return service_log_tail(which)
    raise HTTPException(status_code=404)


@app.get("/sessions/{session_id}/transcript.md", response_class=PlainTextResponse)
async def transcript(request: Request, session_id: str):
    get_current_user(request)
    path = (SESSION_ROOT / session_id / "transcript.md").resolve()
    if SESSION_ROOT not in path.parents or not path.exists():
        raise HTTPException(status_code=404)
    return path.read_text(encoding="utf-8")


@app.get("/sessions/{session_id}/audio/{filename}")
async def session_audio(request: Request, session_id: str, filename: str):
    # Path is constructed under SESSION_ROOT; we never accept user input
    # outside that directory (path traversal is checked explicitly below).
    get_current_user(request)
    if "/" in filename or ".." in filename or not filename.endswith(".wav"):
        raise HTTPException(status_code=400, detail="bad filename")
    path = (SESSION_ROOT / session_id / "audio" / filename).resolve()
    if SESSION_ROOT not in path.parents or not path.is_file():
        raise HTTPException(status_code=404)
    return FileResponse(str(path), media_type="audio/wav", filename=filename)


@app.get("/files/{name}")
async def public_dave_file(request: Request, name: str):
    # Public download for the latest DAVE WAVs that the bot copies to
    # var/dave-output/. Filenames look like cycle-N-*.wav.
    if "/" in name or ".." in name or not name.endswith(".wav"):
        raise HTTPException(status_code=400, detail="bad filename")
    base = (PROJECT_ROOT / "var" / "dave-output").resolve()
    path = (base / name).resolve()
    if base not in path.parents or not path.is_file():
        raise HTTPException(status_code=404)
    return FileResponse(str(path), media_type="audio/wav", filename=name)


@app.get("/rec/{recording_id}")
async def download_recording(recording_id: str, key: str = "", transcript: int = 0, delete: str = ""):
    """Craig recording download endpoint.

    If transcript=1: serves the transcript text.
    Otherwise: serves the OGG audio if available.
    """
    import json as _json

    transcript_dir = (PROJECT_ROOT / "var" / "craig-transcripts").resolve()
    rec_dir = (PROJECT_ROOT / "craig-selfhost" / "rec").resolve()

    # Transcript download
    if transcript:
        jsonl_path = transcript_dir / f"{recording_id}.jsonl"
        # Also check per-user JSON files
        json_files = sorted(transcript_dir.glob(f"{recording_id}.*.json"))
        lines = []
        if jsonl_path.is_file():
            with open(jsonl_path) as f:
                for line in f:
                    line = line.strip()
                    if line:
                        try:
                            entry = _json.loads(line)
                            text = entry.get("whisper", {}).get("text", "")
                            if text:
                                lines.append(text)
                        except _json.JSONDecodeError:
                            pass
        for jf in json_files:
            with open(jf) as f:
                data = _json.load(f)
            text = data.get("whisper", {}).get("text", "") or data.get("text", "")
            if text:
                lines.append(f"---\n{text}")
        if not lines:
            raise HTTPException(status_code=404, detail="Transcript not available")
        content = f"# Transcript {recording_id}\n\n" + "\n\n".join(lines)
        return PlainTextResponse(content, media_type="text/plain",
                                headers={"Content-Disposition": f'attachment; filename="{recording_id}.txt"'})

    # Audio download — serve OGG if exists
    ogg_data = rec_dir / f"{recording_id}.ogg.data"
    if ogg_data.is_file():
        return FileResponse(str(ogg_data), media_type="audio/ogg",
                           filename=f"{recording_id}.ogg")
    raise HTTPException(status_code=404, detail="Recording expired or not found")


@app.get("/api/status")
async def api_status(request: Request):
    get_current_user(request)
    env = load_env_file(ENV_PATH)
    d_status, d_info = await discord_token_info()
    w_status, w_info = await whisper_health()
    return {
        "discord_token": {"status": d_status, "info": d_info},
        "whisper": {"status": w_status, "info": w_info, "base_url": env.get("WHISPER_BASE_URL")},
        "bot_service": service_state(BOT_SERVICE),
        "web_service": service_state(WEB_SERVICE),
        "invite_url": invite_url(env.get("DISCORD_CLIENT_ID", ""), env.get("DISCORD_INVITE_GUILD_ID", "")),
        "sessions": list_all_sessions(),
    }


# --- Public live transcript endpoints (no auth) ---

@app.get("/live/{session_id}/raw")
async def live_transcript_raw(session_id: str):
    path = (SESSION_ROOT / session_id / "transcript.md").resolve()
    if SESSION_ROOT not in path.parents or not path.exists():
        raise HTTPException(status_code=404)
    return PlainTextResponse(path.read_text(encoding="utf-8"))


LIVE_CSS = """
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#0d1117;color:#e6edf3;margin:0;padding:24px;max-width:960px;margin:0 auto}
a{color:#8ab4ff}h1{font-size:1.4rem;border-bottom:1px solid #30363d;padding-bottom:8px}
.muted{color:#8b949e}.ts{color:#58a6ff;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
.speaker{font-weight:600;color:#f0883e}.overlap{color:#ff7b72;font-size:13px}
#content{overflow-y:auto;max-height:calc(100vh - 120px)}.entry{padding:4px 0}
"""

LIVE_HTML_TEMPLATE = """<!doctype html>
<html><head><meta charset='utf-8'>
<meta name='viewport' content='width=device-width,initial-scale=1'>
<title>Live transcript — {session_id}</title>
<meta http-equiv='refresh' content='5'>
<style>{css}</style></head>
<body>
<h1>📝 Live transcript <span class='muted'>— {session_id}</span></h1>
<div id='content'>{body}</div>
<p class='muted' style='margin-top:24px;font-size:13px'>Auto-refreshes every 5 seconds.</p>
</body></html>"""


def render_live_html(session_id: str) -> str:
    jsonl_path = SESSION_ROOT / session_id / "transcript.jsonl"
    if not jsonl_path.exists():
        return LIVE_HTML_TEMPLATE.format(session_id=session_id, css=LIVE_CSS, body="<p class='muted'>Waiting for first chunk…</p>")

    from .render import load_events
    events = load_events(jsonl_path)
    if not events:
        return LIVE_HTML_TEMPLATE.format(session_id=session_id, css=LIVE_CSS, body="<p class='muted'>Waiting for first chunk…</p>")

    from .audio import format_ts
    parts: list[str] = []
    for ev in events:
        begin = format_ts(float(ev.get("begin_s", 0)))
        end = format_ts(float(ev.get("end_s", 0)))
        speaker = ev.get("username") or ev.get("user_id") or "unknown"
        text = " ".join(str(ev.get("text", "")).split())
        peers = []
        for other in events:
            if other is ev or other.get("user_id") == ev.get("user_id"):
                continue
            obegin = float(other.get("begin_s", 0))
            oend = float(other.get("end_s", 0))
            overlap = max(0.0, min(float(ev["end_s"]), oend) - max(float(ev["begin_s"]), obegin))
            if overlap >= 0.35:
                peers.append(f"{other.get('username') or other.get('user_id')} {format_ts(obegin)}-{format_ts(oend)}")
        line = "<div class='entry'>"
        if peers:
            line += f"<div class='overlap'>🔊 Overlap with {', '.join(peers[:5])}</div>"
        line += f"<span class='ts'>[{begin}-{end}]</span> <span class='speaker'>{speaker}</span>: <span>{text}</span></div>"
        parts.append(line)

    body = "\n".join(parts) if parts else "<p class='muted'>Waiting for first chunk…</p>"
    return LIVE_HTML_TEMPLATE.format(session_id=session_id, css=LIVE_CSS, body=body)


@app.get("/live/{session_id}")
async def live_transcript_html(session_id: str):
    return HTMLResponse(render_live_html(session_id))
