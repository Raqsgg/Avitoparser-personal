import assert from "node:assert/strict";
import test from "node:test";

import type { AvitoClient } from "../src/avito/avito-client.js";
import {
  MENU_BTN_BLACKLIST,
  MENU_BTN_PAUSE,
  MENU_BTN_RESUME,
  MENU_BTN_USERS,
  TelegramBot,
  type TelegramBotApi,
} from "../src/bot/telegram-bot.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

test("TelegramBot enforces strict whitelist, blocks non-whitelisted chats, and adds/pauses/deletes searches", async () => {
  const store = new SqliteStore(":memory:");
  const avito: AvitoClient = {
    async fetchListings() {
      return [];
    },
    async fetchDetails() {
      return {};
    },
    async inspectSearch() {
      return {
        location: "По всей РФ",
        categoryPath: "Электроника › Видеокарты",
        totalCount: 1500,
        filtersSummary: "Выбрано: запрос «rtx»",
        priceSummary: "Цена: до 50 000 ₽",
        suggestedLabel: "RTX РФ",
      };
    },
  };

  const sent: Array<{ chat_id: number; text: string; reply_markup?: unknown }> = [];
  const edited: Array<{ chat_id: number; message_id: number; text: string }> = [];
  const callbacks: Array<{ id: string; text?: string | undefined }> = [];
  let nextMsgId = 100;

  const api: TelegramBotApi = {
    async setMyCommands() {},
    async getUpdates() {
      return [];
    },
    async sendMessage(params) {
      sent.push({ chat_id: params.chat_id, text: params.text, reply_markup: params.reply_markup });
      return { message_id: ++nextMsgId };
    },
    async editMessageText(params) {
      edited.push({ chat_id: params.chat_id, message_id: params.message_id, text: params.text });
    },
    async answerCallbackQuery(id, text) {
      callbacks.push({ id, text });
    },
  };

  let wakeCount = 0;
  const botWithEmptyList = new TelegramBot(store, avito, api, {});
  await botWithEmptyList.handleUpdate({
    update_id: 0,
    message: { message_id: 0, chat: { id: 222 }, from: { id: 222 }, text: "/start" },
  });
  assert.match(sent.at(-1)!.text, /белом списке/);
  assert.equal(store.getOwnerChatId(), null);

  const bot = new TelegramBot(store, avito, api, {
    allowedTelegramIds: [111],
    defaultIntervalSec: 6,
    onWakeMonitor: () => {
      wakeCount += 1;
    },
  });

  // Stranger chat 222 is rejected EVEN BEFORE owner writes /start.
  await bot.handleUpdate({
    update_id: 2,
    message: { message_id: 2, chat: { id: 222 }, from: { id: 222 }, text: "/searches" },
  });
  assert.match(sent.at(-1)!.text, /белом списке/);
  assert.equal(store.getOwnerChatId(), null);
  assert.equal(store.listSearches().length, 0);

  // Whitelisted user 111 is authorized and binds owner_chat_id.
  await bot.handleUpdate({
    update_id: 1,
    message: { message_id: 1, chat: { id: 111 }, from: { id: 111 }, text: "/start" },
  });
  assert.equal(store.getOwnerChatId(), 111);

  // Owner pastes URL -> preview -> auto label.
  await bot.handleUpdate({
    update_id: 3,
    message: {
      message_id: 3,
      chat: { id: 111 },
      from: { id: 111 },
      text: "https://www.avito.ru/all?q=rtx&pmax=50000",
    },
  });
  assert.match(edited.at(-1)!.text, /По всей РФ/);

  await bot.handleUpdate({
    update_id: 4,
    callback_query: {
      id: "cb-1",
      from: { id: 111 },
      message: { message_id: nextMsgId, chat: { id: 111 } },
      data: "label:auto",
    },
  });
  assert.equal(store.listSearches().length, 1);
  assert.equal(store.listSearches()[0]!.label, "RTX РФ");
  assert.equal(wakeCount, 1);

  const searchId = store.listSearches()[0]!.id;

  // Pause individual search via inline button.
  await bot.handleUpdate({
    update_id: 5,
    callback_query: {
      id: "cb-2",
      from: { id: 111 },
      message: { message_id: nextMsgId, chat: { id: 111 } },
      data: `pause:${searchId}`,
    },
  });
  assert.equal(store.getSearchById(searchId)!.paused, true);

  // Resume individual search via inline button.
  await bot.handleUpdate({
    update_id: 6,
    callback_query: {
      id: "cb-3",
      from: { id: 111 },
      message: { message_id: nextMsgId, chat: { id: 111 } },
      data: `pause:${searchId}`,
    },
  });
  assert.equal(store.getSearchById(searchId)!.paused, false);
  assert.equal(wakeCount, 2);

  // Global pause & resume via reply keyboard buttons.
  await bot.handleUpdate({
    update_id: 7,
    message: { message_id: 4, chat: { id: 111 }, from: { id: 111 }, text: MENU_BTN_PAUSE },
  });
  assert.equal(store.isGlobalPaused(), true);

  await bot.handleUpdate({
    update_id: 8,
    message: { message_id: 5, chat: { id: 111 }, from: { id: 111 }, text: MENU_BTN_RESUME },
  });
  assert.equal(store.isGlobalPaused(), false);
  assert.equal(wakeCount, 3);

  // Delete search via inline button.
  await bot.handleUpdate({
    update_id: 9,
    callback_query: {
      id: "cb-4",
      from: { id: 111 },
      message: { message_id: nextMsgId, chat: { id: 111 } },
      data: `del:${searchId}`,
    },
  });
  assert.equal(store.listSearches().length, 0);

  store.close();
});

