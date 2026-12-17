import { setTimeout as delay } from "node:timers/promises";

import { type AvitoClient, buildAvitoSearchMetadata } from "../avito/avito-client.js";
import { getPlatformLogger } from "../core/logger.js";
import { canonicalizeAvitoUrl, isAvitoSearchUrl } from "../domain/canonicalize.js";
import { resolveSellerBlockIdentity } from "../domain/seller.js";
import type { AllowedUser, BlockedSeller, SearchMetadata, WatchSearch } from "../domain/types.js";
import type { SqliteStore } from "../storage/sqlite-store.js";
import { formatNetworkError, telegramFetchWithRetry } from "./telegram-fetch.js";

export const MENU_BTN_ADD = "➕ Добавить поиск";
export const MENU_BTN_SEARCHES = "📋 Мои поиски";
export const MENU_BTN_BLACKLIST = "🚫 Чёрный список";
export const MENU_BTN_USERS = "👥 Доступ";
export const MENU_BTN_PAUSE = "⏸ Пауза";
export const MENU_BTN_RESUME = "▶️ Продолжить";
export const MENU_BTN_HELP = "❓ Помощь";

export const BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "start", description: "Запустить личный монитор" },
  { command: "add", description: "Добавить ссылку на поиск Авито" },
  { command: "searches", description: "Мои поиски (пауза / удалить)" },
  { command: "blacklist", description: "Чёрный список продавцов" },
  { command: "invite", description: "Пригласить по ID или @username (админ)" },
  { command: "users", description: "Доступ и уведомления (админ)" },
  { command: "pause", description: "Пауза / продолжить мониторинг" },
  { command: "menu", description: "Показать нижнее меню" },
  { command: "help", description: "Краткая справка" },
];

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string; first_name?: string; last_name?: string };
    chat: { id: number; type?: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    from: { id: number; username?: string; first_name?: string; last_name?: string };
    message?: { message_id: number; chat: { id: number } };
    data?: string;
  };
}

export interface SendMessageParams {
  chat_id: number;
  text: string;
  parse_mode?: "HTML";
  reply_markup?: unknown;
  link_preview_options?: { is_disabled: boolean };
}

export interface EditMessageTextParams {
  chat_id: number;
  message_id: number;
  text: string;
  parse_mode?: "HTML";
  reply_markup?: unknown;
  link_preview_options?: { is_disabled: boolean };
}

export interface TelegramBotApi {
  setMyCommands(commands: Array<{ command: string; description: string }>): Promise<void>;
  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]>;
  sendMessage(params: SendMessageParams): Promise<{ message_id?: number | undefined }>;
  editMessageText(params: EditMessageTextParams): Promise<void>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
}

