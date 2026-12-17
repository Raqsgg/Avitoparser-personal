const WHITESPACE_RE = /[\u00a0\u202f\s]+/gu;
const GENERIC_SELLER_RE = /^(?:пользователь|продавец|частное\s+лицо)$/iu;
const CANONICAL_SELLER_ID_RE = /^(brand|user):([a-z0-9_-]+)$/iu;
const BRAND_PATH_RE = /^\/brands\/([a-z0-9_-]+)/iu;
const USER_PATH_RE = /^\/user\/([a-z0-9_-]+)/iu;

/**
 * Extracts a canonical Avito account identifier (`brand:<slug>` or `user:<hash>`)
 * from either an existing canonical key or an Avito profile URL/path.
 */
export function extractAvitoSellerId(rawUrlOrId?: string | null): string {
  const raw = rawUrlOrId?.trim() ?? "";
  if (!raw) return "";

  const directMatch = CANONICAL_SELLER_ID_RE.exec(raw);
  if (directMatch) {
    return `${directMatch[1]!.toLowerCase()}:${directMatch[2]!.toLowerCase()}`;
  }

  let pathname = "";
  try {
    const parsed = new URL(raw, "https://www.avito.ru");
    pathname = parsed.pathname;
  } catch {
    pathname = raw.split(/[?#]/, 1)[0] ?? "";
  }

  const brandMatch = BRAND_PATH_RE.exec(pathname);
  if (brandMatch) {
    return `brand:${brandMatch[1]!.toLowerCase()}`;
  }
  const userMatch = USER_PATH_RE.exec(pathname);
  if (userMatch) {
    return `user:${userMatch[1]!.toLowerCase()}`;
  }
  return "";
}

/** Normalizes a seller display name for fallback matching, ignoring generic Avito placeholders. */
export function normalizeSellerNameKey(sellerName: string): string {
  const cleaned = sellerName.replace(WHITESPACE_RE, " ").trim();
  if (!cleaned || GENERIC_SELLER_RE.test(cleaned)) {
    return "";
  }
  return cleaned.toLowerCase().replace(/ё/gu, "е");
}

export interface SellerBlockIdentity {
  key: string;
  displayName: string;
  exact: boolean;
}

/**
 * Resolves the blacklist key and display name for a listing.
 * Prefers exact profile account IDs (`brand:` / `user:`) so namesake accounts never collide.
 */
export function resolveSellerBlockIdentity(listing: {
  seller?: string | undefined;
  sellerId?: string | undefined;
}): SellerBlockIdentity | null {
  const rawName = listing.seller?.replace(WHITESPACE_RE, " ").trim() ?? "";
  const cleanName = GENERIC_SELLER_RE.test(rawName) ? "" : rawName;
  const idKey = extractAvitoSellerId(listing.sellerId);
  if (idKey) {
    return {
      key: idKey,
      displayName: cleanName || idKey.replace(/^(?:brand|user):/i, ""),
      exact: true,
    };
  }
  const nameKey = normalizeSellerNameKey(cleanName);
  if (nameKey) {
    return {
      key: `name:${nameKey}`,
      displayName: cleanName,
      exact: false,
    };
  }
  return null;
}

/**
 * Checks whether a listing belongs to any blacklisted seller key.
 * Exact account keys only match the exact `sellerId` (never by display name alone).
 */
export function isListingFromBlockedSeller(
  listing: { seller?: string | undefined; sellerId?: string | undefined },
  blockedKeys: ReadonlySet<string>,
): { blocked: boolean; matchedKey?: string } {
  if (blockedKeys.size === 0) {
    return { blocked: false };
  }
  const idKey = extractAvitoSellerId(listing.sellerId);
  if (idKey && blockedKeys.has(idKey)) {
    return { blocked: true, matchedKey: idKey };
  }
  const nameKey = normalizeSellerNameKey(listing.seller ?? "");
  if (nameKey && blockedKeys.has(`name:${nameKey}`)) {
    return { blocked: true, matchedKey: `name:${nameKey}` };
  }
  return { blocked: false };
}