test("TelegramBot manages seller blacklist via /blk_<id>, blk:<id> inline button without editing card, and /blacklist", async () => {
  const store = new SqliteStore(":memory:");
  const avito: AvitoClient = {
    async fetchListings() {
      return [];
    },
    async fetchDetails() {
      return {};
    },
    async inspectSearch() {
      return {};
    },
  };

  const sent: Array<{ chat_id: number; text: string; reply_markup?: unknown }> = [];
  const edited: Array<{ chat_id: number; message_id: number; text: string; reply_markup?: unknown }> = [];
  const callbacks: Array<{ id: string; text?: string | undefined }> = [];
  let nextMsgId = 300;

  const api: TelegramBotApi = {
    async setMyCommands() {},
    async getUpdates() {
      return [];
    },
    async sendMessage(params) {
      sent.push({ chat_id: params.chat_id, text: params.text, reply_markup: params.reply_markup });
      return { message_id: ++nextMsgId };
    },
    async editMessageText(params) {
      edited.push({
        chat_id: params.chat_id,
        message_id: params.message_id,
        text: params.text,
        reply_markup: params.reply_markup,
      });
    },
    async answerCallbackQuery(id, text) {
      callbacks.push({ id, text });
    },
  };

  const search = store.upsertSearch("https://www.avito.ru/all/gpu", "https://www.avito.ru/all/gpu", "GPU", 15);
  store.recordPollResult({
    searchId: search.id,
    nowMs: 1_000_000,
    listings: [],
    nextRunAtMs: 1_015_000,
    failures: 0,
    lastError: null,
  });
  const pollDiff = store.recordPollResult({
    searchId: search.id,
    nowMs: 1_020_000,
    listings: [
      {
        externalId: "555",
        url: "https://www.avito.ru/moskva/tovary/555",
        title: "RTX 3070",
        price: "28 000 ₽",
        location: "Москва",
        seller: "СкупкаПро",
        sellerId: "brand:abcdef123456",
        rating: "4,8",
        reviews: "50 отзывов",
        description: "Выкуп карт",
        photoUrls: [],
      },
    ],
    nextRunAtMs: 1_035_000,
    failures: 0,
    lastError: null,
  });
  const deliveryId = pollDiff.notifications[0]!.deliveryId;

  const bot = new TelegramBot(store, avito, api, { allowedTelegramIds: [111] });

  // 1. Tapping /blk_<id> from album caption blocks exact account ID + provides undo button.
  await bot.handleUpdate({
    update_id: 1,
    message: { message_id: 10, chat: { id: 111 }, from: { id: 111 }, text: `/blk_${deliveryId}` },
  });
  assert.equal(store.listBlockedSellers().length, 1);
  assert.equal(store.listBlockedSellers()[0]!.sellerKey, "brand:abcdef123456");
  assert.match(sent.at(-1)!.text, /по точному ID профиля/);

  // 2. Undo removes it cleanly via editMessageText on the confirmation toast.
  const entryId = store.listBlockedSellers()[0]!.id;
  await bot.handleUpdate({
    update_id: 2,
    callback_query: {
      id: "cb-undo",
      from: { id: 111 },
      message: { message_id: nextMsgId, chat: { id: 111 } },
      data: `unblk_undo:${entryId}`,
    },
  });
  assert.equal(store.listBlockedSellers().length, 0);
  assert.match(edited.at(-1)!.text, /убран из чёрного списка/);

  // 3. Inline button blk:<id> on photo card never calls editMessageText on the photo card!
  const cardMessageId = 999;
  const editsBeforeBlk = edited.length;
  await bot.handleUpdate({
    update_id: 3,
    callback_query: {
      id: "cb-blk",
      from: { id: 111 },
      message: { message_id: cardMessageId, chat: { id: 111 } },
      data: `blk:${deliveryId}`,
    },
  });
  assert.equal(edited.length, editsBeforeBlk);
  assert.equal(store.listBlockedSellers().length, 1);

  // 4. Reply button / command /blacklist opens list and unblk:<id> removes item in-place.
  await bot.handleUpdate({
    update_id: 4,
    message: { message_id: 11, chat: { id: 111 }, from: { id: 111 }, text: MENU_BTN_BLACKLIST },
  });
  assert.match(sent.at(-1)!.text, /СкупкаПро/);
  const secondEntryId = store.listBlockedSellers()[0]!.id;
  await bot.handleUpdate({
    update_id: 5,
    callback_query: {
      id: "cb-unblk",
      from: { id: 111 },
      message: { message_id: nextMsgId, chat: { id: 111 } },
      data: `unblk:${secondEntryId}`,
    },
  });
  assert.equal(store.listBlockedSellers().length, 0);
  assert.match(edited.at(-1)!.text, /пуст/);

  store.close();
});