export function createHttpTelegramBotApi(botToken: string, retryDelayMs = 250): TelegramBotApi {
  const baseUrl = `https://api.telegram.org/bot${botToken}`;

  async function postJson<T>(
    method: string,
    body: unknown,
    opts: { signal?: AbortSignal | undefined; timeoutMs?: number; maxAttempts?: number } = {},
  ): Promise<T> {
    const res = await telegramFetchWithRetry(
      `${baseUrl}/${method}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      {
        timeoutMs: opts.timeoutMs ?? 10_000,
        maxAttempts: opts.maxAttempts ?? 3,
        retryDelayMs,
        signal: opts.signal,
      },
    );
    const json = (await res.json()) as { ok?: boolean; description?: string; result?: T };
    if (!res.ok || !json.ok) {
      throw new Error(json.description ?? `Telegram ${method} HTTP ${res.status}`);
    }
    return json.result as T;
  }

  return {
    async setMyCommands(commands) {
      await postJson("setMyCommands", { commands });
    },
    async getUpdates(offset, timeoutSec, signal) {
      return await postJson<TelegramUpdate[]>(
        "getUpdates",
        {
          offset,
          timeout: timeoutSec,
          allowed_updates: ["message", "callback_query"],
        },
        { signal, timeoutMs: (timeoutSec + 12) * 1000, maxAttempts: 3 },
      );
    },
    async sendMessage(params) {
      return await postJson<{ message_id?: number }>("sendMessage", params);
    },
    async editMessageText(params) {
      await postJson("editMessageText", params);
    },
    async answerCallbackQuery(callbackQueryId, text) {
      await postJson("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
    },
  };
}

function escapeBotHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildMainReplyKeyboard(globalPaused: boolean, isAdmin = false) {
  const rows = [
    [{ text: MENU_BTN_ADD }, { text: MENU_BTN_SEARCHES }],
    [{ text: MENU_BTN_BLACKLIST }, { text: globalPaused ? MENU_BTN_RESUME : MENU_BTN_PAUSE }],
    isAdmin ? [{ text: MENU_BTN_USERS }, { text: MENU_BTN_HELP }] : [{ text: MENU_BTN_HELP }],
  ];
  return {
    keyboard: rows,
    resize_keyboard: true,
    is_persistent: true,
  };
}

export function deriveSearchLabel(canonicalUrl: string): string {
  try {
    const parsed = new URL(canonicalUrl);
    const q = parsed.searchParams.get("q")?.trim();
    if (q && q.length >= 2) {
      return q.slice(0, 60);
    }
    const segments = parsed.pathname
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
    const last = segments.at(-1) ?? "";
    const cleaned = last
      .replace(/-[A-Za-z0-9_~]{10,}$/, "")
      .replace(/^category-/, "")
      .replace(/[-_]+/g, " ")
      .trim();
    if (cleaned.length >= 2) {
      return cleaned.slice(0, 60);
    }
  } catch {
    // Fallback below.
  }
  return "Авито";
}

function extractFirstUrl(text: string): string | null {
  const match = text.match(/https?:\/\/\S+/i);
  return match ? match[0] : null;
}

type DialogState =
  | { step: "awaiting_url" }
  | { step: "awaiting_invite" }
  | {
      step: "awaiting_label";
      canonicalUrl: string;
      rawUrl: string;
      suggestedLabel: string;
    };

export interface TelegramBotOptions {
  allowedTelegramIds?: readonly number[] | undefined;
  configuredOwnerChatId?: number | undefined;
  defaultIntervalSec?: number | undefined;
  getProxyUrl?: (() => string | undefined) | undefined;
  onWakeMonitor?: (() => void) | undefined;
  logger?: ((line: string) => void) | undefined;
}

export class TelegramBot {
  private readonly allowedIds: Set<number>;
  private readonly states = new Map<number, DialogState>();
  private readonly chatChains = new Map<number, Promise<void>>();
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;
  private pollAbort: AbortController | null = null;

  constructor(
    private readonly store: SqliteStore,
    private readonly avito: AvitoClient,
    private readonly api: TelegramBotApi,
    private readonly options: TelegramBotOptions = {},
  ) {
    this.allowedIds = new Set<number>();
    for (const id of options.allowedTelegramIds ?? []) {
      if (Number.isSafeInteger(id) && id !== 0) {
        this.allowedIds.add(id);
      }
    }
    if (
      options.configuredOwnerChatId !== undefined &&
      Number.isSafeInteger(options.configuredOwnerChatId) &&
      options.configuredOwnerChatId !== 0
    ) {
      this.allowedIds.add(options.configuredOwnerChatId);
    }
    if (this.allowedIds.size > 0) {
      this.store.syncAdminIds([...this.allowedIds]);
    }
  }

  async initCommands(): Promise<void> {
    await this.api.setMyCommands(BOT_COMMANDS);
  }

  async startPolling(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.initCommands();
    } catch (err) {
      this.log(`setMyCommands warning: ${err instanceof Error ? err.message : String(err)}`);
    }

    const storedOffset = this.store.getBotState("telegram_update_offset");
    let offset = storedOffset ? Number(storedOffset) || 0 : 0;

    while (this.running) {
      this.pollAbort = new AbortController();
      try {
        const updates = await this.api.getUpdates(offset, 25, this.pollAbort.signal);
        if (updates.length > 0) {
          for (const update of updates) {
            offset = Math.max(offset, update.update_id + 1);
          }
          this.store.setBotState("telegram_update_offset", String(offset));
          for (const update of updates) {
            if (!this.running) break;
            this.dispatchUpdateAsync(update);
          }
        }
      } catch (err) {
        if (!this.running) break;
        this.log(`Telegram poll error: ${formatNetworkError(err)}`);
        await delay(1_500);
      }
    }
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private dispatchUpdateAsync(update: TelegramUpdate): void {
    const chatId =
      update.callback_query?.message?.chat.id ??
      update.message?.chat.id ??
      update.callback_query?.from.id ??
      0;
    const prev = this.chatChains.get(chatId) ?? Promise.resolve();
    const task = prev
      .then(async () => {
        if (!this.running) return;
        await this.handleUpdate(update);
      })
      .catch((err) => {
        if (!this.running) return;
        this.log(`Telegram update error: ${formatNetworkError(err)}`);
      });
    const tracked = task.finally(() => {
      this.inFlight.delete(tracked);
      if (this.chatChains.get(chatId) === tracked) {
        this.chatChains.delete(chatId);
      }
    });
    this.inFlight.add(tracked);
    this.chatChains.set(chatId, tracked);
  }

  stop(): void {
    this.running = false;
    this.pollAbort?.abort();
  }

  private authorizeSender(
    chatId: number,
    from?: { id?: number; username?: string; first_name?: string; last_name?: string },
  ): { authorized: boolean; isAdmin: boolean; user: AllowedUser | null } {
    const existingUsers = this.store.listAllowedUsers();
    if (this.allowedIds.size === 0 && existingUsers.length === 0) {
      return { authorized: false, isAdmin: false, user: null };
    }
    const displayName = [from?.first_name, from?.last_name].filter(Boolean).join(" ").trim();
    const user = this.store.authorizeAndBindUser(chatId, from?.id, from?.username, displayName);
    if (!user) {
      return { authorized: false, isAdmin: false, user: null };
    }
    if (this.store.getOwnerChatId() === null) {
      this.store.bindOwnerChatId(chatId);
      getPlatformLogger().info("bot", "owner.bound", { chatId });
    }
    const isAdmin =
      user.isAdmin ||
      this.allowedIds.has(chatId) ||
      (from?.id !== undefined && this.allowedIds.has(from.id));
    return { authorized: true, isAdmin, user };
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callback_query) {
      const cbChatId = update.callback_query.message?.chat.id;
      const auth = cbChatId
        ? this.authorizeSender(cbChatId, update.callback_query.from)
        : { authorized: false, isAdmin: false, user: null };
      if (cbChatId && !auth.authorized) {
        getPlatformLogger().warn("bot", "auth.rejected", {
          chatId: cbChatId,
          userId: update.callback_query.from.id,
        });
        await this.safeAnswerCallback(update.callback_query.id, "Доступ запрещён");
        return;
      }
      await this.handleCallback(update.callback_query, auth.isAdmin);
      return;
    }

    const msg = update.message;
    if (!msg?.text) return;
    const chatId = msg.chat.id;
    const userId = msg.from?.id;
    const auth = this.authorizeSender(chatId, msg.from);
    if (!auth.authorized) {
      getPlatformLogger().warn("bot", "auth.rejected", { chatId, userId: userId ?? null });
      await this.api.sendMessage({
        chat_id: chatId,
        text: "⛔ Доступ запрещён. Ваш Telegram ID не в белом списке.",
      });
      return;
    }

    const text = msg.text.trim();
    const globalPaused = this.store.isGlobalPaused();
    const keyboard = buildMainReplyKeyboard(globalPaused, auth.isAdmin);

    if (text === "/cancel") {
      this.states.delete(chatId);
      await this.api.sendMessage({ chat_id: chatId, text: "Отменено.", reply_markup: keyboard });
      return;
    }

    if (text === "/start" || text.startsWith("/start ")) {
      this.states.delete(chatId);
      const searches = this.store.listSearches();
      const statusText = globalPaused ? "⏸ на паузе" : "🟢 активен";
      await this.api.sendMessage({
        chat_id: chatId,
        text:
          `<b>⚡ Личный монитор Авито</b>\n\n` +
          `Статус: <b>${statusText}</b> · Поисков: <b>${searches.length}</b>\n\n` +
          "Пришлите ссылку на поиск Авито (например по всей РФ <code>/all/...</code> с сортировкой по дате) — новые объявления будут приходить максимально быстро с коллажем, ценой и описанием.",
        parse_mode: "HTML",
        reply_markup: keyboard,
      });
      return;
    }

    if (text === "/menu") {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Меню управления — под полем ввода 👇",
        reply_markup: keyboard,
      });
      return;
    }

    if (text === "/help" || text === MENU_BTN_HELP) {
      this.states.delete(chatId);
      const adminHelp = auth.isAdmin
        ? "\n6. Приглашайте свой второй аккаунт или друзей через /invite (ID или @username) и управляйте рассылкой в <b>«👥 Доступ»</b> (/users)."
        : "";
      await this.api.sendMessage({
        chat_id: chatId,
        text:
          "<b>Как пользоваться:</b>\n\n" +
          "1. Настройте поиск на Авито (желательно с сортировкой «По дате») и скопируйте ссылку.\n" +
          "2. Просто отправьте ссылку в этот чат (или нажмите <b>«➕ Добавить поиск»</b>).\n" +
          "3. Управляйте списком через <b>«📋 Мои поиски»</b> — там можно поставить на паузу отдельный поиск или удалить его.\n" +
          "4. Кнопка <b>«⏸ Пауза»</b> (или /pause) ставит весь мониторинг на паузу. После снятия с паузы бот тихо обновит базу без спама старыми объявлениями.\n" +
          "5. Назойливых продавцов убирайте в ЧС в 1 клик (кнопка «🚫 В ЧС» или /blk_&lt;id&gt; в подписи альбома), а управлять списком можно через <b>«🚫 Чёрный список»</b> (/blacklist)." +
          adminHelp,
        parse_mode: "HTML",
        reply_markup: keyboard,
      });
      return;
    }

    if (text === "/users" || text === MENU_BTN_USERS) {
      if (!auth.isAdmin) {
        await this.api.sendMessage({
          chat_id: chatId,
          text: "⛔ Управление доступом доступно только основному администратору.",
          reply_markup: keyboard,
        });
        return;
      }
      this.states.delete(chatId);
      await this.sendUsersList(chatId);
      return;
    }

    if (text === "/invite" || text.startsWith("/invite ")) {
      if (!auth.isAdmin) {
        await this.api.sendMessage({
          chat_id: chatId,
          text: "⛔ Приглашать пользователей может только основной администратор.",
          reply_markup: keyboard,
        });
        return;
      }
      const rest = text.slice(7).trim();
      if (!rest) {
        this.states.set(chatId, { step: "awaiting_invite" });
        await this.api.sendMessage({
          chat_id: chatId,
          text:
            "Отправьте числовой Telegram ID (например, <code>123456789</code>) или <code>@username</code> пользователя, которому нужно открыть доступ.\n\n" +
            "После приглашения он просто заходит в бота и нажимает /start. Для отмены — /cancel.",
          parse_mode: "HTML",
          reply_markup: keyboard,
        });
        return;
      }
      await this.handleInviteTarget(chatId, rest, auth.isAdmin);
      return;
    }

    if (text === "/searches" || text === MENU_BTN_SEARCHES) {
      this.states.delete(chatId);
      await this.sendSearchesList(chatId);
      return;
    }

    if (text === "/blacklist" || text === MENU_BTN_BLACKLIST) {
      this.states.delete(chatId);
      await this.sendBlacklistMessage(chatId);
      return;
    }

    const blkCmdMatch = /^\/blk_(\d+)(?:@\w+)?$/i.exec(text);
    if (blkCmdMatch) {
      const deliveryId = Number(blkCmdMatch[1]);
      await this.blockSellerByDeliveryId(chatId, deliveryId, auth.isAdmin);
      return;
    }

    if (text === "/pause" || text === MENU_BTN_PAUSE) {
      this.states.delete(chatId);
      const nextPaused = text === MENU_BTN_PAUSE ? true : !globalPaused;
      this.store.setGlobalPaused(nextPaused);
      if (!nextPaused) {
        this.options.onWakeMonitor?.();
      }
      await this.api.sendMessage({
        chat_id: chatId,
        text: nextPaused
          ? "⏸ <b>Мониторинг поставлен на паузу.</b>\nНажмите «▶️ Продолжить», когда захотите возобновить отслеживание."
          : "▶️ <b>Мониторинг возобновлён!</b>\nБот проверит актуальную выдачу и продолжит присылать новинки.",
        parse_mode: "HTML",
        reply_markup: buildMainReplyKeyboard(nextPaused, auth.isAdmin),
      });
      return;
    }

    if (text === "/resume" || text === MENU_BTN_RESUME) {
      this.states.delete(chatId);
      this.store.setGlobalPaused(false);
      this.options.onWakeMonitor?.();
      await this.api.sendMessage({
        chat_id: chatId,
        text: "▶️ <b>Мониторинг возобновлён!</b>\nБот проверит актуальную выдачу и продолжит присылать новинки.",
        parse_mode: "HTML",
        reply_markup: buildMainReplyKeyboard(false, auth.isAdmin),
      });
      return;
    }

    if (text === "/add" || text === MENU_BTN_ADD) {
      this.states.set(chatId, { step: "awaiting_url" });
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Пришлите HTTPS-ссылку на поиск Авито.",
        reply_markup: keyboard,
      });
      return;
    }

    if (text.startsWith("/add ")) {
      const rest = text.slice(5).trim();
      const firstUrl = extractFirstUrl(rest);
      if (firstUrl) {
        const inlineLabel = rest.replace(firstUrl, "").trim();
        await this.beginUrlAdd(chatId, firstUrl, inlineLabel || undefined, auth.isAdmin);
        return;
      }
    }

    const maybeUrl = extractFirstUrl(text);
    if (maybeUrl) {
      await this.beginUrlAdd(chatId, maybeUrl, undefined, auth.isAdmin);
      return;
    }

    const state = this.states.get(chatId);
    if (state?.step === "awaiting_invite") {
      await this.handleInviteTarget(chatId, text, auth.isAdmin);
      return;
    }

    if (state?.step === "awaiting_url") {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Не вижу HTTPS-ссылку на Авито. Пришлите адрес страницы поиска целиком.",
        reply_markup: keyboard,
      });
      return;
    }

    if (state?.step === "awaiting_label") {
      await this.finalizeSearchAdd(chatId, state, text.slice(0, 80), auth.isAdmin);
      return;
    }

    await this.api.sendMessage({
      chat_id: chatId,
      text: "Отправьте ссылку на поиск Авито или используйте кнопки меню внизу 👇",
      reply_markup: keyboard,
    });
  }

  private async beginUrlAdd(
    chatId: number,
    rawUrl: string,
    explicitLabel?: string,
    isAdmin = false,
  ): Promise<void> {
    if (!isAvitoSearchUrl(rawUrl)) {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Поддерживаются только HTTPS-ссылки Авито (<code>https://www.avito.ru/...</code>).",
        parse_mode: "HTML",
        reply_markup: buildMainReplyKeyboard(this.store.isGlobalPaused(), isAdmin),
      });
      return;
    }

    const canonicalUrl = canonicalizeAvitoUrl(rawUrl);
    const fallbackMeta = buildAvitoSearchMetadata(canonicalUrl);

    if (explicitLabel) {
      await this.finalizeSearchAdd(
        chatId,
        {
          step: "awaiting_label",
          canonicalUrl,
          rawUrl: rawUrl.trim(),
          suggestedLabel: fallbackMeta.suggestedLabel || deriveSearchLabel(canonicalUrl),
        },
        explicitLabel.slice(0, 80),
        isAdmin,
      );
      return;
    }

    let checkingMessageId: number | undefined;
    let meta: SearchMetadata = fallbackMeta;
    try {
      const sent = await this.api.sendMessage({ chat_id: chatId, text: "🔎 Проверяю ссылку..." });
      checkingMessageId = sent.message_id;
    } catch {
      // Ignore placeholder error.
    }

    try {
      meta = await this.avito.inspectSearch(canonicalUrl, {
        proxyUrl: this.options.getProxyUrl?.(),
        timeoutMs: 12_000,
      });
    } catch (err) {
      this.log(`inspectSearch fallback: ${err instanceof Error ? err.message : String(err)}`);
    }

    const suggestedLabel = (meta.suggestedLabel || deriveSearchLabel(canonicalUrl)).slice(0, 60);
    this.states.set(chatId, {
      step: "awaiting_label",
      canonicalUrl,
      rawUrl: rawUrl.trim(),
      suggestedLabel,
    });

    const previewText = formatSearchPreviewMessage(meta);
    const previewMarkup = {
      inline_keyboard: [
        [
          { text: "Пропустить", callback_data: "label:auto" },
          { text: "Отмена", callback_data: "label:cancel" },
        ],
      ],
    };

    if (checkingMessageId !== undefined) {
      try {
        await this.api.editMessageText({
          chat_id: chatId,
          message_id: checkingMessageId,
          text: previewText,
          parse_mode: "HTML",
          reply_markup: previewMarkup,
        });
        return;
      } catch {
        // Fall back to sendMessage.
      }
    }

    await this.api.sendMessage({
      chat_id: chatId,
      text: previewText,
      parse_mode: "HTML",
      reply_markup: previewMarkup,
    });
  }

  private async finalizeSearchAdd(
    chatId: number,
    pending: Extract<DialogState, { step: "awaiting_label" }>,
    label: string,
    isAdmin = false,
  ): Promise<void> {
    this.states.delete(chatId);
    const cleanLabel = label.trim() || pending.suggestedLabel;
    const saved = this.store.upsertSearch(
      pending.canonicalUrl,
      pending.rawUrl,
      cleanLabel,
      this.options.defaultIntervalSec ?? 6,
    );
    getPlatformLogger().info("bot", "search.added", { searchId: saved.id, label: cleanLabel });
    this.options.onWakeMonitor?.();

    const pausedHint = this.store.isGlobalPaused()
      ? "\n\n⚠️ Сейчас весь мониторинг на паузе — нажмите «▶️ Продолжить», когда будете готовы."
      : "";

    await this.api.sendMessage({
      chat_id: chatId,
      text:
        `✅ Поиск <b>«${escapeBotHtml(cleanLabel)}»</b> добавлен (интервал ~${saved.intervalSec}с)!\n` +
        "Первый проход молча зафиксирует текущую выдачу, а все новинки сразу придут сюда." +
        pausedHint,
      parse_mode: "HTML",
      reply_markup: buildMainReplyKeyboard(this.store.isGlobalPaused(), isAdmin),
    });
  }

  private async sendUsersList(chatId: number): Promise<void> {
    const rendered = renderUsersMessage(this.store.listAllowedUsers());
    await this.api.sendMessage({
      chat_id: chatId,
      text: rendered.text,
      parse_mode: "HTML",
      reply_markup: rendered.replyMarkup,
    });
  }

  private async handleInviteTarget(chatId: number, raw: string, isAdmin: boolean): Promise<void> {
    const token = raw.trim().split(/\s+/)[0] ?? "";
    const keyboard = buildMainReplyKeyboard(this.store.isGlobalPaused(), isAdmin);
    if (/^\d{5,15}$/.test(token)) {
      const tgId = Number(token);
      const { added, user } = this.store.inviteUserById(tgId);
      this.states.delete(chatId);
      getPlatformLogger().info("bot", "user.invited", { by: "id", telegramId: tgId, added });
      await this.api.sendMessage({
        chat_id: chatId,
        text: added
          ? `✅ Пользователь <code>${tgId}</code> приглашён! Пусть зайдёт в бота и нажмёт /start — после этого ему начнут приходить объявления.\n\nУправление уведомлениями — в «👥 Доступ» (/users).`
          : `ℹ️ Пользователь <code>${tgId}</code> уже есть в списке доступа (${user.notifyEnabled ? "🔔 уведомления вкл" : "🔕 уведомления выкл"}).`,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[{ text: "👥 Открыть «Доступ»", callback_data: "usr:open" }]],
        },
      });
      return;
    }

    if (/^@?[a-zA-Z0-9_]{3,32}$/.test(token)) {
      const { added, user } = this.store.inviteUserByUsername(token);
      this.states.delete(chatId);
      getPlatformLogger().info("bot", "user.invited", { by: "username", username: user.username, added });
      const uname = `@${user.username ?? token.replace(/^@+/, "").toLowerCase()}`;
      await this.api.sendMessage({
        chat_id: chatId,
        text: added
          ? `✅ Пользователь <b>${escapeBotHtml(uname)}</b> приглашён! Пусть откроет бота и нажмёт /start — бот сам привяжет его ID и начнёт слать объявления.\n\nУправление уведомлениями — в «👥 Доступ» (/users).`
          : `ℹ️ Пользователь <b>${escapeBotHtml(uname)}</b> уже в списке доступа (${user.chatId ? "активирован" : "ждёт /start"}).`,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[{ text: "👥 Открыть «Доступ»", callback_data: "usr:open" }]],
        },
      });
      return;
    }

    await this.api.sendMessage({
      chat_id: chatId,
      text:
        "Некорректный формат. Отправьте числовой ID (например, <code>123456789</code>) или <code>@username</code> (от 3 символов латиницы/цифр/_).",
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
  }

  private async sendSearchesList(chatId: number): Promise<void> {
    const searches = this.store.listSearches();
    const globalPaused = this.store.isGlobalPaused();
    const rendered = renderSearchesMessage(searches, globalPaused);
    await this.api.sendMessage({
      chat_id: chatId,
      text: rendered.text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: rendered.replyMarkup,
    });
  }

  private async sendBlacklistMessage(chatId: number): Promise<void> {
    const blocked = this.store.listBlockedSellers();
    const rendered = renderBlacklistMessage(blocked);
    await this.api.sendMessage({
      chat_id: chatId,
      text: rendered.text,
      parse_mode: "HTML",
      reply_markup: rendered.replyMarkup,
    });
  }

  private async blockSellerByDeliveryId(chatId: number, deliveryId: number, isAdmin = false): Promise<boolean> {
    const info = Number.isInteger(deliveryId) ? this.store.getDeliveryListingInfo(deliveryId) : null;
    if (!info) {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Не нашёл это объявление в базе.",
        reply_markup: buildMainReplyKeyboard(this.store.isGlobalPaused(), isAdmin),
      });
      return false;
    }

    const identity = resolveSellerBlockIdentity(info);
    if (!identity) {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "⏳ Данные продавца ещё не догрузились — нажмите ещё раз через пару секунд после обновления карточки.",
        reply_markup: buildMainReplyKeyboard(this.store.isGlobalPaused(), isAdmin),
      });
      return false;
    }

    const { added, entry } = this.store.addBlockedSeller(identity.key, identity.displayName);
    getPlatformLogger().info("bot", "seller.blocked", {
      deliveryId,
      sellerKey: entry.sellerKey,
      sellerName: entry.sellerName,
      exact: identity.exact,
      added,
    });
    const exactHint = identity.exact
      ? "по точному ID профиля (тёзки не пострадают)"
      : "по имени профиля (ID скрыт Авито)";
    const heading = added
      ? `🚫 Продавец <b>«${escapeBotHtml(entry.sellerName)}»</b> добавлен в ЧС ${exactHint}.`
      : `ℹ️ Продавец <b>«${escapeBotHtml(entry.sellerName)}»</b> уже находится в ЧС.`;
    await this.api.sendMessage({
      chat_id: chatId,
      text: heading,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[{ text: "↩️ Убрать из ЧС", callback_data: `unblk_undo:${entry.id}` }]],
      },
    });
    return true;
  }

  private async handleCallback(cb: NonNullable<TelegramUpdate["callback_query"]>, isAdmin = false): Promise<void> {
    const chatId = cb.message?.chat.id;
    const messageId = cb.message?.message_id;
    const data = cb.data ?? "";
    if (!chatId || !messageId) {
      await this.safeAnswerCallback(cb.id);
      return;
    }

    if (data === "label:auto") {
      const state = this.states.get(chatId);
      if (state?.step === "awaiting_label") {
        await Promise.all([
          this.safeAnswerCallback(cb.id, "Название выбрано"),
          this.finalizeSearchAdd(chatId, state, state.suggestedLabel, isAdmin),
        ]);
      } else {
        await this.safeAnswerCallback(cb.id, "Сессия добавления устарела");
      }
      return;
    }

    if (data === "label:cancel") {
      this.states.delete(chatId);
      await Promise.all([
        this.safeAnswerCallback(cb.id, "Отменено"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: "Добавление поиска отменено.",
        }),
      ]);
      return;
    }

    if (data === "global:toggle") {
      const nextPaused = !this.store.isGlobalPaused();
      this.store.setGlobalPaused(nextPaused);
      if (!nextPaused) {
        this.options.onWakeMonitor?.();
      }
      const rendered = renderSearchesMessage(this.store.listSearches(), nextPaused);
      await Promise.all([
        this.safeAnswerCallback(cb.id, nextPaused ? "Пауза включена" : "Мониторинг возобновлён"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: rendered.replyMarkup,
        }),
        this.api.sendMessage({
          chat_id: chatId,
          text: nextPaused ? "⏸ Общий мониторинг на паузе." : "▶️ Общий мониторинг возобновлён.",
          reply_markup: buildMainReplyKeyboard(nextPaused, isAdmin),
        }),
      ]);
      return;
    }

    if (data.startsWith("pause:")) {
      const searchId = Number(data.slice(6));
      const current = Number.isInteger(searchId) ? this.store.getSearchById(searchId) : null;
      const updated = current ? this.store.setSearchPaused(searchId, !current.paused) : null;
      if (updated && !updated.paused) {
        this.options.onWakeMonitor?.();
      }
      const rendered = renderSearchesMessage(this.store.listSearches(), this.store.isGlobalPaused());
      await Promise.all([
        this.safeAnswerCallback(
          cb.id,
          !updated ? "Поиск не найден" : updated.paused ? "Поиск на паузе" : "Поиск запущен",
        ),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    if (data.startsWith("del:")) {
      const searchId = Number(data.slice(4));
      const deleted = Number.isInteger(searchId) ? this.store.deleteSearch(searchId) : false;
      getPlatformLogger().info("bot", "search.deleted", { searchId, deleted });
      const rendered = renderSearchesMessage(this.store.listSearches(), this.store.isGlobalPaused());
      await Promise.all([
        this.safeAnswerCallback(cb.id, deleted ? "Поиск удалён" : "Уже удалён"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    if (data.startsWith("blk:")) {
      const deliveryId = Number(data.slice(4));
      const info = Number.isInteger(deliveryId) ? this.store.getDeliveryListingInfo(deliveryId) : null;
      const identity = info ? resolveSellerBlockIdentity(info) : null;
      if (!info) {
        await this.safeAnswerCallback(cb.id, "Объявление не найдено");
        return;
      }
      if (!identity) {
        await this.safeAnswerCallback(cb.id, "Продавец ещё догружается");
        return;
      }
      const { added, entry } = this.store.addBlockedSeller(identity.key, identity.displayName);
      getPlatformLogger().info("bot", "seller.blocked", {
        deliveryId,
        sellerKey: entry.sellerKey,
        sellerName: entry.sellerName,
        exact: identity.exact,
        added,
      });
      const exactHint = identity.exact
        ? "по точному ID профиля (тёзки не пострадают)"
        : "по имени профиля (ID скрыт Авито)";
      const heading = added
        ? `🚫 Продавец <b>«${escapeBotHtml(entry.sellerName)}»</b> добавлен в ЧС ${exactHint}.`
        : `ℹ️ Продавец <b>«${escapeBotHtml(entry.sellerName)}»</b> уже в ЧС.`;
      await Promise.all([
        this.safeAnswerCallback(cb.id, added ? `«${entry.sellerName}» в ЧС` : "Уже в ЧС"),
        this.api.sendMessage({
          chat_id: chatId,
          text: heading,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [[{ text: "↩️ Убрать из ЧС", callback_data: `unblk_undo:${entry.id}` }]],
          },
        }),
      ]);
      return;
    }

    if (data.startsWith("unblk:")) {
      const blockedId = Number(data.slice(6));
      const removed = Number.isInteger(blockedId) ? this.store.removeBlockedSellerById(blockedId) : null;
      const rendered = renderBlacklistMessage(this.store.listBlockedSellers());
      await Promise.all([
        this.safeAnswerCallback(cb.id, removed ? `«${removed.sellerName}» убран` : "Уже удалён"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    if (data.startsWith("unblk_undo:")) {
      const blockedId = Number(data.slice(11));
      const removed = Number.isInteger(blockedId) ? this.store.removeBlockedSellerById(blockedId) : null;
      await Promise.all([
        this.safeAnswerCallback(cb.id, removed ? "Убран из ЧС" : "Уже убран"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: removed
            ? `✅ Продавец <b>«${escapeBotHtml(removed.sellerName)}»</b> убран из чёрного списка.`
            : "ℹ️ Продавец уже убран из чёрного списка.",
          parse_mode: "HTML",
        }),
      ]);
      return;
    }

    if (data === "usr:open") {
      if (!isAdmin) {
        await this.safeAnswerCallback(cb.id, "Только для админа");
        return;
      }
      await Promise.all([
        this.safeAnswerCallback(cb.id),
        this.sendUsersList(chatId),
      ]);
      return;
    }

    if (data === "usr:invite") {
      if (!isAdmin) {
        await this.safeAnswerCallback(cb.id, "Только для админа");
        return;
      }
      this.states.set(chatId, { step: "awaiting_invite" });
      await Promise.all([
        this.safeAnswerCallback(cb.id, "Отправьте ID или @username"),
        this.api.sendMessage({
          chat_id: chatId,
          text:
            "Отправьте числовой Telegram ID (например, <code>123456789</code>) или <code>@username</code> пользователя.\nДля отмены — /cancel.",
          parse_mode: "HTML",
          reply_markup: buildMainReplyKeyboard(this.store.isGlobalPaused(), isAdmin),
        }),
      ]);
      return;
    }

    if (data.startsWith("usr:notify:")) {
      if (!isAdmin) {
        await this.safeAnswerCallback(cb.id, "Только для админа");
        return;
      }
      const targetId = Number(data.slice(11));
      const updated = Number.isInteger(targetId) ? this.store.toggleUserNotify(targetId) : null;
      const rendered = renderUsersMessage(this.store.listAllowedUsers());
      await Promise.all([
        this.safeAnswerCallback(
          cb.id,
          !updated ? "Не найден" : updated.notifyEnabled ? "🔔 Уведомления включены" : "🔕 Уведомления выключены",
        ),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    if (data.startsWith("usr:del:")) {
      if (!isAdmin) {
        await this.safeAnswerCallback(cb.id, "Только для админа");
        return;
      }
      const targetId = Number(data.slice(8));
      const outcome = Number.isInteger(targetId) ? this.store.removeAllowedUserById(targetId) : { removed: null };
      if (outcome.refusedAdmin) {
        await this.safeAnswerCallback(cb.id, "Админа из .env удалить нельзя");
        return;
      }
      const rendered = renderUsersMessage(this.store.listAllowedUsers());
      await Promise.all([
        this.safeAnswerCallback(cb.id, outcome.removed ? "Доступ отозван" : "Уже удалён"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    await this.safeAnswerCallback(cb.id);
  }

  private async safeAnswerCallback(callbackQueryId: string, text?: string): Promise<void> {
    try {
      await this.api.answerCallbackQuery(callbackQueryId, text);
    } catch (err) {
      this.log(`answerCallbackQuery warning: ${formatNetworkError(err)}`);
    }
  }

  private log(line: string): void {
    getPlatformLogger().warn("bot", "event", { message: line });
    this.options.logger?.(line);
  }
}

function formatSearchPreviewMessage(meta: SearchMetadata): string {
  const lines = ["✅ <b>Ссылка рабочая:</b>", ""];
  if (meta.location) {
    lines.push(`📍 ${escapeBotHtml(meta.location)}`);
  }
  if (meta.categoryPath) {
    lines.push(`📂 ${escapeBotHtml(meta.categoryPath)}`);
  }
  if (meta.filtersSummary) {
    lines.push(`⚙️ ${escapeBotHtml(meta.filtersSummary)}`);
  }
  if (typeof meta.totalCount === "number") {
    lines.push(`📊 Сейчас в выдаче: ${meta.totalCount.toLocaleString("ru-RU")}`);
  }
  if (meta.priceSummary) {
    lines.push(`💰 ${escapeBotHtml(meta.priceSummary)}`);
  }
  lines.push("", "✏️ Напишите название для этого поиска или нажмите <b>«Пропустить»</b>.");
  return lines.join("\n");
}

function renderSearchesMessage(
  searches: readonly WatchSearch[],
  globalPaused: boolean,
): {
  text: string;
  replyMarkup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
} {
  if (searches.length === 0) {
    return {
      text:
        "У вас пока нет активных поисков.\n\n" +
        "Просто отправьте сюда ссылку на поиск Авито или нажмите <b>«➕ Добавить поиск»</b>.",
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: globalPaused ? "▶️ Возобновить мониторинг" : "⏸ Поставить всё на паузу",
              callback_data: "global:toggle",
            },
          ],
        ],
      },
    };
  }

  const headerState = globalPaused ? " · <b>⏸ ОБЩАЯ ПАУЗА</b>" : "";
  const lines = [`<b>📋 Мои поиски (${searches.length})${headerState}:</b>`, ""];
  const buttons: Array<Array<{ text: string; callback_data: string }>> = [];

  searches.forEach((s, idx) => {
    const stateIcon = s.paused ? "⏸ на паузе" : "🟢 активен";
    const countPart = s.lastCount !== null ? ` · объявлений: ${s.lastCount}` : " · ждёт проверки";
    lines.push(
      `<b>${idx + 1}. ${escapeBotHtml(s.label)}</b>`,
      `${stateIcon} · каждые ${s.intervalSec}с${countPart}`,
      escapeBotHtml(s.rawUrl),
      "",
    );
    const shortLabel = s.label.length > 16 ? `${s.label.slice(0, 13)}...` : s.label;
    buttons.push([
      {
        text: s.paused ? `▶️ Запуск «${shortLabel}»` : `⏸ Пауза «${shortLabel}»`,
        callback_data: `pause:${s.id}`,
      },
      { text: `🗑 Удалить «${shortLabel}»`, callback_data: `del:${s.id}` },
    ]);
  });

  buttons.push([
    {
      text: globalPaused ? "▶️ Возобновить всё" : "⏸ Пауза всего",
      callback_data: "global:toggle",
    },
  ]);

  return {
    text: lines.join("\n").trimEnd(),
    replyMarkup: { inline_keyboard: buttons },
  };
}

function renderBlacklistMessage(blocked: readonly BlockedSeller[]): {
  text: string;
  replyMarkup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined;
} {
  if (blocked.length === 0) {
    return {
      text:
        "<b>🚫 Чёрный список продавцов пуст.</b>\n\n" +
        "Чтобы скрыть назойливого продавца или скупку навсегда, нажмите кнопку <b>«🚫 В ЧС»</b> под карточкой или команду <code>/blk_...</code> в подписи альбома.",
    };
  }

  const lines = [`<b>🚫 Чёрный список продавцов (${blocked.length}):</b>`, ""];
  const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
  blocked.slice(0, 30).forEach((entry, idx) => {
    const idTag = entry.sellerKey.startsWith("name:") ? "по имени" : `<code>${escapeBotHtml(entry.sellerKey)}</code>`;
    lines.push(`${idx + 1}. <b>${escapeBotHtml(entry.sellerName)}</b> · ${idTag}`);
    const shortName = entry.sellerName.length > 22 ? `${entry.sellerName.slice(0, 19)}…` : entry.sellerName;
    buttons.push([{ text: `♻️ Убрать «${shortName}»`, callback_data: `unblk:${entry.id}` }]);
  });
  if (blocked.length > 30) {
    lines.push("", `<i>Показаны первые 30 из ${blocked.length}.</i>`);
  }

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: buttons },
  };
}

function formatAllowedUserLabel(user: AllowedUser): string {
  const parts: string[] = [];
  if (user.displayName && !user.displayName.startsWith("@")) {
    parts.push(escapeBotHtml(user.displayName));
  }
  if (user.username) {
    parts.push(`@${escapeBotHtml(user.username)}`);
  }
  if (user.telegramId !== null) {
    parts.push(`<code>${user.telegramId}</code>`);
  }
  return parts.join(" · ") || `#${user.id}`;
}

function renderUsersMessage(users: readonly AllowedUser[]): {
  text: string;
  replyMarkup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
} {
  const lines = [`<b>👥 Доступ к боту и рассылка (${users.length}):</b>`, ""];
  const buttons: Array<Array<{ text: string; callback_data: string }>> = [];

  for (const user of users) {
    const roleIcon = user.isAdmin ? "👑" : "👤";
    const notifyLabel = user.notifyEnabled ? "🔔 вкл" : "🔕 выкл";
    const activationLabel = user.chatId !== null ? "✅ активен" : "⏳ ждёт /start";
    lines.push(`${roleIcon} ${formatAllowedUserLabel(user)} — ${notifyLabel} · ${activationLabel}`);

    const rawShort =
      (user.username ? `@${user.username}` : user.displayName || (user.telegramId ? String(user.telegramId) : `#${user.id}`))
        .slice(0, 14);
    const row: Array<{ text: string; callback_data: string }> = [
      {
        text: `${user.notifyEnabled ? "🔕 Выкл" : "🔔 Вкл"} «${rawShort}»`,
        callback_data: `usr:notify:${user.id}`,
      },
    ];
    if (!user.isAdmin) {
      row.push({ text: "🗑 Убрать", callback_data: `usr:del:${user.id}` });
    }
    buttons.push(row);
  }

  lines.push(
    "",
    "<i>Если хотите получать карточки только на второй аккаунт — выключите 🔔 у основного и включите на втором.</i>",
  );
  buttons.push([{ text: "➕ Пригласить (ID или @user)", callback_data: "usr:invite" }]);

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: buttons },
  };
}
