import { setTimeout as delay } from "node:timers/promises";

import type { AvitoClient } from "../avito/avito-client.js";
import type { DetailMode } from "../config.js";
import { buildCloneGroupKey, buildPreEnrichCloneKey, buildShopSignatureKey } from "../domain/listing-clone.js";
import { isListingFromBlockedSeller } from "../domain/seller.js";
import {
  AdapterError,
  AdapterRateLimitError,
  type AvitoListing,
  type CheckExecutionReport,
  type PendingNotification,
  type WatchSearch,
} from "../domain/types.js";
import type { SqliteStore } from "../storage/sqlite-store.js";
import type { DeliveredReceipt, PersonalDeliveryService } from "./delivery.js";
import { formatLocalTimestamp, getPlatformLogger, maskProxyForLog } from "./logger.js";
import { ProxyPool } from "./proxy-pool.js";

export interface PersonalMonitorOptions {
  proxies?: readonly string[] | undefined;
  detailMode?: DetailMode | undefined;
  maxDetailsPerPoll?: number | undefined;
  maxBackoffSec?: number | undefined;
  staleRebaselineSec?: number | undefined;
  detailRecoveryWaitMs?: number | undefined;
  burstShieldThreshold?: number | undefined;
  pollJitterRatio?: number | undefined;
  random?: (() => number) | undefined;
  getOwnerChatId?: (() => number | null) | undefined;
  getRecipientChatIds?: (() => number[]) | undefined;
  now?: (() => number) | undefined;
}

export function computeJitteredIntervalMs(
  intervalSec: number,
  jitterRatio = 0.22,
  random: () => number = Math.random,
): number {
  const baseMs = Math.max(1_000, Math.round(intervalSec * 1_000));
  if (!(jitterRatio > 0)) {
    return baseMs;
  }
  const factor = 1 + (random() * 2 - 1) * jitterRatio;
  const minFloor = Math.min(baseMs, 4_000);
  return Math.max(minFloor, Math.round(baseMs * factor));
}

export class PersonalMonitor {
  private readonly proxyPool: ProxyPool;
  private readonly detailMode: DetailMode;
  private readonly maxDetailsPerPoll: number;
  private readonly maxBackoffSec: number;
  private readonly staleRebaselineSec: number;
  private readonly detailRecoveryWaitMs: number;
  private readonly burstShieldThreshold: number;
  private readonly pollJitterRatio: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly activeEnrichments = new Set<Promise<void>>();
  private readonly searchEnrichmentChains = new Map<number, Promise<void>>();
  private readonly pendingRebaselineSearchIds = new Set<number>();
  private readonly heldForDetails = new Set<number>();
  private readonly heldForUpgrade = new Set<number>();
  private avitoCooldownUntil = 0;
  private wakeAbort: AbortController | null = null;
  private running = false;
  private stopped = false;

  constructor(
    private readonly store: SqliteStore,
    private readonly client: AvitoClient,
    private readonly delivery: PersonalDeliveryService,
    private readonly options: PersonalMonitorOptions,
  ) {
    this.proxyPool = new ProxyPool(options.proxies ?? []);
    this.detailMode = options.detailMode ?? "two_stage";
    this.maxDetailsPerPoll = Math.max(0, options.maxDetailsPerPoll ?? 6);
    this.maxBackoffSec = options.maxBackoffSec ?? 600;
    this.staleRebaselineSec = options.staleRebaselineSec ?? 180;
    this.detailRecoveryWaitMs = Math.max(0, options.detailRecoveryWaitMs ?? 35_000);
    this.burstShieldThreshold = Math.max(0, options.burstShieldThreshold ?? 15);
    this.pollJitterRatio = Math.max(0, options.pollJitterRatio ?? 0.22);
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
  }

  wake(): void {
    this.wakeAbort?.abort();
  }

  private resolveRecipientChatIds(): number[] {
    if (this.options.getRecipientChatIds) {
      return this.options.getRecipientChatIds();
    }
    const owner = this.options.getOwnerChatId?.() ?? null;
    return owner !== null ? [owner] : [];
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    this.wakeAbort?.abort();
  }

  async drainEnrichments(): Promise<void> {
    while (this.activeEnrichments.size > 0) {
      await Promise.all([...this.activeEnrichments]);
    }
  }

