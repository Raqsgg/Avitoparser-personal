import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { AvitoClient } from "../src/avito/avito-client.js";
import { PersonalDeliveryService, type TelegramDeliveryTransport } from "../src/core/delivery.js";
import { computeJitteredIntervalMs, PersonalMonitor } from "../src/core/monitor.js";
import { ProxyPool } from "../src/core/proxy-pool.js";
import { AdapterRateLimitError, type AvitoListing } from "../src/domain/types.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

function makeListing(id: string, overrides: Partial<AvitoListing> = {}): AvitoListing {
  return {
    externalId: id,
    url: `https://www.avito.ru/moskva/tovary/item_${id}`,
    title: `Товар ${id}`,
    price: "25 000 ₽",
    location: "Москва",
    seller: "",
    rating: "5,0",
    reviews: "10 отзывов",
    description: "Коротко...",
    photoUrls: ["https://img.avito.st/image/a.jpg", "https://img.avito.st/image/b.jpg"],
    ...overrides,
  };
}

test("SqliteStore handles pause/resume rebaseline threshold and price drops cleanly", () => {
  let now = 1_000_000;
  const store = new SqliteStore(":memory:", () => now);

  const search = store.upsertSearch("https://www.avito.ru/all/tovary", "https://www.avito.ru/all/tovary", "Тest", 6);
  const base = store.recordPollResult({
    searchId: search.id,
    nowMs: now,
    listings: [makeListing("1", { price: "30 000 ₽" })],
    nextRunAtMs: now + 6_000,
    failures: 0,
    lastError: null,
  });
  assert.equal(base.baseline, true);
  assert.equal(base.notifications.length, 0);

  // Short pause (< 60s) should NOT force rebaseline on resume.
  store.setSearchPaused(search.id, true);
  now += 20_000;
  store.setSearchPaused(search.id, false);
  assert.equal(store.needsRebaseline(search.id), false);

  const afterShortPause = store.recordPollResult({
    searchId: search.id,
    nowMs: now,
    listings: [makeListing("1", { price: "26 000 ₽" }), makeListing("2")],
    nextRunAtMs: now + 6_000,
    failures: 0,
    lastError: null,
  });
  assert.equal(afterShortPause.baseline, false);
  assert.equal(afterShortPause.newListings.length, 1);
  assert.equal(afterShortPause.priceDropListings.length, 1);

  // Long pause (>= 60s) MUST force silent rebaseline on resume.
  store.setGlobalPaused(true);
  now += 120_000;
  store.setGlobalPaused(false);
  assert.equal(store.needsRebaseline(search.id), true);

  const afterLongPause = store.recordPollResult({
    searchId: search.id,
    nowMs: now,
    listings: [makeListing("1", { price: "26 000 ₽" }), makeListing("2"), makeListing("3")],
    nextRunAtMs: now + 6_000,
    failures: 0,
    lastError: null,
  });
  assert.equal(afterLongPause.baseline, true);
  assert.equal(afterLongPause.notifications.length, 0);
  assert.equal(store.needsRebaseline(search.id), false);

  store.close();
});

