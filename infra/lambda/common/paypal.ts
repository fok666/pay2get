import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { isValidOrderId } from "./money";
import type {
  CapturedPaymentOrder,
  CreatedPaymentOrder,
  CreatePaymentOrderInput,
  PaymentProvider,
  PublicPaymentConfig,
} from "./payment-provider";

const defaultSmClient = new SecretsManagerClient({});
const DEFAULT_FETCH_TIMEOUT_MS = 6_000;
const DEFAULT_CREDS_TTL_MS = 5 * 60 * 1000;

interface PayPalCredentials {
  clientId: string;
  clientSecret: string;
  apiBase: string;
}

interface PayPalOrderApiResponse {
  id: string;
  status: string;
  purchase_units?: Array<{
    reference_id?: string;
    payments?: {
      captures?: Array<{
        id?: string;
        status: string;
        amount: { value: string; currency_code: string };
      }>;
    };
  }>;
  payer?: { email_address?: string };
}

export class PaymentProviderError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = "PaymentProviderError";
  }
}

export interface PayPalProviderDeps {
  fetchFn?: typeof fetch;
  secretsClient?: Pick<SecretsManagerClient, "send">;
  secretArn?: string;
  nowFn?: () => number;
  fetchTimeoutMs?: number;
  credsTtlMs?: number;
}

function isConfiguredValue(val: unknown): val is string {
  return typeof val === "string" && val.trim().length > 0 && val.trim() !== "CHANGE_ME";
}

export class PayPalPaymentProvider implements PaymentProvider {
  public readonly name = "paypal";

  private readonly fetchFn: typeof fetch;
  private readonly secretsClient: Pick<SecretsManagerClient, "send">;
  private readonly secretArnOverride?: string;
  private readonly nowFn: () => number;
  private readonly fetchTimeoutMs: number;
  private readonly credsTtlMs: number;

  private cachedToken: { value: string; expiresAt: number } | null = null;
  private cachedCreds: { value: PayPalCredentials; expiresAt: number } | null = null;

