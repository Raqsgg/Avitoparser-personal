import sharp, { type OverlayOptions } from "sharp";

import { proxiedFetch } from "../bot/telegram-fetch.js";
import type { PhotoMode } from "../config.js";
import { getPlatformLogger } from "./logger.js";

const TILE_SIZE = 637;
const COLLAGE_GAP = 6;
const CANVAS_SIZE = TILE_SIZE * 2 + COLLAGE_GAP;
const MAX_IMAGE_PIXELS = 25_000_000;
const MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 7_500;
const PROXY_DOWNLOAD_TIMEOUT_MS = 9_000;
const DOWNLOAD_ATTEMPTS = 3;
const TILE_BG = { r: 22, g: 24, b: 29, alpha: 1 } as const;

let configuredPhotoProxies: string[] = [];
let photoProxyCursor = 0;

export function setPhotoProxyUrls(proxies: readonly string[]): void {
  configuredPhotoProxies = proxies.map((p) => p.trim()).filter(Boolean);
  photoProxyCursor = 0;
}

function nextPhotoProxy(): string | undefined {
  if (configuredPhotoProxies.length === 0) return undefined;
  const chosen = configuredPhotoProxies[photoProxyCursor % configuredPhotoProxies.length];
  photoProxyCursor = (photoProxyCursor + 1) % configuredPhotoProxies.length;
  return chosen;
}

export type PhotoFetcher = (url: string) => Promise<Buffer | null>;

function isAllowedPhotoUrl(rawUrl: string, allowHttpLoopback = false): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    return (
      allowHttpLoopback &&
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function formatFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    return code
      ? `${err.name}: ${err.message} (${code}: ${cause.message})`
      : `${err.name}: ${err.message} (${cause.message})`;
  }
  if (cause && typeof cause === "object" && "code" in cause) {
    return `${err.name}: ${err.message} (${String((cause as { code?: unknown }).code)})`;
  }
  return `${err.name}: ${err.message}`;
}

export async function defaultPhotoFetcher(
  url: string,
  retryDelayMs = 250,
  options: { allowHttpLoopback?: boolean } = {},
): Promise<Buffer | null> {
  if (!isAllowedPhotoUrl(url, Boolean(options.allowHttpLoopback))) return null;
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0",
    Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    Referer: "https://www.avito.ru/",
  };
  let lastReason = "unknown";
  let attemptsUsed = 0;
  let usedProxy = false;

  for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt += 1) {
    attemptsUsed = attempt + 1;
    const proxyForAttempt = attempt > 0 ? nextPhotoProxy() : undefined;
    if (proxyForAttempt) {
      usedProxy = true;
    }
    const attemptTimeoutMs = proxyForAttempt
      ? PROXY_DOWNLOAD_TIMEOUT_MS
      : attempt > 0
        ? 8_500
        : DOWNLOAD_TIMEOUT_MS;
    try {
      const res = proxyForAttempt
        ? await proxiedFetch(
            url,
            { method: "GET", headers },
            proxyForAttempt,
            AbortSignal.timeout(attemptTimeoutMs),
            attemptTimeoutMs,
          )
        : await fetch(url, {
            method: "GET",
            signal: AbortSignal.timeout(attemptTimeoutMs),
            headers,
          });
      if (
        res.status === 408 ||
        res.status === 429 ||
        res.status >= 500 ||
        (res.status === 403 && attempt === 0 && configuredPhotoProxies.length > 0)
      ) {
        lastReason = `http_${res.status}`;
        if (attempt + 1 < DOWNLOAD_ATTEMPTS) {
          if (retryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          }
          continue;
        }
        break;
      }
      if (!res.ok) {
        lastReason = `http_${res.status}`;
        break;
      }
      const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType && !contentType.startsWith("image/")) {
        lastReason = `bad_content_type:${contentType}`;
        break;
      }
      const len = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(len) && len > MAX_DOWNLOAD_BYTES) {
        lastReason = `too_large:${len}`;
        break;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 0 && buf.length <= MAX_DOWNLOAD_BYTES) {
        return buf;
      }
      lastReason = buf.length === 0 ? "empty_body" : `too_large:${buf.length}`;
      if (buf.length > MAX_DOWNLOAD_BYTES) break;
    } catch (err) {
      lastReason = formatFetchError(err);
    }
    if (attempt + 1 < DOWNLOAD_ATTEMPTS && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  let host = "unknown";
  try {
    host = new URL(url).hostname;
  } catch {
    // Ignore parse error.
  }
  getPlatformLogger().warn("delivery", "photo.fetch_failed", {
    host,
    reason: lastReason,
    attempts: attemptsUsed,
    viaProxy: usedProxy,
  });
  return null;
}

