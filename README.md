# Pay-to-Download

A complete, serverless "pay with PayPal, get a download link" application and
reusable AWS CDK construct. Every component is pay-per-use — **nothing runs (or
costs money) when there's no traffic.**

## Architecture

```
Browser (storefront / admin) --- CloudFront + S3 (optional static site) ---
        |
        | same-origin /api/* fetch() (or direct API for headless mode)
        v
API Gateway (HTTP API, rate/burst throttled)
  GET  /api/config                   -> PublicConfigFn       (public, PayPal client id + maxDownloads)
  GET  /api/offers                   -> OffersListFn         (public)
  POST /api/paypal/orders            -> PayPalCreateOrderFn  (public)
  POST /api/paypal/orders/capture    -> PayPalCaptureOrderFn (public)
  GET  /api/download/{orderId}       -> DownloadFn           (public, 302 to presigned S3 URL)
  GET/POST       /api/admin/offers       -> AdminOffersFn    (Cognito JWT-protected)
  GET/PUT/DELETE /api/admin/offers/{id}  -> AdminOffersFn    (Cognito JWT-protected)
  POST           /api/admin/uploads      -> AdminUploadUrlFn (Cognito JWT-protected, presigned PUT)

DynamoDB: OffersTable (catalog), OrdersTable (orders + snapshotted fulfillment, TTL cleanup)
S3: SiteBucket (optional, CloudFront OAC), ContentBucket (private, downloadable assets)
Secrets Manager: PayPal REST API client id/secret (auto-generated secret; never overwritten on redeploy)
Cognito User Pool: admin sign-in (Hosted UI, Authorization Code + PKCE + state)
```

### Why this stays free/near-free at zero traffic

| Resource | Billing model |
|---|---|
| Lambda (7 functions) | Per-invocation/ms; ARM64, no provisioned concurrency, no VPC/ENIs |
| DynamoDB (2 tables) | `PAY_PER_REQUEST` — no provisioned capacity |
| API Gateway | HTTP API, per-request, stage throttling enabled, no idle cost |
| S3 + CloudFront | Per-GB storage/transfer only (can be omitted via `deployFrontend: false`) |
| Cognito | Free tier covers initial MAUs; $0 with no users active |
| Secrets Manager | Small fixed monthly fee per secret (only non-zero-idle cost) |

No NAT gateways, load balancers, EC2, or RDS anywhere in the stack.

## Payment flow

1. Storefront loads `GET /api/config` (PayPal client id, readiness flag, download cap) and `GET /api/offers` (title, description, normalized price/currency — never the `s3Key`).
2. On "Buy now", `Pay2GetClient` dynamically loads the PayPal JS SDK for the offer's currency. `createOrder` calls `POST /api/paypal/orders` with only the `offerId`; the Lambda re-reads price/currency from DynamoDB server-side, creates the PayPal order, and writes a `CREATED` `OrderRecord` (24-hour TTL by default) snapshotting price, currency, title, and `s3Key`.
3. On approval, `onApprove` calls `POST /api/paypal/orders/capture` with `orderId`. The Lambda verifies the order exists in DynamoDB, captures on PayPal (with `PayPal-Request-Id` and self-healing `ORDER_ALREADY_CAPTURED` fallback), checks minor-unit amount/currency match, and atomically transitions `CREATED` -> `COMPLETED` (30-day TTL by default).
4. The response returns `downloadUrl` (`/api/download/{orderId}`). Each hit validates order completion and TTL, atomically increments `downloadCount` (`ADD downloadCount :1` with `ConditionExpression`), enforces `MAX_DOWNLOADS` (default `5`), and 302-redirects (`Cache-Control: no-store`) to a fresh 5-minute presigned S3 GET URL preserving the uploaded file's extension.

## Standalone deployment (zero code edits)

```bash
cd infra
npm install
npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION>   # first time only
npx cdk deploy
```

You can configure deployments with CDK context flags without editing TypeScript:

```bash
npx cdk deploy \
  -c stage=prod \
  -c removalPolicy=retain \
  -c maxDownloads=5 \
  -c allowedOrigins=https://myblog.example.com
```

