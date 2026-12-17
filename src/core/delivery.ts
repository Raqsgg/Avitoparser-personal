import { setTimeout as delay } from "node:timers/promises";

import { formatNetworkError, telegramFetchWithRetry } from "../bot/telegram-fetch.js";
import type { PhotoMode } from "../config.js";
import { isListingFromBlockedSeller, resolveSellerBlockIdentity } from "../domain/seller.js";
import type { AvitoListing, DeliveryChatReceipt, PendingNotification } from "../domain/types.js";
import type { SqliteStore } from "../storage/sqlite-store.js";
import {
  buildAlbumPhotoBuffers,
  buildListingPhotoBuffer,
  buildUpgradeAlbumBuffers,
  composeCollageFromBuffers,
  type PhotoFetcher,
  type PreparedListingMedia,
  prepareListingMedia,
} from "./collage.js";
import { buildListingMarkup, formatTelegramNotice } from "./formatter.js";
import { getPlatformLogger } from "./logger.js";

export interface TelegramSendResult {
  messageId: number | null;
  albumMessageIds?: number[] | undefined;
  hasPhoto: boolean;
}

export class TelegramDeliveryError extends Error {
  constructor(
    message: string,
    readonly retryAfterSec = 15,
  ) {
    super(message);
    this.name = "TelegramDeliveryError";
  }
}

export interface TelegramDeliveryTransport {
  send(
    chatId: number,
    payload: PendingNotification,
    preparedMedia?: PreparedListingMedia,
  ): Promise<TelegramSendResult>;
  editCaption?(chatId: number, messageId: number, caption: string, replyMarkup?: unknown): Promise<void>;
  editMedia?(
    chatId: number,
    messageId: number,
    photoBuffer: Buffer,
    caption?: string,
    replyMarkup?: unknown,
  ): Promise<void>;
  editText?(chatId: number, messageId: number, text: string, replyMarkup?: unknown): Promise<void>;
  deleteMessage?(chatId: number, messageId: number): Promise<void>;
}

interface TelegramRawResponse {
  ok?: boolean;
  description?: string;
  parameters?: { retry_after?: number };
  result?: { message_id?: number } | Array<{ message_id?: number }>;
}

async function parseTelegramResponse(res: Response): Promise<TelegramRawResponse> {
  try {
    return (await res.json()) as TelegramRawResponse;
  } catch {
    return { ok: false, description: `Telegram HTTP ${res.status}` };
  }
}

function areSamePhotoUrls(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.trim() !== b[i]?.trim()) return false;
  }
  return true;
}

function buildBlockAction(payload: PendingNotification): { deliveryId: number; sellerLabel: string } | undefined {
  const identity = resolveSellerBlockIdentity(payload.listing);
  if (!identity) return undefined;
  return { deliveryId: payload.deliveryId, sellerLabel: identity.displayName };
}

