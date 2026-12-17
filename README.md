**English** | [Русская версия](README.ru.md)

# Avitoparser-personal

Stripped-down, fast personal fork of [Avitoparser](https://github.com/Raqsgg/Avitoparser), shared as-is. Built quickly for one owner (plus optional invitees) monitoring Avito listings in real time. No warranty or support; if Avito changes markup or tightens rate limits, it can break.

## Main differences from [Avitoparser](https://github.com/Raqsgg/Avitoparser)

- **No Postgres/Redis overhead:** uses built-in `node:sqlite`, single process, only Avito.
- **Two-stage HD photo albums (`DETAIL_MODE=two_stage`, `PHOTO_MODE=album`):** sends the listing immediately from search results with a pending tag, then replaces photos in-place with up to 4 full `1280x960` images (uncropped, so text in GPU benchmarks like FurMark or GPU-Z stays readable). You can switch `PHOTO_MODE=collage` if you prefer a single `1280x1280` image.
- **Warm Zen Browser session fixes:** reuses one warm tab per session instead of reopening tabs every check, sets `Navigator.prototype.webdriver = false` via BiDi `script.addPreloadScript`, switches browser locale to `ru-RU`, disables `bfcache` history bloat, keeps a stale-DOM guard (`__avitoPrevNav`), and logs `403` response headers + page title.
- **Jittered polling:** adds +/-22% random spread around `POLL_INTERVAL_SEC` and schedules the next check after the current one ends so slow PoW checks do not fire a follow-up burst right away.
- **Exact seller blacklist:** extracts `/brands/...` and `/user/...` seller IDs, attaches `/blk_<id>` to albums (or a inline block button on single photos/collages), skips them before Stage-1, and deletes already-sent Stage-1 messages if detected during Stage-2.
- **Strict whitelist + invites:** responds only to `TELEGRAM_ALLOWED_IDS`. Admins can invite extra accounts via `/invite` (numeric ID or `@username`), toggle alerts per account, or revoke access in `/users`.
- **Clean terminal output:** prints compact ASCII lines (`[OK]`, `[SEND]`, `[HD]`, `[POW]`, `[WARN]`, `[ERR]`) safe for Windows `cmd.exe`, plus daily redacted log files.

## Requirements

- **Node.js 24+** (`node:sqlite`, native `WebSocket`, `--env-file-if-exists`)
- **Zen Browser** (auto-detected on Windows, or set `ZEN_PATH`)

## Quick start

```powershell
npm install
copy .env.example .env
```

Fill in `.env`:
- `TELEGRAM_BOT_TOKEN=` (from `@BotFather`)
- `TELEGRAM_ALLOWED_IDS=` (your numeric Telegram user ID, e.g. from `@userinfobot`)

Test a single link in console:
```powershell
npm run check -- "https://www.avito.ru/all/tovary_dlya_kompyutera/komplektuyuschie/videokarty-ASgBAgICAkTGB~pm7gmmZw?q=rx+6900+xt&s=104"
```

Run monitor + bot:
```powershell
npm run start
```
On Windows you can also run `start.cmd`.

## Bot commands

- `/start`, `/menu`, `/help`: main menu and help
- `/add` (or just paste any Avito search URL): checks region/filters/count and adds the search
- `/searches`: pause, resume, or delete individual searches
- `/pause`: pause or resume everything
- `/blacklist`, `/blk_<id>`: seller blacklist
- `/invite`, `/users` (admins only): add extra Telegram accounts, toggle per-chat notifications, or remove access

## Notes on VPNs and proxies

- **Do not run Avito through a foreign VPN.** On EU/US VPNs Avito usually cuts off the IP with `HTTP 403` after ~20-25 requests. Without VPN on a home RU IP, polling lasts much longer (11-22s with jitter worked fine in local tests for a single search).
- **Datacenter IPv4 proxies mostly fail on Avito** (`SOCKS5 code 5` or `403`). Use residential, ISP, or mobile RU proxies in `PROXY_URLS` if you need rotation.
- **Telegram proxy (`TELEGRAM_PROXY_URL`):** if `api.telegram.org` is blocked or slow where you live, put a working proxy in `TELEGRAM_PROXY_URL` while leaving `PROXY_URLS=` empty so only Telegram traffic uses the proxy.

## `.env` options

| Key | Description | Default |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token | required for bot |
| `TELEGRAM_ALLOWED_IDS` | Admin Telegram IDs, comma-separated | required |
| `TELEGRAM_CHAT_ID` | Optional default chat ID | first in `TELEGRAM_ALLOWED_IDS` |
| `ZEN_PATH` | Path to `zen.exe` | auto on Windows |
| `PROXY_URLS` | Avito proxies, comma-separated | empty (direct IP) |
| `TELEGRAM_PROXY_URL` | `auto`, `direct`, or proxy list for Telegram API | `auto` |
| `DETAIL_MODE` | `two_stage`, `wait`, or `off` | `two_stage` |
| `PHOTO_MODE` | `album` (up to 4 photos) or `collage` (1280x1280 JPEG) | `album` |
| `POLL_INTERVAL_SEC` | Base interval in seconds (min 2, gets +/-22% jitter) | adaptive (14-35) |
| `MAX_DETAILS_PER_POLL` | Max detail fetches queued per cycle | adaptive (4-9) |
| `ZEN_MAX_TABS` | Requests before rotating warm Zen browser | `32` (`25` recommended) |
| `ZEN_SEARCH_GAP_MS`, `ZEN_DETAIL_GAP_MS` | Min gap (ms) between Zen loads | `2000`, `3500` |
| `LOCAL_DB_PATH` | SQLite DB path | `data/personal.sqlite3` |
| `LOG_DIR`, `LOG_RETENTION_DAYS` | Log directory and retention days | `logs`, `14` |

## Verification

```powershell
npm run typecheck
npm run build
npm test
```

## License

GNU AGPLv3, see [LICENSE](LICENSE). Copyright (c) 2026 Raqsgg.
