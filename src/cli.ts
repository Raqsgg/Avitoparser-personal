import { setTimeout as delay } from "node:timers/promises";

import { ZenAvitoClient } from "./avito/avito-client.js";
import { createHttpTelegramBotApi, TelegramBot } from "./bot/telegram-bot.js";
import {
  closeTelegramProxyAgents,
  resolveTelegramRouteConfig,
  setTelegramTransportConfig,
} from "./bot/telegram-fetch.js";
import { loadConfig } from "./config.js";
import { setPhotoProxyUrls } from "./core/collage.js";
import { createHttpTelegramTransport, createMediaPreparer, PersonalDeliveryService } from "./core/delivery.js";
import { FileSystemLogger, maskProxyForLog, setPlatformLogger } from "./core/logger.js";
import { PersonalMonitor } from "./core/monitor.js";
import { canonicalizeAvitoUrl } from "./domain/canonicalize.js";
import { SqliteStore } from "./storage/sqlite-store.js";
import { closeAllZenSessions } from "./transport/zen-bidi.js";

const DEFAULT_AVITO_URL =
  "https://www.avito.ru/all/tovary_dlya_kompyutera/komplektuyuschie/" +
  "videokarty-ASgBAgICAkTGB~pm7gmmZw/category-rx-6800-xt?cd=1&s=104";

async function runSingleCheck(rawUrl: string): Promise<void> {
  const config = loadConfig();
  const client = new ZenAvitoClient({
    zenPath: config.zenPath,
    maxTabsPerSession: config.zenMaxTabs,
    searchGapMs: config.zenSearchGapMs,
    detailGapMs: config.zenDetailGapMs,
  });
  const canonicalUrl = canonicalizeAvitoUrl(rawUrl);
  const proxy = config.proxies[0];
  const started = Date.now();
  try {
    console.log(`[route] ${maskProxyForLog(proxy)}`);
    const listings = await client.fetchListings(rawUrl, { proxyUrl: proxy });
    const sec = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`[avito] ${canonicalUrl}`);
    console.log(`Found ${listings.length} listings in ${sec}s.`);
    for (const item of listings.slice(0, 5)) {
      console.log(`- ${item.title} | ${item.price} | photos=${item.photoUrls.length} | ${item.url}`);
    }
  } finally {
    await closeAllZenSessions();
  }
}

async function runMonitorLoop(logger: FileSystemLogger): Promise<void> {
  const config = loadConfig();
  if (config.allowedTelegramIds.length === 0) {
    throw new Error(
      "TELEGRAM_ALLOWED_IDS is empty. Add your Telegram ID(s) to .env before launching.",
    );
  }
  const store = new SqliteStore(config.dbPath);
  store.syncAdminIds(config.allowedTelegramIds);
  const nowMs = Date.now();
  store.syncInterval(config.pollIntervalSec, nowMs);
  const expired = store.expirePendingDeliveries(nowMs - 180_000, "stale_after_restart");
  if (expired > 0) {
    logger.info("startup", "deliveries.pruned_stale", { count: expired });
  }
  const expiredUpgrades = store.expireStaleUpgrades(nowMs - 600_000, "stale_upgrade_after_restart");
  if (expiredUpgrades > 0) {
    logger.info("startup", "upgrades.pruned_stale", { count: expiredUpgrades });
  }

  const telegramRoute = resolveTelegramRouteConfig(config.telegramProxyEnv, config.proxies);
  setTelegramTransportConfig(telegramRoute);
  setPhotoProxyUrls(config.proxies);

  const client = new ZenAvitoClient({
    zenPath: config.zenPath,
    maxTabsPerSession: config.zenMaxTabs,
    searchGapMs: config.zenSearchGapMs,
    detailGapMs: config.zenDetailGapMs,
  });

  const token = config.telegramBotToken;
  const transport = token
    ? createHttpTelegramTransport(token, { photoMode: config.photoMode })
    : {
        send: async () => ({ messageId: null, hasPhoto: false }),
      };

  const delivery = new PersonalDeliveryService(
    store,
    transport,
    450,
    () => Date.now(),
    token ? createMediaPreparer(config.photoMode) : undefined,
    4,
    config.photoMode,
  );

  const monitor = new PersonalMonitor(store, client, delivery, {
    proxies: config.proxies,
    detailMode: config.detailMode,
    maxDetailsPerPoll: config.maxDetailsPerPoll,
    staleRebaselineSec: 180,
    getRecipientChatIds: () => store.listActiveRecipientChatIds(config.telegramChatId),
  });

  logger.info("startup", "personal.start", {
    proxies: config.proxies.map((p) => maskProxyForLog(p)),
    allowedTelegramIds: config.allowedTelegramIds,
    detailMode: config.detailMode,
    photoMode: config.photoMode,
    pollIntervalSec: config.pollIntervalSec,
    maxDetailsPerPoll: config.maxDetailsPerPoll,
    zenMaxTabs: config.zenMaxTabs,
  });

  console.log(
    `Personal Avito monitor started: proxies=${config.proxies.length}, allowedIds=${config.allowedTelegramIds.length}, mode=${config.detailMode}, photos=${config.photoMode}, poll=${config.pollIntervalSec}s, details=${config.maxDetailsPerPoll}.`,
  );
  console.log(`Log: ${logger.getCurrentLogPath()}`);

  let bot: TelegramBot | null = null;
  if (token) {
    let inspectCursor = 0;
    const botApi = createHttpTelegramBotApi(token);
    bot = new TelegramBot(store, client, botApi, {
      allowedTelegramIds: config.allowedTelegramIds,
      configuredOwnerChatId: config.telegramChatId,
      defaultIntervalSec: config.pollIntervalSec,
      getProxyUrl: () => {
        if (config.proxies.length === 0) return undefined;
        const chosen = config.proxies[inspectCursor % config.proxies.length];
        inspectCursor += 1;
        return chosen;
      },
      onWakeMonitor: () => monitor.wake(),
    });
    void bot.startPolling();
    console.log("Telegram bot started.");
  } else {
    console.log("TELEGRAM_BOT_TOKEN is empty — running monitor without Telegram bot.");
  }

  // Pre-warm Zen Browser sessions in background so the first search check has zero cold-start delay.
  void monitor.warmUpProxies();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    logger.info("startup", "personal.shutdown", {});
    bot?.stop();
    monitor.stop();
    closeTelegramProxyAgents();
    const drainAc = new AbortController();
    await Promise.race([
      monitor.drainEnrichments(),
      delay(8_000, undefined, { signal: drainAc.signal }).catch(() => undefined),
    ]);
    drainAc.abort();
    await closeAllZenSessions();
    store.close();
    logger.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await monitor.runLoop();
}

async function main(): Promise<void> {
  const [command = "run", arg] = process.argv.slice(2);
  const config = loadConfig();
  const logger = new FileSystemLogger({
    logDir: config.logDir,
    retentionDays: config.logRetentionDays,
    echoToConsole: command === "run",
  });
  setPlatformLogger(logger);

  process.on("uncaughtException", (err) => {
    logger.error("process", "uncaughtException", { error: err.stack ?? err.message });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("process", "unhandledRejection", {
      error: reason instanceof Error ? reason.stack ?? reason.message : String(reason),
    });
  });

  if (command === "check") {
    await runSingleCheck(arg ?? DEFAULT_AVITO_URL);
    return;
  }
  if (command === "run") {
    await runMonitorLoop(logger);
    return;
  }
  throw new Error(`Unknown command '${command}'. Use: run | check [url]`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
