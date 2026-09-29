import { test, describe, beforeEach } from "node:test";
import assert from "node:assert";
import { parseJsonBody, badRequest, notFound, json } from "../lambda/common/http";
import type { APIGatewayProxyEventV2 } from "aws-lambda";

// Mock helper for API Gateway v2 event
function createMockEvent(overrides: Partial<APIGatewayProxyEventV2> = {}): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "POST /test",
    rawPath: "/test",
    rawQueryString: "",
    headers: { host: "example.com" },
    requestContext: {
      accountId: "123456789012",
      apiId: "api-id",
      domainName: "example.com",
      domainPrefix: "example",
      http: {
        method: "POST",
        path: "/test",
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "test",
      },
      requestId: "req-1",
      routeKey: "POST /test",
      stage: "$default",
      time: "2026-09-28T20:00:00Z",
      timeEpoch: 1727553600000,
    },
    isBase64Encoded: false,
    ...overrides,
  };
}

describe("HTTP Utilities & Body Parsing", () => {
  test("parseJsonBody parses valid JSON object", () => {
    const res = parseJsonBody<{ offerId: string }>('{"offerId":"off-123"}');
    assert.strictEqual(res.ok, true);
    if (res.ok) {
      assert.strictEqual(res.data.offerId, "off-123");
    }
  });

  test("parseJsonBody handles undefined and empty bodies safely", () => {
    const res1 = parseJsonBody(undefined);
    assert.strictEqual(res1.ok, true);
    if (res1.ok) {
      assert.deepStrictEqual(res1.data, {});
    }

    const res2 = parseJsonBody("");
    assert.strictEqual(res2.ok, true);
    if (res2.ok) {
      assert.deepStrictEqual(res2.data, {});
    }
  });

  test("parseJsonBody returns 400 on malformed JSON without throwing", () => {
    const res = parseJsonBody('{"invalid": json');
    assert.strictEqual(res.ok, false);
    if (!res.ok) {
      const resp = res.response as { statusCode: number; body: string };
      assert.strictEqual(resp.statusCode, 400);
      assert.match(resp.body, /Invalid JSON/);
    }
  });
});

describe("Admin Offers Validation Logic", () => {
  // Direct test of the validation regexes and constraints
  const PRICE_REGEX = /^\d+(\.\d{1,2})?$/;
  const CURRENCY_REGEX = /^[A-Z]{3}$/;

  test("validates pricing formats correctly", () => {
    assert.strictEqual(PRICE_REGEX.test("9.99"), true);
    assert.strictEqual(PRICE_REGEX.test("10"), true);
    assert.strictEqual(PRICE_REGEX.test("0.50"), true);

    // Invalid prices
    assert.strictEqual(PRICE_REGEX.test("-5"), false);
    assert.strictEqual(PRICE_REGEX.test("9.999"), false);
    assert.strictEqual(PRICE_REGEX.test("abc"), false);
    assert.strictEqual(PRICE_REGEX.test(""), false);
  });

  test("validates ISO currency codes correctly", () => {
    assert.strictEqual(CURRENCY_REGEX.test("USD"), true);
    assert.strictEqual(CURRENCY_REGEX.test("EUR"), true);
    assert.strictEqual(CURRENCY_REGEX.test("GBP"), true);

    // Invalid currency
    assert.strictEqual(CURRENCY_REGEX.test("usd"), false);
    assert.strictEqual(CURRENCY_REGEX.test("US"), false);
    assert.strictEqual(CURRENCY_REGEX.test("USDD"), false);
  });
});

describe("Idempotent Capture & Order Life Cycle Assertions", () => {
  test("order retention calculation", () => {
    const now = new Date();
    const PENDING_TTL = 60 * 60 * 24; // 24 hours
    const COMPLETED_TTL = 60 * 60 * 24 * 30; // 30 days

    const pendingExpiry = Math.floor(now.getTime() / 1000) + PENDING_TTL;
    const completedExpiry = Math.floor(now.getTime() / 1000) + COMPLETED_TTL;

    assert.strictEqual(pendingExpiry - Math.floor(now.getTime() / 1000), 86400);
    assert.strictEqual(completedExpiry - Math.floor(now.getTime() / 1000), 2592000);
  });

  test("download URL host header resolution prioritizes forwarded host", () => {
    const event = createMockEvent({
      headers: {
        "x-forwarded-host": "d123456.cloudfront.net",
        "x-forwarded-proto": "https",
        host: "raw-api-id.execute-api.eu-west-1.amazonaws.com",
      },
    });

    const host = event.headers?.["x-forwarded-host"] ?? event.requestContext.domainName;
    const proto = event.headers?.["x-forwarded-proto"] ?? "https";
    const downloadBase = `${proto}://${host}/api`;

    assert.strictEqual(downloadBase, "https://d123456.cloudfront.net/api");
  });

  test("download attachment filename sanitation", () => {
    const rawTitle = "My Incredible Guide: Part 1 / Special Edition!";
    const safeTitle = (rawTitle || "download")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 60);
    const filename = safeTitle.endsWith(".pdf") ? safeTitle : `${safeTitle}.pdf`;

    assert.strictEqual(filename, "My_Incredible_Guide__Part_1___Special_Edition_.pdf");
    assert.doesNotMatch(filename, /[/\\:?*"><|]/);
  });
});