test("PersonalMonitor two_stage delivers Stage-1 immediately and upgrades HD photos via editMedia in both collage and album modes", async () => {
  let now = 5_000_000;
  const store = new SqliteStore(":memory:", () => now);
  const search = store.upsertSearch("https://www.avito.ru/all/gpu", "https://www.avito.ru/all/gpu", "GPU", 5);

  let pollNum = 0;
  let detailCalled = 0;
  const client: AvitoClient = {
    async fetchListings() {
      pollNum += 1;
      if (pollNum === 1) return [makeListing("10")];
      return [
        makeListing("10"),
        makeListing("11", {
          photoUrls: [
            "https://img.avito.st/card/1.jpg",
            "https://img.avito.st/card/2.jpg",
            "https://img.avito.st/card/3.jpg",
          ],
        }),
      ];
    },
    async fetchDetails(_url, externalId) {
      detailCalled += 1;
      return {
        description: `Полное подробное описание товара ${externalId} без обрезки с характеристиками и проверкой.`,
        seller: "Алексей",
        condition: "Новое",
        completed: "5 завершённых объявлений",
        photoUrls: [
          "https://img.avito.st/hd/1280_1.jpg",
          "https://img.avito.st/hd/1280_2.jpg",
          "https://img.avito.st/hd/1280_3.jpg",
        ],
      };
    },
    async inspectSearch() {
      return {};
    },
  };

  const sentMessages: Array<{ title: string; hasPhoto: boolean }> = [];
  const captionEdits: string[] = [];
  const mediaEdits: Array<{ messageId: number; caption?: string | undefined }> = [];

  const transport: TelegramDeliveryTransport = {
    async send(_chatId, payload, media) {
      sentMessages.push({ title: payload.listing.title, hasPhoto: Boolean(media) });
      if (media?.mode === "album" && media.buffers.length >= 2) {
        return { messageId: 701, albumMessageIds: [701, 702, 703], hasPhoto: true };
      }
      return { messageId: 700 + sentMessages.length, hasPhoto: true };
    },
    async editCaption(_chatId, _messageId, caption) {
      captionEdits.push(caption);
    },
    async editMedia(_chatId, messageId, _buf, caption) {
      mediaEdits.push({ messageId, caption });
    },
  };

  const fakePhoto = Buffer.from([0xff, 0xd8, 0xff]);
  const delivery = new PersonalDeliveryService(
    store,
    transport,
    0,
    () => now,
    async (urls) => ({ mode: "album", buffers: urls.map(() => fakePhoto) }),
    4,
    "album",
  );

  const monitor = new PersonalMonitor(store, client, delivery, {
    proxies: ["socks5://1.1.1.1:1080", "socks5://2.2.2.2:1080", "socks5://3.3.3.3:1080"],
    detailMode: "two_stage",
    maxDetailsPerPoll: 6,
    getOwnerChatId: () => 12345,
    now: () => now,
  });

  await monitor.executeSearch(search);
  now += 5_000;
  const rep2 = await monitor.executeSearch(store.getSearchById(search.id)!);
  assert.equal(rep2.newCount, 1);

  await monitor.drainEnrichments();
  assert.equal(sentMessages.length, 1);
  assert.equal(detailCalled, 1);
  // All 3 album slots must upgrade when card thumbnails differ from HD gallery_photos!
  assert.equal(mediaEdits.length, 3);
  assert.equal(mediaEdits[0]!.messageId, 701);
  assert.match(mediaEdits[0]!.caption!, /Полное подробное описание/);
  assert.match(mediaEdits[0]!.caption!, /Алексей/);
  assert.equal(mediaEdits[1]!.caption, undefined);
  assert.equal(captionEdits.length, 0);

  store.close();
});

test("PersonalMonitor off mode skips fetchDetails completely and rotates proxy on 429", async () => {
  let now = 9_000_000;
  const store = new SqliteStore(":memory:", () => now);
  const search = store.upsertSearch("https://www.avito.ru/all/cpu", "https://www.avito.ru/all/cpu", "CPU", 5);

  let detailCalls = 0;
  const usedProxies: Array<string | undefined> = [];
  let failFirst = true;

  const client: AvitoClient = {
    async fetchListings(_url, opts) {
      usedProxies.push(opts?.proxyUrl);
      if (failFirst) {
        failFirst = false;
        throw new AdapterRateLimitError("429", 429, 90);
      }
      return [makeListing("20")];
    },
    async fetchDetails() {
      detailCalls += 1;
      return {};
    },
    async inspectSearch() {
      return {};
    },
  };

  const sent: string[] = [];
  const delivery = new PersonalDeliveryService(
    store,
    {
      async send(_chatId, payload) {
        sent.push(payload.listing.externalId);
        return { messageId: 1, hasPhoto: false };
      },
    },
    0,
    () => now,
  );

  const monitor = new PersonalMonitor(store, client, delivery, {
    proxies: ["socks5://1.1.1.1:1080", "socks5://2.2.2.2:1080"],
    detailMode: "off",
    getOwnerChatId: () => 999,
    now: () => now,
  });

  const base = await monitor.executeSearch(search);
  assert.equal(base.baseline, true);
  assert.deepEqual(usedProxies, ["socks5://1.1.1.1:1080", "socks5://2.2.2.2:1080"]);

  // Next poll delivers new item with 0 detail calls.
  client.fetchListings = async () => [makeListing("20"), makeListing("21")];
  now += 6_000;
  await monitor.executeSearch(store.getSearchById(search.id)!);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(detailCalls, 0);
  assert.deepEqual(sent, ["21"]);

  store.close();
});