Supported context flags in [`infra/bin/app.ts`](infra/bin/app.ts):
- `stage`: `"dev"` (default) or `"prod"`
- `stackName`: CloudFormation stack name (default `"PayToDownloadStack"`)
- `removalPolicy`: `"destroy"` (default) or `"retain"`
- `deployFrontend`: `"true"` (default) or `"false"` (headless API-only)
- `cognitoDomainPrefix`: optional custom Cognito Hosted UI prefix (defaults to a stack-unique prefix derived from `StackId`)
- `paypalSecretArn`: reuse an existing Secrets Manager secret ARN
- `paypalClientId` / `paypalApiBase`: optional overrides
- `allowedOrigins`: comma-separated list of external browser origins for CORS/uploads
- `enableLocalDev`: `"true"` to allow `http://localhost:5173/admin/` Cognito callback URL
- `maxDownloads`: per-order download limit (default `5`)

After the first deploy:

1. **Create an admin user** (self-sign-up is disabled by design):
   ```bash
   aws cognito-idp admin-create-user \
     --user-pool-id <CognitoUserPoolId output> \
     --username admin@example.com \
     --user-attributes Name=email,Value=admin@example.com Name=email_verified,Value=true \
     --temporary-password 'ChangeMe123!'
   ```

2. **Set PayPal credentials** in Secrets Manager (get sandbox credentials from the [PayPal Developer Dashboard](https://developer.paypal.com/dashboard/)):
   ```bash
   aws secretsmanager put-secret-value \
     --secret-id <PayPalSecretArn output> \
     --secret-string '{"clientId":"...","clientSecret":"...","apiBase":"https://api-m.sandbox.paypal.com"}'
   ```
   Switch `apiBase` to `https://api-m.paypal.com` for production. **No manual `config.js` edit or redeploy is required** — the storefront fetches the public `clientId` dynamically from `GET /api/config`, and subsequent `cdk deploy` runs will not overwrite your secret.

3. Visit `SiteUrl` to browse offers and `AdminUrl` to sign in and upload content.

## Adopting & Integrating

### 1. Import `PayToDownload` into your own CDK stack (full or headless)

```ts
import * as cdk from "aws-cdk-lib";
import { PayToDownload } from "./lib";

export class MyProductStack extends cdk.Stack {
  constructor(scope: cdk.App, id: string) {
    super(scope, id);

    // Headless API-only mode for an existing website (e.g. Next.js, Astro, Hugo)
    const pay2get = new PayToDownload(this, "DigitalStore", {
      stage: "prod",
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      deployFrontend: false,
      allowedOrigins: ["https://myblog.example.com"],
      maxDownloads: 5,
    });

    new cdk.CfnOutput(this, "StoreApiUrl", { value: pay2get.publicApiBaseUrl });
  }
}
```

### 2. Integrate from any website with `Pay2GetClient`

Include [`frontend/assets/pay2get-client.js`](frontend/assets/pay2get-client.js) (zero dependencies) and point it at your deployed API base URL:

```html
<script src="/assets/pay2get-client.js"></script>
<script>
  const client = new window.Pay2GetClient({ apiBaseUrl: "https://your-api-url/api" });

  async function mountOffer(offerId, containerSelector) {
    const [config, offers] = await Promise.all([client.getConfig(), client.listOffers()]);
    const offer = offers.find((o) => o.offerId === offerId);
    if (!config.configured || !offer) return;

    const paypal = await client.loadPayPalSdk({
      clientId: config.paypalClientId,
      currency: offer.priceCurrency,
    });

    paypal.Buttons({
      createOrder: async () => (await client.createOrder(offer.offerId)).orderId,
      onApprove: async (data) => {
        const { downloadUrl } = await client.captureOrder(data.orderID);
        window.location.href = downloadUrl;
      },
    }).render(containerSelector);
  }
</script>
```

## Repository layout

```
infra/
  bin/app.ts                       CDK entrypoint (configurable via -c context flags)
  lib/pay-to-download-construct.ts Reusable PayToDownload CDK construct
  lib/pay-to-download-stack.ts     Standalone stack wrapper + CfnOutputs
  lambda/                          Node.js 22 ARM64 handlers + shared domain modules
  test/                            CDK assertions + unit tests for money, PayPal, and handlers
frontend/
  index.html, assets/              Storefront UI + reusable Pay2GetClient module
  admin/                           Cognito PKCE admin UI
```
