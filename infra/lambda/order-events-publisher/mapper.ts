import { normalizeCurrency, normalizePrice } from "../common/money";
import type { OrderRecord } from "../common/types";

export interface OrderCompletedDetail {
  eventVersion: string;
  orderId: string;
  offerId: string;
  offerTitle?: string;
  provider: string;
  amountValue: string;
  amountCurrency: string;
  completedAt: string;
  expiresAt?: string;
  stage: string;
  payerEmail?: string;
}

export interface OrderCompletedEventEntry {
  EventBusName: string;
  Source: string;
  DetailType: string;
  Time: Date;
  Detail: string;
}

export type OrderRecordInput = Partial<OrderRecord> | Record<string, unknown>;

export interface MapOrderEventOptions {
  eventBusName?: string;
  stage?: string;
  eventSource?: string;
  includePayerEmailInEvents?: boolean;
  nowFn?: () => number;
}

export type MapOrderEventErrorCode = "InvalidOrderRecord" | "DetailTooLarge";

export type MapOrderEventResult =
  | { ok: true; entry: OrderCompletedEventEntry }
  | { ok: false; errorCode: MapOrderEventErrorCode; errorMessage: string };

const DEFAULT_EVENT_SOURCE = "pay2get.orders";
const DEFAULT_STAGE = "dev";
const DETAIL_TYPE = "OrderCompleted";
const EVENT_VERSION = "1";
const PROVIDER = "paypal";
const MAX_OFFER_TITLE_CODE_POINTS = 200;
const MAX_DETAIL_BYTES = 65536;

/** Returns a non-empty trimmed string, or undefined when missing or blank. */
function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Truncates to at most maxCodePoints Unicode code points so UTF-16 surrogate pairs never split. */
function truncateCodePoints(value: string, maxCodePoints: number): string {
  return Array.from(value).slice(0, maxCodePoints).join("");
}

/** Parses completedAt when valid, falling back to nowFn() to avoid Invalid Date serialization. */
function resolveCompletedDate(rawCompletedAt: unknown, nowFn: () => number): Date {
  const completedText = readTrimmedString(rawCompletedAt);
  if (completedText !== undefined) {
    const parsed = new Date(completedText);
    if (Number.isFinite(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date(nowFn());
}

/** Converts finite epoch-second ttl values into ISO-8601 timestamps, omitting invalid or missing values. */
function resolveExpiresAt(rawTtl: unknown): string | undefined {
  if (typeof rawTtl !== "number" || !Number.isFinite(rawTtl)) {
    return undefined;
  }
  const expiresDate = new Date(rawTtl * 1000);
  return Number.isFinite(expiresDate.getTime()) ? expiresDate.toISOString() : undefined;
}

/** Builds a standardized InvalidOrderRecord failure result without echoing sensitive record fields. */
function invalidOrderRecord(errorMessage: string): MapOrderEventResult {
  return { ok: false, errorCode: "InvalidOrderRecord", errorMessage };
}

/**
 * Validates and maps a completed OrderRecord into a canonical OrderCompleted EventBridge entry.
 */
export function mapOrderRecordToEventEntry(
  record: OrderRecordInput,
  options: MapOrderEventOptions = {}
): MapOrderEventResult {
  const orderId = readTrimmedString(record.orderId);
  if (orderId === undefined) {
    return invalidOrderRecord("orderId must be a non-empty string");
  }

  const offerId = readTrimmedString(record.offerId);
  if (offerId === undefined) {
    return invalidOrderRecord("offerId must be a non-empty string");
  }

  const currencyResult = normalizeCurrency(record.amountCurrency);
  if (!currencyResult.ok) {
    return invalidOrderRecord(currencyResult.error);
  }

  const priceResult = normalizePrice(record.amountValue, currencyResult.value);
  if (!priceResult.ok) {
    return invalidOrderRecord(priceResult.error);
  }

  const rawTitle = readTrimmedString(record.offerTitle);
  const offerTitle =
    rawTitle !== undefined ? truncateCodePoints(rawTitle, MAX_OFFER_TITLE_CODE_POINTS) : undefined;
  const completedDate = resolveCompletedDate(record.completedAt, options.nowFn ?? Date.now);
  const expiresAt = resolveExpiresAt(record.ttl);
  const payerEmail = options.includePayerEmailInEvents
    ? readTrimmedString(record.payerEmail)
    : undefined;

  const detail: OrderCompletedDetail = {
    eventVersion: EVENT_VERSION,
    orderId,
    offerId,
    ...(offerTitle !== undefined ? { offerTitle } : {}),
    provider: PROVIDER,
    amountValue: priceResult.value,
    amountCurrency: currencyResult.value,
    completedAt: completedDate.toISOString(),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    stage: readTrimmedString(options.stage) ?? DEFAULT_STAGE,
    ...(payerEmail !== undefined ? { payerEmail } : {}),
  };

  const detailJson = JSON.stringify(detail);
  if (Buffer.byteLength(detailJson, "utf8") >= MAX_DETAIL_BYTES) {
    return {
      ok: false,
      errorCode: "DetailTooLarge",
      errorMessage: "Serialized OrderCompleted Detail exceeds 65535 UTF-8 bytes",
    };
  }

  return {
    ok: true,
    entry: {
      EventBusName: readTrimmedString(options.eventBusName) ?? "",
      Source: readTrimmedString(options.eventSource) ?? DEFAULT_EVENT_SOURCE,
      DetailType: DETAIL_TYPE,
      Time: completedDate,
      Detail: detailJson,
    },
  };
}