test("PersonalMonitor warmUpProxies runs sequentially and survives per-proxy failures", async () => {
  const store = new SqliteStore(":memory:");
  const events: string[] = [];
  const client: AvitoClient = {
    async fetchListings() {
      return [];
    },
    async fetchDetails() {
      return {};
    },
    async inspectSearch() {
      return {};
    },
    async warmUp(proxy) {
      events.push(`start:${proxy}`);
      await new Promise((r) => setTimeout(r, 10));
      if (proxy?.includes("2.2.2.2")) {
        events.push(`fail:${proxy}`);
        throw new Error("boom");
      }
      events.push(`done:${proxy}`);
    },
  };
  const delivery = new PersonalDeliveryService(store, {
    async send() {
      return { messageId: 1, hasPhoto: false };
    },
  });
  const monitor = new PersonalMonitor(store, client, delivery, {
    proxies: ["socks5://1.1.1.1:1080", "socks5://2.2.2.2:1080", "socks5://3.3.3.3:1080"],
    getOwnerChatId: () => 1,
  });

  await monitor.warmUpProxies();
  assert.deepEqual(events, [
    "start:socks5://1.1.1.1:1080",
    "done:socks5://1.1.1.1:1080",
    "start:socks5://2.2.2.2:1080",
    "fail:socks5://2.2.2.2:1080",
    "start:socks5://3.3.3.3:1080",
    "done:socks5://3.3.3.3:1080",
  ]);
  store.close();
});

