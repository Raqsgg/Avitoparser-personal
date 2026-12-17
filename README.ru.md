[English](README.md) | **Русская версия**

# Avitoparser-personal

Облегчённый быстрый форк [Avitoparser](https://github.com/Raqsgg/Avitoparser) для себя, выложен как есть. Делался под одного владельца (и пару доверенных аккаунтов через инвайт), без Postgres и Redis. Код рабочий, но сырой: без гарантий, поддержки и с риском поломок при обновлениях Авито.

## Чем отличается от [Avitoparser](https://github.com/Raqsgg/Avitoparser)

- **Минимум прослоек:** встроенный `node:sqlite`, один процесс, только Авито.
- **Двухэтапные HD-альбомы (`DETAIL_MODE=two_stage`, `PHOTO_MODE=album`):** карточка улетает в Telegram сразу из выдачи, а через пару секунд сообщение само обновляется, подгружая описание, продавца и до 4 полноразмерных фото `1280x960` без обрезки краёв (чтобы на скринах FurMark / GPU-Z было видно текст и цифры). При желании ставится `PHOTO_MODE=collage` (`1280x1280`).
- **Доработки под Zen BiDi:** браузер держит одну тёплую вкладку вместо постоянного открытия/закрытия, через `script.addPreloadScript` ставит `Navigator.prototype.webdriver = false`, задаёт локаль `ru-RU`, отключает `bfcache` (чтобы вкладка не пухла и не висла со временем), проверяет свежий DOM через `__avitoPrevNav` и пишет заголовки/`pageTitle` при `403`.
- **Разброс интервалов:** добавляет случайный jitter +/-22% к `POLL_INTERVAL_SEC` и считает паузу от конца предыдущей проверки, чтобы после долгого прохождения PoW не летел повторный запрос вплотную.
- **ЧС продавцов по ID профиля:** вытаскивает `/brands/...` и `/user/...`, добавляет команду `/blk_<id>` под альбомом (или кнопку на одиночном фото/коллаже), режет продавца ещё до Stage-1 или автоматически удаляет уже ушедший Stage-1, если продавец определился на Stage-2.
- **Белый список + инвайты:** бот отвечает только ID из `TELEGRAM_ALLOWED_IDS`. Админ может пригласить второй аккаунт через `/invite` (по ID или `@username`), отключать/включать рассылку по каждому аккаунту и отзывать доступ в `/users`.
- **Логи в консоль:** короткие ASCII-строки (`[OK]`, `[SEND]`, `[HD]`, `[POW]`, `[WARN]`, `[ERR]`), которые не превращаются в иероглифы в Windows `cmd.exe`, плюс ежедневные логи в `logs/`.

## Что нужно

- **Node.js 24+** (`node:sqlite`, встроенный `WebSocket`, `--env-file-if-exists`)
- **Zen Browser** (на Windows ищется сам, либо прописывается `ZEN_PATH`)

## Быстрый старт

```powershell
npm install
copy .env.example .env
```

Заполните в `.env`:
- `TELEGRAM_BOT_TOKEN=` (токен от `@BotFather`)
- `TELEGRAM_ALLOWED_IDS=` (ваш числовой Telegram ID, можно узнать в `@userinfobot`)

Проверить одну ссылку в консоли:
```powershell
npm run check -- "https://www.avito.ru/all/tovary_dlya_kompyutera/komplektuyuschie/videokarty-ASgBAgICAkTGB~pm7gmmZw?q=rx+6900+xt&s=104"
```

Запуск монитора и бота:
```powershell
npm run start
```
На Windows можно просто запускать `start.cmd`.

## Команды бота

- `/start`, `/menu`, `/help`: меню и справка
- `/add` (или просто скинуть ссылку Авито в чат): проверка фильтров/региона и добавление поиска
- `/searches`: пауза и удаление отдельных поисков
- `/pause`: общая пауза / продолжение
- `/blacklist`, `/blk_<id>`: чёрный список продавцов
- `/invite`, `/users` (только админ): инвайт второго аккаунта по ID/`@username`, тумблер уведомлений и отзыв доступа

## Про VPN и прокси

- **Не запускайте с зарубежным VPN.** Через европейские/американские IP Авито обычно пропускает 20-25 запросов и дальше банит в `HTTP 403`. На чистом домашнем РФ IP без VPN опрос идёт нормально (на одном поиске в тестах держал 11-22 сек с jitter).
- **Дешёвые серверные IPv4-прокси под Авито почти не годятся** (`SOCKS5 code 5` или `403`). Для ротации в `PROXY_URLS` нужны резидентские, ISP или мобильные РФ.
- **Прокси отдельно для Telegram (`TELEGRAM_PROXY_URL`):** если Telegram API в вашей сети блокируется, пропишите прокси в `TELEGRAM_PROXY_URL`, а `PROXY_URLS` оставьте пустым, чтобы Авито ходил напрямую с домашнего IP.

## Параметры `.env`

| Ключ | Назначение | По умолчанию |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Токен бота от `@BotFather` | нужен для бота |
| `TELEGRAM_ALLOWED_IDS` | ID админов через запятую | обязательно |
| `TELEGRAM_CHAT_ID` | ID чата доставки по умолчанию | первый из `TELEGRAM_ALLOWED_IDS` |
| `ZEN_PATH` | Путь к `zen.exe` | автопоиск на Windows |
| `PROXY_URLS` | Прокси для Авито через запятую | пусто (прямой IP) |
| `TELEGRAM_PROXY_URL` | `auto`, `direct` или прокси для Telegram API | `auto` |
| `DETAIL_MODE` | `two_stage`, `wait` или `off` | `two_stage` |
| `PHOTO_MODE` | `album` (до 4 фото) или `collage` (1280x1280 JPEG) | `album` |
| `POLL_INTERVAL_SEC` | Базовый интервал в сек (от 2, +/-22% jitter) | авто (14-35) |
| `MAX_DETAILS_PER_POLL` | Макс. доборов деталей за цикл | авто (4-9) |
| `ZEN_MAX_TABS` | Запросов до перезапуска сессии Zen | `32` (лучше `25`) |
| `ZEN_SEARCH_GAP_MS`, `ZEN_DETAIL_GAP_MS` | Мин. пауза (мс) между загрузками в Zen | `2000`, `3500` |
| `LOCAL_DB_PATH` | Путь к файлу SQLite | `data/personal.sqlite3` |
| `LOG_DIR`, `LOG_RETENTION_DAYS` | Папка логов и срок хранения | `logs`, `14` |

## Проверка

```powershell
npm run typecheck
npm run build
npm test
```

## Лицензия

GNU AGPLv3, см. [LICENSE](LICENSE). Copyright (c) 2026 Raqsgg.
