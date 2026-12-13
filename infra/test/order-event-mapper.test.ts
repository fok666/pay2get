import { describe, test } from "node:test";
import assert from "node:assert";
import type { OrderRecord } from "../lambda/common/types";
import {
  mapOrderRecordToEventEntry,
  type OrderRecordInput,
} from "../lambda/order-events-publisher/mapper";

function makeCompletedOrder(overrides: Record<string, unknown> = {}): OrderRecordInput {
  const base: OrderRecord = {
    orderId: "PP_ORDER_12345",
    offerId: "off-10",
    offerTitle: "Architecture Pack",
    amountValue: "10",
    amountCurrency: "USD",
    s3Key: "content/uuid-pack.zip",
    payerEmail: "buyer@example.com",
    status: "COMPLETED",
    completedAt: "2026-12-13T10:00:00.000Z",
    ttl: 1799748000,
    downloadCount: 0,
    createdAt: "2026-12-13T09:00:00.000Z",
  };
  return { ...base, ...overrides };
}

describe("order-event-mapper", () => {
  test("maps completed OrderRecord to canonical OrderCompleted entry with allowlisted Detail fields", () => {
    // GIVEN
    const record: OrderRecord = {
      orderId: "PP_ORDER_12345",
      offerId: "off-10",
      offerTitle: "Architecture Pack",
      amountValue: "10",
      amountCurrency: "USD",
      s3Key: "content/uuid-pack.zip",
      payerEmail: "buyer@example.com",
      status: "COMPLETED",
      completedAt: "2026-12-13T10:00:00.000Z",
      ttl: 1799748000,
      downloadCount: 0,
      createdAt: "2026-12-13T09:00:00.000Z",
    };

    // WHEN
    const result = mapOrderRecordToEventEntry(record, {
      stage: "dev",
      eventBusName: "orders-bus",
      includePayerEmailInEvents: false,
    });

    // THEN
    assert.strictEqual(result.ok, true);
    if (!result.ok) return;

    assert.strictEqual(result.entry.EventBusName, "orders-bus");
    assert.strictEqual(result.entry.Source, "pay2get.orders");
    assert.strictEqual(result.entry.DetailType, "OrderCompleted");
    assert.ok(result.entry.Time instanceof Date);
    assert.strictEqual(result.entry.Time.toISOString(), "2026-12-13T10:00:00.000Z");

    const detail = JSON.parse(result.entry.Detail) as Record<string, unknown>;
    assert.deepStrictEqual(detail, {
      eventVersion: "1",
      orderId: "PP_ORDER_12345",
      offerId: "off-10",
      offerTitle: "Architecture Pack",
      provider: "paypal",
      amountValue: "10.00",
      amountCurrency: "USD",
      completedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: "2027-01-12T10:00:00.000Z",
      stage: "dev",
    });

    for (const excludedKey of [
      "payerEmail",
      "ttl",
      "s3Key",
      "downloadUrl",
      "downloadCount",
      "createdAt",
    ]) {
      assert.strictEqual(excludedKey in detail, false);
    }
  });

  test("includes trimmed payerEmail when opted in, normalizes JPY, and excludes credentials and unallowlisted fields", () => {
    // GIVEN
    const options = {
      eventBusName: "orders-bus",
      stage: "prod",
      includePayerEmailInEvents: true,
    };
    const recordWithSecrets = makeCompletedOrder({
      payerEmail: " buyer@example.com ",
      s3Key: "content/secret.pdf",
      downloadUrl: "https://dl.example/1",
      credentials: { clientId: "cid-secret", clientSecret: "paypal-secret-123" },
      internalNote: "secret",
    });
    const jpyBlankEmailRecord = makeCompletedOrder({
      payerEmail: "   ",
      amountValue: "01500",
      amountCurrency: "jpy",
    });

    // WHEN
    const res1 = mapOrderRecordToEventEntry(recordWithSecrets, options);
    const res2 = mapOrderRecordToEventEntry(jpyBlankEmailRecord, options);

    // THEN
    assert.strictEqual(res1.ok, true);
    if (res1.ok) {
      const detail1 = JSON.parse(res1.entry.Detail) as Record<string, unknown>;
      assert.strictEqual(detail1.stage, "prod");
      assert.strictEqual(detail1.payerEmail, "buyer@example.com");
      assert.strictEqual("internalNote" in detail1, false);
      assert.strictEqual("s3Key" in detail1, false);
      assert.strictEqual("downloadUrl" in detail1, false);
      assert.strictEqual("credentials" in detail1, false);
      assert.strictEqual(res1.entry.Detail.includes("paypal-secret-123"), false);
      assert.strictEqual(res1.entry.Detail.includes("cid-secret"), false);
    }

    assert.strictEqual(res2.ok, true);
    if (res2.ok) {
      const detail2 = JSON.parse(res2.entry.Detail) as Record<string, unknown>;
      assert.strictEqual(detail2.stage, "prod");
      assert.strictEqual(detail2.amountValue, "1500");
      assert.strictEqual(detail2.amountCurrency, "JPY");
      assert.strictEqual("payerEmail" in detail2, false);
    }
  });

  test("trims offerTitle and truncates to 200 Unicode code points without splitting surrogate pairs", () => {
    // GIVEN
    const paddedTitleRecord = makeCompletedOrder({
      offerTitle: "  Architecture Pack  ",
    });
    const longEmojiTitleRecord = makeCompletedOrder({
      offerTitle: "  " + "a".repeat(199) + "🚀" + "b".repeat(300),
    });

    // WHEN
    const res1 = mapOrderRecordToEventEntry(paddedTitleRecord, {
      eventBusName: "orders-bus",
      stage: "dev",
    });
    const res2 = mapOrderRecordToEventEntry(longEmojiTitleRecord, {
      eventBusName: "orders-bus",
      stage: "dev",
    });

    // THEN
    assert.strictEqual(res1.ok, true);
    if (res1.ok) {
      const detail1 = JSON.parse(res1.entry.Detail) as Record<string, unknown>;
      assert.strictEqual(detail1.offerTitle, "Architecture Pack");
    }

    assert.strictEqual(res2.ok, true);
    if (res2.ok) {
      const detail2 = JSON.parse(res2.entry.Detail) as Record<string, unknown>;
      assert.strictEqual(typeof detail2.offerTitle, "string");
      if (typeof detail2.offerTitle === "string") {
        assert.strictEqual(Array.from(detail2.offerTitle).length, 200);
        assert.strictEqual(detail2.offerTitle.endsWith("🚀"), true);
        assert.strictEqual(detail2.offerTitle, "a".repeat(199) + "🚀");
        assert.strictEqual(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
            detail2.offerTitle
          ),
          false
        );
      }
      assert.ok(Buffer.byteLength(res2.entry.Detail, "utf8") < 65536);
    }
  });

  test("falls back to nowFn for invalid completedAt and omits missing or whitespace-only offerTitle and missing ttl", () => {
    // GIVEN
    const legacyRecord: OrderRecordInput = {
      orderId: "PP_ORDER_12345",
      offerId: "off-10",
      amountValue: "10",
      amountCurrency: "USD",
      status: "COMPLETED",
      completedAt: "not-a-date",
      downloadCount: 0,
      createdAt: "2026-12-13T09:00:00.000Z",
    };
    const blankTitleRecord = makeCompletedOrder({
      offerTitle: "   ",
      ttl: 1799748000,
    });
    const fixedNowMs = 1797156000000;

    // WHEN
    const res1 = mapOrderRecordToEventEntry(legacyRecord, {
      eventBusName: "orders-bus",
      stage: "dev",
      nowFn: () => fixedNowMs,
    });
    const res2 = mapOrderRecordToEventEntry(blankTitleRecord, {
      eventBusName: "orders-bus",
      stage: "dev",
      nowFn: () => fixedNowMs,
    });

    // THEN
    assert.strictEqual(res1.ok, true);
    if (res1.ok) {
      assert.ok(res1.entry.Time instanceof Date);
      assert.strictEqual(Number.isFinite(res1.entry.Time.getTime()), true);
      assert.strictEqual(res1.entry.Time.getTime(), fixedNowMs);

      const detail1 = JSON.parse(res1.entry.Detail) as Record<string, unknown>;
      assert.strictEqual("offerTitle" in detail1, false);
      assert.strictEqual("expiresAt" in detail1, false);
      assert.strictEqual(detail1.completedAt, "2026-12-13T10:00:00.000Z");
    }

    assert.strictEqual(res2.ok, true);
    if (res2.ok) {
      const detail2 = JSON.parse(res2.entry.Detail) as Record<string, unknown>;
      assert.strictEqual("offerTitle" in detail2, false);
      assert.strictEqual(detail2.expiresAt, "2027-01-12T10:00:00.000Z");
    }
  });

  test("trims custom eventSource override and falls back to pay2get.orders when whitespace-only", () => {
    // GIVEN
    const record = makeCompletedOrder();

    // WHEN
    const customSourceResult = mapOrderRecordToEventEntry(record, {
      eventBusName: "orders-bus",
      stage: "dev",
      eventSource: " acme.store.orders ",
    });
    const blankSourceResult = mapOrderRecordToEventEntry(record, {
      eventBusName: "orders-bus",
      stage: "dev",
      eventSource: "   ",
    });

    // THEN
    assert.strictEqual(customSourceResult.ok, true);
    if (customSourceResult.ok) {
      assert.strictEqual(customSourceResult.entry.Source, "acme.store.orders");
    }

    assert.strictEqual(blankSourceResult.ok, true);
    if (blankSourceResult.ok) {
      assert.strictEqual(blankSourceResult.entry.Source, "pay2get.orders");
    }
  });

  test("rejects malformed or oversized records with InvalidOrderRecord or DetailTooLarge without leaking secrets or PII", () => {
    // GIVEN
    const sensitivePayload = {
      s3Key: "content/secret.zip",
      downloadUrl: "https://dl.example/secret",
      payerEmail: "buyer@example.com",
      credentials: { clientSecret: "paypal-secret-123" },
    };
    const cases: Array<{
      name: string;
      record: OrderRecordInput;
      expectedCode: "InvalidOrderRecord" | "DetailTooLarge";
    }> = [
      {
        name: "invalid amountCurrency",
        record: makeCompletedOrder({ ...sensitivePayload, amountCurrency: "INVALID" }),
        expectedCode: "InvalidOrderRecord",
      },
      {
        name: "whitespace-only orderId",
        record: makeCompletedOrder({ ...sensitivePayload, orderId: "   " }),
        expectedCode: "InvalidOrderRecord",
      },
      {
        name: "whitespace-only offerId",
        record: makeCompletedOrder({ ...sensitivePayload, offerId: "   " }),
        expectedCode: "InvalidOrderRecord",
      },
      {
        name: "oversized 65600-byte offerId",
        record: makeCompletedOrder({ ...sensitivePayload, offerId: "o".repeat(65600) }),
        expectedCode: "DetailTooLarge",
      },
    ];

    // WHEN
    const results = cases.map((c) => ({
      ...c,
      result: mapOrderRecordToEventEntry(c.record, {
        eventBusName: "orders-bus",
        stage: "dev",
      }),
    }));

    // THEN
    for (const { name, expectedCode, result } of results) {
      assert.strictEqual(result.ok, false, `Expected failure for ${name}`);
      if (!result.ok) {
        assert.strictEqual(result.errorCode, expectedCode, `Unexpected errorCode for ${name}`);
        assert.strictEqual(typeof result.errorMessage, "string");
        assert.ok(result.errorMessage.trim().length > 0, `Expected non-empty errorMessage for ${name}`);
        assert.strictEqual(result.errorMessage.includes("content/secret.zip"), false);
        assert.strictEqual(result.errorMessage.includes("https://dl.example/secret"), false);
        assert.strictEqual(result.errorMessage.includes("buyer@example.com"), false);
        assert.strictEqual(result.errorMessage.includes("paypal-secret-123"), false);
      }
    }
  });

  test("pins the Detail size limit: 65535 bytes is accepted and 65536 bytes is rejected", () => {
    // GIVEN
    const options = { eventBusName: "orders-bus", stage: "dev" };
    const probe = mapOrderRecordToEventEntry(makeCompletedOrder({ offerId: "o" }), options);
    assert.strictEqual(probe.ok, true);
    if (!probe.ok) return;
    const baseBytes = Buffer.byteLength(probe.entry.Detail, "utf8");
    const limit = 65536;

    // WHEN
    const justUnder = mapOrderRecordToEventEntry(
      makeCompletedOrder({ offerId: "o".repeat(1 + (limit - 1 - baseBytes)) }),
      options
    );
    const atLimit = mapOrderRecordToEventEntry(
      makeCompletedOrder({ offerId: "o".repeat(1 + (limit - baseBytes)) }),
      options
    );

    // THEN
    assert.strictEqual(justUnder.ok, true);
    if (justUnder.ok) {
      assert.strictEqual(Buffer.byteLength(justUnder.entry.Detail, "utf8"), limit - 1);
    }
    assert.strictEqual(atLimit.ok, false);
    if (!atLimit.ok) {
      assert.strictEqual(atLimit.errorCode, "DetailTooLarge");
    }
  });

  test("omits expiresAt without throwing for non-finite, out-of-range, or non-number ttl", () => {
    // GIVEN
    const ttlValues: unknown[] = [Infinity, -Infinity, NaN, 1e14, 1e15, "1799748000", null];

    for (const ttl of ttlValues) {
      // WHEN
      const result = mapOrderRecordToEventEntry(makeCompletedOrder({ ttl }), {
        eventBusName: "orders-bus",
        stage: "dev",
      });

      // THEN
      assert.strictEqual(result.ok, true, `Expected ok for ttl ${String(ttl)}`);
      if (result.ok) {
        const detail = JSON.parse(result.entry.Detail) as Record<string, unknown>;
        assert.strictEqual("expiresAt" in detail, false, `expiresAt present for ttl ${String(ttl)}`);
      }
    }
  });

  test("falls back to nowFn when completedAt is missing, blank, or non-string", () => {
    // GIVEN
    const fixedNowMs = 1797156000000;
    const completedAtValues: unknown[] = [undefined, "", "   ", 12345];

    for (const completedAt of completedAtValues) {
      // WHEN
      const result = mapOrderRecordToEventEntry(makeCompletedOrder({ completedAt }), {
        eventBusName: "orders-bus",
        stage: "dev",
        nowFn: () => fixedNowMs,
      });

      // THEN
      assert.strictEqual(result.ok, true, `Expected ok for completedAt ${String(completedAt)}`);
      if (result.ok) {
        assert.strictEqual(result.entry.Time.getTime(), fixedNowMs);
        const detail = JSON.parse(result.entry.Detail) as Record<string, unknown>;
        assert.strictEqual(detail.completedAt, "2026-12-13T10:00:00.000Z");
      }
    }
  });

  test("trims whitespace-padded orderId, offerId, stage, and completedAt in Detail", () => {
    // GIVEN padded values
    const result = mapOrderRecordToEventEntry(
      makeCompletedOrder({
        orderId: "  PP_ORDER_12345  ",
        offerId: "  off-10  ",
        completedAt: "  2026-12-13T10:00:00.000Z  ",
      }),
      { stage: "  prod  ", eventBusName: "orders-bus", includePayerEmailInEvents: false }
    );

    // THEN the Detail carries trimmed values
    assert.strictEqual(result.ok, true);
    if (!result.ok) return;
    const detail = JSON.parse(result.entry.Detail) as Record<string, unknown>;
    assert.strictEqual(detail.orderId, "PP_ORDER_12345");
    assert.strictEqual(detail.offerId, "off-10");
    assert.strictEqual(detail.stage, "prod");
    assert.strictEqual(detail.completedAt, "2026-12-13T10:00:00.000Z");
  });
});
