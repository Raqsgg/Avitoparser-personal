import type { AvitoListing } from "./types.js";

const WHITESPACE_RE = /[\u00a0\u202f\s]+/gu;
const HTML_BREAK_RE = /<(?:br\s*\/?|\/p|\/div|\/li)>/gi;
const HTML_TAG_RE = /<[^>]+>/g;

export type ComparableListingFields = Pick<AvitoListing, "title" | "price" | "seller" | "description"> &
  Partial<Pick<AvitoListing, "rating" | "reviews">>;

function normalizeCloneText(raw: string): string {
  return raw
    .replace(HTML_BREAK_RE, " ")
    .replace(HTML_TAG_RE, " ")
    .replace(WHITESPACE_RE, " ")
    .trim()
    .toLowerCase();
}

function normalizeClonePrice(raw: string): string {
  const digits = raw.replace(/[^\d]/g, "");
  return digits.length > 0 ? digits : normalizeCloneText(raw);
}

function normalizeCloneRating(raw?: string): string {
  if (!raw) return "";
  const parsed = Number(raw.replace(",", ".").trim());
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 5) return "";
  return parsed.toFixed(1);
}

function extractReviewCount(raw?: string): number {
  if (!raw) return 0;
  const compact = raw.replace(/(\d)[\u00a0\u202f\s]+(?=\d)/gu, "$1");
  const match = compact.match(/\d+/);
  if (!match) return 0;
  const count = Number(match[0]);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

export function buildCloneGroupKey(listing: Pick<AvitoListing, "title" | "price">): string | null {
  const title = normalizeCloneText(listing.title);
  const price = normalizeClonePrice(listing.price);
  if (!title || !price) return null;
  return `${title}::${price}`;
}

export function buildPreEnrichCloneKey(
  listing: Pick<AvitoListing, "title" | "price" | "seller" | "rating" | "reviews">,
): string | null {
  const groupKey = buildCloneGroupKey(listing);
  if (!groupKey) return null;
  const normSeller = normalizeCloneText(listing.seller);
  if (normSeller) {
    return `${groupKey}::seller:${normSeller}`;
  }
  const normRating = normalizeCloneRating(listing.rating);
  const reviewCount = extractReviewCount(listing.reviews);
  if (normRating && reviewCount >= 3) {
    return `${groupKey}::rr:${normRating}:${reviewCount}`;
  }
  return null;
}

export function buildShopSignatureKey(
  listing: Pick<AvitoListing, "seller" | "rating" | "reviews">,
): string | null {
  const normSeller = normalizeCloneText(listing.seller);
  if (normSeller) {
    return `seller:${normSeller}`;
  }
  const normRating = normalizeCloneRating(listing.rating);
  const reviewCount = extractReviewCount(listing.reviews);
  if (normRating && reviewCount >= 15) {
    return `rr:${normRating}:${reviewCount}`;
  }
  return null;
}

export function isDuplicateCloneListing(existing: ComparableListingFields, candidate: ComparableListingFields): boolean {
  const existingTitle = normalizeCloneText(existing.title);
  const candidateTitle = normalizeCloneText(candidate.title);
  if (!existingTitle || existingTitle !== candidateTitle) {
    return false;
  }

  const existingPrice = normalizeClonePrice(existing.price);
  const candidatePrice = normalizeClonePrice(candidate.price);
  if (!existingPrice || existingPrice !== candidatePrice) {
    return false;
  }

  const existingSeller = normalizeCloneText(existing.seller);
  const candidateSeller = normalizeCloneText(candidate.seller);
  if (existingSeller && candidateSeller) {
    return existingSeller === candidateSeller;
  }

  const existingDesc = normalizeCloneText(existing.description);
  const candidateDesc = normalizeCloneText(candidate.description);
  if (existingDesc.length >= 80 && existingDesc === candidateDesc) {
    return true;
  }

  const existingRating = normalizeCloneRating(existing.rating);
  const candidateRating = normalizeCloneRating(candidate.rating);
  const existingReviews = extractReviewCount(existing.reviews);
  const candidateReviews = extractReviewCount(candidate.reviews);
  return Boolean(
    existingRating &&
      existingRating === candidateRating &&
      existingReviews >= 3 &&
      existingReviews === candidateReviews,
  );
}
