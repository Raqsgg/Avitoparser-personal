import assert from "node:assert/strict";
import test from "node:test";

import { parseAllowedTelegramIds, parseDetailMode, parsePhotoMode, resolvePersonalPollingProfile } from "../src/config.js";
import { buildAlbumPhotoBuffers, buildUpgradeAlbumBuffers, composeCollageFromBuffers } from "../src/core/collage.js";
import { buildListingMarkup, compactLocation, formatTelegramNotice, plainListingDescription } from "../src/core/formatter.js";
import { formatConsoleEvent } from "../src/core/logger.js";
import { canonicalizeAvitoUrl, isAvitoSearchUrl } from "../src/domain/canonicalize.js";
import { buildPreEnrichCloneKey, isDuplicateCloneListing } from "../src/domain/listing-clone.js";
import { computePriceDrop, parsePriceAmount } from "../src/domain/price.js";
import {
  extractAvitoSellerId,
  isListingFromBlockedSeller,
  resolveSellerBlockIdentity,
} from "../src/domain/seller.js";
import sharp from "sharp";

test("resolvePersonalPollingProfile tunes sustainable fast intervals across 0..4+ proxies and modes", () => {
  assert.deepEqual(resolvePersonalPollingProfile(0, "wait"), { pollIntervalSec: 35, maxDetailsPerPoll: 4 });
  assert.deepEqual(resolvePersonalPollingProfile(1, "wait"), { pollIntervalSec: 32, maxDetailsPerPoll: 4 });
  assert.deepEqual(resolvePersonalPollingProfile(2, "wait"), { pollIntervalSec: 22, maxDetailsPerPoll: 6 });
  assert.deepEqual(resolvePersonalPollingProfile(3, "wait"), { pollIntervalSec: 14, maxDetailsPerPoll: 9 });
  assert.deepEqual(resolvePersonalPollingProfile(3, "off"), { pollIntervalSec: 10, maxDetailsPerPoll: 0 });
  assert.deepEqual(resolvePersonalPollingProfile(6, "wait"), { pollIntervalSec: 7, maxDetailsPerPoll: 9 });
  assert.deepEqual(resolvePersonalPollingProfile(3, "wait", 2, 5), { pollIntervalSec: 2, maxDetailsPerPoll: 5 });
  assert.equal(parseDetailMode(undefined), "two_stage");
  assert.equal(parseDetailMode("off"), "off");
  assert.equal(parseDetailMode("wait"), "wait");
  assert.equal(parseDetailMode("two_stage"), "two_stage");
  assert.equal(parsePhotoMode("collage"), "collage");
  assert.equal(parsePhotoMode(undefined), "album");
  assert.deepEqual(parseAllowedTelegramIds("123456789, 999888, bad, 0, 123456789", "777"), [
    123456789,
    999888,
    777,
  ]);
});

test("canonicalizeAvitoUrl normalizes mobile hosts, tracking params, and rejects non-Avito URLs", () => {
  assert.equal(isAvitoSearchUrl("https://m.avito.ru/all/telefony?q=iphone"), true);
  assert.equal(isAvitoSearchUrl("https://www.cian.ru/cat.php"), false);
  assert.equal(
    canonicalizeAvitoUrl("https://m.avito.ru/all/videokarty/?utm_source=tg&s=104&cd=1"),
    "https://www.avito.ru/all/videokarty?cd=1&s=104",
  );
});

