export type DetailMode = "two_stage" | "off" | "wait";
export type PhotoMode = "album" | "collage";

export interface PollingProfile {
  pollIntervalSec: number;
  maxDetailsPerPoll: number;
}

export interface PersonalConfig {
  dbPath: string;
  zenPath?: string | undefined;
  telegramBotToken?: string | undefined;
  telegramChatId?: number | undefined;
  allowedTelegramIds: number[];
  proxies: string[];
  telegramProxyEnv?: string | undefined;
  detailMode: DetailMode;
  photoMode: PhotoMode;
  pollIntervalSec: number;
  maxDetailsPerPoll: number;
  zenMaxTabs: number;
  zenSearchGapMs: number;
  zenDetailGapMs: number;
  logDir: string;
  logRetentionDays: number;
}

export function parsePhotoMode(raw?: string): PhotoMode {
  const norm = raw?.trim().toLowerCase();
  if (norm === "collage") return "collage";
  return "album";
}

export function parseAllowedTelegramIds(allowedEnv?: string, legacyChatIdEnv?: string): number[] {
  const result: number[] = [];
  const seen = new Set<number>();
  const rawTokens = `${allowedEnv ?? ""},${legacyChatIdEnv ?? ""}`
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const token of rawTokens) {
    const id = Number(token);
    if (!Number.isSafeInteger(id) || id === 0 || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function parseDetailMode(raw?: string): DetailMode {
  const norm = raw?.trim().toLowerCase();
  if (norm === "wait" || norm === "strict") return "wait";
  if (norm === "off" || norm === "none" || norm === "card_only") return "off";
  return "two_stage";
}

export function parseProxies(raw?: string): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function resolvePersonalPollingProfile(
  proxyCount: number,
  detailMode: DetailMode,
  explicitIntervalSec?: number,
  explicitMaxDetails?: number,
): PollingProfile {
  let pollIntervalSec: number;
  if (explicitIntervalSec !== undefined && Number.isFinite(explicitIntervalSec) && explicitIntervalSec > 0) {
    pollIntervalSec = Math.max(2, Math.round(explicitIntervalSec));
  } else if (detailMode === "off") {
    pollIntervalSec =
      proxyCount >= 4
        ? Math.max(4, Math.round(28 / proxyCount))
        : proxyCount === 3
          ? 10
          : proxyCount === 2
            ? 16
            : proxyCount === 1
              ? 26
              : 30;
  } else {
    pollIntervalSec =
      proxyCount >= 4
        ? Math.max(7, Math.round(40 / proxyCount))
        : proxyCount === 3
          ? 14
          : proxyCount === 2
            ? 22
            : proxyCount === 1
              ? 32
              : 35;
  }

  let maxDetailsPerPoll: number;
  if (detailMode === "off") {
    maxDetailsPerPoll = 0;
  } else if (explicitMaxDetails !== undefined && Number.isFinite(explicitMaxDetails) && explicitMaxDetails >= 0) {
    maxDetailsPerPoll = Math.round(explicitMaxDetails);
  } else {
    maxDetailsPerPoll =
      proxyCount >= 3 ? Math.min(9, proxyCount * 3) : proxyCount === 2 ? 6 : 4;
  }

  return { pollIntervalSec, maxDetailsPerPoll };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PersonalConfig {
  const proxies = parseProxies(env.PROXY_URLS);
  const detailMode = parseDetailMode(env.DETAIL_MODE);
  const photoMode = parsePhotoMode(env.PHOTO_MODE);
  const { pollIntervalSec, maxDetailsPerPoll } = resolvePersonalPollingProfile(
    proxies.length,
    detailMode,
    env.POLL_INTERVAL_SEC?.trim() ? Number(env.POLL_INTERVAL_SEC) : undefined,
    env.MAX_DETAILS_PER_POLL?.trim() ? Number(env.MAX_DETAILS_PER_POLL) : undefined,
  );
  const chatIdNum = env.TELEGRAM_CHAT_ID?.trim() ? Number(env.TELEGRAM_CHAT_ID) : undefined;
  const allowedTelegramIds = parseAllowedTelegramIds(env.TELEGRAM_ALLOWED_IDS, env.TELEGRAM_CHAT_ID);
  const zenMaxTabsRaw = Number(env.ZEN_MAX_TABS ?? "32");
  const zenSearchGapRaw = Number(env.ZEN_SEARCH_GAP_MS ?? "2000");
  const zenDetailGapRaw = Number(env.ZEN_DETAIL_GAP_MS ?? "3500");

  return {
    dbPath: env.LOCAL_DB_PATH?.trim() || "data/personal.sqlite3",
    zenPath: env.ZEN_PATH?.trim() || undefined,
    telegramBotToken: env.TELEGRAM_BOT_TOKEN?.trim() || undefined,
    telegramChatId:
      chatIdNum !== undefined && Number.isFinite(chatIdNum) && chatIdNum !== 0
        ? chatIdNum
        : allowedTelegramIds[0],
    allowedTelegramIds,
    proxies,
    telegramProxyEnv: env.TELEGRAM_PROXY_URL?.trim() || undefined,
    detailMode,
    photoMode,
    pollIntervalSec,
    maxDetailsPerPoll,
    zenMaxTabs: Number.isFinite(zenMaxTabsRaw) && zenMaxTabsRaw >= 1 ? Math.round(zenMaxTabsRaw) : 32,
    zenSearchGapMs: Number.isFinite(zenSearchGapRaw) && zenSearchGapRaw >= 0 ? Math.round(zenSearchGapRaw) : 2_000,
    zenDetailGapMs: Number.isFinite(zenDetailGapRaw) && zenDetailGapRaw >= 0 ? Math.round(zenDetailGapRaw) : 4_500,
    logDir: env.LOG_DIR?.trim() || "logs",
    logRetentionDays: Number(env.LOG_RETENTION_DAYS ?? "14") || 14,
  };
}