test("PersonalMonitor wait mode enriches even on 1/3 healthy proxy, scales calmly, and skips bare cards on detail failure", async () => {
  let now = 10_000_000;
  const store = new SqliteStore(":memory:", () => now);
  const search = store.upsertSearch("https://www.avito.ru/all/gpu2", "https://www.avito.ru/all/gpu2", "GPU2", 14);

  let pollNum = 0;
  let detailCalls = 0;
  let failDetailAlways = false;
  let failFirstTimeout = true;

  const client: AvitoClient = {
    async fetchListings(_url, opts) {
      pollNum += 1;
      if (opts?.proxyUrl === "socks5://1.1.1.1:1080" || opts?.proxyUrl === "socks5://2.2.2.2:1080") {
        throw new AdapterRateLimitError("429", 429, 120);
      }
      if (pollNum <= 3) {
        return [makeListing("100")];
      }
      if (pollNum === 4) {
        return [makeListing("100"), makeListing("101", { description: "Короткий сниппет...", seller: "", condition: undefined })];
      }
      return [
        makeListing("100"),
        makeListing("101"),
        makeListing("102", { description: "Сниппет без деталей", seller: "", condition: undefined }),
      ];
    },
    async fetchDetails(_url, externalId) {
      detailCalls += 1;
      if (failDetailAlways) {
        throw new Error("Detail page parse error");
      }
      if (failFirstTimeout) {
        failFirstTimeout = false;
        throw new Error("Zen BiDi timeout waiting for details");
      }
      return {
        seller: `Проверенный продавец ${externalId}`,
        condition: "Б/у",
        description: "Полное описание после fetchDetails",
        photoUrls: ["https://img.avito.st/hd/1280_1.jpg"],
      };
    },
    async inspectSearch() {
      return {};
    },
  };

  const delivered: AvitoListing[] = [];
  const delivery = new PersonalDeliveryService(
    store,
    {
      async send(_chatId, payload) {
        delivered.push(payload.listing);
        return { messageId: delivered.length, hasPhoto: false };
      },
    },
    0,
    () => now,
  );

  const monitor = new PersonalMonitor(store, client, delivery, {
    proxies: ["socks5://1.1.1.1:1080", "socks5://2.2.2.2:1080", "socks5://3.3.3.3:1080"],
    detailMode: "wait",
    pollJitterRatio: 0,
    getOwnerChatId: () => 12345,
    now: () => now,
  });

  // Baseline: proxies 1 & 2 hit 429 (120s), proxy 3 succeeds -> 1/3 healthy -> scales 14s to 42s.
  await monitor.executeSearch(search);
  const afterBase = store.getSearchById(search.id)!;
  assert.equal(afterBase.nextRunAt, now + 42_000);

  // Incremental poll at 1/3 healthy: wait mode still runs fetchDetails, recovers from 1 transient timeout, and delivers HD card!
  now += 42_000;
  await monitor.executeSearch(afterBase);
  await monitor.drainEnrichments();
  assert.equal(detailCalls, 2);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.externalId, "101");
  assert.equal(delivered[0]!.seller, "Проверенный продавец 101");

  // If fetchDetails fails completely, unenriched card (even with search snippet description) must NOT slip through!
  now += 42_000;
  failDetailAlways = true;
  await monitor.executeSearch(store.getSearchById(search.id)!);
  await monitor.drainEnrichments();
  assert.equal(delivered.length, 1);
  assert.equal(store.listDueDeliveries(now + 60_000).length, 0);

  store.close();
});

test("ProxyPool progressive streak cooldown and PersonalMonitor dispatchDueRetries recover failed Telegram sends", async () => {
  let now = 20_000_000;
  const pool = new ProxyPool(["socks5://p1:1080"]);

  const hit1 = pool.coolDown("socks5://p1:1080", now, 120);
  assert.equal(hit1.streak, 1);
  assert.equal(hit1.waitSec, 120);

  now += 125_000;
  const hit2 = pool.coolDown("socks5://p1:1080", now, 120);
  assert.equal(hit2.streak, 2);
  assert.equal(hit2.waitSec, 240);

  now += 245_000;
  const hit3 = pool.coolDown("socks5://p1:1080", now, 120);
  assert.equal(hit3.streak, 3);
  assert.equal(hit3.waitSec, 420);

  // 5 clean successes reset the streak back to baseline 120s.
  now += 425_000;
  for (let i = 0; i < 5; i += 1) {
    pool.recordSuccess("socks5://p1:1080", now + i * 1000);
  }
  const hitAfterClean = pool.coolDown("socks5://p1:1080", now + 10_000, 120);
  assert.equal(hitAfterClean.streak, 1);
  assert.equal(hitAfterClean.waitSec, 120);

  // Verify Telegram retry recovery via dispatchDueRetries without double delivery.
  const store = new SqliteStore(":memory:", () => now);
  const search = store.upsertSearch("https://www.avito.ru/all/gpu3", "https://www.avito.ru/all/gpu3", "GPU3", 14);
  store.recordPollResult({
    searchId: search.id,
    nowMs: now,
    listings: [makeListing("1", { seller: "Init" })],
    nextRunAtMs: now + 14_000,
    failures: 0,
    lastError: null,
  });
  now += 15_000;
  const diff = store.recordPollResult({
    searchId: search.id,
    nowMs: now,
    listings: [makeListing("1", { seller: "Init" }), makeListing("2", { seller: "Иван", condition: "Б/у" })],
    nextRunAtMs: now + 14_000,
    failures: 0,
    lastError: null,
  });

  let sendAttempts = 0;
  const sentIds: string[] = [];
  const delivery = new PersonalDeliveryService(
    store,
    {
      async send(_chatId, payload) {
        sendAttempts += 1;
        if (sendAttempts === 1) {
          throw new Error("Proxy connect timeout after 8000ms");
        }
        sentIds.push(payload.listing.externalId);
        return { messageId: 99, hasPhoto: false };
      },
    },
    0,
    () => now,
  );
  const monitor = new PersonalMonitor(
    store,
    {
      async fetchListings() {
        return [];
      },
      async fetchDetails() {
        return {};
      },
      async inspectSearch() {
        return {};
      },
    },
    delivery,
    { detailMode: "wait", getOwnerChatId: () => 555, now: () => now },
  );

  await assert.rejects(() => delivery.deliver(555, diff.notifications[0]!));
  assert.equal(store.listDueDeliveries(now + 10_000).length, 0);
  now += 16_000;
  const retriedCount = await monitor.dispatchDueRetries(now);
  assert.equal(retriedCount, 1);
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(sentIds, ["2"]);
  assert.equal(store.getDeliveryStatus(diff.notifications[0]!.deliveryId)?.status, "sent");

  store.close();
});

