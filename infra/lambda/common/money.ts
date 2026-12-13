import * as path from "node:path";

export const PRICE_REGEX = /^\d+(\.\d{1,2})?$/;
export const CURRENCY_REGEX = /^[A-Z]{3}$/;
export const ZERO_DECIMAL_CURRENCIES = new Set(["HUF", "JPY", "TWD"]);
export const ORDER_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function normalizeCurrency(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: "priceCurrency must be a 3-letter uppercase ISO currency code (e.g. 'USD')",
    };
  }
  const cur = raw.trim().toUpperCase();
  if (!CURRENCY_REGEX.test(cur)) {
    return {
      ok: false,
      error: "priceCurrency must be a 3-letter uppercase ISO currency code (e.g. 'USD')",
    };
  }
  return { ok: true, value: cur };
}

export function normalizePrice(raw: unknown, currency: string): ValidationResult<string> {
  if (typeof raw !== "string" && typeof raw !== "number") {
    return {
      ok: false,
      error: "priceValue must be a positive number with at most 2 decimal places (e.g. '9.99')",
    };
  }
  const str = String(raw).trim();
  if (!PRICE_REGEX.test(str) || Number(str) <= 0) {
    return {
      ok: false,
      error: "priceValue must be a positive number with at most 2 decimal places (e.g. '9.99')",
    };
  }

  const upperCurrency = currency.trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(upperCurrency)) {
    if (str.includes(".")) {
      return {
        ok: false,
        error: `${upperCurrency} does not support fractional decimal places`,
      };
    }
    const whole = str.replace(/^0+(?=\d)/, "");
    return { ok: true, value: whole };
  }

  const [wholeRaw, fracRaw = ""] = str.split(".");
  const whole = wholeRaw.replace(/^0+(?=\d)/, "");
  const frac = fracRaw.padEnd(2, "0");
  return { ok: true, value: `${whole}.${frac}` };
}

export function toMinorUnits(value: string): number {
  const str = value.trim();
  if (!PRICE_REGEX.test(str)) {
    throw new Error(`Invalid price format: ${value}`);
  }
  const [wholeStr, fracStr = ""] = str.split(".");
  return Number(wholeStr) * 100 + Number(fracStr.padEnd(2, "0"));
}

export function amountsMatch(
  aValue: string,
  aCurrency: string,
  bValue: string,
  bCurrency: string
): boolean {
  if (aCurrency.trim().toUpperCase() !== bCurrency.trim().toUpperCase()) {
    return false;
  }
  if (!PRICE_REGEX.test(aValue.trim()) || !PRICE_REGEX.test(bValue.trim())) {
    return false;
  }
  return toMinorUnits(aValue) === toMinorUnits(bValue);
}

export function isValidOrderId(raw: unknown): raw is string {
  return typeof raw === "string" && ORDER_ID_REGEX.test(raw);
}

export function validateS3Key(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, error: "s3Key must be a valid path starting with 'content/'" };
  }
  const key = raw.trim();
  if (
    !key.startsWith("content/") ||
    key.length <= "content/".length ||
    key.includes("..") ||
    key.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(key)
  ) {
    return { ok: false, error: "s3Key must be a valid path starting with 'content/'" };
  }
  return { ok: true, value: key };
}

export function buildDownloadFilename(title: string | undefined, s3Key: string): string {
  const rawExt = path.posix.extname(s3Key);
  const ext = /^\.[a-zA-Z0-9]{1,10}$/.test(rawExt) ? rawExt : ".pdf";

  const sanitized = (title ?? "download")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 60);

  const safeTitle = sanitized || "download";
  return safeTitle.toLowerCase().endsWith(ext.toLowerCase()) ? safeTitle : `${safeTitle}${ext}`;
}
