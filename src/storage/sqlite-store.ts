import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { isDuplicateCloneListing } from "../domain/listing-clone.js";
import { computePriceDrop, formatPriceRub, parsePriceAmount } from "../domain/price.js";
import type {
  AllowedUser,
  AvitoListing,
  BlockedSeller,
  DeliveryChatReceipt,
  DeliveryEventType,
  PendingNotification,
  PriceDropMeta,
  Stage2PendingUpgrade,
  WatchSearch,
} from "../domain/types.js";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canonical_url TEXT UNIQUE NOT NULL,
  raw_url TEXT NOT NULL,
  label TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  paused_at INTEGER,
  needs_rebaseline INTEGER NOT NULL DEFAULT 0,
  interval_sec INTEGER NOT NULL DEFAULT 6,
  next_run_at INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  last_count INTEGER,
  last_error TEXT,
  initialized_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_searches_due ON searches (paused, next_run_at, id);

CREATE TABLE IF NOT EXISTS seen_listings (
  search_id INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_price_text TEXT NOT NULL DEFAULT '',
  last_price_amount INTEGER,
  lowest_price_amount INTEGER,
  price_drop_count INTEGER NOT NULL DEFAULT 0,
  last_price_changed_at INTEGER,
  PRIMARY KEY (search_id, external_id)
);

CREATE TABLE IF NOT EXISTS listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id TEXT UNIQUE NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  price TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  seller TEXT NOT NULL DEFAULT '',
  seller_id TEXT NOT NULL DEFAULT '',
  rating TEXT NOT NULL DEFAULT '',
  reviews TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  condition TEXT NOT NULL DEFAULT '',
  completed TEXT NOT NULL DEFAULT '',
  photo_urls TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  search_id INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL DEFAULT 'new',
  event_key TEXT NOT NULL DEFAULT 'new',
  previous_price TEXT NOT NULL DEFAULT '',
  previous_price_amount INTEGER,
  drop_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  telegram_message_id INTEGER,
  telegram_album_ids TEXT NOT NULL DEFAULT '[]',
  has_photo INTEGER NOT NULL DEFAULT 0,
  upgrade_status TEXT NOT NULL DEFAULT 'none',
  upgrade_attempts INTEGER NOT NULL DEFAULT 0,
  next_upgrade_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE (listing_id, event_key)
);

CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS bot_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS blocked_sellers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_key TEXT UNIQUE NOT NULL,
  seller_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS allowed_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id INTEGER UNIQUE,
  chat_id INTEGER,
  username TEXT UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  notify_enabled INTEGER NOT NULL DEFAULT 1,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS delivery_receipts (
  delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  telegram_album_ids TEXT NOT NULL DEFAULT '[]',
  has_photo INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (delivery_id, chat_id)
);
`;

const REBASELINE_PAUSE_THRESHOLD_MS = 60_000;

function deduplicateListings(listings: readonly AvitoListing[]): AvitoListing[] {
  const seen = new Set<string>();
  const result: AvitoListing[] = [];
  for (const item of listings) {
    if (seen.has(item.externalId)) continue;
    seen.add(item.externalId);
    result.push(item);
  }
  return result;
}

function parsePhotoUrls(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((x) => String(x));
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function mapListingRow(row: Record<string, unknown>): AvitoListing {
  return {
    externalId: String(row.external_id),
    url: String(row.url),
    title: String(row.title),
    price: String(row.price),
    location: String(row.location ?? ""),
    seller: String(row.seller ?? ""),
    ...(row.seller_id ? { sellerId: String(row.seller_id) } : {}),
    rating: String(row.rating ?? ""),
    reviews: String(row.reviews ?? ""),
    description: String(row.description ?? ""),
    condition: row.condition ? String(row.condition) : undefined,
    completed: row.completed ? String(row.completed) : undefined,
    photoUrls: parsePhotoUrls(row.photo_urls),
  };
}

function parseAlbumIds(raw: unknown): number[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]"));
    if (Array.isArray(parsed)) {
      return parsed.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);
    }
  } catch {
    // Fallback below.
  }
  return [];
}

function mapAllowedUserRow(row: Record<string, unknown>): AllowedUser {
  return {
    id: Number(row.id),
    telegramId: row.telegram_id === null || row.telegram_id === undefined ? null : Number(row.telegram_id),
    chatId: row.chat_id === null || row.chat_id === undefined ? null : Number(row.chat_id),
    username: row.username ? String(row.username) : null,
    displayName: String(row.display_name ?? ""),
    notifyEnabled: Number(row.notify_enabled ?? 1) === 1,
    isAdmin: Number(row.is_admin ?? 0) === 1,
    createdAt: Number(row.created_at),
  };
}

function mapSearchRow(row: Record<string, unknown>): WatchSearch {
  return {
    id: Number(row.id),
    canonicalUrl: String(row.canonical_url),
    rawUrl: String(row.raw_url),
    label: String(row.label),
    paused: Number(row.paused) === 1,
    intervalSec: Number(row.interval_sec),
    nextRunAt: Number(row.next_run_at),
    failures: Number(row.failures),
    initializedAt: row.initialized_at === null ? null : Number(row.initialized_at),
    lastCount: row.last_count === null ? null : Number(row.last_count),
    lastError: row.last_error === null ? null : String(row.last_error),
  };
}

export interface SearchPollRecordInput {
  searchId: number;
  nowMs: number;
  listings: AvitoListing[] | null;
  nextRunAtMs: number;
  failures: number;
  lastError: string | null;
  forceBaseline?: boolean | undefined;
}

export interface RecordedPollDiff {
  baseline: boolean;
  newListings: AvitoListing[];
  priceDropListings: AvitoListing[];
  notifications: PendingNotification[];
}

export class SqliteStore {
  private readonly db: DatabaseSync;

  constructor(
    dbPath = ":memory:",
    private readonly now: () => number = () => Date.now(),
  ) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
    this.ensureListingsColumns();
    this.ensureDeliveriesColumns();
  }

  private ensureListingsColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(listings)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("seller_id")) {
      this.db.exec("ALTER TABLE listings ADD COLUMN seller_id TEXT NOT NULL DEFAULT ''");
    }
  }

  private ensureDeliveriesColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(deliveries)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("telegram_album_ids")) {
      this.db.exec("ALTER TABLE deliveries ADD COLUMN telegram_album_ids TEXT NOT NULL DEFAULT '[]'");
    }
    if (!existing.has("upgrade_status")) {
      this.db.exec("ALTER TABLE deliveries ADD COLUMN upgrade_status TEXT NOT NULL DEFAULT 'none'");
    }
    if (!existing.has("upgrade_attempts")) {
      this.db.exec("ALTER TABLE deliveries ADD COLUMN upgrade_attempts INTEGER NOT NULL DEFAULT 0");
    }
    if (!existing.has("next_upgrade_at")) {
      this.db.exec("ALTER TABLE deliveries ADD COLUMN next_upgrade_at INTEGER NOT NULL DEFAULT 0");
    }
  }

  upsertSearch(canonicalUrl: string, rawUrl: string, label: string, intervalSec: number): WatchSearch {
    const nowMs = this.now();
    this.db
      .prepare(
        `INSERT INTO searches (canonical_url, raw_url, label, paused, interval_sec, next_run_at, created_at)
         VALUES (?, ?, ?, 0, ?, ?, ?)
         ON CONFLICT(canonical_url) DO UPDATE SET
           raw_url = excluded.raw_url,
           label = excluded.label,
           paused = 0,
           paused_at = NULL,
           next_run_at = MIN(searches.next_run_at, excluded.next_run_at)`,
      )
      .run(canonicalUrl, rawUrl, label, intervalSec, nowMs, nowMs);

    const row = this.db
      .prepare("SELECT * FROM searches WHERE canonical_url = ?")
      .get(canonicalUrl) as Record<string, unknown>;
    return mapSearchRow(row);
  }

  syncInterval(intervalSec: number, nowMs = this.now()): void {
    const capNextRunAt = nowMs + intervalSec * 1000;
    this.db
      .prepare("UPDATE searches SET interval_sec = ?, next_run_at = MIN(next_run_at, ?)")
      .run(intervalSec, capNextRunAt);
  }

  listSearches(): WatchSearch[] {
    const rows = this.db
      .prepare("SELECT * FROM searches ORDER BY id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapSearchRow);
  }

  getSearchById(searchId: number): WatchSearch | null {
    const row = this.db
      .prepare("SELECT * FROM searches WHERE id = ?")
      .get(searchId) as Record<string, unknown> | undefined;
    return row ? mapSearchRow(row) : null;
  }

  needsRebaseline(searchId: number): boolean {
    const row = this.db
      .prepare("SELECT needs_rebaseline FROM searches WHERE id = ?")
      .get(searchId) as { needs_rebaseline: number } | undefined;
    return row?.needs_rebaseline === 1;
  }

  listDueSearches(nowMs: number, limit = 10): WatchSearch[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM searches
         WHERE paused = 0 AND next_run_at <= ?
         ORDER BY next_run_at ASC, id ASC
         LIMIT ?`,
      )
      .all(nowMs, limit) as Array<Record<string, unknown>>;
    return rows.map(mapSearchRow);
  }

  getNextDueTime(): number | null {
    const row = this.db
      .prepare("SELECT MIN(next_run_at) AS next_due FROM searches WHERE paused = 0")
      .get() as { next_due: number | null } | undefined;
    return row?.next_due ?? null;
  }

  setSearchPaused(searchId: number, paused: boolean): WatchSearch | null {
    const nowMs = this.now();
    const existing = this.db
      .prepare("SELECT id, paused, paused_at, initialized_at FROM searches WHERE id = ?")
      .get(searchId) as
      | { id: number; paused: number; paused_at: number | null; initialized_at: number | null }
      | undefined;
    if (!existing) return null;

    if (paused) {
      this.db
        .prepare("UPDATE searches SET paused = 1, paused_at = COALESCE(paused_at, ?) WHERE id = ?")
        .run(nowMs, searchId);
    } else {
      const shouldRebaseline =
        existing.initialized_at !== null &&
        existing.paused === 1 &&
        existing.paused_at !== null &&
        nowMs - existing.paused_at >= REBASELINE_PAUSE_THRESHOLD_MS;
      this.db
        .prepare(
          `UPDATE searches
           SET paused = 0,
               paused_at = NULL,
               needs_rebaseline = CASE WHEN ? = 1 THEN 1 ELSE needs_rebaseline END,
               next_run_at = ?
           WHERE id = ?`,
        )
        .run(shouldRebaseline ? 1 : 0, nowMs, searchId);
    }
    return this.getSearchById(searchId);
  }

  deleteSearch(searchId: number): boolean {
    const res = this.db.prepare("DELETE FROM searches WHERE id = ?").run(searchId);
    return Number(res.changes) > 0;
  }

  isGlobalPaused(): boolean {
    return this.getBotState("global_paused") === "1";
  }

  setGlobalPaused(paused: boolean): boolean {
    const nowMs = this.now();
    if (paused) {
      this.setBotState("global_paused", "1");
      if (!this.getBotState("global_paused_at")) {
        this.setBotState("global_paused_at", String(nowMs));
      }
      this.expirePendingDeliveries(nowMs + 1, "global_paused");
      return true;
    }

    const pausedAtRaw = this.getBotState("global_paused_at");
    const pausedAtMs = pausedAtRaw ? Number(pausedAtRaw) : 0;
    const shouldRebaseline = pausedAtMs > 0 && nowMs - pausedAtMs >= REBASELINE_PAUSE_THRESHOLD_MS;
    this.setBotState("global_paused", "0");
    this.setBotState("global_paused_at", "");
    this.db
      .prepare(
        `UPDATE searches
         SET needs_rebaseline = CASE WHEN ? = 1 AND initialized_at IS NOT NULL THEN 1 ELSE needs_rebaseline END,
             next_run_at = ?
         WHERE paused = 0`,
      )
      .run(shouldRebaseline ? 1 : 0, nowMs);
    return false;
  }

  recordPollResult(input: SearchPollRecordInput): RecordedPollDiff {
    this.db.exec("BEGIN");
    try {
      if (input.listings === null) {
        this.db
          .prepare("UPDATE searches SET next_run_at = ?, failures = ?, last_error = ? WHERE id = ?")
          .run(input.nextRunAtMs, input.failures, input.lastError, input.searchId);
        this.db.exec("COMMIT");
        return { baseline: false, newListings: [], priceDropListings: [], notifications: [] };
      }

      const search = this.db
        .prepare("SELECT label, initialized_at, needs_rebaseline FROM searches WHERE id = ?")
        .get(input.searchId) as
        | { label: string; initialized_at: number | null; needs_rebaseline: number }
        | undefined;
      if (!search) {
        throw new Error(`Search ${input.searchId} disappeared during update`);
      }

      const baseline =
        Boolean(input.forceBaseline) || search.initialized_at === null || search.needs_rebaseline === 1;
      const uniqueListings = deduplicateListings(input.listings);
      const newListings: AvitoListing[] = [];
      const priceDropListings: AvitoListing[] = [];
      const pendingEvents: Array<{
        listing: AvitoListing;
        listingId: number;
        eventType: DeliveryEventType;
        eventKey: string;
        priceDrop?: PriceDropMeta;
      }> = [];

      const selectSeen = this.db.prepare(
        `SELECT last_price_text, last_price_amount, lowest_price_amount, price_drop_count
         FROM seen_listings
         WHERE search_id = ? AND external_id = ?`,
      );
      const insertSeen = this.db.prepare(
        `INSERT INTO seen_listings
          (search_id, external_id, first_seen_at, last_price_text, last_price_amount, lowest_price_amount, price_drop_count, last_price_changed_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, NULL)`,
      );
      const updateSeenBaseline = this.db.prepare(
        `UPDATE seen_listings
         SET last_price_text = ?,
             last_price_amount = ?,
             lowest_price_amount = min(coalesce(lowest_price_amount, ?), ?)
         WHERE search_id = ? AND external_id = ?`,
      );
      const updateSeenPriceDrop = this.db.prepare(
        `UPDATE seen_listings
         SET last_price_text = ?,
             last_price_amount = ?,
             lowest_price_amount = ?,
             price_drop_count = ?,
             last_price_changed_at = ?
         WHERE search_id = ? AND external_id = ?`,
      );
      const updateSeenPriceOnly = this.db.prepare(
        `UPDATE seen_listings
         SET last_price_text = ?,
             last_price_amount = ?,
             lowest_price_amount = COALESCE(lowest_price_amount, ?)
         WHERE search_id = ? AND external_id = ?`,
      );
      const upsertListing = this.db.prepare(
        `INSERT INTO listings
          (external_id, url, title, price, location, seller, seller_id, rating, reviews, description, condition, completed, photo_urls, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(external_id) DO UPDATE SET
           price = excluded.price,
           title = excluded.title,
           location = CASE WHEN excluded.location != '' THEN excluded.location ELSE listings.location END,
           seller = CASE WHEN excluded.seller != '' THEN excluded.seller ELSE listings.seller END,
           seller_id = CASE WHEN excluded.seller_id != '' THEN excluded.seller_id ELSE listings.seller_id END,
           rating = CASE WHEN excluded.rating != '' THEN excluded.rating ELSE listings.rating END,
           reviews = CASE WHEN excluded.reviews != '' THEN excluded.reviews ELSE listings.reviews END,
           description = CASE WHEN excluded.description != '' THEN excluded.description ELSE listings.description END,
           condition = CASE WHEN excluded.condition != '' THEN excluded.condition ELSE listings.condition END,
           completed = CASE WHEN excluded.completed != '' THEN excluded.completed ELSE listings.completed END,
           photo_urls = CASE WHEN excluded.photo_urls != '[]' THEN excluded.photo_urls ELSE listings.photo_urls END`,
      );
      const selectListingByExternal = this.db.prepare(
        "SELECT * FROM listings WHERE external_id = ?",
      );

      for (const item of uniqueListings) {
        const priceAmount = parsePriceAmount(item.price);
        const existingSeen = selectSeen.get(input.searchId, item.externalId) as
          | {
              last_price_text: string;
              last_price_amount: number | null;
              lowest_price_amount: number | null;
              price_drop_count: number;
            }
          | undefined;

        if (!existingSeen) {
          insertSeen.run(input.searchId, item.externalId, input.nowMs, item.price, priceAmount, priceAmount);
          if (!baseline) {
            newListings.push(item);
            upsertListing.run(
              item.externalId,
              item.url,
              item.title,
              item.price,
              item.location,
              item.seller,
              item.sellerId ?? "",
              item.rating,
              item.reviews,
              item.description,
              item.condition ?? "",
              item.completed ?? "",
              JSON.stringify(item.photoUrls),
              input.nowMs,
            );
            const row = selectListingByExternal.get(item.externalId) as { id: number };
            pendingEvents.push({
              listing: item,
              listingId: row.id,
              eventType: "new",
              eventKey: "new",
            });
          }
          continue;
        }

        if (priceAmount === null) {
          continue;
        }

        if (baseline) {
          updateSeenBaseline.run(item.price, priceAmount, priceAmount, priceAmount, input.searchId, item.externalId);
          continue;
        }

        const prevLowest = existingSeen.lowest_price_amount ?? existingSeen.last_price_amount;
        if (prevLowest === null) {
          updateSeenPriceOnly.run(item.price, priceAmount, priceAmount, input.searchId, item.externalId);
          continue;
        }

        if (priceAmount < prevLowest) {
          const nextDropCount = existingSeen.price_drop_count + 1;
          const previousPriceText =
            existingSeen.last_price_amount === prevLowest && existingSeen.last_price_text.trim()
              ? existingSeen.last_price_text.trim()
              : formatPriceRub(prevLowest);
          const dropMeta = computePriceDrop(previousPriceText, prevLowest, priceAmount, nextDropCount);
          if (!dropMeta) continue;

          updateSeenPriceDrop.run(
            item.price,
            priceAmount,
            priceAmount,
            nextDropCount,
            input.nowMs,
            input.searchId,
            item.externalId,
          );
          upsertListing.run(
            item.externalId,
            item.url,
            item.title,
            item.price,
            item.location,
            item.seller,
            item.sellerId ?? "",
            item.rating,
            item.reviews,
            item.description,
            item.condition ?? "",
            item.completed ?? "",
            JSON.stringify(item.photoUrls),
            input.nowMs,
          );
          const row = selectListingByExternal.get(item.externalId) as Record<string, unknown>;
          const mergedListing = mapListingRow(row);
          priceDropListings.push(mergedListing);
          pendingEvents.push({
            listing: mergedListing,
            listingId: Number(row.id),
            eventType: "price_drop",
            eventKey: `price_drop:${priceAmount}`,
            priceDrop: dropMeta,
          });
        } else if (existingSeen.last_price_amount !== priceAmount || existingSeen.last_price_text !== item.price) {
          updateSeenPriceOnly.run(item.price, priceAmount, prevLowest, input.searchId, item.externalId);
        }
      }

      this.db
        .prepare(
          `UPDATE searches
           SET next_run_at = ?, failures = ?, last_count = ?, last_error = ?,
               needs_rebaseline = 0,
               initialized_at = COALESCE(initialized_at, ?)
           WHERE id = ?`,
        )
        .run(input.nextRunAtMs, input.failures, uniqueListings.length, input.lastError, input.nowMs, input.searchId);

      const notifications: PendingNotification[] = [];
      if (pendingEvents.length > 0) {
        const insertDelivery = this.db.prepare(
          `INSERT OR IGNORE INTO deliveries
            (search_id, listing_id, event_type, event_key, previous_price, previous_price_amount, drop_count, status, next_attempt_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        );
        for (const event of pendingEvents) {
          const res = insertDelivery.run(
            input.searchId,
            event.listingId,
            event.eventType,
            event.eventKey,
            event.priceDrop?.previousPrice ?? "",
            event.priceDrop?.previousPriceAmount ?? null,
            event.priceDrop?.dropCount ?? 0,
            input.nowMs,
            input.nowMs,
          );
          if (res.changes > 0) {
            notifications.push({
              deliveryId: Number(res.lastInsertRowid),
              searchId: input.searchId,
              searchLabel: search.label,
              listing: event.listing,
              eventType: event.eventType,
              ...(event.priceDrop ? { priceDrop: event.priceDrop } : {}),
              createdAtMs: input.nowMs,
            });
          }
        }
      }

      this.db.exec("COMMIT");
      return { baseline, newListings, priceDropListings, notifications };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  updateListingDetails(externalId: string, details: Partial<AvitoListing>): void {
    const photosJson = JSON.stringify(details.photoUrls ?? []);
    this.db
      .prepare(
        `UPDATE listings
         SET condition = CASE WHEN ? != '' THEN ? ELSE condition END,
             seller = CASE WHEN ? != '' THEN ? ELSE seller END,
             seller_id = CASE WHEN ? != '' THEN ? ELSE seller_id END,
             rating = CASE WHEN ? != '' THEN ? ELSE rating END,
             reviews = CASE WHEN ? != '' THEN ? ELSE reviews END,
             location = CASE WHEN ? != '' THEN ? ELSE location END,
             description = CASE WHEN ? != '' THEN ? ELSE description END,
             completed = CASE WHEN ? != '' THEN ? ELSE completed END,
             photo_urls = CASE WHEN ? != '[]' THEN ? ELSE photo_urls END
         WHERE external_id = ?`,
      )
      .run(
        details.condition ?? "",
        details.condition ?? "",
        details.seller ?? "",
        details.seller ?? "",
        details.sellerId ?? "",
        details.sellerId ?? "",
        details.rating ?? "",
        details.rating ?? "",
        details.reviews ?? "",
        details.reviews ?? "",
        details.location ?? "",
        details.location ?? "",
        details.description ?? "",
        details.description ?? "",
        details.completed ?? "",
        details.completed ?? "",
        photosJson,
        photosJson,
        externalId,
      );
  }

  hasRecentSimilarDelivery(excludeDeliveryId: number, listing: AvitoListing, sinceMs: number): boolean {
    const rows = this.db
      .prepare(
        `SELECT l.title, l.price, l.seller, l.description, l.rating, l.reviews
         FROM deliveries d
         JOIN listings l ON l.id = d.listing_id
         WHERE d.id != ? AND d.status = 'sent'
           AND d.sent_at IS NOT NULL AND d.sent_at >= ?
           AND l.external_id != ?
         ORDER BY d.sent_at DESC
         LIMIT 250`,
      )
      .all(excludeDeliveryId, sinceMs, listing.externalId) as Array<{
        title: string;
        price: string;
        seller: string;
        description: string;
        rating: string;
        reviews: string;
      }>;
    return rows.some((row) => isDuplicateCloneListing(row, listing));
  }

  markDeliverySent(
    deliveryId: number,
    messageId: number | null,
    hasPhoto: boolean,
    sentAtMs = this.now(),
    options?: { albumMessageIds?: readonly number[] | undefined; needsUpgrade?: boolean | undefined },
  ): void {
    const albumJson = JSON.stringify(options?.albumMessageIds ?? []);
    const upgradeStatus = options?.needsUpgrade && messageId !== null ? "pending" : "none";
    const nextUpgradeAt = upgradeStatus === "pending" ? sentAtMs + 2_000 : 0;
    this.db
      .prepare(
        `UPDATE deliveries
         SET status = 'sent',
             telegram_message_id = ?,
             telegram_album_ids = ?,
             has_photo = ?,
             upgrade_status = ?,
             upgrade_attempts = 0,
             next_upgrade_at = ?,
             sent_at = ?,
             last_error = NULL
         WHERE id = ?`,
      )
      .run(messageId, albumJson, hasPhoto ? 1 : 0, upgradeStatus, nextUpgradeAt, sentAtMs, deliveryId);
  }

  markUpgradeDone(deliveryId: number): void {
    this.db
      .prepare("UPDATE deliveries SET upgrade_status = 'done', last_error = NULL WHERE id = ?")
      .run(deliveryId);
  }

  markUpgradeRetry(deliveryId: number, nextUpgradeAtMs: number, errorMessage: string): void {
    this.db
      .prepare(
        `UPDATE deliveries
         SET upgrade_attempts = upgrade_attempts + 1,
             upgrade_status = CASE WHEN upgrade_attempts + 1 >= 4 THEN 'failed' ELSE 'pending' END,
             next_upgrade_at = ?,
             last_error = ?
         WHERE id = ? AND status = 'sent' AND upgrade_status = 'pending'`,
      )
      .run(nextUpgradeAtMs, errorMessage, deliveryId);
  }

  markUpgradeFailed(deliveryId: number, reason: string): void {
    this.db
      .prepare(
        `UPDATE deliveries
         SET upgrade_status = 'failed', last_error = ?
         WHERE id = ? AND upgrade_status = 'pending'`,
      )
      .run(reason, deliveryId);
  }

  expireStaleUpgrades(olderThanMs: number, reason: string): number {
    const res = this.db
      .prepare(
        `UPDATE deliveries
         SET upgrade_status = 'failed', last_error = ?
         WHERE upgrade_status = 'pending' AND COALESCE(sent_at, created_at) < ?`,
      )
      .run(reason, olderThanMs);
    return Number(res.changes);
  }

  listDueUpgrades(nowMs: number, limit = 10): Stage2PendingUpgrade[] {
    const rows = this.db
      .prepare(
        `SELECT d.id AS delivery_id, d.search_id, s.label AS search_label,
                d.event_type, d.previous_price, d.previous_price_amount, d.drop_count,
                d.created_at AS delivery_created_at, d.sent_at AS delivery_sent_at,
                d.telegram_message_id, d.telegram_album_ids, d.has_photo, d.upgrade_attempts,
                l.*
         FROM deliveries d
         JOIN searches s ON s.id = d.search_id
         JOIN listings l ON l.id = d.listing_id
         WHERE d.status = 'sent'
           AND d.upgrade_status = 'pending'
           AND d.telegram_message_id IS NOT NULL
           AND d.upgrade_attempts < 4
           AND d.next_upgrade_at <= ?
           AND COALESCE(d.sent_at, d.created_at) >= ?
         ORDER BY d.next_upgrade_at ASC, d.id ASC
         LIMIT ?`,
      )
      .all(nowMs, nowMs - 600_000, limit) as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const listing = mapListingRow(row);
      const eventType: DeliveryEventType = row.event_type === "price_drop" ? "price_drop" : "new";
      let priceDrop: PriceDropMeta | undefined;
      if (eventType === "price_drop" && row.previous_price_amount !== null) {
        const curAmount = parsePriceAmount(listing.price);
        if (curAmount !== null) {
          priceDrop =
            computePriceDrop(
              String(row.previous_price ?? ""),
              Number(row.previous_price_amount),
              curAmount,
              Number(row.drop_count ?? 1),
            ) ?? undefined;
        }
      }
      const deliveryId = Number(row.delivery_id);
      const albumMessageIds = parseAlbumIds(row.telegram_album_ids);
      const receipts = this.getDeliveryReceipts(deliveryId);
      return {
        notification: {
          deliveryId,
          searchId: Number(row.search_id),
          searchLabel: String(row.search_label),
          listing,
          eventType,
          ...(priceDrop ? { priceDrop } : {}),
          createdAtMs: Number(row.delivery_created_at),
        },
        messageId: Number(row.telegram_message_id),
        albumMessageIds,
        hasPhoto: Number(row.has_photo) === 1,
        upgradeAttempts: Number(row.upgrade_attempts ?? 0),
        sentAtMs: Number(row.delivery_sent_at ?? row.delivery_created_at),
        ...(receipts.length > 0 ? { receipts } : {}),
      };
    });
  }

  markDeliverySkipped(deliveryId: number, reason: string): void {
    this.db
      .prepare(
        `UPDATE deliveries
         SET status = 'skipped', last_error = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(reason, deliveryId);
  }

  markDeliveryRetry(deliveryId: number, nextAttemptAtMs: number, errorMessage: string): void {
    this.db
      .prepare(
        `UPDATE deliveries
         SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(nextAttemptAtMs, errorMessage, deliveryId);
  }

  expirePendingDeliveries(olderThanMs: number, reason: string): number {
    const res = this.db
      .prepare(
        `UPDATE deliveries
         SET status = 'skipped', last_error = ?
         WHERE status = 'pending' AND created_at < ?`,
      )
      .run(reason, olderThanMs);
    return Number(res.changes);
  }

  listDueDeliveries(nowMs: number, limit = 10): PendingNotification[] {
    const rows = this.db
      .prepare(
        `SELECT d.id AS delivery_id, d.search_id, s.label AS search_label,
                d.event_type, d.previous_price, d.previous_price_amount, d.drop_count,
                d.created_at AS delivery_created_at,
                l.*
         FROM deliveries d
         JOIN searches s ON s.id = d.search_id
         JOIN listings l ON l.id = d.listing_id
         WHERE d.status = 'pending'
           AND d.attempts > 0
           AND d.attempts < 4
           AND d.next_attempt_at <= ?
           AND d.created_at >= ?
         ORDER BY d.next_attempt_at ASC, d.id ASC
         LIMIT ?`,
      )
      .all(nowMs, nowMs - 900_000, limit) as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const listing = mapListingRow(row);
      const eventType: DeliveryEventType = row.event_type === "price_drop" ? "price_drop" : "new";
      let priceDrop: PriceDropMeta | undefined;
      if (eventType === "price_drop" && row.previous_price_amount !== null) {
        const curAmount = parsePriceAmount(listing.price);
        if (curAmount !== null) {
          priceDrop =
            computePriceDrop(
              String(row.previous_price ?? ""),
              Number(row.previous_price_amount),
              curAmount,
              Number(row.drop_count ?? 1),
            ) ?? undefined;
        }
      }
      return {
        deliveryId: Number(row.delivery_id),
        searchId: Number(row.search_id),
        searchLabel: String(row.search_label),
        listing,
        eventType,
        ...(priceDrop ? { priceDrop } : {}),
        createdAtMs: Number(row.delivery_created_at),
      };
    });
  }

  getDeliveryStatus(deliveryId: number): { status: string; telegramMessageId: number | null; hasPhoto: boolean } | null {
    const row = this.db
      .prepare("SELECT status, telegram_message_id, has_photo FROM deliveries WHERE id = ?")
      .get(deliveryId) as { status: string; telegram_message_id: number | null; has_photo: number } | undefined;
    if (!row) return null;
    return {
      status: row.status,
      telegramMessageId: row.telegram_message_id,
      hasPhoto: row.has_photo === 1,
    };
  }

  getBotState(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM bot_state WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setBotState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO bot_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, this.now());
  }

  getOwnerChatId(configuredChatId?: number): number | null {
    if (configuredChatId !== undefined && Number.isFinite(configuredChatId) && configuredChatId !== 0) {
      return configuredChatId;
    }
    const stored = this.getBotState("owner_chat_id");
    if (!stored) return null;
    const num = Number(stored);
    return Number.isFinite(num) && num !== 0 ? num : null;
  }

  bindOwnerChatId(chatId: number): void {
    this.setBotState("owner_chat_id", String(chatId));
  }

  addBlockedSeller(sellerKey: string, sellerName: string): { added: boolean; entry: BlockedSeller } {
    const nowMs = this.now();
    const res = this.db
      .prepare(
        `INSERT INTO blocked_sellers (seller_key, seller_name, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(seller_key) DO NOTHING`,
      )
      .run(sellerKey, sellerName, nowMs);
    if (Number(res.changes) === 0 && sellerName.trim()) {
      this.db
        .prepare("UPDATE blocked_sellers SET seller_name = ? WHERE seller_key = ?")
        .run(sellerName.trim(), sellerKey);
    }
    const row = this.db
      .prepare("SELECT id, seller_key, seller_name, created_at FROM blocked_sellers WHERE seller_key = ?")
      .get(sellerKey) as Record<string, unknown>;
    return {
      added: Number(res.changes) > 0,
      entry: {
        id: Number(row.id),
        sellerKey: String(row.seller_key),
        sellerName: String(row.seller_name),
        createdAt: Number(row.created_at),
      },
    };
  }

  removeBlockedSellerById(id: number): BlockedSeller | null {
    const row = this.db
      .prepare("SELECT id, seller_key, seller_name, created_at FROM blocked_sellers WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    this.db.prepare("DELETE FROM blocked_sellers WHERE id = ?").run(id);
    return {
      id: Number(row.id),
      sellerKey: String(row.seller_key),
      sellerName: String(row.seller_name),
      createdAt: Number(row.created_at),
    };
  }

  listBlockedSellers(): BlockedSeller[] {
    const rows = this.db
      .prepare("SELECT id, seller_key, seller_name, created_at FROM blocked_sellers ORDER BY created_at DESC, id DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      sellerKey: String(row.seller_key),
      sellerName: String(row.seller_name),
      createdAt: Number(row.created_at),
    }));
  }

  getBlockedSellerKeys(): Set<string> {
    const rows = this.db.prepare("SELECT seller_key FROM blocked_sellers").all() as Array<{ seller_key: string }>;
    return new Set(rows.map((r) => r.seller_key));
  }

  getDeliveryListingInfo(
    deliveryId: number,
  ): { deliveryId: number; externalId: string; seller: string; sellerId?: string | undefined; title: string } | null {
    const row = this.db
      .prepare(
        `SELECT d.id AS delivery_id, l.external_id, l.seller, l.seller_id, l.title
         FROM deliveries d
         JOIN listings l ON l.id = d.listing_id
         WHERE d.id = ?`,
      )
      .get(deliveryId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      deliveryId: Number(row.delivery_id),
      externalId: String(row.external_id),
      seller: String(row.seller ?? ""),
      ...(row.seller_id ? { sellerId: String(row.seller_id) } : {}),
      title: String(row.title ?? ""),
    };
  }

  saveDeliveryReceipt(deliveryId: number, receipt: DeliveryChatReceipt): void {
    this.db
      .prepare(
        `INSERT INTO delivery_receipts (delivery_id, chat_id, telegram_message_id, telegram_album_ids, has_photo)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(delivery_id, chat_id) DO UPDATE SET
           telegram_message_id = excluded.telegram_message_id,
           telegram_album_ids = excluded.telegram_album_ids,
           has_photo = excluded.has_photo`,
      )
      .run(
        deliveryId,
        receipt.chatId,
        receipt.messageId,
        JSON.stringify(receipt.albumMessageIds),
        receipt.hasPhoto ? 1 : 0,
      );
  }

  getDeliveryReceipts(deliveryId: number): DeliveryChatReceipt[] {
    const rows = this.db
      .prepare(
        `SELECT chat_id, telegram_message_id, telegram_album_ids, has_photo
         FROM delivery_receipts
         WHERE delivery_id = ?
         ORDER BY rowid ASC`,
      )
      .all(deliveryId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      chatId: Number(r.chat_id),
      messageId: Number(r.telegram_message_id),
      albumMessageIds: parseAlbumIds(r.telegram_album_ids),
      hasPhoto: Number(r.has_photo) === 1,
    }));
  }

  syncAdminIds(adminIds: readonly number[]): void {
    const nowMs = this.now();
    const stmt = this.db.prepare(
      `INSERT INTO allowed_users (telegram_id, chat_id, username, display_name, notify_enabled, is_admin, created_at)
       VALUES (?, ?, NULL, '', 1, 1, ?)
       ON CONFLICT(telegram_id) DO UPDATE SET
         is_admin = 1,
         chat_id = COALESCE(allowed_users.chat_id, excluded.chat_id)`,
    );
    for (const id of adminIds) {
      if (!Number.isSafeInteger(id) || id === 0) continue;
      stmt.run(id, id, nowMs);
    }
  }

  inviteUserById(telegramId: number, displayName = ""): { added: boolean; user: AllowedUser } {
    const nowMs = this.now();
    const cleanDisplay = displayName.trim();
    const res = this.db
      .prepare(
        `INSERT INTO allowed_users (telegram_id, chat_id, username, display_name, notify_enabled, is_admin, created_at)
         VALUES (?, NULL, NULL, ?, 1, 0, ?)
         ON CONFLICT(telegram_id) DO NOTHING`,
      )
      .run(telegramId, cleanDisplay, nowMs);
    if (Number(res.changes) === 0 && cleanDisplay) {
      this.db
        .prepare("UPDATE allowed_users SET display_name = ? WHERE telegram_id = ? AND display_name = ''")
        .run(cleanDisplay, telegramId);
    }
    const row = this.db
      .prepare("SELECT * FROM allowed_users WHERE telegram_id = ?")
      .get(telegramId) as Record<string, unknown>;
    return {
      added: Number(res.changes) > 0,
      user: mapAllowedUserRow(row),
    };
  }

  inviteUserByUsername(rawUsername: string): { added: boolean; user: AllowedUser } {
    const norm = rawUsername.trim().replace(/^@+/, "").toLowerCase();
    const nowMs = this.now();
    const res = this.db
      .prepare(
        `INSERT INTO allowed_users (telegram_id, chat_id, username, display_name, notify_enabled, is_admin, created_at)
         VALUES (NULL, NULL, ?, ?, 1, 0, ?)
         ON CONFLICT(username) DO NOTHING`,
      )
      .run(norm, `@${norm}`, nowMs);
    const row = this.db
      .prepare("SELECT * FROM allowed_users WHERE username = ?")
      .get(norm) as Record<string, unknown>;
    return {
      added: Number(res.changes) > 0,
      user: mapAllowedUserRow(row),
    };
  }

  authorizeAndBindUser(chatId: number, userId?: number, username?: string, displayName?: string): AllowedUser | null {
    const normUser = username?.trim().replace(/^@+/, "").toLowerCase() ?? "";
    const cleanDisplay = displayName?.trim() ?? "";

    let row: Record<string, unknown> | undefined;
    const candidateIds = [userId, chatId].filter(
      (id): id is number => id !== undefined && Number.isSafeInteger(id) && id !== 0,
    );
    for (const cid of candidateIds) {
      row = this.db.prepare("SELECT * FROM allowed_users WHERE telegram_id = ?").get(cid) as
        | Record<string, unknown>
        | undefined;
      if (row) break;
    }
    if (!row && normUser) {
      row = this.db.prepare("SELECT * FROM allowed_users WHERE username = ?").get(normUser) as
        | Record<string, unknown>
        | undefined;
    }
    if (!row) return null;

    const rowId = Number(row.id);
    let nextUsername = row.username ? String(row.username) : null;
    if (normUser && nextUsername !== normUser) {
      const conflict = this.db
        .prepare("SELECT id FROM allowed_users WHERE username = ? AND id != ?")
        .get(normUser, rowId) as { id: number } | undefined;
      if (!conflict) nextUsername = normUser;
    }

    let nextTelegramId = row.telegram_id === null || row.telegram_id === undefined ? null : Number(row.telegram_id);
    if (nextTelegramId === null && candidateIds[0] !== undefined) {
      const conflict = this.db
        .prepare("SELECT id FROM allowed_users WHERE telegram_id = ? AND id != ?")
        .get(candidateIds[0], rowId) as { id: number } | undefined;
      if (!conflict) nextTelegramId = candidateIds[0];
    }

    this.db
      .prepare(
        `UPDATE allowed_users
         SET telegram_id = ?,
             chat_id = ?,
             username = ?,
             display_name = CASE WHEN ? != '' THEN ? ELSE display_name END
         WHERE id = ?`,
      )
      .run(nextTelegramId, chatId, nextUsername, cleanDisplay, cleanDisplay, rowId);

    const updated = this.db.prepare("SELECT * FROM allowed_users WHERE id = ?").get(rowId) as Record<string, unknown>;
    return mapAllowedUserRow(updated);
  }

  listAllowedUsers(): AllowedUser[] {
    const rows = this.db
      .prepare("SELECT * FROM allowed_users ORDER BY is_admin DESC, id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapAllowedUserRow);
  }

  removeAllowedUserById(id: number): { removed: AllowedUser | null; refusedAdmin?: boolean } {
    const row = this.db.prepare("SELECT * FROM allowed_users WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { removed: null };
    const mapped = mapAllowedUserRow(row);
    if (mapped.isAdmin) {
      return { removed: null, refusedAdmin: true };
    }
    this.db.prepare("DELETE FROM allowed_users WHERE id = ?").run(id);
    return { removed: mapped };
  }

  toggleUserNotify(id: number): AllowedUser | null {
    const row = this.db.prepare("SELECT * FROM allowed_users WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const next = Number(row.notify_enabled ?? 1) === 1 ? 0 : 1;
    this.db.prepare("UPDATE allowed_users SET notify_enabled = ? WHERE id = ?").run(next, id);
    const updated = this.db.prepare("SELECT * FROM allowed_users WHERE id = ?").get(id) as Record<string, unknown>;
    return mapAllowedUserRow(updated);
  }

  listActiveRecipientChatIds(fallbackOwnerChatId?: number): number[] {
    const countRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM allowed_users").get() as { cnt: number };
    if (Number(countRow.cnt) === 0) {
      const owner = this.getOwnerChatId(fallbackOwnerChatId);
      return owner !== null ? [owner] : [];
    }
    const rows = this.db
      .prepare(
        `SELECT chat_id
         FROM allowed_users
         WHERE chat_id IS NOT NULL AND notify_enabled = 1
         ORDER BY is_admin DESC, id ASC`,
      )
      .all() as Array<{ chat_id: number }>;
    const seen = new Set<number>();
    const result: number[] = [];
    for (const r of rows) {
      const cid = Number(r.chat_id);
      if (Number.isSafeInteger(cid) && cid !== 0 && !seen.has(cid)) {
        seen.add(cid);
        result.push(cid);
      }
    }
    return result;
  }

  close(): void {
    this.db.close();
  }
}
