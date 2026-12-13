import { describe, test } from "node:test";
import assert from "node:assert";
import { createPayPalProvider, PaymentProviderError } from "../lambda/common/paypal";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("PayPalPaymentProvider", () => {
  test("getPublicConfig returns configured: false for placeholder CHANGE_ME and exposes clientId only when populated", async () => {
    const placeholderProvider = createPayPalProvider({
      secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:pp",
      secretsClient: {
        send: async () =>
          ({
            SecretString: JSON.stringify({
              clientId: "CHANGE_ME",
              clientSecret: "super-secret-value",
              apiBase: "https://api-m.sandbox.paypal.com",
            }),
          }) as never,
      },
    });

    assert.deepStrictEqual(await placeholderProvider.getPublicConfig(), {
      provider: "paypal",
      configured: false,
      paypalClientId: null,
    });

    const configuredProvider = createPayPalProvider({
      secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:pp",
      secretsClient: {
        send: async () =>
          ({
            SecretString: JSON.stringify({
              clientId: "live-client-id-123",
              clientSecret: "super-secret-value",
              apiBase: "https://api-m.sandbox.paypal.com",
            }),
          }) as never,
      },
    });

    const pub = await configuredProvider.getPublicConfig();
    assert.deepStrictEqual(pub, {
      provider: "paypal",
      configured: true,
      paypalClientId: "live-client-id-123",
    });
    assert.strictEqual("clientSecret" in pub, false);
  });

  test("caches OAuth token and invalidates both token and credentials on 401 retry", async () => {
    let secretReads = 0;
    let tokenCalls = 0;
    let apiCalls = 0;

    const provider = createPayPalProvider({
      secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:pp",
      secretsClient: {
        send: async () => {
          secretReads += 1;
          return {
            SecretString: JSON.stringify({
              clientId: `cid-${secretReads}`,
              clientSecret: `sec-${secretReads}`,
              apiBase: "https://api-m.sandbox.paypal.com",
            }),
          } as never;
        },
      },
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith("/v1/oauth2/token")) {
          tokenCalls += 1;
          return jsonResponse(200, { access_token: `tok-${tokenCalls}`, expires_in: 3600 });
        }
        apiCalls += 1;
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        // First order creation uses cached token (tok-1); second triggers 401 -> refreshes creds + token (tok-2)
        if (apiCalls === 2 && auth === "Bearer tok-1") {
          return jsonResponse(401, { error: "invalid_token" });
        }
        return jsonResponse(201, { id: `ORDER_${apiCalls}`, status: "CREATED" });
      }) as typeof fetch,
    });

    const first = await provider.createOrder({
      offerId: "off-1",
      description: "Guide",
      amountValue: "9.99",
      currency: "USD",
    });
    assert.strictEqual(first.orderId, "ORDER_1");
    assert.strictEqual(secretReads, 1);
    assert.strictEqual(tokenCalls, 1);

    const second = await provider.createOrder({
      offerId: "off-1",
      description: "Guide",
      amountValue: "9.99",
      currency: "USD",
    });
    assert.strictEqual(second.orderId, "ORDER_3");
    assert.strictEqual(secretReads, 2);
    assert.strictEqual(tokenCalls, 2);
  });

  test("captureOrder self-heals on 422 ORDER_ALREADY_CAPTURED via GET order fallback", async () => {
    const requestedUrls: string[] = [];
    const provider = createPayPalProvider({
      secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:pp",
      secretsClient: {
        send: async () =>
          ({
            SecretString: JSON.stringify({
              clientId: "cid",
              clientSecret: "sec",
              apiBase: "https://api-m.sandbox.paypal.com",
            }),
          }) as never,
      },
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        requestedUrls.push(`${init?.method ?? "GET"} ${u}`);
        if (u.endsWith("/v1/oauth2/token")) {
          return jsonResponse(200, { access_token: "tok", expires_in: 3600 });
        }
        if (u.endsWith("/capture")) {
          return jsonResponse(422, { name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_ALREADY_CAPTURED" }] });
        }
        return jsonResponse(200, {
          id: "5O190127TN364715T",
          status: "COMPLETED",
          payer: { email_address: "buyer@example.com" },
          purchase_units: [
            {
              reference_id: "off-1",
              payments: {
                captures: [{ id: "cap-1", status: "COMPLETED", amount: { value: "10.00", currency_code: "USD" } }],
              },
            },
          ],
        });
      }) as typeof fetch,
    });

    const captured = await provider.captureOrder("5O190127TN364715T");
    assert.strictEqual(captured.status, "COMPLETED");
    assert.strictEqual(captured.captureStatus, "COMPLETED");
    assert.strictEqual(captured.amountValue, "10.00");
    assert.ok(requestedUrls.some((u) => u.startsWith("GET https://api-m.sandbox.paypal.com/v2/checkout/orders/5O190127TN364715T")));
  });

  test("captureOrder rejects path traversal orderId before calling fetch", async () => {
    let fetchCalled = false;
    const provider = createPayPalProvider({
      secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:pp",
      secretsClient: {
        send: async () => ({ SecretString: "{}" }) as never,
      },
      fetchFn: (async () => {
        fetchCalled = true;
        return jsonResponse(200, {});
      }) as typeof fetch,
    });

    await assert.rejects(
      () => provider.captureOrder("../../v1/oauth2/token"),
      (err: unknown) => err instanceof PaymentProviderError && err.statusCode === 400
    );
    assert.strictEqual(fetchCalled, false);
  });
});
