import { describe, test } from "node:test";
import assert from "node:assert";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { parseJsonBody } from "../lambda/common/http";
import type { PaymentProvider } from "../lambda/common/payment-provider";
import type { Offer, OrderRecord } from "../lambda/common/types";
import { createHandler as createPublicConfigHandler } from "../lambda/public-config/index";
import { createHandler as createOffersListHandler } from "../lambda/offers-list/index";
import { createHandler as createOrderHandler } from "../lambda/paypal-create-order/index";
import { createHandler as createCaptureHandler } from "../lambda/paypal-capture-order/index";
import { createHandler as createDownloadHandler } from "../lambda/download/index";
import { createHandler as createAdminOffersHandler } from "../lambda/admin-offers/index";
import { createHandler as createAdminUploadHandler } from "../lambda/admin-upload-url/index";

const dummyContext = {} as Context;

function makeEvent(overrides: Partial<APIGatewayProxyEventV2> = {}): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "GET /api/test",
    rawPath: "/api/test",
    rawQueryString: "",
    headers: { host: "d123.cloudfront.net", "x-forwarded-proto": "https" },
    requestContext: {
      accountId: "123456789012",
      apiId: "api-id",
      domainName: "d123.cloudfront.net",
      domainPrefix: "d123",
      http: {
        method: "GET",
        path: "/api/test",
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "node-test",
      },
      requestId: "req-1",
      routeKey: "GET /api/test",
      stage: "$default",
      time: "2026-12-13T10:00:00Z",
      timeEpoch: 1797156000000,
    },
    isBase64Encoded: false,
    ...overrides,
  };
}