async function normalizeSinglePhoto(source: Buffer, maxSide = 1600): Promise<Buffer | null> {
  try {
    const meta = await sharp(source).metadata();
    if (!meta.width || !meta.height || meta.width * meta.height > MAX_IMAGE_PIXELS) {
      return null;
    }
    const longest = Math.max(meta.width, meta.height);
    if (longest <= maxSide && longest >= 720 && meta.format === "jpeg") {
      return await sharp(source).rotate().jpeg({ quality: 95, mozjpeg: true }).toBuffer();
    }
    const targetSide = longest < 720 ? 720 : Math.min(maxSide, longest);
    return await sharp(source)
      .rotate()
      .resize(
        meta.width >= meta.height ? targetSide : undefined,
        meta.height > meta.width ? targetSide : undefined,
        { fit: "inside", kernel: sharp.kernel.lanczos3 },
      )
      .jpeg({ quality: 95, mozjpeg: true })
      .toBuffer();
  } catch {
    return null;
  }
}

async function normalizeTile(
  source: Buffer,
  width: number,
  height: number,
): Promise<Buffer | null> {
  try {
    const meta = await sharp(source).metadata();
    if (!meta.width || !meta.height || meta.width * meta.height > MAX_IMAGE_PIXELS) {
      return null;
    }
    return await sharp(source)
      .rotate()
      .resize(width, height, {
        fit: "contain",
        background: TILE_BG,
        kernel: sharp.kernel.lanczos3,
      })
      .jpeg({ quality: 95 })
      .toBuffer();
  } catch {
    return null;
  }
}

export async function downloadListingPhotos(
  photoUrls: readonly string[],
  maxPhotos = 4,
  fetcher: PhotoFetcher = defaultPhotoFetcher,
): Promise<Buffer[]> {
  const uniqueUrls = [...new Set(photoUrls.map((u) => u.trim()).filter(Boolean))].slice(0, 8);
  if (uniqueUrls.length === 0 || maxPhotos <= 0) return [];

  const initialCount = Math.min(maxPhotos, uniqueUrls.length);
  const downloaded = await Promise.all(uniqueUrls.slice(0, initialCount).map((url) => fetcher(url)));
  const buffers = downloaded.filter((buf): buf is Buffer => buf !== null);
  let offset = initialCount;
  while (buffers.length < maxPhotos && offset < uniqueUrls.length) {
    const needed = maxPhotos - buffers.length;
    const extra = await Promise.all(uniqueUrls.slice(offset, offset + needed).map((url) => fetcher(url)));
    for (const buf of extra) {
      if (buf) buffers.push(buf);
    }
    offset += needed;
  }
  return buffers;
}

/**
 * Builds crisp uncropped JPEGs (up to 4) for Telegram MediaGroup albums,
 * preserving full resolution (e.g. 1280x960) so FurMark/GPU-Z text stays readable.
 */
export async function buildAlbumPhotoBuffers(
  photoUrls: readonly string[],
  maxPhotos = 4,
  fetcher: PhotoFetcher = defaultPhotoFetcher,
): Promise<Buffer[]> {
  const rawBuffers = await downloadListingPhotos(photoUrls, maxPhotos, fetcher);
  const normalized = await Promise.all(rawBuffers.map((buf) => normalizeSinglePhoto(buf, 1600)));
  return normalized.filter((buf): buf is Buffer => buf !== null);
}

/**
 * Prepares Stage-2 replacement buffers fitted into an already-sent Telegram message/album:
 * - If `targetSlots <= 1`: returns 1 buffer (1280x1280 collage when >=2 HD photos exist)
 * - If `targetSlots >= 2`: keeps individual 1280px images in leading slots, and if more HD photos
 *   exist than `targetSlots`, merges remaining ones into a single uncropped collage in the last slot
 *   so zero benchmark photos are lost.
 */