test("price helpers, clone detection, description cleanup, and collage rendering work cleanly", async () => {
  assert.equal(parsePriceAmount("45 000 ₽"), 45_000);
  assert.equal(parsePriceAmount("Договорная"), null);
  const drop = computePriceDrop("50 000 ₽", 50_000, 42_500, 2);
  assert.ok(drop);
  assert.equal(drop.dropPercent, 15);
  assert.equal(drop.dropCount, 2);

  const a = { title: "RTX 3080", price: "35 000 ₽", seller: "", rating: "4,9", reviews: "25 отзывов", description: "" };
  const b = { title: "RTX 3080", price: "35000 ₽", seller: "", rating: "4.9", reviews: "25 отзывов", description: "" };
  assert.equal(buildPreEnrichCloneKey(a), buildPreEnrichCloneKey(b));
  assert.equal(isDuplicateCloneListing(a, b), true);

  assert.equal(plainListingDescription("<p>Состояние отличное<br>• Полный комплект</p>"), "Состояние отличное\n• Полный комплект");
  assert.equal(compactLocation("Московская область, г.о. Химки, Химки"), "Химки");

  const notice = formatTelegramNotice({
    searchLabel: "Видеокарты РФ",
    eventType: "price_drop",
    priceDrop: drop,
    listing: {
      externalId: "123",
      url: "https://www.avito.ru/moskva/tovary/123",
      title: "RTX 3080 10GB",
      price: "42 500 ₽",
      location: "Москва",
      seller: "Иван",
      rating: "5,0",
      reviews: "12 отзывов",
      description: "<p>Без торга</p>",
      condition: "Б/у",
      photoUrls: [],
    },
  });
  assert.match(notice, /🔥 <b>RTX 3080 10GB<\/b>/);
  assert.match(notice, /<s>50 000 ₽<\/s> \(-15%\)/);
  assert.match(notice, /2-е снижение/);

  const img = await sharp({
    create: { width: 1280, height: 720, channels: 3, background: { r: 30, g: 120, b: 220 } },
  })
    .jpeg()
    .toBuffer();
  const collage = await composeCollageFromBuffers([img, img, img]);
  assert.ok(collage && collage.length > 500);
  const collageMeta = await sharp(collage).metadata();
  assert.equal(collageMeta.width, 1280);
  assert.equal(collageMeta.height, 1280);

  const albumBufs = await buildAlbumPhotoBuffers(
    ["https://img.avito.st/1.jpg", "https://img.avito.st/2.jpg"],
    4,
    async () => img,
  );
  assert.equal(albumBufs.length, 2);
  const albumMeta = await sharp(albumBufs[0]!).metadata();
  assert.equal(albumMeta.width, 1280);
  assert.equal(albumMeta.height, 720);

  // 1-slot Stage-1 upgraded with 3 HD photos produces 1280x1280 collage; 2-slot Stage-1 upgraded with 4 HD photos packs tail collage into slot 2!
  const up1to3 = await buildUpgradeAlbumBuffers(
    ["https://img.avito.st/1.jpg", "https://img.avito.st/2.jpg", "https://img.avito.st/3.jpg"],
    1,
    async () => img,
  );
  assert.equal(up1to3.length, 1);
  const up1Meta = await sharp(up1to3[0]!).metadata();
  assert.equal(up1Meta.width, 1280);
  assert.equal(up1Meta.height, 1280);

  const up2to4 = await buildUpgradeAlbumBuffers(
    ["https://img.avito.st/1.jpg", "https://img.avito.st/2.jpg", "https://img.avito.st/3.jpg", "https://img.avito.st/4.jpg"],
    2,
    async () => img,
  );
  assert.equal(up2to4.length, 2);
  const slot0Meta = await sharp(up2to4[0]!).metadata();
  const slot1Meta = await sharp(up2to4[1]!).metadata();
  assert.equal(slot0Meta.width, 1280);
  assert.equal(slot0Meta.height, 720);
  assert.equal(slot1Meta.width, 1280);
  assert.equal(slot1Meta.height, 1280);

  const pendingDraft = formatTelegramNotice(
    {
      searchLabel: "Видеокарты РФ",
      eventType: "new",
      stage1Pending: true,
      listing: {
        externalId: "125",
        url: "https://www.avito.ru/moskva/tovary/125",
        title: "RTX 3070",
        price: "30 000 ₽",
        location: "Москва",
        seller: "",
        rating: "",
        reviews: "",
        description: "",
        photoUrls: [],
      },
    },
    { maxLength: 1024 },
  );
  assert.match(pendingDraft, /⏳ <i>Догружаю описание/);

  const albumNotice = formatTelegramNotice(
    {
      searchLabel: "Видеокарты РФ",
      eventType: "new",
      listing: {
        externalId: "124",
        url: "https://www.avito.ru/moskva/tovary/124",
        title: "RTX 3080",
        price: "40 000 ₽",
        location: "Москва",
        seller: "Тест",
        rating: "5,0",
        reviews: "5 отзывов",
        description: "Длинное описание ".repeat(80),
        photoUrls: [],
      },
    },
    { maxLength: 1024, includeLink: true },
  );
  assert.ok(albumNotice.length <= 1024);
  assert.match(albumNotice, /Открыть объявление/);
});

