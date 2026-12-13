import { describe, test } from "node:test";
import assert from "node:assert";
import {
  amountsMatch,
  buildDownloadFilename,
  isValidOrderId,
  normalizeCurrency,
  normalizePrice,
  toMinorUnits,
  validateS3Key,
} from "../lambda/common/money";

describe("Money, Validation, and Filename Utilities", () => {
  test("normalizeCurrency uppercases valid ISO codes and rejects invalid inputs", () => {
    assert.deepStrictEqual(normalizeCurrency(" usd "), { ok: true, value: "USD" });
    assert.deepStrictEqual(normalizeCurrency("eur"), { ok: true, value: "EUR" });

    assert.strictEqual(normalizeCurrency("US").ok, false);
    assert.strictEqual(normalizeCurrency("USDD").ok, false);
    assert.strictEqual(normalizeCurrency(123).ok, false);
    assert.strictEqual(normalizeCurrency("").ok, false);
  });

  test("normalizePrice normalizes decimal places and handles zero-decimal currencies", () => {
    assert.deepStrictEqual(normalizePrice("10", "USD"), { ok: true, value: "10.00" });
    assert.deepStrictEqual(normalizePrice("9.5", "USD"), { ok: true, value: "9.50" });
    assert.deepStrictEqual(normalizePrice("0.50", "EUR"), { ok: true, value: "0.50" });
    assert.deepStrictEqual(normalizePrice("0012.3", "USD"), { ok: true, value: "12.30" });

    assert.deepStrictEqual(normalizePrice("1000", "JPY"), { ok: true, value: "1000" });
    assert.strictEqual(normalizePrice("1000.50", "JPY").ok, false);

    assert.strictEqual(normalizePrice("0", "USD").ok, false);
    assert.strictEqual(normalizePrice("-5", "USD").ok, false);
    assert.strictEqual(normalizePrice("9.999", "USD").ok, false);
    assert.strictEqual(normalizePrice("abc", "USD").ok, false);
    assert.strictEqual(normalizePrice(null, "USD").ok, false);
  });

  test("toMinorUnits and amountsMatch compare amounts safely across decimal formatting", () => {
    assert.strictEqual(toMinorUnits("9.99"), 999);
    assert.strictEqual(toMinorUnits("10"), 1000);
    assert.strictEqual(toMinorUnits("9.5"), 950);

    assert.strictEqual(amountsMatch("10", "USD", "10.00", "usd"), true);
    assert.strictEqual(amountsMatch("9.5", "EUR", "9.50", "EUR"), true);
    assert.strictEqual(amountsMatch("9.99", "USD", "10.00", "USD"), false);
    assert.strictEqual(amountsMatch("10.00", "USD", "10.00", "EUR"), false);
    assert.strictEqual(amountsMatch("invalid", "USD", "10.00", "USD"), false);
  });

  test("isValidOrderId rejects path traversal, slashes, query strings, and malformed ids", () => {
    assert.strictEqual(isValidOrderId("5O190127TN364715T"), true);
    assert.strictEqual(isValidOrderId("order_1234-ABCD"), true);

    assert.strictEqual(isValidOrderId("../admin"), false);
    assert.strictEqual(isValidOrderId("order/123456"), false);
    assert.strictEqual(isValidOrderId("order?foo=bar"), false);
    assert.strictEqual(isValidOrderId("short"), false);
    assert.strictEqual(isValidOrderId(""), false);
    assert.strictEqual(isValidOrderId(undefined), false);
    assert.strictEqual(isValidOrderId(12345678), false);
  });

  test("validateS3Key requires content/ prefix and rejects traversal or control chars", () => {
    assert.deepStrictEqual(validateS3Key("content/uuid-guide.pdf"), {
      ok: true,
      value: "content/uuid-guide.pdf",
    });

    assert.strictEqual(validateS3Key("content/").ok, false);
    assert.strictEqual(validateS3Key("content/../secret.pdf").ok, false);
    assert.strictEqual(validateS3Key("content\\evil.pdf").ok, false);
    assert.strictEqual(validateS3Key("other/file.pdf").ok, false);
    assert.strictEqual(validateS3Key("content/bad\nkey.pdf").ok, false);
    assert.strictEqual(validateS3Key(null).ok, false);
  });

  test("buildDownloadFilename preserves actual extension and sanitizes special chars", () => {
    assert.strictEqual(
      buildDownloadFilename("My Guide: Part 1!", "content/uuid-guide.zip"),
      "My_Guide__Part_1_.zip"
    );
    assert.strictEqual(
      buildDownloadFilename("Book", "content/uuid-book.epub"),
      "Book.epub"
    );
    assert.strictEqual(
      buildDownloadFilename("Already.pdf", "content/uuid-doc.pdf"),
      "Already.pdf"
    );
    assert.strictEqual(
      buildDownloadFilename("...", "content/uuid-noext"),
      "download.pdf"
    );
  });
});