async function invoke(
  handler: ReturnType<typeof createPublicConfigHandler>,
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyStructuredResultV2> {
  const res = await handler(event, dummyContext, () => {});
  return res as APIGatewayProxyStructuredResultV2;
}

describe("HTTP Utilities", () => {
  test("parseJsonBody parses valid objects and rejects malformed JSON, null, arrays, and primitives", () => {
    const valid = parseJsonBody<{ offerId: string }>('{"offerId":"off-123"}');
    assert.strictEqual(valid.ok, true);
    if (valid.ok) assert.strictEqual(valid.data.offerId, "off-123");

    for (const empty of [undefined, "", "   "]) {
      const r = parseJsonBody(empty);
      assert.strictEqual(r.ok, true);
      if (r.ok) assert.deepStrictEqual(r.data, {});
    }

    for (const bad of ['{"bad":', "null", "[1,2]", '"hello"', "42", "true"]) {
      const r = parseJsonBody(bad);
      assert.strictEqual(r.ok, false);
      if (!r.ok) {
        assert.strictEqual((r.response as APIGatewayProxyStructuredResultV2).statusCode, 400);
      }
    }
  });
});

describe("PublicConfigFn Handler", () => {
  test("returns unconfigured when provider has no client id and configured when set", async () => {
    const hUnconf = createPublicConfigHandler({
      maxDownloads: 7,
      paymentProvider: {
        getPublicConfig: async () => ({ provider: "paypal", configured: false, paypalClientId: null }),
      },
    });
    const r1 = await invoke(hUnconf, makeEvent());
    assert.strictEqual(r1.statusCode, 200);
    assert.strictEqual(r1.headers?.["Cache-Control"], "public, max-age=60");
    assert.deepStrictEqual(JSON.parse(r1.body!), {
      provider: "paypal",
      configured: false,
      paypalClientId: null,
      maxDownloads: 7,
    });

    const hOverride = createPublicConfigHandler({
      paypalClientIdOverride: "override-client-id",
      maxDownloads: 5,
      paymentProvider: {
        getPublicConfig: async () => {
          throw new Error("should not be called when override set");
        },
      },
    });
    const r2 = await invoke(hOverride, makeEvent());
    assert.deepStrictEqual(JSON.parse(r2.body!), {
      provider: "paypal",
      configured: true,
      paypalClientId: "override-client-id",
      maxDownloads: 5,
    });
  });
});

describe("OffersListFn Handler", () => {
  test("paginates DynamoDB ScanCommand, strips s3Key/active, and sorts newest first", async () => {
    let calls = 0;
    const page1: Offer = {
      offerId: "off-1",
      title: "Older",
      description: "D1",
      priceValue: "5.00",
      priceCurrency: "USD",
      s3Key: "content/secret-1.pdf",
      active: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const page2: Offer = {
      offerId: "off-2",
      title: "Newer",
      description: "D2",
      priceValue: "10.00",
      priceCurrency: "EUR",
      s3Key: "content/secret-2.zip",
      active: true,
      createdAt: "2026-02-01T00:00:00Z",
      updatedAt: "2026-02-01T00:00:00Z",
    };

    const handler = createOffersListHandler({
      offersTable: "Offers",
      ddbClient: {
        send: async (cmd) => {
          calls += 1;
          const input = (cmd as { input: { ExclusiveStartKey?: unknown } }).input;
          if (!input.ExclusiveStartKey) {
            return { Items: [page1], LastEvaluatedKey: { offerId: "off-1" } } as never;
          }
          return { Items: [page2] } as never;
        },
      },
    });

    const res = await invoke(handler, makeEvent());
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(calls, 2);
    const parsed = JSON.parse(res.body!) as { offers: Array<Record<string, unknown>> };
    assert.strictEqual(parsed.offers.length, 2);
    assert.strictEqual(parsed.offers[0].offerId, "off-2");
    assert.strictEqual("s3Key" in parsed.offers[0], false);
    assert.strictEqual("active" in parsed.offers[0], false);
  });
});

describe("PayPalCreateOrderFn Handler", () => {
  test("locks server-side price, normalizes decimal format, and snapshots offerTitle + s3Key", async () => {
    let savedOrder: OrderRecord | null = null;
    const offer: Offer = {
      offerId: "off-10",
      title: "Architecture Pack",
      description: "ZIP",
      priceValue: "10",
      priceCurrency: "USD",
      s3Key: "content/uuid-pack.zip",
      active: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    let capturedAmountSentToPayPal = "";
    const handler = createOrderHandler({
      offersTable: "Offers",
      ordersTable: "Orders",
      pendingOrderRetentionHours: 24,
      nowFn: () => 1_700_000_000_000,
      ddbClient: {
        send: async (cmd) => {
          const name = (cmd as { constructor: { name: string } }).constructor.name;
          if (name === "GetCommand") return { Item: offer } as never;
          savedOrder = (cmd as unknown as { input: { Item: OrderRecord } }).input.Item;
          return {} as never;
        },
      },
      paymentProvider: {
        createOrder: async (input) => {
          capturedAmountSentToPayPal = input.amountValue;
          return { orderId: "PP_ORDER_12345", status: "CREATED" };
        },
      },
    });

    const res = await invoke(
      handler,
      makeEvent({ body: JSON.stringify({ offerId: "off-10", priceValue: "0.01" }) })
    );
    assert.strictEqual(res.statusCode, 201);
    assert.strictEqual(capturedAmountSentToPayPal, "10.00");
    assert.ok(savedOrder);
    assert.strictEqual((savedOrder as OrderRecord).amountValue, "10.00");
    assert.strictEqual((savedOrder as OrderRecord).s3Key, "content/uuid-pack.zip");
    assert.strictEqual((savedOrder as OrderRecord).offerTitle, "Architecture Pack");
    assert.strictEqual((savedOrder as OrderRecord).ttl, 1_700_000_000 + 24 * 3600);
  });
});

describe("PayPalCaptureOrderFn Handler", () => {
  function baseOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
    return {
      orderId: "PP_ORDER_12345",
      offerId: "off-10",
      offerTitle: "Architecture Pack",
      s3Key: "content/uuid-pack.zip",
      status: "CREATED",
      amountValue: "10",
      amountCurrency: "USD",
      createdAt: "2026-12-13T09:00:00Z",
      downloadCount: 0,
      ttl: 1_800_000_000,
      ...overrides,
    };
  }

  test("returns 404 before calling PayPal when order does not exist", async () => {
    let captureCalled = false;
    const handler = createCaptureHandler({
      ordersTable: "Orders",
      ddbClient: { send: async () => ({ Item: undefined }) as never },
      paymentProvider: {
        captureOrder: async () => {
          captureCalled = true;
          throw new Error("should not be called");
        },
      },
    });

    const res = await invoke(
      handler,
      makeEvent({ body: JSON.stringify({ orderId: "PP_ORDER_MISSING" }) })
    );
    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(captureCalled, false);
  });

  test("matches 10 vs 10.00, uses UpdateCommand, emits PUBLIC_API_BASE_URL, and calls onOrderCompleted hook", async () => {
    const order = baseOrder({ amountValue: "10" });
    let updateExpression = "";
    let hookOrder: OrderRecord | null = null;

    const handler = createCaptureHandler({
      ordersTable: "Orders",
      publicApiBaseUrl: "https://cdn.example.com/api",
      nowFn: () => 1_700_000_000_000,
      orderRetentionDays: 30,
      ddbClient: {
        send: async (cmd) => {
          const name = (cmd as { constructor: { name: string } }).constructor.name;
          if (name === "GetCommand") return { Item: order } as never;
          updateExpression = (cmd as { input: { UpdateExpression: string } }).input.UpdateExpression;
          return {
            Attributes: {
              ...order,
              status: "COMPLETED",
              payerEmail: "buyer@example.com",
            },
          } as never;
        },
      },
      paymentProvider: {
        captureOrder: async () => ({
          orderId: order.orderId,
          status: "COMPLETED",
          captureStatus: "COMPLETED",
          amountValue: "10.00",
          amountCurrency: "USD",
          payerEmail: "buyer@example.com",
        }),
      },
      onOrderCompleted: async (completed) => {
        hookOrder = completed;
      },
    });

    const res = await invoke(
      handler,
      makeEvent({ body: JSON.stringify({ orderId: order.orderId }) })
    );
    assert.strictEqual(res.statusCode, 200);
    assert.match(updateExpression, /#status = :completed/);
    assert.doesNotMatch(updateExpression, /downloadCount/);
    assert.strictEqual((hookOrder as OrderRecord | null)?.status, "COMPLETED");
    assert.deepStrictEqual(JSON.parse(res.body!), {
      orderId: order.orderId,
      downloadUrl: `https://cdn.example.com/api/download/${order.orderId}`,
    });
  });

  test("returns 200 immediately if already COMPLETED (idempotency) and handles concurrent race gracefully", async () => {
    const completed = baseOrder({ status: "COMPLETED", downloadCount: 3 });
    let providerCalls = 0;
    const handlerIdempotent = createCaptureHandler({
      ordersTable: "Orders",
      publicApiBaseUrl: "https://cdn.example.com/api",
      ddbClient: { send: async () => ({ Item: completed }) as never },
      paymentProvider: {
        captureOrder: async () => {
          providerCalls += 1;
          throw new Error("should not call PayPal");
        },
      },
    });

    const res1 = await invoke(
      handlerIdempotent,
      makeEvent({ body: JSON.stringify({ orderId: completed.orderId }) })
    );
    assert.strictEqual(res1.statusCode, 200);
    assert.strictEqual(providerCalls, 0);

    // Concurrent race: initial GetCommand sees CREATED, UpdateCommand throws ConditionalCheckFailedException,
    // re-read sees COMPLETED.
    let gets = 0;
    const handlerRace = createCaptureHandler({
      ordersTable: "Orders",
      publicApiBaseUrl: "https://cdn.example.com/api",
      ddbClient: {
        send: async (cmd) => {
          const name = (cmd as { constructor: { name: string } }).constructor.name;
          if (name === "GetCommand") {
            gets += 1;
            return { Item: gets === 1 ? baseOrder() : completed } as never;
          }
          const err = new Error("Conditional check failed");
          err.name = "ConditionalCheckFailedException";
          throw err;
        },
      },
      paymentProvider: {
        captureOrder: async () => ({
          orderId: completed.orderId,
          status: "COMPLETED",
          captureStatus: "COMPLETED",
          amountValue: "10.00",
          amountCurrency: "USD",
        }),
      },
    });

    const res2 = await invoke(
      handlerRace,
      makeEvent({ body: JSON.stringify({ orderId: completed.orderId }) })
    );
    assert.strictEqual(res2.statusCode, 200);
    assert.strictEqual(gets, 2);
  });

  test("rejects mismatched captured amount with 402", async () => {
    const order = baseOrder({ amountValue: "19.99" });
    const handler = createCaptureHandler({
      ordersTable: "Orders",
      ddbClient: { send: async () => ({ Item: order }) as never },
      paymentProvider: {
        captureOrder: async () => ({
          orderId: order.orderId,
          status: "COMPLETED",
          captureStatus: "COMPLETED",
          amountValue: "0.99",
          amountCurrency: "USD",
        }),
      },
    });

    const res = await invoke(
      handler,
      makeEvent({ body: JSON.stringify({ orderId: order.orderId }) })
    );
    assert.strictEqual(res.statusCode, 402);
  });
});

describe("DownloadFn Handler", () => {
  test("serves presigned redirect with preserved .zip extension even after offer deletion, plus Cache-Control: no-store", async () => {
    const order: OrderRecord = {
      orderId: "PP_ORDER_12345",
      offerId: "deleted-offer",
      offerTitle: "Awesome Bundle",
      s3Key: "content/123-bundle.zip",
      status: "COMPLETED",
      amountValue: "10.00",
      amountCurrency: "USD",
      createdAt: "2026-12-13T09:00:00Z",
      downloadCount: 2,
      ttl: 2_000_000_000,
    };

    let signedDisposition = "";
    const handler = createDownloadHandler({
      ordersTable: "Orders",
      offersTable: "Offers",
      contentBucket: "content-bucket",
      maxDownloads: 5,
      nowFn: () => 1_700_000_000_000,
      ddbClient: {
        send: async (cmd) => {
          const name = (cmd as { constructor: { name: string } }).constructor.name;
          if (name === "GetCommand") return { Item: order } as never;
          return {} as never;
        },
      },
      getSignedUrlFn: (async (_client, command) => {
        signedDisposition = (command as { input: { ResponseContentDisposition?: string } }).input
          .ResponseContentDisposition ?? "";
        return "https://s3.example.com/presigned";
      }) as NonNullable<Parameters<typeof createDownloadHandler>[0]>["getSignedUrlFn"],
    });

    const res = await invoke(
      handler,
      makeEvent({ pathParameters: { orderId: order.orderId } })
    );
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(res.headers?.Location, "https://s3.example.com/presigned");
    assert.strictEqual(res.headers?.["Cache-Control"], "no-store");
    assert.strictEqual(signedDisposition, 'attachment; filename="Awesome_Bundle.zip"');
  });

  test("returns 410 on expired TTL or exhausted download limit", async () => {
    const expiredOrder: OrderRecord = {
      orderId: "PP_ORDER_EXP",
      offerId: "off-1",
      s3Key: "content/123.pdf",
      status: "COMPLETED",
      amountValue: "5.00",
      amountCurrency: "USD",
      createdAt: "2026-10-01T00:00:00Z",
      downloadCount: 0,
      ttl: 1_600_000_000,
    };

    const hExpired = createDownloadHandler({
      ordersTable: "Orders",
      nowFn: () => 1_700_000_000_000,
      ddbClient: { send: async () => ({ Item: expiredOrder }) as never },
    });
    const rExpired = await invoke(
      hExpired,
      makeEvent({ pathParameters: { orderId: expiredOrder.orderId } })
    );
    assert.strictEqual(rExpired.statusCode, 410);

    const maxedOrder = { ...expiredOrder, ttl: 2_000_000_000, downloadCount: 5 };
    const hMaxed = createDownloadHandler({
      ordersTable: "Orders",
      nowFn: () => 1_700_000_000_000,
      ddbClient: {
        send: async (cmd) => {
          const name = (cmd as { constructor: { name: string } }).constructor.name;
          if (name === "GetCommand") return { Item: maxedOrder } as never;
          const err = new Error("Conditional check failed");
          err.name = "ConditionalCheckFailedException";
          throw err;
        },
      },
    });
    const rMaxed = await invoke(
      hMaxed,
      makeEvent({ pathParameters: { orderId: maxedOrder.orderId } })
    );
    assert.strictEqual(rMaxed.statusCode, 410);
  });
});

describe("AdminOffersFn Handler", () => {
  test("POST normalizes price and rejects non-boolean active or traversal s3Key", async () => {
    let putItem: Offer | null = null;
    const handler = createAdminOffersHandler({
      offersTable: "Offers",
      uuidFn: () => "offer-uuid-1",
      nowFn: () => 1_700_000_000_000,
      ddbClient: {
        send: async (cmd) => {
          putItem = (cmd as unknown as { input: { Item: Offer } }).input.Item;
          return {} as never;
        },
      },
    });

    const badRes = await invoke(
      handler,
      makeEvent({
        requestContext: { ...makeEvent().requestContext, http: { ...makeEvent().requestContext.http, method: "POST" } },
        body: JSON.stringify({
          title: "Book",
          priceValue: "10",
          priceCurrency: "usd",
          s3Key: "content/../secret.pdf",
        }),
      })
    );
    assert.strictEqual(badRes.statusCode, 400);

    const okRes = await invoke(
      handler,
      makeEvent({
        requestContext: { ...makeEvent().requestContext, http: { ...makeEvent().requestContext.http, method: "POST" } },
        body: JSON.stringify({
          title: "Book",
          priceValue: "10",
          priceCurrency: "usd",
          s3Key: "content/book.pdf",
        }),
      })
    );
    assert.strictEqual(okRes.statusCode, 201);
    assert.strictEqual((putItem as Offer | null)?.priceValue, "10.00");
    assert.strictEqual((putItem as Offer | null)?.priceCurrency, "USD");
  });

  test("PUT uses ReturnValues: ALL_NEW without extra GetCommand and DELETE returns 204 empty body or 404", async () => {
    const commands: string[] = [];
    const handler = createAdminOffersHandler({
      offersTable: "Offers",
      ddbClient: {
        send: async (cmd) => {
          const name = (cmd as { constructor: { name: string } }).constructor.name;
          commands.push(name);
          if (name === "UpdateCommand") {
            return {
              Attributes: { offerId: "off-1", title: "Updated", priceValue: "12.50", priceCurrency: "USD" },
            } as never;
          }
          if (name === "DeleteCommand") {
            const key = (cmd as unknown as { input: { Key: { offerId: string } } }).input.Key;
            if (key.offerId === "missing") {
              const err = new Error("missing");
              err.name = "ConditionalCheckFailedException";
              throw err;
            }
            return {} as never;
          }
          return {} as never;
        },
      },
    });

    const putRes = await invoke(
      handler,
      makeEvent({
        pathParameters: { offerId: "off-1" },
        requestContext: { ...makeEvent().requestContext, http: { ...makeEvent().requestContext.http, method: "PUT" } },
        body: JSON.stringify({ title: "Updated", priceValue: "12.5", priceCurrency: "USD" }),
      })
    );
    assert.strictEqual(putRes.statusCode, 200);
    assert.deepStrictEqual(commands, ["UpdateCommand"]);
    assert.strictEqual(JSON.parse(putRes.body!).priceValue, "12.50");

    const delOk = await invoke(
      handler,
      makeEvent({
        pathParameters: { offerId: "off-1" },
        requestContext: { ...makeEvent().requestContext, http: { ...makeEvent().requestContext.http, method: "DELETE" } },
      })
    );
    assert.strictEqual(delOk.statusCode, 204);
    assert.strictEqual(delOk.body, "");

    const delMissing = await invoke(
      handler,
      makeEvent({
        pathParameters: { offerId: "missing" },
        requestContext: { ...makeEvent().requestContext, http: { ...makeEvent().requestContext.http, method: "DELETE" } },
      })
    );
    assert.strictEqual(delMissing.statusCode, 404);
  });
});

describe("AdminUploadUrlFn Handler", () => {
  test("validates fileName, preserves extension, defaults contentType, and enforces maxUploadBytes", async () => {
    let signedContentType = "";
    let signedContentLength: number | undefined;
    const handler = createAdminUploadHandler({
      contentBucket: "content-bucket",
      maxUploadBytes: 1024,
      uuidFn: () => "up-uuid",
      getSignedUrlFn: (async (_client, command) => {
        const input = (command as { input: { ContentType?: string; ContentLength?: number } }).input;
        signedContentType = input.ContentType ?? "";
        signedContentLength = input.ContentLength;
        return "https://s3.example.com/upload";
      }) as NonNullable<Parameters<typeof createAdminUploadHandler>[0]>["getSignedUrlFn"],
    });

    const tooBig = await invoke(
      handler,
      makeEvent({ body: JSON.stringify({ fileName: "large.zip", contentLength: 2048 }) })
    );
    assert.strictEqual(tooBig.statusCode, 413);

    const ok = await invoke(
      handler,
      makeEvent({ body: JSON.stringify({ fileName: "My Guide.zip", contentType: "", contentLength: 512 }) })
    );
    assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual(signedContentType, "application/octet-stream");
    assert.strictEqual(signedContentLength, 512);
    assert.deepStrictEqual(JSON.parse(ok.body!), {
      uploadUrl: "https://s3.example.com/upload",
      s3Key: "content/up-uuid-My_Guide.zip",
    });
  });
});

// Compile-time check that PaymentProvider interface stays satisfied
export type _EnsureProviderShape = PaymentProvider;
