**English** | [Русская версия](README.ru.md)

# AvitoParser Personal (High-Speed Fork)

> **⚠️ Raw / Experimental Prototype — Provided "As-Is"**
>
> This is an experimental personal fork shared openly for anyone who wants to adapt or learn from it. Expect rough edges and breaking changes from Avito's markup or anti-bot defenses. There is **no warranty, no SLA, and no support commitment** — you assume all responsibility for proxies, rate limits, and compliance with target site terms.

## How This Fork Differs from [`Avitoparser`](https://github.com/Raqsgg/Avitoparser)

- **Minimal Single-Owner Architecture:** Drops PostgreSQL, Redis/BullMQ, multi-tenant billing, portable zip scripts, and non-Avito stubs (`cian`/`autoru`/`youla`). Runs natively on built-in `node:sqlite`.
- **Two-Stage HD Delivery (`DETAIL_MODE=two_stage`, default):** Sends Stage-1 cards immediately from search results (`⏳` status), then silently upgrades them in place (`editMessageMedia` / `editMessageCaption`) with full descriptions, seller metadata, and up to **4 full `1280×960` uncropped photos** (`PHOTO_MODE=album`, ideal for inspecting GPU benchmarks like FurMark / GPU-Z; switchable to `collage` `1280×1280` `fit: contain`).
- **Priority Warm Zen BiDi Pool (`WarmZenPool`):**
  - High-priority search polls always jump ahead of background detail fetches.
  - Injects `Navigator.prototype.webdriver = false` via `script.addPreloadScript`, sets `ru-RU` locale, disables `bfcache` session-history bloat, reuses a single warm tab across polls (with a stale-DOM guard) so post-load JS/PoW cookies persist cleanly, and logs `403` headers/title diagnostics.
- **Randomized Jitter & Anti-Burst Pacing:** Spreads polls with `±22%` jitter (`computeJitteredIntervalMs`) and schedules `nextRunAt` from `finishedAt` so slow PoW checks never trigger double bursts.
- **Exact Per-Account Seller Blacklist:** Extracts Avito `/brands/...` & `/user/...` IDs, shows `/blk_<id>` in album captions or a `🚫 В ЧС` inline button, pre-filters Stage-1, and automatically deletes Stage-1 messages if a blacklisted seller is identified during Stage-2.
- **Whitelist + Multi-Account Invites:** Locked strictly to `TELEGRAM_ALLOWED_IDS`; admins can `/invite` extra accounts by Telegram ID or `@username`, toggle notifications (`🔔/🔕`) per account, and revoke access via `/users` (`delivery_receipts` upgrades Stage-2 across all active chats).
- **Live Terminal Diagnostics:** Prints compact `cmd.exe`-safe status lines (`[OK]`, `[SEND]`, `[HD]`, `[POW]`, `[WARN]`, `[ERR]`) alongside rotating daily log files.

---

## Prerequisites

- **Node.js 24+** (`node:sqlite`, native `WebSocket`, `--env-file-if-exists`)
- **Zen Browser** (`zen.exe` auto-detected on Windows, or set `ZEN_PATH`)

---

## Quick Start

```powershell
npm install
copy .env.example .env
```

Edit `.env` and fill at minimum:
- `TELEGRAM_BOT_TOKEN=` (token from `@BotFather`)
- `TELEGRAM_ALLOWED_IDS=` (your numeric Telegram user ID — get it from `@userinfobot`, e.g. `123456789`)

1. **Test a single Avito search URL in console:**
   ```powershell
   npm run check -- "https://www.avito.ru/all/tovary_dlya_kompyutera/komplektuyuschie/videokarty-ASgBAgICAkTGB~pm7gmmZw?q=rx+6900+xt&s=104"
   ```
2. **Start monitor + Telegram bot:**
   ```powershell
   npm run start
   ```
   *(On Windows, you can also double-click `start.cmd`.)*

---

## Telegram Bot Commands

- `/start`, `/menu`, `/help` — open menu & quick guide
- `/add` (or simply send any Avito search URL) — inspect filters/location/total count and add search
- `/searches` — pause/resume or delete individual searches (and auto-rebaseline after long pauses)
- `/pause` — global pause / resume
- `/blacklist`, `/blk_<id>` — manage exact seller blacklist
- `/invite`, `/users` *(admins only)* — invite/revoke extra Telegram accounts and toggle per-account delivery

---

## Proxies, VPNs & Anti-Bot Notes

- **Turn off foreign VPNs for Avito:** Using a non-RU VPN exit (e.g., Europe/US) passes PoW briefly and then triggers hard `HTTP 403` after ~20–25 requests. On a clean residential RU IP without VPN, single-search polling runs significantly longer; tune `POLL_INTERVAL_SEC` (e.g. `11`–`22` with `±22%` jitter) to match your IP tolerance.
- **Datacenter IPv4 proxies fail on Avito:** Cheap datacenter IPv4 proxies typically return `SOCKS5 code 5` or immediate `403`. Use clean **residential / ISP / mobile RU** proxies in `PROXY_URLS` if you want multi-IP rotation.
- **Telegram API Proxy (`TELEGRAM_PROXY_URL`):** Keep `PROXY_URLS=` empty for direct home-IP scraping while setting `TELEGRAM_PROXY_URL=` to a working SOCKS5/HTTP proxy if `api.telegram.org` is throttled/blocked in your region (`auto` mode also falls back quickly when `SOCKS5 code 2` occurs).

---

## `.env` Reference

| Variable | Description | Default |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token | *(required for bot)* |
| `TELEGRAM_ALLOWED_IDS` | Comma-separated admin Telegram numeric IDs | *(required to run)* |
| `TELEGRAM_CHAT_ID` | Optional default chat ID override | first ID in `TELEGRAM_ALLOWED_IDS` |
| `ZEN_PATH` | Path to `zen.exe` | auto-detected on Windows |
| `PROXY_URLS` | Comma-separated Avito proxies (`socks5://...`, `ip:port:login:pass`, etc.) | empty (direct IP) |
| `TELEGRAM_PROXY_URL` | `auto`, `direct`, or comma-separated Telegram proxies | `auto` |
| `DETAIL_MODE` | `two_stage`, `wait`, or `off` | `two_stage` |
| `PHOTO_MODE` | `album` (1–4 full photos) or `collage` (1280×1280 JPEG) | `album` |
| `POLL_INTERVAL_SEC` | Base poll interval in seconds (min `2`; gets `±22%` jitter) | adaptive (`14`–`35`) |
| `MAX_DETAILS_PER_POLL` | Max detail enrichments queued per poll | adaptive (`4`–`9`) |
| `ZEN_MAX_TABS` | Uses before rotating warm Zen session (resets history cleanly) | `32` (`25` recommended) |
| `ZEN_SEARCH_GAP_MS` / `ZEN_DETAIL_GAP_MS` | Minimum gap (ms) between Zen navigations | `2000` / `3500` |
| `LOCAL_DB_PATH` | SQLite database file path | `data/personal.sqlite3` |
| `LOG_DIR` / `LOG_RETENTION_DAYS` | Daily log directory & retention days | `logs` / `14` |

---

## Verification

```powershell
npm run typecheck
npm run build
npm test
```