test("seller blacklist identity isolates exact Avito profile IDs from namesakes and formats /blk commands", () => {
  assert.equal(
    extractAvitoSellerId("/brands/2530de224cfee0f9e41453a4eac7e8a5?iid=8460757746&src=search_seller_info"),
    "brand:2530de224cfee0f9e41453a4eac7e8a5",
  );
  assert.equal(
    extractAvitoSellerId("https://www.avito.ru/user/AbC123_hash/profile?src=sharing"),
    "user:abc123_hash",
  );
  assert.equal(extractAvitoSellerId("brand:i219217095"), "brand:i219217095");

  const boris1 = resolveSellerBlockIdentity({
    seller: "Борис",
    sellerId: "brand:2530de224cfee0f9e41453a4eac7e8a5",
  });
  const boris2 = resolveSellerBlockIdentity({
    seller: "Борис",
    sellerId: "brand:99999999999999999999999999999999",
  });
  assert.ok(boris1 && boris2);
  assert.equal(boris1.exact, true);
  assert.notEqual(boris1.key, boris2.key);

  const blocked = new Set<string>([boris1.key]);
  // Same display name ("Борис") but different profile hash is NOT blocked!
  assert.equal(
    isListingFromBlockedSeller({ seller: "Борис", sellerId: boris2.key }, blocked).blocked,
    false,
  );
  // Same profile hash stays blocked even if the seller renames their shop!
  assert.equal(
    isListingFromBlockedSeller({ seller: "Другое Имя", sellerId: boris1.key }, blocked).blocked,
    true,
  );

  // Generic guest labels without ID never produce a block identity.
  assert.equal(resolveSellerBlockIdentity({ seller: "Пользователь" }), null);

  const albumWithBlk = formatTelegramNotice(
    {
      deliveryId: 42,
      searchLabel: "Видеокарты РФ",
      eventType: "new",
      listing: {
        externalId: "900",
        url: "https://www.avito.ru/moskva/tovary/900",
        title: "RTX 3060 Ti",
        price: "27 000 ₽",
        location: "Москва",
        seller: "Борис",
        sellerId: "brand:2530de224cfee0f9e41453a4eac7e8a5",
        rating: "5,0",
        reviews: "3 отзыва",
        description: "Живая карта ".repeat(80),
        photoUrls: [],
      },
    },
    { maxLength: 1024, includeLink: true, includeBlockCmd: true },
  );
  assert.ok(albumWithBlk.length <= 1024);
  assert.match(albumWithBlk, /\/blk_42$/);

  const markup = buildListingMarkup("https://www.avito.ru/moskva/tovary/900", {
    deliveryId: 42,
    sellerLabel: "Борис",
  });
  assert.equal(markup.inline_keyboard.length, 2);
  assert.deepEqual(markup.inline_keyboard[1], [{ text: "🚫 В ЧС: «Борис»", callback_data: "blk:42" }]);
});

test("formatConsoleEvent renders compact live events and redacts secrets on warnings/errors", () => {
  const stamp = "2026-12-16 01:21:59.087";
  assert.equal(
    formatConsoleEvent(stamp, "INFO", "monitor", "check.done", {
      label: "rx 6900 xt",
      baseline: false,
      found: 47,
      newCount: 2,
      priceDrops: 1,
      durationMs: 927,
      proxy: "direct",
    }),
    "[01:21:59] [OK] [rx 6900 xt] найдено 47, новых 2, снижений 1 (0.9s, direct)",
  );
  assert.equal(
    formatConsoleEvent(stamp, "INFO", "delivery", "sent", {
      externalId: "8551706541",
      eventType: "new",
      albumSize: 4,
      lagMs: 1420,
    }),
    "[01:21:59] [SEND] Отправлено #8551706541 (новое, фото: 4, 1.4s)",
  );
  assert.equal(
    formatConsoleEvent(stamp, "INFO", "delivery", "upgraded", {
      externalId: "8551706541",
      albumSlotsUpgraded: 4,
    }),
    "[01:21:59] [HD] HD-апгрейд #8551706541 (4 слота)",
  );
  assert.equal(formatConsoleEvent(stamp, "INFO", "startup", "personal.start", {}), null);

  const errLine = formatConsoleEvent(stamp, "WARN", "monitor", "check.failed", {
    url: "https://api.telegram.org/bot9999999:FAKE_TOKEN_1234567890123456/getMe",
    proxy: "socks5://fakeUser:fakePass999@10.0.0.1:9089",
  });
  assert.ok(errLine);
  assert.match(errLine, /\[WARN\] \[monitor\] check\.failed/);
  assert.doesNotMatch(errLine, /FAKE_TOKEN_1234567890123456/);
  assert.doesNotMatch(errLine, /fakePass999/);
});
