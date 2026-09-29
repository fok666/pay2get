import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const smClient = new SecretsManagerClient({});
const FETCH_TIMEOUT_MS = 7_000;

let cachedToken: { value: string; expiresAt: number } | null = null;
let cachedCreds: { clientId: string; clientSecret: string; apiBase: string } | null = null;

export function _resetPayPalCacheForTesting() {
  cachedToken = null;
  cachedCreds = null;
}

async function getCredentials() {
  if (cachedCreds) return cachedCreds;
  const secretArn = process.env.PAYPAL_SECRET_ARN;
  if (!secretArn) throw new Error("PAYPAL_SECRET_ARN not configured");
  const res = await smClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const parsed = JSON.parse(res.SecretString ?? "{}");
  cachedCreds = {
    clientId: parsed.clientId,
    clientSecret: parsed.clientSecret,
    apiBase: parsed.apiBase ?? "https://api-m.sandbox.paypal.com",
  };
  return cachedCreds;
}

async function getAccessToken(): Promise<{ token: string; apiBase: string }> {
  const { clientId, clientSecret, apiBase } = await getCredentials();
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now + 30_000) {
    return { token: cachedToken.value, apiBase };
  }
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch(`${apiBase}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`PayPal auth failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: data.access_token, expiresAt: now + data.expires_in * 1000 };
  return { token: cachedToken.value, apiBase };
}

export async function payPalFetch(path: string, init: RequestInit = {}): Promise<Response> {
  let { token, apiBase } = await getAccessToken();
  const signal = init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const doFetch = (authToken: string) =>
    fetch(`${apiBase}${path}`, {
      ...init,
      signal,
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });

  let res = await doFetch(token);
  // Auto-retry once on 401 if token was expired server-side
  if (res.status === 401 && cachedToken) {
    cachedToken = null;
    const refreshed = await getAccessToken();
    res = await doFetch(refreshed.token);
  }
  return res;
}
