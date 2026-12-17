const AVITO_HOSTS = new Set(["avito.ru", "www.avito.ru", "m.avito.ru"]);
const VOLATILE_PARAMS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid"]);

export function isAvitoSearchUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return AVITO_HOSTS.has(host) || host.endsWith(".avito.ru");
}

/**
 * Produces a deterministic canonical Avito search URL for deduplicating identical searches.
 */
export function canonicalizeAvitoUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (!isAvitoSearchUrl(parsed.href)) {
    throw new Error(`Unsupported or non-HTTPS Avito URL: ${rawUrl}`);
  }

  if (parsed.hostname === "m.avito.ru" || !parsed.hostname.startsWith("www.")) {
    parsed.hostname = "www.avito.ru";
  }

  parsed.hash = "";
  const sortedEntries = [...parsed.searchParams.entries()]
    .filter(([key]) => !VOLATILE_PARAMS.has(key.toLowerCase()))
    .sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));

  parsed.search = "";
  for (const [key, val] of sortedEntries) {
    parsed.searchParams.append(key, val);
  }
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.slice(0, -1);
  }
  return parsed.href;
}