test("TelegramBot allows admin to invite by @username or ID, toggle notifications, and revoke access", async () => {
  const store = new SqliteStore(":memory:");
  const avito: AvitoClient = {
    async fetchListings() {
      return [];
    },
    async fetchDetails() {
      return {};
    },
    async inspectSearch() {
      return {};
    },
  };

  const sent: Array<{ chat_id: number; text: string; reply_markup?: unknown }> = [];
  const edited: Array<{ chat_id: number; message_id: number; text: string; reply_markup?: unknown }> = [];
  const callbacks: Array<{ id: string; text?: string | undefined }> = [];
  let nextMsgId = 400;

  const api: TelegramBotApi = {
    async setMyCommands() {},
    async getUpdates() {
      return [];
    },
    async sendMessage(params) {
      sent.push({ chat_id: params.chat_id, text: params.text, reply_markup: params.reply_markup });
      return { message_id: ++nextMsgId };
    },
    async editMessageText(params) {
      edited.push({
        chat_id: params.chat_id,
        message_id: params.message_id,
        text: params.text,
        reply_markup: params.reply_markup,
      });
    },
    async answerCallbackQuery(id, text) {
      callbacks.push({ id, text });
    },
  };

  const bot = new TelegramBot(store, avito, api, { allowedTelegramIds: [111] });

  // 1. Before invite, second account (by @second_acc, id 222) is rejected.
  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      chat: { id: 222 },
      from: { id: 222, username: "second_acc", first_name: "Второй" },
      text: "/start",
    },
  });
  assert.match(sent.at(-1)!.text, /белом списке/);

  // 2. Admin invites @Second_Acc via /invite, and numeric ID 333 via dialog /invite -> text.
  await bot.handleUpdate({
    update_id: 2,
    message: { message_id: 2, chat: { id: 111 }, from: { id: 111 }, text: "/invite @Second_Acc" },
  });
  assert.match(sent.at(-1)!.text, /@second_acc/);

  await bot.handleUpdate({
    update_id: 3,
    message: { message_id: 3, chat: { id: 111 }, from: { id: 111 }, text: "/invite" },
  });
  assert.match(sent.at(-1)!.text, /Отправьте числовой Telegram ID/);
  await bot.handleUpdate({
    update_id: 4,
    message: { message_id: 4, chat: { id: 111 }, from: { id: 111 }, text: "33333" },
  });
  assert.match(sent.at(-1)!.text, /33333/);

  // 3. @second_acc sends /start -> automatically binds telegramId 222 and chatId 222!
  await bot.handleUpdate({
    update_id: 5,
    message: {
      message_id: 5,
      chat: { id: 222 },
      from: { id: 222, username: "second_acc", first_name: "Второй" },
      text: "/start",
    },
  });
  assert.match(sent.at(-1)!.text, /Личный монитор Авито/);
  assert.deepEqual(store.listActiveRecipientChatIds(), [111, 222]);

  // 4. Invited non-admin cannot use /invite or /users.
  await bot.handleUpdate({
    update_id: 6,
    message: { message_id: 6, chat: { id: 222 }, from: { id: 222, username: "second_acc" }, text: MENU_BTN_USERS },
  });
  assert.match(sent.at(-1)!.text, /только основному администратору/);
  await bot.handleUpdate({
    update_id: 7,
    message: { message_id: 7, chat: { id: 222 }, from: { id: 222, username: "second_acc" }, text: "/invite 44444" },
  });
  assert.match(sent.at(-1)!.text, /только основной администратор/);

  // 5. Admin opens /users, mutes main account (111) so alerts route ONLY to second account (222), then revokes 33333.
  await bot.handleUpdate({
    update_id: 8,
    message: { message_id: 8, chat: { id: 111 }, from: { id: 111 }, text: MENU_BTN_USERS },
  });
  const usersListMsgId = nextMsgId;
  assert.match(sent.at(-1)!.text, /Доступ к боту и рассылка \(3\)/);

  const users = store.listAllowedUsers();
  const adminEntry = users.find((u) => u.telegramId === 111)!;
  const invitedIdUser = users.find((u) => u.telegramId === 33333)!;

  await bot.handleUpdate({
    update_id: 9,
    callback_query: {
      id: "cb-mute-admin",
      from: { id: 111 },
      message: { message_id: usersListMsgId, chat: { id: 111 } },
      data: `usr:notify:${adminEntry.id}`,
    },
  });
  assert.deepEqual(store.listActiveRecipientChatIds(), [222]);

  await bot.handleUpdate({
    update_id: 10,
    callback_query: {
      id: "cb-del-333",
      from: { id: 111 },
      message: { message_id: usersListMsgId, chat: { id: 111 } },
      data: `usr:del:${invitedIdUser.id}`,
    },
  });
  assert.equal(store.listAllowedUsers().length, 2);

  // Admin cannot delete themselves, and revoked 33333 is rejected again.
  await bot.handleUpdate({
    update_id: 11,
    callback_query: {
      id: "cb-del-admin",
      from: { id: 111 },
      message: { message_id: usersListMsgId, chat: { id: 111 } },
      data: `usr:del:${adminEntry.id}`,
    },
  });
  assert.equal(store.listAllowedUsers().length, 2);

  await bot.handleUpdate({
    update_id: 12,
    message: { message_id: 12, chat: { id: 33333 }, from: { id: 33333 }, text: "/start" },
  });
  assert.match(sent.at(-1)!.text, /белом списке/);

  store.close();
});