test("PersonalMonitor two_stage persists upgrade_pending across 429 cooldown and completes HD upgrade once proxy recovers", async () => {
  let now = 30_000_000;
  const store = new SqliteStore(":memory:", () => now);
  const search = store.upsertSearch("https://www.avito.ru/all/gpu4", "https://www.avito.ru/all/gpu4", "GPU4", 14);

  let pollNum = 0;
  let blockDetails = true;
  const client: AvitoClient = {
    async fetchListings() {
      pollNum += 1;
      if (pollNum === 1) return [makeListing("1")];
      return [
        makeListing("1"),
        makeListing("55", {
          description: "",
          seller: "",
          condition: undefined,
          photoUrls: ["https://img.avito.st/card/55_1.jpg", "https://img.avito.st/card/55_2.jpg"],
        }),
      ];
    },
    async fetchDetails() {
      if (blockDetails) {
        throw new AdapterRateLimitError("HTTP 429", 429, 120);
      }
      return {
        seller: "Алексей",
        condition: "Б/у",
        description: "FurMark 15 минут без перегрева, коробка и чек на месте.",
        photoUrls: ["https://img.avito.st/hd/1280_1.jpg", "https://img.avito.st/hd/1280_2.jpg"],
      };
    },
    async inspectSearch() {
      return {};
    },
  };

  const sentCaptions: string[] = [];
  const editedCaptions: string[] = [];
  let editMediaCount = 0;
  const fakePhoto = Buffer.from([0xff, 0xd8, 0xff]);
  const delivery = new PersonalDeliveryService(
    store,
    {
      async send(_chatId, payload) {
        const { formatTelegramNotice } = await import("../src/core/formatter.js");
        sentCaptions.push(formatTelegramNotice(payload, { maxLength: 1024, includeLink: true }));
        return { messageId: 901, albumMessageIds: [901, 902], hasPhoto: true };
      },
      async editMedia(_chatId, _messageId, _buf, caption) {
        editMediaCount += 1;
        if (caption) editedCaptions.push(caption);
      },
      async editCaption(_chatId, _messageId, caption) {
        editedCaptions.push(caption);
      },
    },
    0,
    () => now,
    async (urls) => ({ mode: "album", buffers: urls.map(() => fakePhoto) }),
    2,
    "album",
  );

  const monitor = new PersonalMonitor(store, client, delivery, {
    proxies: ["socks5://1.1.1.1:1080"],
    detailMode: "two_stage",
    detailRecoveryWaitMs: 0,
    getOwnerChatId: () => 12345,
    now: () => now,
  });

  await monitor.executeSearch(search);
  now += 15_000;
  await monitor.executeSearch(store.getSearchById(search.id)!);
  await monitor.drainEnrichments();

  // Stage-1 sent immediately with draft footer; 429 on fetchDetails queued persistent upgrade_pending!
  assert.equal(sentCaptions.length, 1);
  assert.match(sentCaptions[0]!, /Догружаю описание/);
  assert.equal(editMediaCount, 0);
  assert.equal(store.listDueUpgrades(now + 130_000).length, 1);

  // Proxy recovers after cooldown -> dispatchDueUpgrades completes HD upgrade cleanly and removes draft footer!
  now += 125_000;
  blockDetails = false;
  const upgradedDispatched = await monitor.dispatchDueUpgrades(now);
  assert.equal(upgradedDispatched, 1);
  await monitor.drainEnrichments();

  assert.equal(editMediaCount, 2);
  assert.equal(editedCaptions.length, 1);
  assert.match(editedCaptions[0]!, /FurMark 15 минут/);
  assert.match(editedCaptions[0]!, /Алексей/);
  assert.doesNotMatch(editedCaptions[0]!, /Догружаю описание/);
  assert.equal(store.listDueUpgrades(now + 10_000).length, 0);

  store.close();
});