  async warmUpProxies(): Promise<void> {
    if (!this.client.warmUp) return;
    const targets = this.proxyPool.size > 0 ? this.proxyPool.allStartingAfter() : [undefined];
    for (const proxy of targets) {
      if (this.stopped) break;
      try {
        await this.client.warmUp(proxy);
      } catch (err) {
        getPlatformLogger().warn("zen", "warmup.failed", {
          proxy: maskProxyForLog(proxy),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async runLoop(): Promise<void> {
    this.running = true;
    while (this.running) {
      if (this.store.isGlobalPaused()) {
        await this.sleepUntilWake(60_000);
        continue;
      }

      const nowMs = this.now();
      await this.dispatchDueRetries(nowMs);
      await this.dispatchDueUpgrades(nowMs);
      if (this.avitoCooldownUntil > nowMs) {
        await this.sleepUntilWake(Math.min(10_000, this.avitoCooldownUntil - nowMs));
        continue;
      }

      const due = this.store.listDueSearches(nowMs, 10);
      if (due.length > 0) {
        for (const search of due) {
          if (!this.running || this.store.isGlobalPaused()) break;
          if (this.avitoCooldownUntil > this.now()) break;
          await this.executeSearch(search);
        }
        continue;
      }

      const nextDue = this.store.getNextDueTime();
      const waitMs = nextDue === null ? 5_000 : Math.max(50, Math.min(10_000, nextDue - this.now()));
      await this.sleepUntilWake(waitMs);
    }
  }

  async dispatchDueRetries(nowMs = this.now()): Promise<number> {
    const recipientIds = this.resolveRecipientChatIds();
    if (recipientIds.length === 0) return 0;
    const due = this.store.listDueDeliveries(nowMs, 10);
    let dispatched = 0;
    for (const notif of due) {
      if (this.heldForDetails.has(notif.deliveryId)) continue;
      dispatched += 1;
      void this.delivery.deliver(recipientIds, notif).catch(() => undefined);
    }
    return dispatched;
  }

  async dispatchDueUpgrades(nowMs = this.now()): Promise<number> {
    const recipientIds = this.resolveRecipientChatIds();
    if (recipientIds.length === 0) return 0;
    if (this.avitoCooldownUntil > nowMs) return 0;
    if (this.proxyPool.size > 0 && !this.proxyPool.hasHealthy(nowMs)) return 0;

    const due = this.store.listDueUpgrades(nowMs, 6);
    let dispatched = 0;
    for (const pending of due) {
      const id = pending.notification.deliveryId;
      if (this.heldForUpgrade.has(id) || this.heldForDetails.has(id)) continue;
      this.heldForUpgrade.add(id);
      dispatched += 1;
      this.enqueueBackgroundTask(pending.notification.searchId, async () => {
        try {
          await this.processPendingUpgrade(recipientIds, pending);
        } finally {
          this.heldForUpgrade.delete(id);
        }
      });
    }
    return dispatched;
  }

  private nextUpgradeRetryMs(): number {
    const nowMs = this.now();
    if (this.proxyPool.size > 0) {
      const earliest = this.proxyPool.earliestRecoveryAt(nowMs);
      if (earliest > nowMs) return Math.max(nowMs + 15_000, earliest + 1_000);
    }
    return nowMs + 60_000;
  }

  private async processPendingUpgrade(
    recipientIds: readonly number[],
    pending: import("../domain/types.js").Stage2PendingUpgrade,
  ): Promise<void> {
    const { notification: notif, messageId, albumMessageIds, hasPhoto, upgradeAttempts, receipts } = pending;
    const receipt: DeliveredReceipt = {
      sent: true,
      messageId,
      ...(albumMessageIds.length > 0 ? { albumMessageIds } : {}),
      hasPhoto,
      usedPhotoCount: Math.max(1, albumMessageIds.length),
      ...(receipts && receipts.length > 0 ? { chatReceipts: receipts } : {}),
    };

    const currentHealthy =
      this.proxyPool.size > 0 ? this.proxyPool.healthyStartingAfter(undefined, this.now()) : [undefined];
    const { details, rateLimited } = await this.fetchDetailsSafe(notif.listing, currentHealthy[0]);

    if (rateLimited) {
      if (upgradeAttempts + 1 >= 4) {
        this.store.markUpgradeFailed(notif.deliveryId, "rate_limited_max_retries");
        await this.delivery.clearPendingStageNotice(recipientIds, notif, receipt);
      } else {
        this.store.markUpgradeRetry(notif.deliveryId, this.nextUpgradeRetryMs(), "rate_limited");
      }
      return;
    }

    if (!details) {
      if (upgradeAttempts + 1 >= 3) {
        this.store.markUpgradeFailed(notif.deliveryId, "details_unavailable");
        await this.delivery.clearPendingStageNotice(recipientIds, notif, receipt);
      } else {
        this.store.markUpgradeRetry(notif.deliveryId, this.now() + 25_000, "details_unavailable");
      }
      return;
    }

    const merged = mergeListingDetails(notif.listing, details);
    this.store.updateListingDetails(notif.listing.externalId, merged);
    if (isListingFromBlockedSeller(merged, this.store.getBlockedSellerKeys()).blocked) {
      await this.delivery.removeBlockedStage1Message(recipientIds, notif, receipt);
      return;
    }
    const upgraded = await this.delivery.upgradeMessage(recipientIds, notif, receipt, merged);
    if (!upgraded) {
      if (upgradeAttempts + 1 >= 4) {
        this.store.markUpgradeFailed(notif.deliveryId, "telegram_upgrade_failed");
        await this.delivery.clearPendingStageNotice(recipientIds, notif, receipt);
      } else {
        this.store.markUpgradeRetry(notif.deliveryId, this.now() + 20_000, "telegram_upgrade_retry");
      }
    }
  }

  private async sleepUntilWake(ms: number): Promise<void> {
    if (!this.running || ms <= 0) return;
    const ac = new AbortController();
    this.wakeAbort = ac;
    try {
      await delay(ms, undefined, { signal: ac.signal });
    } catch {
      // Aborted by wake() or stop().
    } finally {
      if (this.wakeAbort === ac) {
        this.wakeAbort = null;
      }
    }
  }

  async executeSearch(search: WatchSearch): Promise<CheckExecutionReport> {
    const startedAt = this.now();
    if (this.avitoCooldownUntil > startedAt) {
      return {
        searchId: search.id,
        canonicalUrl: search.canonicalUrl,
        baseline: false,
        totalFound: 0,
        newCount: 0,
        priceDropCount: 0,
        durationMs: 0,
        rateLimited: true,
        error: `Cooldown until ${new Date(this.avitoCooldownUntil).toISOString()}`,
      };
    }

    const staleThresholdMs =
      this.staleRebaselineSec > 0 ? Math.max(this.staleRebaselineSec, search.intervalSec * 4) * 1000 : 0;
    const overdueRebaseline =
      staleThresholdMs > 0 &&
      search.initializedAt !== null &&
      startedAt - Math.max(search.nextRunAt, this.avitoCooldownUntil) >= staleThresholdMs;

    const shouldRebaseline =
      this.pendingRebaselineSearchIds.has(search.id) ||
      this.store.needsRebaseline(search.id) ||
      overdueRebaseline;

    if (shouldRebaseline) {
      this.pendingRebaselineSearchIds.add(search.id);
    }

    if (this.proxyPool.size > 0 && !this.proxyPool.hasHealthy(startedAt)) {
      const retryUntilMs = this.proxyPool.earliestRecoveryAt(startedAt);
      const errorMsg = "All proxies are in cooldown";
      this.store.recordPollResult({
        searchId: search.id,
        nowMs: startedAt,
        listings: null,
        nextRunAtMs: retryUntilMs,
        failures: search.failures,
        lastError: errorMsg,
      });
      return {
        searchId: search.id,
        canonicalUrl: search.canonicalUrl,
        baseline: false,
        totalFound: 0,
        newCount: 0,
        priceDropCount: 0,
        durationMs: 0,
        rateLimited: true,
        error: errorMsg,
      };
    }

    const maxAttempts = Math.max(1, this.proxyPool.size || 1);
    const isBaselineRun = search.initializedAt === null || shouldRebaseline;
    let lastError: unknown;
    let chosenProxy: string | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const proxyUrl = this.proxyPool.size > 0 ? this.proxyPool.nextHealthy(this.now()) : undefined;
      if (this.proxyPool.size > 0 && !proxyUrl) {
        break;
      }
      chosenProxy = proxyUrl;
      try {
        const listings = await this.client.fetchListings(search.rawUrl, {
          proxyUrl,
          waitForComplete: isBaselineRun,
        });
        const finishedAt = this.now();
        this.proxyPool.recordSuccess(proxyUrl, finishedAt);
        const healthyProxies = this.proxyPool.size > 0 ? this.proxyPool.healthyCount(finishedAt) : 1;
        const targetPerProxySec =
          this.proxyPool.size > 0 ? Math.max(search.intervalSec * this.proxyPool.size, 42) : search.intervalSec;
        const effectiveIntervalSec =
          this.proxyPool.size > 0 && healthyProxies < this.proxyPool.size
            ? Math.min(75, Math.max(search.intervalSec, Math.ceil(targetPerProxySec / Math.max(1, healthyProxies))))
            : search.intervalSec;
        const nextRunAtMs =
          finishedAt + computeJitteredIntervalMs(effectiveIntervalSec, this.pollJitterRatio, this.random);
        const recorded = this.store.recordPollResult({
          searchId: search.id,
          nowMs: finishedAt,
          listings,
          nextRunAtMs,
          failures: 0,
          lastError: null,
          forceBaseline: shouldRebaseline,
        });
        this.pendingRebaselineSearchIds.delete(search.id);

        const recipientIds = this.resolveRecipientChatIds();
        if (!recorded.baseline && recorded.notifications.length > 0 && recipientIds.length > 0) {
          this.dispatchNotifications(search.id, recipientIds, recorded.notifications, proxyUrl);
        } else if (!recorded.baseline && recorded.notifications.length > 0 && recipientIds.length === 0) {
          for (const notif of recorded.notifications) {
            this.store.markDeliverySkipped(notif.deliveryId, "no_owner_chat");
          }
        }

        const report: CheckExecutionReport = {
          searchId: search.id,
          canonicalUrl: search.canonicalUrl,
          baseline: recorded.baseline,
          totalFound: listings.length,
          newCount: recorded.newListings.length,
          priceDropCount: recorded.priceDropListings.length,
          durationMs: finishedAt - startedAt,
        };
        getPlatformLogger().info("monitor", "check.done", {
          searchId: report.searchId,
          label: search.label,
          proxy: maskProxyForLog(proxyUrl),
          baseline: report.baseline,
          found: report.totalFound,
          newCount: report.newCount,
          priceDrops: report.priceDropCount,
          durationMs: report.durationMs,
          ...(effectiveIntervalSec > search.intervalSec ? { effectiveIntervalSec, healthyProxies } : {}),
        });
        return report;
      } catch (err) {
        lastError = err;
        if (err instanceof AdapterRateLimitError) {
          const baseWaitSec = err.retryAfterSec > 0 ? err.retryAfterSec : 120;
          const cool = proxyUrl
            ? this.proxyPool.coolDown(proxyUrl, this.now(), baseWaitSec)
            : { untilMs: this.now() + baseWaitSec * 1000, waitSec: baseWaitSec, streak: 1 };
          if (this.proxyPool.size > 0 && this.proxyPool.hasHealthy(this.now())) {
            getPlatformLogger().warn("monitor", "proxy.rotate", {
              searchId: search.id,
              attempt: attempt + 1,
              statusCode: err.statusCode,
              cooldownSec: cool.waitSec,
              streak: cool.streak,
              proxy: maskProxyForLog(proxyUrl),
            });
            continue;
          }
        }
        break;
      }
    }

    const finishedAt = this.now();
    const failures = search.failures + 1;
    const retryAfterSec = lastError instanceof AdapterError ? lastError.retryAfterSec : 0;
    const errorMsg = lastError instanceof Error ? lastError.message : String(lastError);
    const isRateLimit = lastError instanceof AdapterRateLimitError;

    let delaySec: number;
    if (isRateLimit) {
      const recoveryMs = this.proxyPool.size > 0 ? this.proxyPool.earliestRecoveryAt(finishedAt) : finishedAt;
      const poolWaitSec = recoveryMs > finishedAt ? Math.ceil((recoveryMs - finishedAt) / 1000) : 0;
      const baseDirectSec = retryAfterSec || 120;
      const directWaitSec =
        this.proxyPool.size === 0
          ? failures >= 3
            ? Math.max(baseDirectSec, 420)
            : failures === 2
              ? Math.max(baseDirectSec, 240)
              : baseDirectSec
          : baseDirectSec;
      delaySec = Math.min(this.maxBackoffSec, Math.max(15, poolWaitSec || directWaitSec));
      this.avitoCooldownUntil = finishedAt + delaySec * 1000;
      getPlatformLogger().warn("monitor", "cooldown.set", {
        until: formatLocalTimestamp(this.avitoCooldownUntil).stamp,
        retryAfterSec: delaySec,
        reason: errorMsg,
      });
    } else {
      delaySec = Math.min(120, Math.max(8, search.intervalSec) * Math.min(failures, 3));
    }

    this.store.recordPollResult({
      searchId: search.id,
      nowMs: finishedAt,
      listings: null,
      nextRunAtMs: finishedAt + delaySec * 1000,
      failures,
      lastError: errorMsg,
    });

    getPlatformLogger().error("monitor", "check.failed", {
      searchId: search.id,
      proxy: maskProxyForLog(chosenProxy),
      failures,
      nextDelaySec: delaySec,
      rateLimited: isRateLimit,
      durationMs: finishedAt - startedAt,
      error: errorMsg,
    });

    return {
      searchId: search.id,
      canonicalUrl: search.canonicalUrl,
      baseline: false,
      totalFound: 0,
      newCount: 0,
      priceDropCount: 0,
      durationMs: finishedAt - startedAt,
      error: errorMsg,
      rateLimited: isRateLimit,
    };
  }

  private dispatchNotifications(
    searchId: number,
    recipientIds: readonly number[],
    notifications: readonly PendingNotification[],
    lastSearchProxy: string | undefined,
  ): void {
    const blockedKeys = this.store.getBlockedSellerKeys();
    const newNotifs: PendingNotification[] = [];
    const immediatePriceDrops: PendingNotification[] = [];

    for (const notif of notifications) {
      if (isListingFromBlockedSeller(notif.listing, blockedKeys).blocked) {
        this.store.markDeliverySkipped(notif.deliveryId, "blocked_seller");
        getPlatformLogger().info("monitor", "skipped.blocked_seller", {
          deliveryId: notif.deliveryId,
          externalId: notif.listing.externalId,
          sellerId: notif.listing.sellerId ?? null,
        });
        continue;
      }
      if (notif.eventType === "price_drop" && !needsDetailEnrichment(notif.listing)) {
        immediatePriceDrops.push(notif);
      } else {
        newNotifs.push(notif);
      }
    }

    for (const drop of immediatePriceDrops) {
      void this.delivery.deliver(recipientIds, drop).catch(() => undefined);
    }

    if (newNotifs.length === 0) return;

    const prioritized = prioritizeUniqueNotifications(newNotifs);
    const isBurst = this.burstShieldThreshold > 0 && prioritized.length >= this.burstShieldThreshold;
    const seenPreKeys = new Set<string>();
    const shopCounts = new Map<string, number>();
    const deduped: PendingNotification[] = [];

    for (const notif of prioritized) {
      const preKey = buildPreEnrichCloneKey(notif.listing);
      if (preKey && seenPreKeys.has(preKey)) {
        this.store.markDeliverySkipped(notif.deliveryId, "duplicate_clone");
        continue;
      }
      if (isBurst) {
        const shopKey = buildShopSignatureKey(notif.listing);
        if (shopKey) {
          const cnt = shopCounts.get(shopKey) ?? 0;
          if (cnt >= 2) {
            this.store.markDeliverySkipped(notif.deliveryId, "duplicate_clone");
            continue;
          }
          shopCounts.set(shopKey, cnt + 1);
        }
      }
      if (preKey) seenPreKeys.add(preKey);
      deduped.push(notif);
    }

    const cap =
      this.detailMode === "off"
        ? isBurst
          ? Math.max(6, this.proxyPool.size * 3 || 6)
          : deduped.length
        : isBurst
          ? Math.min(this.maxDetailsPerPoll || 6, Math.max(4, this.proxyPool.size * 2 || 4))
          : Math.min(this.maxDetailsPerPoll || deduped.length, deduped.length);

    const batch = deduped.slice(0, cap);
    const overflow = deduped.slice(cap);
    for (const extra of overflow) {
      this.store.markDeliverySkipped(extra.deliveryId, "burst_overflow");
    }
    if (overflow.length > 0) {
      getPlatformLogger().info("monitor", "burst.overflow_skipped", {
        searchId,
        skipped: overflow.length,
        kept: batch.length,
      });
    }

    if (batch.length === 0) return;

    if (this.detailMode === "off") {
      for (const notif of batch) {
        void this.delivery.deliver(recipientIds, notif).catch(() => undefined);
      }
      return;
    }

    if (this.detailMode === "two_stage") {
      const enrichTargetIds = new Set(batch.filter((n) => needsTwoStageEnrichment(n.listing)).map((n) => n.deliveryId));
      const receiptPromises = new Map<number, Promise<DeliveredReceipt>>();
      for (const notif of batch) {
        if (enrichTargetIds.has(notif.deliveryId)) {
          notif.stage1Pending = true;
        }
        const p = this.delivery.deliver(recipientIds, notif).catch(
          (): DeliveredReceipt => ({ sent: false, messageId: null, hasPhoto: false, usedPhotoCount: 0 }),
        );
        receiptPromises.set(notif.deliveryId, p);
      }

      const enrichTargets = batch.filter((n) => enrichTargetIds.has(n.deliveryId));
      if (enrichTargets.length > 0) {
        for (const t of enrichTargets) {
          this.heldForUpgrade.add(t.deliveryId);
        }
        this.enqueueBackgroundTask(searchId, async () => {
          try {
            await this.runBackgroundTwoStageDetails(recipientIds, enrichTargets, receiptPromises, lastSearchProxy);
          } finally {
            for (const t of enrichTargets) {
              this.heldForUpgrade.delete(t.deliveryId);
            }
          }
        });
      }
      return;
    }

    // detailMode === "wait"
    for (const notif of batch) {
      this.heldForDetails.add(notif.deliveryId);
    }
    this.enqueueBackgroundTask(searchId, async () => {
      try {
        await this.runBlockingWaitDetails(recipientIds, batch, lastSearchProxy);
      } finally {
        for (const notif of batch) {
          this.heldForDetails.delete(notif.deliveryId);
        }
      }
    });
  }

  private enqueueBackgroundTask(searchId: number, fn: () => Promise<void>): void {
    const prev = this.searchEnrichmentChains.get(searchId) ?? Promise.resolve();
    let task!: Promise<void>;
    task = prev
      .catch(() => undefined)
      .then(fn)
      .catch((err) => {
        getPlatformLogger().error("details", "background.error", {
          searchId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.activeEnrichments.delete(task);
        if (this.searchEnrichmentChains.get(searchId) === task) {
          this.searchEnrichmentChains.delete(searchId);
        }
      });
    this.searchEnrichmentChains.set(searchId, task);
    this.activeEnrichments.add(task);
  }

  private async fetchDetailsSafe(
    listing: AvitoListing,
    preferredProxy: string | undefined,
  ): Promise<{ details: Partial<AvitoListing> | null; rateLimited: boolean }> {
    const candidates: Array<string | undefined> =
      this.proxyPool.size > 0
        ? this.proxyPool.healthyStartingAfter(preferredProxy, this.now())
        : [undefined];

    let nonRateErrors = 0;
    let didTransientRetry = false;
    for (let i = 0; i < candidates.length; i += 1) {
      const proxy = candidates[i];
      if (proxy && this.proxyPool.isCoolingDown(proxy, this.now())) continue;
      try {
        const details = await this.client.fetchDetails(listing.url, listing.externalId, { proxyUrl: proxy });
        this.proxyPool.recordSuccess(proxy, this.now());
        return { details, rateLimited: false };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof AdapterRateLimitError) {
          const baseWaitSec = err.retryAfterSec > 0 ? err.retryAfterSec : 120;
          const cool = proxy
            ? this.proxyPool.coolDown(proxy, this.now(), baseWaitSec)
            : { waitSec: baseWaitSec, streak: 1 };
          getPlatformLogger().warn("details", "item.rate_limited", {
            externalId: listing.externalId,
            statusCode: err.statusCode,
            cooldownSec: cool.waitSec,
            streak: cool.streak,
            proxy: maskProxyForLog(proxy),
          });
          if (this.proxyPool.size > 0) {
            const freshHealthy = this.proxyPool.healthyStartingAfter(preferredProxy, this.now());
            for (const p of freshHealthy) {
              if (!candidates.includes(p)) candidates.push(p);
            }
            if (freshHealthy.length > 0) continue;
          }
          return { details: null, rateLimited: true };
        }

        nonRateErrors += 1;
        const freshHealthy = this.proxyPool.size > 0 ? this.proxyPool.healthyStartingAfter(proxy, this.now()) : [];
        for (const p of freshHealthy) {
          if (!candidates.includes(p)) candidates.push(p);
        }
        const hasMoreCandidates = candidates.slice(i + 1).some((p) => !p || !this.proxyPool.isCoolingDown(p, this.now()));
        if (this.proxyPool.size > 1 && nonRateErrors < 2 && hasMoreCandidates) {
          getPlatformLogger().warn("details", "item.retry_proxy", {
            externalId: listing.externalId,
            proxy: maskProxyForLog(proxy),
            error: msg,
          });
          continue;
        }

        const isTransient = err instanceof AdapterError || /timed out|timeout|socket|bidi/i.test(msg);
        if (!didTransientRetry && isTransient) {
          didTransientRetry = true;
          const retryProxy = freshHealthy[0] ?? proxy;
          candidates.push(retryProxy);
          getPlatformLogger().warn("details", "item.retry_proxy", {
            externalId: listing.externalId,
            proxy: maskProxyForLog(proxy),
            error: msg,
          });
          continue;
        }

        getPlatformLogger().warn("details", "item.error", {
          externalId: listing.externalId,
          proxy: maskProxyForLog(proxy),
          error: msg,
        });
        return { details: null, rateLimited: false };
      }
    }
    return { details: null, rateLimited: this.proxyPool.size > 0 && !this.proxyPool.hasHealthy(this.now()) };
  }

  private async waitForDetailProxyRecovery(externalId: string): Promise<boolean> {
    if (this.proxyPool.size === 0 || this.detailRecoveryWaitMs <= 0) return false;
    const nowMs = this.now();
    if (this.proxyPool.hasHealthy(nowMs)) return true;
    const rawWaitMs = this.proxyPool.earliestRecoveryAt(nowMs) - nowMs;
    if (rawWaitMs <= 0) return this.proxyPool.hasHealthy(this.now());
    const waitMs = rawWaitMs + Math.min(500, Math.max(5, Math.ceil(rawWaitMs * 0.1)));
    if (waitMs > this.detailRecoveryWaitMs) return false;
    getPlatformLogger().info("details", "item.wait_recovery", { externalId, waitMs });
    await delay(waitMs);
    return !this.stopped && !this.store.isGlobalPaused() && this.proxyPool.hasHealthy(this.now());
  }

  private async runBackgroundTwoStageDetails(
    recipientIds: readonly number[],
    targets: readonly PendingNotification[],
    receiptPromises: ReadonlyMap<number, Promise<DeliveredReceipt>>,
    lastSearchProxy: string | undefined,
  ): Promise<void> {
    const healthyProxies = this.proxyPool.size > 0 ? this.proxyPool.healthyStartingAfter(lastSearchProxy, this.now()) : [];
    const workerCount = healthyProxies.length > 1 ? Math.min(healthyProxies.length, 2, targets.length) : 1;
    let cursor = 0;
    let stopAll = false;
    let waitedForRecovery = false;
    let recoveryPromise: Promise<boolean> | null = null;

    const awaitRecoveryOnce = async (externalId: string): Promise<boolean> => {
      if (recoveryPromise) return await recoveryPromise;
      recoveryPromise = this.waitForDetailProxyRecovery(externalId).finally(() => {
        recoveryPromise = null;
      });
      return await recoveryPromise;
    };

    const worker = async (idx: number) => {
      while (!stopAll && !this.store.isGlobalPaused() && cursor < targets.length) {
        const notif = targets[cursor++]!;
        const currentHealthy =
          this.proxyPool.size > 0 ? this.proxyPool.healthyStartingAfter(lastSearchProxy, this.now()) : [undefined];
        let preferred = currentHealthy.length > 0 ? currentHealthy[idx % currentHealthy.length] : undefined;
        let outcome = await this.fetchDetailsSafe(notif.listing, preferred);

        if (outcome.rateLimited && !waitedForRecovery) {
          waitedForRecovery = true;
          if (await awaitRecoveryOnce(notif.listing.externalId)) {
            const recovered = this.proxyPool.healthyStartingAfter(lastSearchProxy, this.now());
            preferred = recovered[idx % Math.max(1, recovered.length)];
            outcome = await this.fetchDetailsSafe(notif.listing, preferred);
          }
        }

        const { details, rateLimited } = outcome;
        if (rateLimited) {
          stopAll = true;
          const receipt = await receiptPromises.get(notif.deliveryId);
          if (receipt?.sent) {
            this.store.markUpgradeRetry(notif.deliveryId, this.nextUpgradeRetryMs(), "rate_limited");
          }
          break;
        }
        if (!details) {
          const receipt = await receiptPromises.get(notif.deliveryId);
          if (receipt?.sent) {
            this.store.markUpgradeFailed(notif.deliveryId, "details_unavailable");
            await this.delivery.clearPendingStageNotice(recipientIds, notif, receipt);
          }
          continue;
        }

        const merged = mergeListingDetails(notif.listing, details);
        this.store.updateListingDetails(notif.listing.externalId, merged);

        const receipt = await receiptPromises.get(notif.deliveryId);
        if (isListingFromBlockedSeller(merged, this.store.getBlockedSellerKeys()).blocked) {
          if (receipt?.sent) {
            await this.delivery.removeBlockedStage1Message(recipientIds, notif, receipt);
          } else {
            this.store.markDeliverySkipped(notif.deliveryId, "blocked_seller");
          }
          continue;
        }
        if (receipt?.sent) {
          const upgraded = await this.delivery.upgradeMessage(recipientIds, notif, receipt, merged);
          if (!upgraded) {
            this.store.markUpgradeRetry(notif.deliveryId, this.now() + 20_000, "telegram_upgrade_retry");
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, (_, idx) => worker(idx)));
    while (cursor < targets.length) {
      const leftover = targets[cursor++]!;
      const receipt = await receiptPromises.get(leftover.deliveryId);
      if (receipt?.sent) {
        this.store.markUpgradeRetry(leftover.deliveryId, this.nextUpgradeRetryMs(), "rate_limited");
      }
    }
  }

  private async runBlockingWaitDetails(
    recipientIds: readonly number[],
    batch: readonly PendingNotification[],
    lastSearchProxy: string | undefined,
  ): Promise<void> {
    const initialHealthy = this.proxyPool.size > 0 ? this.proxyPool.healthyStartingAfter(lastSearchProxy, this.now()) : [];
    const workerCount = initialHealthy.length > 1 ? Math.min(initialHealthy.length, 2, batch.length) : 1;
    const floodedGroups = new Set<string>();
    const sellerCounts = new Map<string, Map<string, number>>();
    let cursor = 0;
    let stopAll = false;
    let waitedForRecovery = false;
    let recoveryPromise: Promise<boolean> | null = null;

    const awaitRecoveryOnce = async (externalId: string): Promise<boolean> => {
      if (recoveryPromise) return await recoveryPromise;
      recoveryPromise = this.waitForDetailProxyRecovery(externalId).finally(() => {
        recoveryPromise = null;
      });
      return await recoveryPromise;
    };

    const worker = async (idx: number) => {
      while (!stopAll && !this.store.isGlobalPaused() && cursor < batch.length) {
        const notif = batch[cursor++]!;
        const groupKey = buildCloneGroupKey(notif.listing);
        if (groupKey && floodedGroups.has(groupKey)) {
          this.store.markDeliverySkipped(notif.deliveryId, "duplicate_clone");
          continue;
        }

        const currentHealthy =
          this.proxyPool.size > 0 ? this.proxyPool.healthyStartingAfter(lastSearchProxy, this.now()) : [undefined];
        let preferred = currentHealthy.length > 0 ? currentHealthy[idx % currentHealthy.length] : undefined;
        let outcome = await this.fetchDetailsSafe(notif.listing, preferred);

        if (outcome.rateLimited && !waitedForRecovery) {
          waitedForRecovery = true;
          if (await awaitRecoveryOnce(notif.listing.externalId)) {
            const recovered = this.proxyPool.healthyStartingAfter(lastSearchProxy, this.now());
            preferred = recovered[idx % Math.max(1, recovered.length)];
            outcome = await this.fetchDetailsSafe(notif.listing, preferred);
          }
        }

        const { details, rateLimited } = outcome;
        if (rateLimited) {
          stopAll = true;
          if (needsDetailEnrichment(notif.listing)) {
            this.store.markDeliverySkipped(notif.deliveryId, "rate_limited_unenriched");
          } else {
            await this.delivery.deliver(recipientIds, notif).catch(() => undefined);
          }
          continue;
        }

        if (!details && needsDetailEnrichment(notif.listing)) {
          this.store.markDeliverySkipped(notif.deliveryId, "details_failed_unenriched");
          continue;
        }

        const merged = details ? mergeListingDetails(notif.listing, details) : notif.listing;
        if (details) {
          this.store.updateListingDetails(notif.listing.externalId, merged);
          if (isListingFromBlockedSeller(merged, this.store.getBlockedSellerKeys()).blocked) {
            this.store.markDeliverySkipped(notif.deliveryId, "blocked_seller");
            getPlatformLogger().info("monitor", "skipped.blocked_seller", {
              deliveryId: notif.deliveryId,
              externalId: merged.externalId,
              sellerId: merged.sellerId ?? null,
            });
            continue;
          }
          const normSeller = merged.seller.replace(/[\u00a0\u202f\s]+/gu, " ").trim().toLowerCase();
          if (groupKey && normSeller) {
            let groupMap = sellerCounts.get(groupKey);
            if (!groupMap) {
              groupMap = new Map<string, number>();
              sellerCounts.set(groupKey, groupMap);
            }
            const nextCount = (groupMap.get(normSeller) ?? 0) + 1;
            groupMap.set(normSeller, nextCount);
            if (nextCount >= 2) {
              floodedGroups.add(groupKey);
            }
          }
        }

        await this.delivery.deliver(recipientIds, { ...notif, listing: merged }).catch(() => undefined);
      }
    };

    await Promise.all(Array.from({ length: workerCount }, (_, idx) => worker(idx)));
    while (cursor < batch.length) {
      const leftover = batch[cursor++]!;
      if (needsDetailEnrichment(leftover.listing)) {
        this.store.markDeliverySkipped(leftover.deliveryId, "rate_limited_unenriched");
      } else {
        await this.delivery.deliver(recipientIds, leftover).catch(() => undefined);
      }
    }
  }
}

function mergeListingDetails(base: AvitoListing, details: Partial<AvitoListing>): AvitoListing {
  return {
    ...base,
    condition: details.condition?.trim() || base.condition,
    seller: details.seller?.trim() || base.seller,
    sellerId: details.sellerId?.trim() || base.sellerId,
    rating: details.rating?.trim() || base.rating,
    reviews: details.reviews?.trim() || base.reviews,
    location: details.location?.trim() || base.location,
    description: details.description?.trim() || base.description,
    completed: details.completed?.trim() || base.completed,
    photoUrls: details.photoUrls?.length ? details.photoUrls : base.photoUrls,
  };
}

function needsDetailEnrichment(listing: AvitoListing): boolean {
  return !listing.seller.trim() && !listing.condition?.trim();
}

function needsTwoStageEnrichment(listing: AvitoListing): boolean {
  const desc = listing.description.trim();
  const truncatedDesc = !desc || desc.endsWith("...") || desc.endsWith("…") || desc.length < 120;
  return truncatedDesc || !listing.seller.trim() || !listing.condition?.trim() || listing.photoUrls.length < 3;
}

function prioritizeUniqueNotifications(items: readonly PendingNotification[]): PendingNotification[] {
  const seenKeys = new Set<string>();
  const primary: PendingNotification[] = [];
  const duplicates: PendingNotification[] = [];
  for (const item of items) {
    const key = buildCloneGroupKey(item.listing) ?? item.listing.externalId;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      primary.push(item);
    } else {
      duplicates.push(item);
    }
  }
  return [...primary, ...duplicates];
}