export async function buildUpgradeAlbumBuffers(
  photoUrls: readonly string[],
  targetSlots: number,
  fetcher: PhotoFetcher = defaultPhotoFetcher,
): Promise<Buffer[]> {
  if (targetSlots <= 1) {
    const single = await buildListingPhotoBuffer(photoUrls, fetcher);
    return single.buffer ? [single.buffer] : [];
  }
  const fetchLimit = Math.min(8, targetSlots + 2);
  const rawBuffers = await downloadListingPhotos(photoUrls, fetchLimit, fetcher);
  if (rawBuffers.length === 0) return [];
  if (rawBuffers.length <= targetSlots) {
    const normalized = await Promise.all(rawBuffers.map((buf) => normalizeSinglePhoto(buf, 1600)));
    return normalized.filter((buf): buf is Buffer => buf !== null);
  }
  const headCount = targetSlots - 1;
  const headPromise = Promise.all(rawBuffers.slice(0, headCount).map((buf) => normalizeSinglePhoto(buf, 1600)));
  const tailPromise = composeCollageFromBuffers(rawBuffers.slice(headCount, headCount + 3));
  const [head, tail] = await Promise.all([headPromise, tailPromise]);
  const out = head.filter((buf): buf is Buffer => buf !== null);
  if (tail) out.push(tail);
  return out;
}

/**
 * Builds a 1280x1280 sharp JPEG collage using `fit: "contain"` so wide
 * benchmark screenshots never lose edges or numbers:
 * - 1 photo: up to 1280px inside
 * - 2 photos: 2 stacked full-width tiles
 * - 3+ photos: 1 wide hero photo on top + 2 tiles side-by-side below
 */
export async function composeCollageFromBuffers(buffers: readonly Buffer[]): Promise<Buffer | null> {
  const candidates = buffers.slice(0, 3);
  if (candidates.length === 0) return null;

  if (candidates.length === 1) {
    return await normalizeSinglePhoto(candidates[0]!, 1280);
  }

  const validTiles: Buffer[] = [];
  if (candidates.length === 2) {
    for (const buf of candidates) {
      const tile = await normalizeTile(buf, CANVAS_SIZE, TILE_SIZE);
      if (tile) validTiles.push(tile);
    }
  } else {
    const hero = await normalizeTile(candidates[0]!, CANVAS_SIZE, TILE_SIZE);
    if (hero) validTiles.push(hero);
    for (const buf of candidates.slice(1, 3)) {
      const tile = await normalizeTile(buf, TILE_SIZE, TILE_SIZE);
      if (tile) validTiles.push(tile);
    }
  }

  if (validTiles.length === 0) return null;
  if (validTiles.length === 1) {
    return validTiles[0]!;
  }

  const composites: OverlayOptions[] =
    validTiles.length === 2
      ? [
          { input: validTiles[0]!, left: 0, top: 0 },
          { input: validTiles[1]!, left: 0, top: TILE_SIZE + COLLAGE_GAP },
        ]
      : [
          { input: validTiles[0]!, left: 0, top: 0 },
          { input: validTiles[1]!, left: 0, top: TILE_SIZE + COLLAGE_GAP },
          { input: validTiles[2]!, left: TILE_SIZE + COLLAGE_GAP, top: TILE_SIZE + COLLAGE_GAP },
        ];

  return await sharp({
    create: {
      width: CANVAS_SIZE,
      height: CANVAS_SIZE,
      channels: 3,
      background: { r: TILE_BG.r, g: TILE_BG.g, b: TILE_BG.b },
    },
  })
    .composite(composites)
    .jpeg({ quality: 95, mozjpeg: true })
    .toBuffer();
}

export async function buildListingPhotoBuffer(
  photoUrls: readonly string[],
  fetcher: PhotoFetcher = defaultPhotoFetcher,
): Promise<{ buffer: Buffer | null; usedCount: number }> {
  const buffers = await downloadListingPhotos(photoUrls, 3, fetcher);
  const buffer = await composeCollageFromBuffers(buffers);
  return { buffer, usedCount: Math.min(3, buffers.length) };
}

export type PreparedListingMedia =
  | { mode: "album"; buffers: Buffer[] }
  | { mode: "collage"; buffer: Buffer | null; usedCount: number };

export async function prepareListingMedia(
  photoUrls: readonly string[],
  photoMode: PhotoMode,
  maxAlbumPhotos = 4,
  fetcher: PhotoFetcher = defaultPhotoFetcher,
): Promise<PreparedListingMedia> {
  if (photoMode === "album") {
    const buffers = await buildAlbumPhotoBuffers(photoUrls, maxAlbumPhotos, fetcher);
    return { mode: "album", buffers };
  }
  const collage = await buildListingPhotoBuffer(photoUrls, fetcher);
  return { mode: "collage", buffer: collage.buffer, usedCount: collage.usedCount };
}