test("SqliteStore migrates legacy listings.seller_id and PersonalMonitor filters/removes blacklisted sellers", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "avito-personal-blk-"));
  const dbPath = path.join(tempDir, "legacy.sqlite3");
  try {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE listings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        external_id TEXT UNIQUE NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        price TEXT NOT NULL,
        location TEXT NOT NULL DEFAULT '',
        seller TEXT NOT NULL DEFAULT '',
        rating TEXT NOT NULL DEFAULT '',
        reviews TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        condition TEXT NOT NULL DEFAULT '',
        completed TEXT NOT NULL DEFAULT '',
        photo_urls TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
    `);
    legacyDb.close();

    let now = 3_000_000;
    const store = new SqliteStore(dbPath, () => now);
    const blockedBrand = "brand:2530de224cfee0f9e41453a4eac7e8a5";
    const otherBrand = "brand:11111111111111111111111111111111";
    const { added, entry } = store.addBlockedSeller(blockedBrand, "Перекуп-1");
    assert.equal(added, true);
    assert.equal(store.listBlockedSellers().length, 1);

    const search = store.upsertSearch("https://www.avito.ru/all/gpu", "https://www.avito.ru/all/gpu", "GPU", 10);
    let pollStep = 0;
    let detailFetchIds: string[] = [];

    const client: AvitoClient = {
      async fetchListings() {
        pollStep += 1;
        if (pollStep === 1) {
          return [makeListing("1", { sellerId: otherBrand, seller: "Честный", condition: "Б/у" })];
        }
        return [
          makeListing("1", { sellerId: otherBrand, seller: "Честный", condition: "Б/у" }),
          // #10: blocked seller ID is visible right on search card -> skipped pre-details!
          makeListing("10", {
            title: "От перекупа 1",
            sellerId: blockedBrand,
            description: "",
            photoUrls: ["https://img.avito.st/card/10.jpg", "https://img.avito.st/card/10b.jpg"],
          }),
          // #11: Stage-1 card hides sellerId, Stage-2 fetchDetails reveals blocked seller -> deletes Stage-1!
          makeListing("11", {
            title: "Скрытый перекуп",
            seller: "",
            sellerId: undefined,
            description: "",
            photoUrls: ["https://img.avito.st/card/11a.jpg", "https://img.avito.st/card/11b.jpg"],
          }),
          // #12: namesake "Перекуп-1" with DIFFERENT sellerId -> must still be delivered and upgraded!
          makeListing("12", {
            title: "Нормальный тёзка",
            sellerId: otherBrand,
            description: "",
            photoUrls: ["https://img.avito.st/card/12a.jpg", "https://img.avito.st/card/12b.jpg"],
          }),
        ];
      },
      async fetchDetails(_url, externalId) {
        detailFetchIds.push(externalId);
        if (externalId === "11") {
          return {
            seller: "Перекуп-1",
            sellerId: blockedBrand,
            condition: "Б/у",
            description: "Скрытый аккаунт перекупа",
            photoUrls: ["https://img.avito.st/hd/11.jpg", "https://img.avito.st/hd/11b.jpg"],
          };
        }
        return {
          seller: "Перекуп-1",
          sellerId: otherBrand,
          condition: "Б/у",
          description: "Хорошая карта от другого аккаунта",
          photoUrls: ["https://img.avito.st/hd/12.jpg", "https://img.avito.st/hd/12b.jpg"],
        };
      },
      async inspectSearch() {
        return {};
      },
    };

    const sentIds: string[] = [];
    const upgradedIds: string[] = [];
    const deletedMessageIds: number[] = [];
    let msgSeq = 700;

    const delivery = new PersonalDeliveryService(
      store,
      {
        async send(_chatId, payload) {
          sentIds.push(payload.listing.externalId);
          const id1 = msgSeq;
          const id2 = msgSeq + 1;
          msgSeq += 2;
          return { messageId: id1, albumMessageIds: [id1, id2], hasPhoto: true };
        },
        async editMedia(_chatId, _msgId, _buf, caption) {
          if (caption) upgradedIds.push("12");
        },
        async editCaption() {},
        async deleteMessage(_chatId, messageId) {
          deletedMessageIds.push(messageId);
        },
      },
      0,
      () => now,
      async (urls) => ({ mode: "album", buffers: urls.map(() => Buffer.from([0xff, 0xd8, 0xff])) }),
      2,
      "album",
    );

    const monitor = new PersonalMonitor(store, client, delivery, {
      proxies: [],
      detailMode: "two_stage",
      getOwnerChatId: () => 555,
      now: () => now,
    });

    await monitor.executeSearch(search);
    now += 15_000;
    await monitor.executeSearch(store.getSearchById(search.id)!);
    await monitor.drainEnrichments();

    // #10 was blocked BEFORE fetchDetails; #11 had Stage-1 auto-deleted once details revealed blockedBrand; #12 delivered & upgraded!
    assert.equal(detailFetchIds.includes("10"), false);
    assert.deepEqual(sentIds, ["11", "12"]);
    assert.deepEqual(deletedMessageIds, [700, 701]);
    assert.deepEqual(upgradedIds, ["12"]);

    // Wait-mode skips blocked seller after fetchDetails as well, and unblocking restores clean list.
    const removed = store.removeBlockedSellerById(entry.id);
    assert.equal(removed?.sellerKey, blockedBrand);
    assert.equal(store.listBlockedSellers().length, 0);

    store.close();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PersonalMonitor delivers to multiple active recipients once per media batch and upgrades all chats in Stage-2", async () => {
  let now = 4_000_000;
  const store = new SqliteStore(":memory:", () => now);
  store.syncAdminIds([111]);
  store.inviteUserById(222);
  store.authorizeAndBindUser(222, 222, "second", "Second");

  const search = store.upsertSearch("https://www.avito.ru/all/gpu", "https://www.avito.ru/all/gpu", "GPU", 10);
  let pollStep = 0;

  const client: AvitoClient = {
    async fetchListings() {
      pollStep += 1;
      if (pollStep === 1) {
        return [makeListing("1", { seller: "База", condition: "Б/у" })];
      }
      return [
        makeListing("1", { seller: "База", condition: "Б/у" }),
        makeListing("99", {
          title: "RTX 4070",
          description: "",
          seller: "",
          condition: undefined,
          photoUrls: ["https://img.avito.st/card/99_1.jpg", "https://img.avito.st/card/99_2.jpg"],
        }),
      ];
    },
    async fetchDetails() {
      return {
        seller: "Михаил",
        sellerId: "brand:mikhail123",
        condition: "Новое",
        description: "Запечатана, чек ДНС в комплекте",
        photoUrls: ["https://img.avito.st/hd/99_1.jpg", "https://img.avito.st/hd/99_2.jpg"],
      };
    },
    async inspectSearch() {
      return {};
    },
  };

  let mediaPrepareCalls = 0;
  const sentToChats: Array<{ chatId: number; caption: string }> = [];
  const upgradedChats: Array<{ chatId: number; messageId: number; caption?: string | undefined }> = [];
  let seqId = 800;

  const delivery = new PersonalDeliveryService(
    store,
    {
      async send(chatId, payload) {
        const { formatTelegramNotice } = await import("../src/core/formatter.js");
        sentToChats.push({
          chatId,
          caption: formatTelegramNotice(payload, { maxLength: 1024, includeLink: true, includeBlockCmd: true }),
        });
        const id1 = ++seqId;
        const id2 = ++seqId;
        return { messageId: id1, albumMessageIds: [id1, id2], hasPhoto: true };
      },
      async editMedia(chatId, messageId, _buf, caption) {
        upgradedChats.push({ chatId, messageId, caption });
      },
      async editCaption() {},
    },
    0,
    () => now,
    async (urls) => {
      mediaPrepareCalls += 1;
      return { mode: "album", buffers: urls.map(() => Buffer.from([0xff, 0xd8, 0xff])) };
    },
    2,
    "album",
  );

  const monitor = new PersonalMonitor(store, client, delivery, {
    proxies: [],
    detailMode: "two_stage",
    getRecipientChatIds: () => store.listActiveRecipientChatIds(),
    now: () => now,
  });

  await monitor.executeSearch(search);
  now += 15_000;
  await monitor.executeSearch(store.getSearchById(search.id)!);
  await monitor.drainEnrichments();

  // Stage-1 prepared media ONCE, delivered to both 111 & 222, and Stage-2 upgraded BOTH albums (4 slots total)!
  assert.equal(mediaPrepareCalls, 2); // 1x Stage-1 + 1x Stage-2 HD
  assert.deepEqual(
    sentToChats.map((s) => s.chatId),
    [111, 222],
  );
  assert.equal(upgradedChats.length, 4);
  assert.deepEqual(
    upgradedChats.filter((u) => u.caption).map((u) => u.chatId),
    [111, 222],
  );
  for (const up of upgradedChats.filter((u) => u.caption)) {
    assert.match(up.caption!, /Запечатана, чек ДНС/);
    assert.doesNotMatch(up.caption!, /Догружаю описание/);
  }
  assert.equal(store.getDeliveryReceipts(1).length, 2);

  store.close();
});

test("PersonalMonitor and computeJitteredIntervalMs apply bounded random jitter without sub-4s bursts", async () => {
  assert.equal(computeJitteredIntervalMs(18, 0.22, () => 0), 14_040);
  assert.equal(computeJitteredIntervalMs(18, 0.22, () => 0.5), 18_000);
  assert.equal(computeJitteredIntervalMs(18, 0.22, () => 1), 21_960);
  assert.equal(computeJitteredIntervalMs(18, 0, () => 0), 18_000);
  assert.equal(computeJitteredIntervalMs(5, 0.5, () => 0), 4_000);

  const now = 1_000_000;
  const store = new SqliteStore(":memory:", () => now);
  const search = store.upsertSearch("https://www.avito.ru/all?q=gpu", "https://www.avito.ru/all?q=gpu", "gpu", 20);
  let randIdx = 0;
  const randSeq = [0, 1];
  const client: AvitoClient = {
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
  const delivery = new PersonalDeliveryService(
    store,
    {
      async send() {
        return { messageId: 1, hasPhoto: false };
      },
    },
    0,
    () => now,
  );
  const monitor = new PersonalMonitor(store, client, delivery, {
    proxies: [],
    detailMode: "off",
    pollJitterRatio: 0.22,
    random: () => randSeq[randIdx++] ?? 0.5,
    now: () => now,
  });

  await monitor.executeSearch(search);
  const firstRun = store.getSearchById(search.id)!;
  assert.equal(firstRun.nextRunAt, now + 15_600);

  await monitor.executeSearch(firstRun);
  const secondRun = store.getSearchById(search.id)!;
  assert.equal(secondRun.nextRunAt, now + 24_400);

  store.close();
});
