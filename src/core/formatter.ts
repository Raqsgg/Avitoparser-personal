import { formatDropCountLabel, formatPriceRub } from "../domain/price.js";
import { resolveSellerBlockIdentity } from "../domain/seller.js";
import type { PendingNotification } from "../domain/types.js";

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&laquo;/gi, "«")
    .replace(/&raquo;/gi, "»");
}

const KNOWN_AVITO_HTML_RE =
  /<\/?(?:p|div|br|span|ul|ol|li|blockquote|h[1-6]|[biu]|strong|em)(?:\s[^>]*)?\/?>/i;
const KNOWN_AVITO_HTML_GLOBAL_RE =
  /<\/?(?:p|div|br|span|ul|ol|li|blockquote|h[1-6]|[biu]|strong|em)(?:\s[^>]*)?\/?>/gi;

export function plainListingDescription(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  if (
    !KNOWN_AVITO_HTML_RE.test(normalized) &&
    !/&(?:nbsp|amp|lt|gt|quot|mdash|ndash|laquo|raquo);/i.test(normalized)
  ) {
    return normalized.replace(/\n{3,}/g, "\n\n");
  }

  const withLineBreaks = normalized
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<\/?(?:p|div|ul|ol|blockquote|h[1-6])\b[^>]*>/gi, "\n")
    .replace(KNOWN_AVITO_HTML_GLOBAL_RE, "");

  const decoded = decodeHtmlEntities(withLineBreaks);
  return decoded
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const ADMIN_REGION_RE =
  /республик|област[ьи]|обл\.|автономн|край$|(?:^|\s)р-н(?:\s|$)|район|муниципальн|городской округ|(?:^|\s)г\.о\.|городское?\s+поселение/i;

export function compactLocation(value: string): string {
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length <= 1) {
    return parts[0] ?? "";
  }
  return parts.find((part) => !ADMIN_REGION_RE.test(part)) ?? parts[0]!;
}

export function formatTelegramNotice(
  payload: Pick<PendingNotification, "listing" | "searchLabel" | "eventType" | "priceDrop" | "stage1Pending"> & {
    deliveryId?: number | undefined;
  },
  options: {
    maxLength?: number;
    includeLink?: boolean;
    includeBlockCmd?: boolean;
    stagePending?: boolean | undefined;
  } = {},
): string {
  const maxLength = options.maxLength ?? 1024;
  const isStagePending = options.stagePending ?? Boolean(payload.stage1Pending);
  const stageNotice = isStagePending ? "\n\n⏳ <i>Догружаю описание и HD-фото…</i>" : "";
  const blockIdentity =
    options.includeBlockCmd && payload.deliveryId ? resolveSellerBlockIdentity(payload.listing) : null;
  const blockCmdPart = blockIdentity ? `🚫 В ЧС: /blk_${payload.deliveryId}` : "";
  const linkPart = options.includeLink
    ? `<a href="${escapeHtml(payload.listing.url)}">🔗 Открыть объявление</a>`
    : "";
  const linkFooter =
    linkPart && blockCmdPart
      ? `\n\n${linkPart} · ${blockCmdPart}`
      : linkPart
        ? `\n\n${linkPart}`
        : blockCmdPart
          ? `\n\n${blockCmdPart}`
          : "";
  const fullFooter = `${stageNotice}${linkFooter}`;
  const effectiveMaxLength = Math.max(120, maxLength - fullFooter.length);
  const { listing, searchLabel } = payload;
  const isPriceDrop = payload.eventType === "price_drop" && Boolean(payload.priceDrop);

  const lines: string[] = [
    `${isPriceDrop ? "🔥" : "🆕"} <b>${escapeHtml(listing.title.trim())}</b>`,
  ];
  if (isPriceDrop && payload.priceDrop) {
    const drop = payload.priceDrop;
    const diffText =
      drop.dropPercent >= 1 ? `(-${drop.dropPercent}%)` : `(-${formatPriceRub(drop.dropAmount)})`;
    lines.push(
      `📉 <b>${escapeHtml(listing.price.trim())}</b> было <s>${escapeHtml(drop.previousPrice)}</s> ${escapeHtml(diffText)} · ⏳ ${escapeHtml(formatDropCountLabel(drop.dropCount))}`,
    );
  } else {
    lines.push(`💰 <b>${escapeHtml(listing.price.trim())}</b>`);
  }
  if (searchLabel.trim()) {
    lines.push(`🔎 ${escapeHtml(searchLabel.trim())}`);
  }
  const locationText = compactLocation(listing.location.trim());
  if (locationText) {
    lines.push(`📍 ${escapeHtml(locationText)}`);
  }
  if (listing.condition?.trim()) {
    lines.push(`📋 Состояние: ${escapeHtml(listing.condition.trim())}`);
  }
  const sellerName = listing.seller.trim();
  const rating = listing.rating.trim();
  const reviews = listing.reviews.trim();
  if (sellerName || rating || reviews) {
    const displaySeller = sellerName || "Продавец";
    const ratingSuffix = rating
      ? ` · ⭐️ ${escapeHtml(rating)}${reviews ? ` (${escapeHtml(reviews)})` : ""}`
      : reviews
        ? ` (${escapeHtml(reviews)})`
        : "";
    lines.push(`👤 ${escapeHtml(displaySeller)}${ratingSuffix}`);
  }
  if (listing.completed?.trim()) {
    lines.push(`🤝 ${escapeHtml(listing.completed.trim())}`);
  }

  const header = lines.join("\n");
  const rawDescription = plainListingDescription(listing.description);
  if (!rawDescription) {
    const base = header.length <= effectiveMaxLength ? header : header.slice(0, effectiveMaxLength);
    return `${base}${fullFooter}`;
  }

  const prefix = "\n\n📝 ";
  const available = effectiveMaxLength - header.length - prefix.length;
  if (available <= 24) {
    const base = header.length <= effectiveMaxLength ? header : header.slice(0, effectiveMaxLength);
    return `${base}${fullFooter}`;
  }

  let sliceLen = Math.min(rawDescription.length, available);
  while (sliceLen > 0) {
    const needsEllipsis = sliceLen < rawDescription.length;
    const candidateRaw = needsEllipsis
      ? `${rawDescription.slice(0, Math.max(0, sliceLen - 3)).trimEnd()}...`
      : rawDescription;
    const full = `${header}${prefix}${escapeHtml(candidateRaw)}`;
    if (full.length <= effectiveMaxLength) {
      return `${full}${fullFooter}`;
    }
    sliceLen -= Math.max(4, Math.ceil((full.length - effectiveMaxLength) / 2));
  }

  return `${header}${fullFooter}`;
}

export function buildListingMarkup(
  url: string,
  blockAction?: { deliveryId: number; sellerLabel: string } | undefined,
) {
  const rows: Array<Array<{ text: string; url?: string; callback_data?: string }>> = [
    [{ text: "🔗 Открыть объявление", url }],
  ];
  if (blockAction) {
    const clean = blockAction.sellerLabel.trim();
    const shortSeller = clean.length > 20 ? `${clean.slice(0, 19)}…` : clean;
    rows.push([{ text: `🚫 В ЧС: «${shortSeller}»`, callback_data: `blk:${blockAction.deliveryId}` }]);
  }
  return { inline_keyboard: rows };
}
