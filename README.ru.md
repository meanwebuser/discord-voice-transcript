<p align="center">
  <img src="assets/banner.webp" alt="Discord Voice Transcript: запись голоса через DAVE, дорожки Craig и опциональная транскрипция Whisper" width="100%">
</p>

# Discord Voice Transcript, self-hosted Discord voice recorder

[![CI](https://github.com/meanwebuser/discord-voice-transcript/actions/workflows/ci.yml/badge.svg)](https://github.com/meanwebuser/discord-voice-transcript/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](craig-selfhost/LICENSE)
[![DAVE](https://img.shields.io/badge/Discord-DAVE%20receive-5865F2)](docs/DAVE-RESEARCH.md)
[![Добавить в Discord](https://img.shields.io/badge/Add%20to%20Discord-5865F2?logo=discord&logoColor=white)](https://discord.com/oauth2/authorize?client_id=1517173518276628602&permissions=68242432&scope=bot%20applications.commands)

Self-hosted Discord voice recorder с приёмом DAVE, отдельными дорожками
говорящих и опциональной транскрипцией. На Docker-хосте не нужны Python,
Node.js, Whisper или прокси, нужен только Docker Compose.

## Что входит

- DAVE / MLS receive для обычных голосовых каналов Discord.
- Отдельный аудиотрек на каждого спикера.
- Docker-first запуск с PostgreSQL и Redis.
- Опциональные STT, web UI и proxy.
- Privacy-настройки записи, имён и транскрипции.

## Установка через Docker

Это основной путь. На хосте нужны только Docker и Docker Compose.

```bash
git clone https://github.com/meanwebuser/discord-voice-transcript.git && \
  cd discord-voice-transcript/craig-selfhost && \
  cp -n install.config.example install.config && \
  DISCORD_BOT_TOKEN='вставьте-токен' DISCORD_APP_ID='вставьте-app-id' \
  docker compose up -d --build
```

Запускаются Craig-рекордер, PostgreSQL и Redis. Логи:

```bash
docker compose logs -f craig
```

Для реального сервера лучше положить `DISCORD_BOT_TOKEN` и `DISCORD_APP_ID`
в локальный `.env`, чтобы токен не попал в shell history.

## Нативная установка на Linux

Это второй и единственный альтернативный путь. Скрипт сам установит Node.js,
PostgreSQL, Redis, ffmpeg и остальные системные зависимости.

```bash
git clone https://github.com/meanwebuser/discord-voice-transcript.git
cd discord-voice-transcript/craig-selfhost
cp install.config.example install.config
$EDITOR install.config
./install.sh
```

Для базового рекордера нужны только `DISCORD_BOT_TOKEN` и `DISCORD_APP_ID`.
Нужны Linux и sudo.

## Опциональные возможности

Базовая запись работает без всех этих компонентов.

| Возможность | Включить | Что добавляет |
| --- | --- | --- |
| Транскрипция | `CRAIG_TRANSCRIBE_ENABLED=1` + `WHISPER_BASE_URL=...` | Текст по спикерам |
| Craig web UI | `CRAIG_ENABLE_WEB=1` | Dashboard, downloads, cleanup |
| Browser recording | `CRAIG_WEBAPP_ENABLED=1` | Запись через браузер |
| Discord proxy | `DISCORD_PROXY_URL=http://proxy:3128` | Proxy для gateway, REST и voice |

### Self-hosted Discord voice transcription

Craig принимает любой OpenAI-compatible endpoint:

```bash
CRAIG_TRANSCRIBE_ENABLED=1
WHISPER_BASE_URL=http://stt-host:8000/v1
WHISPER_MODEL=whisper-1
WHISPER_LANGUAGE=ru
```

Пока обе переменные не заданы, кнопка транскрипции в `/privacy` заблокирована,
а запись продолжает работать. Подробности: [`docs/STT.md`](docs/STT.md).

## Использование в Discord

1. Создайте Discord application и bot.
2. Укажите токен и Application ID в `install.config` или environment контейнера.
3. Пригласите бота со scope `bot` и `applications.commands`.
4. `/join` начинает запись, `/stop` завершает.
5. `/privacy` управляет согласием, именами и транскрипцией.

## Как это работает

Craig принимает DAVE-аудио, выделяет дорожки спикеров и сохраняет их локально.
STT-сервер является только последним, опциональным шагом.

## Пример транскрипции

Это обезличенный фрагмент реальной записи Craig с двумя спикерами. Discord ID
и ключи доступа удалены, а JSON сохраняет настоящий формат результата бота.

![Пример транскрипции двух спикеров в стиле Discord](docs/assets/transcript-example.svg)

```text
[01:31] Speaker 1: Пишутся моды интересные.
[01:34] Speaker 1: для майнкрафта.
[01:37] Speaker 1: скрипта загружается. Нет моды, которая не...
[01:40] Speaker 1: публические, а такие, которые...
[01:43] Speaker 1: Страшные они же не в кубическом.
```

[Обезличенный JSON-пример с двумя спикерами](docs/example-transcript.json).

## Почему Craig

| Стек | Результат наших тестов |
| --- | --- |
| Craig + Dysnomia | Полный DAVE receive и дорожки спикеров |
| `discord.py` + voice receive | Частичный звук в DAVE-каналах |
| `discord.js` + davey | Handshake был, usable receive не было |
| DPP / JDA | Handshake был, receive непригоден |

## FAQ

### Нужен ли Whisper для записи?

Нет. Craig пишет DAVE-аудио и дорожки спикеров без Whisper.

### Нужны ли Node.js и Python на Docker-хосте?

Нет. Все runtime-зависимости находятся в контейнере. Node.js и системные
пакеты устанавливаются только при native Linux setup.

### Работает ли это в обычных Discord voice channels с DAVE?

Да. Используется проверенный в этом проекте receive-путь Craig на базе
Dysnomia.

## Privacy и license

Запись голоса может требовать согласия участников. Используйте `/privacy`,
явно объявляйте о записи и настройте retention до публичного запуска.

Craig распространяется по [MIT license](craig-selfhost/LICENSE). Исследование
совместимости: [`docs/DAVE-RESEARCH.md`](docs/DAVE-RESEARCH.md).