  constructor(deps: PayPalProviderDeps = {}) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.secretsClient = deps.secretsClient ?? defaultSmClient;
    this.secretArnOverride = deps.secretArn;
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.fetchTimeoutMs = deps.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.credsTtlMs = deps.credsTtlMs ?? DEFAULT_CREDS_TTL_MS;
  }

  public resetCache(): void {
    this.cachedToken = null;
    this.cachedCreds = null;
  }

  private async getRawCredentials(): Promise<Partial<PayPalCredentials> & { apiBase: string }> {
    const now = this.nowFn();
    if (this.cachedCreds && this.cachedCreds.expiresAt > now) {
      return this.cachedCreds.value;
    }
    const secretArn = this.secretArnOverride ?? process.env.PAYPAL_SECRET_ARN;
    if (!secretArn) {
      throw new Error("PAYPAL_SECRET_ARN not configured");
    }
    const res = await this.secretsClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
    const parsed = JSON.parse(res.SecretString ?? "{}") as {
      clientId?: unknown;
      clientSecret?: unknown;
      apiBase?: unknown;
    };
    const apiBase =
      typeof parsed.apiBase === "string" && parsed.apiBase.trim()
        ? parsed.apiBase.trim()
        : "https://api-m.sandbox.paypal.com";

    if (isConfiguredValue(parsed.clientId) && isConfiguredValue(parsed.clientSecret)) {
      const creds: PayPalCredentials = {
        clientId: parsed.clientId.trim(),
        clientSecret: parsed.clientSecret.trim(),
        apiBase,
      };
      this.cachedCreds = { value: creds, expiresAt: now + this.credsTtlMs };
      return creds;
    }

    return {
      clientId: isConfiguredValue(parsed.clientId) ? parsed.clientId.trim() : undefined,
      clientSecret: isConfiguredValue(parsed.clientSecret) ? parsed.clientSecret.trim() : undefined,
      apiBase,
    };
  }

  private async getCredentials(): Promise<PayPalCredentials> {
    const raw = await this.getRawCredentials();
    if (!isConfiguredValue(raw.clientId) || !isConfiguredValue(raw.clientSecret)) {
      throw new PaymentProviderError(503, "PayPal credentials are not configured");
    }
    return {
      clientId: raw.clientId,
      clientSecret: raw.clientSecret,
      apiBase: raw.apiBase,
    };
  }

  private async getAccessToken(): Promise<{ token: string; apiBase: string }> {
    const { clientId, clientSecret, apiBase } = await this.getCredentials();
    const now = this.nowFn();
    if (this.cachedToken && this.cachedToken.expiresAt > now + 30_000) {
      return { token: this.cachedToken.value, apiBase };
    }

    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const res = await this.fetchFn(`${apiBase}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    });
    if (!res.ok) {
      throw new PaymentProviderError(502, `PayPal auth failed: ${res.status} ${await res.text()}`);
    }
    const data = (await res.json()) as { access_token: string; expires_in: number };
    this.cachedToken = { value: data.access_token, expiresAt: now + data.expires_in * 1000 };
    return { token: this.cachedToken.value, apiBase };
  }

  public async payPalFetch(apiPath: string, init: RequestInit = {}): Promise<Response> {
    const first = await this.getAccessToken();
    const doFetch = (authToken: string, base: string) =>
      this.fetchFn(`${base}${apiPath}`, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(this.fetchTimeoutMs),
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });

    let res = await doFetch(first.token, first.apiBase);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      this.resetCache();
      const refreshed = await this.getAccessToken();
      res = await doFetch(refreshed.token, refreshed.apiBase);
    }
    return res;
  }

  public async getPublicConfig(): Promise<PublicPaymentConfig> {
    const secretArn = this.secretArnOverride ?? process.env.PAYPAL_SECRET_ARN;
    if (!secretArn) {
      return { provider: this.name, configured: false, paypalClientId: null };
    }
    const raw = await this.getRawCredentials();
    const clientId = isConfiguredValue(raw.clientId) ? raw.clientId : null;
    return {
      provider: this.name,
      configured: clientId !== null,
      paypalClientId: clientId,
    };
  }

  public async createOrder(input: CreatePaymentOrderInput): Promise<CreatedPaymentOrder> {
    const headers: Record<string, string> = {};
    if (input.idempotencyKey) {
      headers["PayPal-Request-Id"] = input.idempotencyKey;
    }

    const res = await this.payPalFetch("/v2/checkout/orders", {
      method: "POST",
      headers,
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: input.offerId,
            description: input.description.slice(0, 127),
            amount: { currency_code: input.currency, value: input.amountValue },
          },
        ],
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      console.error("PayPal create order failed", res.status, text);
      throw new PaymentProviderError(502, "Payment provider error");
    }

    const data = (await res.json()) as { id: string; status: string };
    return { orderId: data.id, status: data.status };
  }

  public async captureOrder(orderId: string): Promise<CapturedPaymentOrder> {
    if (!isValidOrderId(orderId)) {
      throw new PaymentProviderError(400, "Invalid orderId");
    }

    const encodedId = encodeURIComponent(orderId);
    let data: PayPalOrderApiResponse | null = null;

    const captureRes = await this.payPalFetch(`/v2/checkout/orders/${encodedId}/capture`, {
      method: "POST",
      headers: { "PayPal-Request-Id": `capture-${orderId}` },
    });

    if (captureRes.ok) {
      data = (await captureRes.json()) as PayPalOrderApiResponse;
    } else {
      const errorText = await captureRes.text();
      if (captureRes.status === 422 || errorText.includes("ORDER_ALREADY_CAPTURED")) {
        const getRes = await this.payPalFetch(`/v2/checkout/orders/${encodedId}`);
        if (getRes.ok) {
          data = (await getRes.json()) as PayPalOrderApiResponse;
        }
      }
      if (!data) {
        console.error("PayPal capture failed", captureRes.status, errorText);
        throw new PaymentProviderError(502, "Payment capture failed");
      }
    }

    const unit = data.purchase_units?.[0];
    const paidCapture = unit?.payments?.captures?.[0];
    return {
      orderId: data.id,
      status: data.status,
      captureStatus: paidCapture?.status,
      amountValue: paidCapture?.amount?.value,
      amountCurrency: paidCapture?.amount?.currency_code,
      payerEmail: data.payer?.email_address,
      offerId: unit?.reference_id,
    };
  }
}

export function createPayPalProvider(deps: PayPalProviderDeps = {}): PayPalPaymentProvider {
  return new PayPalPaymentProvider(deps);
}

export const defaultPayPalProvider = new PayPalPaymentProvider();

export function _resetPayPalCacheForTesting(): void {
  defaultPayPalProvider.resetCache();
}

export function payPalFetch(apiPath: string, init: RequestInit = {}): Promise<Response> {
  return defaultPayPalProvider.payPalFetch(apiPath, init);
}