export function createHttpTelegramTransport(
  botToken: string,
  options: { photoFetcher?: PhotoFetcher | undefined; photoMode?: PhotoMode | undefined } = {},
): TelegramDeliveryTransport {
  const baseUrl = `https://api.telegram.org/bot${botToken}`;
  const defaultPhotoMode = options.photoMode ?? "album";

  async function postJsonEdit(method: string, body: unknown): Promise<void> {
    const res = await telegramFetchWithRetry(
      `${baseUrl}/${method}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      { timeoutMs: 12_000, maxAttempts: 2, retryDelayMs: 250 },
    );
    const json = await parseTelegramResponse(res);
    if (res.ok && json.ok) return;
    if (res.status === 400 && /message is not modified/i.test(json.description ?? "")) {
      return;
    }
    const retryAfter = json.parameters?.retry_after ?? (res.status === 429 ? 30 : 10);
    throw new TelegramDeliveryError(json.description ?? `Telegram ${method} HTTP ${res.status}`, retryAfter);
  }

  return {
    async send(chatId, payload, preparedMedia) {
      const media =
        preparedMedia ??
        (await prepareListingMedia(payload.listing.photoUrls, defaultPhotoMode, 4, options.photoFetcher));

      if (media.mode === "album" && media.buffers.length >= 2) {
        const caption = formatTelegramNotice(payload, {
          maxLength: 1024,
          includeLink: true,
          includeBlockCmd: true,
        });
        const form = new FormData();
        form.append("chat_id", String(chatId));
        const mediaJson = media.buffers.map((_, idx) => ({
          type: "photo",
          media: `attach://photo${idx}`,
          ...(idx === 0 ? { caption, parse_mode: "HTML" } : {}),
        }));
        form.append("media", JSON.stringify(mediaJson));
        media.buffers.forEach((buf, idx) => {
          form.append(`photo${idx}`, new Blob([new Uint8Array(buf)], { type: "image/jpeg" }), `listing_${idx}.jpg`);
        });

        const albumRes = await telegramFetchWithRetry(
          `${baseUrl}/sendMediaGroup`,
          { method: "POST", body: form },
          { timeoutMs: 25_000, maxAttempts: 2, retryDelayMs: 250 },
        );
        const albumJson = await parseTelegramResponse(albumRes);
        if (albumRes.ok && albumJson.ok && Array.isArray(albumJson.result)) {
          const ids = albumJson.result
            .map((item) => item.message_id)
            .filter((id): id is number => typeof id === "number");
          return {
            messageId: ids[0] ?? null,
            albumMessageIds: ids,
            hasPhoto: true,
          };
        }
        if (albumRes.status === 429 || albumJson.parameters?.retry_after) {
          throw new TelegramDeliveryError(
            albumJson.description ?? `Telegram HTTP ${albumRes.status}`,
            albumJson.parameters?.retry_after ?? 30,
          );
        }
        if (albumRes.status !== 400) {
          throw new TelegramDeliveryError(albumJson.description ?? `Telegram HTTP ${albumRes.status}`, 15);
        }
      }

      const singleBuffer =
        media.mode === "album" ? (media.buffers[0] ?? null) : media.buffer;
      const replyMarkup = buildListingMarkup(payload.listing.url, buildBlockAction(payload));

      if (singleBuffer) {
        const caption = formatTelegramNotice(payload, { maxLength: 1024 });
        const form = new FormData();
        form.append("chat_id", String(chatId));
        form.append("caption", caption);
        form.append("parse_mode", "HTML");
        form.append("reply_markup", JSON.stringify(replyMarkup));
        form.append("photo", new Blob([new Uint8Array(singleBuffer)], { type: "image/jpeg" }), "listing.jpg");

        const photoRes = await telegramFetchWithRetry(
          `${baseUrl}/sendPhoto`,
          { method: "POST", body: form },
          { timeoutMs: 15_000, maxAttempts: 2, retryDelayMs: 250 },
        );
        const photoJson = await parseTelegramResponse(photoRes);
        const msgId = !Array.isArray(photoJson.result) ? (photoJson.result?.message_id ?? null) : null;
        if (photoRes.ok && photoJson.ok) {
          return { messageId: msgId, hasPhoto: true };
        }
        if (photoRes.status === 429 || photoJson.parameters?.retry_after) {
          throw new TelegramDeliveryError(
            photoJson.description ?? `Telegram HTTP ${photoRes.status}`,
            photoJson.parameters?.retry_after ?? 30,
          );
        }
        if (photoRes.status !== 400) {
          throw new TelegramDeliveryError(photoJson.description ?? `Telegram HTTP ${photoRes.status}`, 15);
        }
      }

      const text = formatTelegramNotice(payload, { maxLength: 4096 });
      const res = await telegramFetchWithRetry(
        `${baseUrl}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            parse_mode: "HTML",
            link_preview_options: { is_disabled: false },
            reply_markup: replyMarkup,
          }),
        },
        { timeoutMs: 15_000, maxAttempts: 2, retryDelayMs: 250 },
      );
      const json = await parseTelegramResponse(res);
      const msgId = !Array.isArray(json.result) ? (json.result?.message_id ?? null) : null;
      if (!res.ok || !json.ok) {
        const retryAfter = json.parameters?.retry_after ?? (res.status === 429 ? 30 : 15);
        throw new TelegramDeliveryError(json.description ?? `Telegram HTTP ${res.status}`, retryAfter);
      }
      return { messageId: msgId, hasPhoto: false };
    },

    async editCaption(chatId, messageId, caption, replyMarkup) {
      await postJsonEdit("editMessageCaption", {
        chat_id: chatId,
        message_id: messageId,
        caption,
        parse_mode: "HTML",
        ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
      });
    },

    async editMedia(chatId, messageId, photoBuffer, caption, replyMarkup) {
      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append("message_id", String(messageId));
      form.append(
        "media",
        JSON.stringify({
          type: "photo",
          media: "attach://photo",
          ...(caption !== undefined && caption !== "" ? { caption, parse_mode: "HTML" } : {}),
        }),
      );
      form.append("photo", new Blob([new Uint8Array(photoBuffer)], { type: "image/jpeg" }), "listing.jpg");
      if (replyMarkup !== undefined) {
        form.append("reply_markup", JSON.stringify(replyMarkup));
      }

      const res = await telegramFetchWithRetry(
        `${baseUrl}/editMessageMedia`,
        { method: "POST", body: form },
        { timeoutMs: 15_000, maxAttempts: 2, retryDelayMs: 250 },
      );
      const json = await parseTelegramResponse(res);
      if (res.ok && json.ok) return;
      if (res.status === 400 && /message is not modified/i.test(json.description ?? "")) {
        return;
      }
      const retryAfter = json.parameters?.retry_after ?? (res.status === 429 ? 30 : 10);
      throw new TelegramDeliveryError(json.description ?? `Telegram editMessageMedia HTTP ${res.status}`, retryAfter);
    },

    async editText(chatId, messageId, text, replyMarkup) {
      await postJsonEdit("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: false },
        ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
      });
    },

    async deleteMessage(chatId, messageId) {
      try {
        await postJsonEdit("deleteMessage", { chat_id: chatId, message_id: messageId });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found|can't be deleted/i.test(msg)) return;
        throw err;
      }
    },
  };
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      next?.();
    }
  }
}

export interface DeliveredReceipt {
  sent: boolean;
  messageId: number | null;
  albumMessageIds?: number[] | undefined;
  hasPhoto: boolean;
  usedPhotoCount: number;
  chatReceipts?: DeliveryChatReceipt[] | undefined;
}

function normalizeTargetChatIds(chatIdOrIds: number | readonly number[]): number[] {
  const list = Array.isArray(chatIdOrIds) ? chatIdOrIds : [chatIdOrIds];
  const result: number[] = [];
  const seen = new Set<number>();
  for (const raw of list) {
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id === 0 || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function resolveTargetReceipts(
  chatIdOrIds: number | readonly number[],
  receipt: DeliveredReceipt,
): DeliveryChatReceipt[] {
  if (receipt.chatReceipts && receipt.chatReceipts.length > 0) {
    return receipt.chatReceipts;
  }
  if (!receipt.sent || receipt.messageId === null) {
    return [];
  }
  const targets = normalizeTargetChatIds(chatIdOrIds);
  const primary = targets[0];
  if (primary === undefined) return [];
  return [
    {
      chatId: primary,
      messageId: receipt.messageId,
      albumMessageIds: receipt.albumMessageIds ? [...receipt.albumMessageIds] : [],
      hasPhoto: receipt.hasPhoto,
    },
  ];
}

export type MediaPreparer = (photoUrls: readonly string[]) => Promise<PreparedListingMedia>;

export function createMediaPreparer(
  photoMode: PhotoMode,
  fetcher?: PhotoFetcher,
): MediaPreparer {
  return (photoUrls) => prepareListingMedia(photoUrls, photoMode, 4, fetcher);
}

const CLONE_DEDUPE_WINDOW_MS = 12 * 3_600_000;

export class PersonalDeliveryService {
  private sendChain: Promise<void> = Promise.resolve();
  private nextAllowedAt = 0;
  private readonly inFlightIds = new Set<number>();
  private readonly photoSemaphore: AsyncSemaphore;

  constructor(
    private readonly store: SqliteStore,
    private readonly transport: TelegramDeliveryTransport,
    private readonly perMessageGapMs = 450,
    private readonly now: () => number = () => Date.now(),
    private readonly prepareMedia?: MediaPreparer,
    prepareConcurrency = 4,
    private readonly photoMode: PhotoMode = "album",
  ) {
    this.photoSemaphore = new AsyncSemaphore(Math.max(1, prepareConcurrency));
  }

  private enqueueGate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.sendChain.then(async () => {
      const waitMs = this.nextAllowedAt - this.now();
      if (waitMs > 0) {
        await delay(waitMs);
      }
      return await fn();
    });
    this.sendChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async deliver(chatIdOrIds: number | readonly number[], payload: PendingNotification): Promise<DeliveredReceipt> {
    const targets = normalizeTargetChatIds(chatIdOrIds);
    if (targets.length === 0) {
      return { sent: false, messageId: null, hasPhoto: false, usedPhotoCount: 0 };
    }
    if (this.inFlightIds.has(payload.deliveryId)) {
      return { sent: false, messageId: null, hasPhoto: false, usedPhotoCount: 0 };
    }
    const statusRow = this.store.getDeliveryStatus(payload.deliveryId);
    if (!statusRow || statusRow.status !== "pending") {
      return { sent: false, messageId: null, hasPhoto: false, usedPhotoCount: 0 };
    }

    if (isListingFromBlockedSeller(payload.listing, this.store.getBlockedSellerKeys()).blocked) {
      this.store.markDeliverySkipped(payload.deliveryId, "blocked_seller");
      getPlatformLogger().info("delivery", "skipped.blocked_seller", {
        deliveryId: payload.deliveryId,
        externalId: payload.listing.externalId,
        sellerId: payload.listing.sellerId ?? null,
      });
      return { sent: false, messageId: null, hasPhoto: false, usedPhotoCount: 0 };
    }

    this.inFlightIds.add(payload.deliveryId);
    try {
      const prepared = this.prepareMedia
        ? await this.photoSemaphore
            .run(() => this.prepareMedia!(payload.listing.photoUrls))
            .catch((): PreparedListingMedia =>
              this.photoMode === "album"
                ? { mode: "album", buffers: [] }
                : { mode: "collage", buffer: null, usedCount: 0 },
            )
        : undefined;

      return await this.enqueueGate(async () => {
        const latestStatus = this.store.getDeliveryStatus(payload.deliveryId);
        if (!latestStatus || latestStatus.status !== "pending") {
          return { sent: false, messageId: null, hasPhoto: false, usedPhotoCount: 0 };
        }

        if (isListingFromBlockedSeller(payload.listing, this.store.getBlockedSellerKeys()).blocked) {
          this.store.markDeliverySkipped(payload.deliveryId, "blocked_seller");
          getPlatformLogger().info("delivery", "skipped.blocked_seller", {
            deliveryId: payload.deliveryId,
            externalId: payload.listing.externalId,
            sellerId: payload.listing.sellerId ?? null,
          });
          return { sent: false, messageId: null, hasPhoto: false, usedPhotoCount: 0 };
        }

        const nowMs = this.now();
        if (this.store.hasRecentSimilarDelivery(payload.deliveryId, payload.listing, nowMs - CLONE_DEDUPE_WINDOW_MS)) {
          this.store.markDeliverySkipped(payload.deliveryId, "duplicate_clone");
          getPlatformLogger().info("delivery", "skipped.clone", {
            deliveryId: payload.deliveryId,
            externalId: payload.listing.externalId,
            title: payload.listing.title,
          });
          return { sent: false, messageId: null, hasPhoto: false, usedPhotoCount: 0 };
        }

        const succeededReceipts: DeliveryChatReceipt[] = [];
        let firstRaw: TelegramSendResult | null = null;
        let lastErr: unknown;

        for (const targetChatId of targets) {
          try {
            const res = await this.transport.send(targetChatId, payload, prepared);
            if (!firstRaw) firstRaw = res;
            const receiptEntry: DeliveryChatReceipt = {
              chatId: targetChatId,
              messageId: res.messageId ?? 0,
              albumMessageIds: res.albumMessageIds ?? [],
              hasPhoto: res.hasPhoto,
            };
            succeededReceipts.push(receiptEntry);
            if (res.messageId !== null) {
              this.store.saveDeliveryReceipt(payload.deliveryId, receiptEntry);
            }
          } catch (err) {
            lastErr = err;
            if (targets.length > 1) {
              getPlatformLogger().warn("delivery", "chat.failed", {
                deliveryId: payload.deliveryId,
                chatId: targetChatId,
                error: formatNetworkError(err),
              });
            }
          }
        }

        if (succeededReceipts.length === 0 || !firstRaw) {
          const retrySec = lastErr instanceof TelegramDeliveryError ? lastErr.retryAfterSec : 15;
          const failNow = this.now();
          this.nextAllowedAt = failNow + retrySec * 1000;
          const msg = formatNetworkError(lastErr);
          this.store.markDeliveryRetry(payload.deliveryId, failNow + retrySec * 1000, msg);
          getPlatformLogger().warn("delivery", "send.failed", {
            deliveryId: payload.deliveryId,
            externalId: payload.listing.externalId,
            retrySec,
            error: msg,
          });
          throw lastErr;
        }

        const sentAt = this.now();
        this.nextAllowedAt = sentAt + this.perMessageGapMs;
        this.store.markDeliverySent(payload.deliveryId, firstRaw.messageId, firstRaw.hasPhoto, sentAt, {
          albumMessageIds: firstRaw.albumMessageIds,
          needsUpgrade: Boolean(payload.stage1Pending),
        });
        const usedPhotoCount =
          prepared?.mode === "album"
            ? prepared.buffers.length
            : prepared?.mode === "collage"
              ? prepared.usedCount
              : firstRaw.albumMessageIds?.length ??
                (firstRaw.hasPhoto ? Math.min(3, payload.listing.photoUrls.length) : 0);
        getPlatformLogger().info("delivery", "sent", {
          deliveryId: payload.deliveryId,
          externalId: payload.listing.externalId,
          eventType: payload.eventType,
          hasPhoto: firstRaw.hasPhoto,
          albumSize: firstRaw.albumMessageIds?.length ?? (firstRaw.hasPhoto ? 1 : 0),
          recipients: succeededReceipts.length,
          lagMs: Math.max(0, sentAt - payload.createdAtMs),
        });
        return {
          sent: true,
          messageId: firstRaw.messageId,
          albumMessageIds: firstRaw.albumMessageIds,
          hasPhoto: firstRaw.hasPhoto,
          usedPhotoCount,
          chatReceipts: succeededReceipts,
        };
      });
    } finally {
      this.inFlightIds.delete(payload.deliveryId);
    }
  }

  async upgradeMessage(
    chatIdOrIds: number | readonly number[],
    payload: PendingNotification,
    receipt: DeliveredReceipt,
    updatedListing: AvitoListing,
  ): Promise<boolean> {
    const chatReceipts = resolveTargetReceipts(chatIdOrIds, receipt);
    if (chatReceipts.length === 0) {
      return false;
    }

    const updatedPayload: PendingNotification = { ...payload, stage1Pending: false, listing: updatedListing };
    const photosChanged =
      updatedListing.photoUrls.length > 0 &&
      !areSamePhotoUrls(payload.listing.photoUrls, updatedListing.photoUrls);

    const albumSlotTarget = chatReceipts.find((r) => r.albumMessageIds.length > 1)?.albumMessageIds.length ?? 0;
    const needsSinglePhoto = chatReceipts.some((r) => r.albumMessageIds.length <= 1 && r.hasPhoto);

    let hdBuffers: Buffer[] = [];
    if (albumSlotTarget > 1 && photosChanged && this.transport.editMedia) {
      hdBuffers = await this.photoSemaphore
        .run(async () => {
          if (this.prepareMedia) {
            const res = await this.prepareMedia(updatedListing.photoUrls);
            if (res.mode === "album") {
              if (res.buffers.length <= albumSlotTarget) return res.buffers;
              const extraTail = await composeCollageFromBuffers(
                res.buffers.slice(albumSlotTarget - 1, albumSlotTarget + 2),
              );
              const combined = res.buffers.slice(0, albumSlotTarget - 1);
              if (extraTail) combined.push(extraTail);
              return combined;
            }
          }
          return await buildUpgradeAlbumBuffers(updatedListing.photoUrls, albumSlotTarget);
        })
        .catch(() => []);
    }

    let upgradedPhoto: Buffer | null = null;
    if (needsSinglePhoto && photosChanged && this.transport.editMedia) {
      upgradedPhoto = await this.photoSemaphore
        .run(async () => {
          if (this.prepareMedia) {
            const res = await this.prepareMedia(updatedListing.photoUrls);
            if (res.mode === "album") {
              if (res.buffers.length >= 2) {
                return (await composeCollageFromBuffers(res.buffers.slice(0, 3))) ?? (res.buffers[0] ?? null);
              }
              return res.buffers[0] ?? null;
            }
            return res.buffer;
          }
          const built = await buildListingPhotoBuffer(updatedListing.photoUrls);
          return built.buffer;
        })
        .catch(() => null);
    }

    const replyMarkup = buildListingMarkup(updatedListing.url, buildBlockAction(updatedPayload));
    const albumCaption = formatTelegramNotice(updatedPayload, {
      maxLength: 1024,
      includeLink: true,
      includeBlockCmd: true,
      stagePending: false,
    });
    const singleCaption = formatTelegramNotice(updatedPayload, { maxLength: 1024, stagePending: false });
    const textNotice = formatTelegramNotice(updatedPayload, { maxLength: 4096, stagePending: false });

    return await this.enqueueGate(async () => {
      let upgradedAny = false;
      let lastErr: unknown;
      for (const target of chatReceipts) {
        try {
          if (target.albumMessageIds.length > 1) {
            if (hdBuffers.length > 0 && this.transport.editMedia) {
              const count = Math.min(hdBuffers.length, target.albumMessageIds.length);
              for (let i = 0; i < count; i += 1) {
                await this.transport.editMedia(
                  target.chatId,
                  target.albumMessageIds[i]!,
                  hdBuffers[i]!,
                  i === 0 ? albumCaption : undefined,
                );
              }
              upgradedAny = true;
            } else if (this.transport.editCaption) {
              await this.transport.editCaption(target.chatId, target.albumMessageIds[0]!, albumCaption);
              upgradedAny = true;
            }
          } else if (target.hasPhoto) {
            if (upgradedPhoto && this.transport.editMedia) {
              await this.transport.editMedia(target.chatId, target.messageId, upgradedPhoto, singleCaption, replyMarkup);
              upgradedAny = true;
            } else if (this.transport.editCaption) {
              await this.transport.editCaption(target.chatId, target.messageId, singleCaption, replyMarkup);
              upgradedAny = true;
            }
          } else if (this.transport.editText) {
            await this.transport.editText(target.chatId, target.messageId, textNotice, replyMarkup);
            upgradedAny = true;
          }
        } catch (err) {
          lastErr = err;
          if (err instanceof TelegramDeliveryError) {
            this.nextAllowedAt = this.now() + err.retryAfterSec * 1000;
          }
        }
      }

      if (upgradedAny) {
        this.nextAllowedAt = this.now() + this.perMessageGapMs;
        this.store.markUpgradeDone(payload.deliveryId);
        getPlatformLogger().info("delivery", "upgraded", {
          deliveryId: payload.deliveryId,
          externalId: updatedListing.externalId,
          upgradedMedia: hdBuffers.length > 0 || Boolean(upgradedPhoto),
          ...(hdBuffers.length > 0 ? { albumSlotsUpgraded: hdBuffers.length } : {}),
        });
        return true;
      }

      if (lastErr) {
        getPlatformLogger().warn("delivery", "upgrade.failed", {
          deliveryId: payload.deliveryId,
          externalId: updatedListing.externalId,
          error: formatNetworkError(lastErr),
        });
      }
      return false;
    });
  }

  async clearPendingStageNotice(
    chatIdOrIds: number | readonly number[],
    payload: PendingNotification,
    receipt: DeliveredReceipt,
  ): Promise<void> {
    const chatReceipts = resolveTargetReceipts(chatIdOrIds, receipt);
    if (chatReceipts.length === 0) return;

    const cleanPayload: PendingNotification = { ...payload, stage1Pending: false };
    const albumReplyCaption = formatTelegramNotice(cleanPayload, {
      maxLength: 1024,
      includeLink: true,
      includeBlockCmd: true,
      stagePending: false,
    });
    const singleCaption = formatTelegramNotice(cleanPayload, { maxLength: 1024, stagePending: false });
    const textNotice = formatTelegramNotice(cleanPayload, { maxLength: 4096, stagePending: false });
    const singleMarkup = buildListingMarkup(payload.listing.url, buildBlockAction(cleanPayload));

    await this.enqueueGate(async () => {
      for (const target of chatReceipts) {
        const isAlbum = target.albumMessageIds.length > 1;
        const targetMsgId = isAlbum ? target.albumMessageIds[0]! : target.messageId;
        try {
          if (target.hasPhoto && this.transport.editCaption) {
            await this.transport.editCaption(
              target.chatId,
              targetMsgId,
              isAlbum ? albumReplyCaption : singleCaption,
              isAlbum ? undefined : singleMarkup,
            );
          } else if (!target.hasPhoto && this.transport.editText) {
            await this.transport.editText(target.chatId, targetMsgId, textNotice, singleMarkup);
          }
        } catch {
          // Ignore cleanup edit errors.
        }
      }
      this.nextAllowedAt = this.now() + this.perMessageGapMs;
    });
  }

  async removeBlockedStage1Message(
    chatIdOrIds: number | readonly number[],
    payload: PendingNotification,
    receipt: DeliveredReceipt,
  ): Promise<void> {
    this.store.markUpgradeFailed(payload.deliveryId, "blocked_seller");
    const chatReceipts = resolveTargetReceipts(chatIdOrIds, receipt);
    if (chatReceipts.length === 0 || !this.transport.deleteMessage) {
      return;
    }
    await this.enqueueGate(async () => {
      for (const target of chatReceipts) {
        const msgIds = target.albumMessageIds.length > 1 ? target.albumMessageIds : [target.messageId];
        for (const msgId of msgIds) {
          await this.transport.deleteMessage!(target.chatId, msgId).catch(() => undefined);
        }
      }
      this.nextAllowedAt = this.now() + this.perMessageGapMs;
    });
    getPlatformLogger().info("delivery", "removed_blocked_stage1", {
      deliveryId: payload.deliveryId,
      externalId: payload.listing.externalId,
      sellerId: payload.listing.sellerId ?? null,
    });
  }
}
