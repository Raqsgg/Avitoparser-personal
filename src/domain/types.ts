export interface AvitoListing {
  externalId: string;
  url: string;
  title: string;
  price: string;
  location: string;
  seller: string;
  sellerId?: string | undefined;
  rating: string;
  reviews: string;
  description: string;
  photoUrls: string[];
  condition?: string | undefined;
  completed?: string | undefined;
  structured?: boolean | undefined;
}

export interface BlockedSeller {
  id: number;
  sellerKey: string;
  sellerName: string;
  createdAt: number;
}

export interface WatchSearch {
  id: number;
  canonicalUrl: string;
  rawUrl: string;
  label: string;
  paused: boolean;
  intervalSec: number;
  nextRunAt: number;
  failures: number;
  initializedAt: number | null;
  lastCount: number | null;
  lastError: string | null;
}

export type DeliveryEventType = "new" | "price_drop";

export interface PriceDropMeta {
  previousPrice: string;
  previousPriceAmount: number;
  currentPriceAmount: number;
  dropAmount: number;
  dropPercent: number;
  dropCount: number;
}

export interface PendingNotification {
  deliveryId: number;
  searchId: number;
  searchLabel: string;
  listing: AvitoListing;
  eventType: DeliveryEventType;
  priceDrop?: PriceDropMeta | undefined;
  createdAtMs: number;
  stage1Pending?: boolean | undefined;
}

export interface AllowedUser {
  id: number;
  telegramId: number | null;
  chatId: number | null;
  username: string | null;
  displayName: string;
  notifyEnabled: boolean;
  isAdmin: boolean;
  createdAt: number;
}

export interface DeliveryChatReceipt {
  chatId: number;
  messageId: number;
  albumMessageIds: number[];
  hasPhoto: boolean;
}

export interface Stage2PendingUpgrade {
  notification: PendingNotification;
  messageId: number;
  albumMessageIds: number[];
  hasPhoto: boolean;
  upgradeAttempts: number;
  sentAtMs: number;
  receipts?: DeliveryChatReceipt[] | undefined;
}

export interface SearchMetadata {
  location?: string | undefined;
  categoryPath?: string | undefined;
  totalCount?: number | undefined;
  filtersSummary?: string | undefined;
  priceSummary?: string | undefined;
  isBroad?: boolean | undefined;
  suggestedLabel?: string | undefined;
}

export interface CheckExecutionReport {
  searchId: number;
  canonicalUrl: string;
  baseline: boolean;
  totalFound: number;
  newCount: number;
  priceDropCount: number;
  durationMs: number;
  error?: string | undefined;
  rateLimited?: boolean | undefined;
}

export class AdapterError extends Error {
  readonly retryAfterSec: number;

  constructor(message: string, retryAfterSec = 0) {
    super(message);
    this.name = "AdapterError";
    this.retryAfterSec = retryAfterSec;
  }
}

export class AdapterRateLimitError extends AdapterError {
  readonly statusCode: number;

  constructor(message: string, statusCode: number, retryAfterSec: number) {
    super(message, retryAfterSec);
    this.name = "AdapterRateLimitError";
    this.statusCode = statusCode;
  }
}

export class BrowserTransportError extends AdapterError {
  constructor(message: string) {
    super(message, 0);
    this.name = "BrowserTransportError";
  }
}
