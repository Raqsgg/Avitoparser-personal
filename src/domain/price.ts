import type { PriceDropMeta } from "./types.js";

const NON_PRICE_RE = /бесплатно|не\s*указана|договорн/i;

export function parsePriceAmount(priceText: string): number | null {
  const trimmed = priceText.trim();
  if (!trimmed || NON_PRICE_RE.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/[\u00a0\u202f]/g, " ");
  const match = normalized.match(/\d+(?:\s+\d{3})*/);
  if (!match) {
    return null;
  }
  const digits = match[0].replace(/\s+/g, "");
  const amount = Number(digits);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 1_000_000_000_000) {
    return null;
  }
  return amount;
}

export function formatPriceRub(amount: number): string {
  return `${Math.round(amount)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, " ")} ₽`;
}

export function computePriceDrop(
  previousPriceText: string,
  previousAmount: number,
  currentAmount: number,
  dropCount: number,
): PriceDropMeta | null {
  if (previousAmount <= 0 || currentAmount <= 0 || currentAmount >= previousAmount) {
    return null;
  }
  const dropAmount = previousAmount - currentAmount;
  const dropPercent = Math.round((dropAmount / previousAmount) * 100);
  return {
    previousPrice: previousPriceText.trim() || formatPriceRub(previousAmount),
    previousPriceAmount: previousAmount,
    currentPriceAmount: currentAmount,
    dropAmount,
    dropPercent,
    dropCount: Math.max(1, dropCount),
  };
}

export function formatDropCountLabel(dropCount: number): string {
  return dropCount <= 1 ? "Первое снижение" : `${dropCount}-е снижение`;
}
