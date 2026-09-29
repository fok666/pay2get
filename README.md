# Pay-to-Download PoC

A complete, serverless "pay with PayPal, get a download link" application on
AWS. Every component is pay-per-use — **nothing runs (or costs money) when
there's no traffic.**

## Architecture

```
Browser (storefront)  --- CloudFront + S3 (static site) ---
        |
        | fetch() to HTTP API
        v
API Gateway (HTTP API)
  GET  /offers                       -> OffersListFn        (public)
  POST /paypal/orders                -> PayPalCreateOrderFn  (public)
  POST /paypal/orders/capture        -> PayPalCaptureOrderFn (public)
  GET  /download/{orderId}           -> DownloadFn           (public, 302 to presigned S3 URL)
  GET/POST   /admin/offers           -> AdminOffersFn        (Cognito-protected)
  GET/PUT/DELETE /admin/offers/{id}  -> AdminOffersFn        (Cognito-protected)
  POST /admin/uploads                -> AdminUploadUrlFn     (Cognito-protected, presigned PUT)

DynamoDB: OffersTable (catalog), OrdersTable (paid orders, TTL cleanup)
S3: SiteBucket (public site, via CloudFront OAC), ContentBucket (private, PDFs)
Secrets Manager: PayPal REST API client id/secret
Cognito User Pool: admin sign-in (Hosted UI, Authorization Code + PKCE)
```

### Why this stays free/near-free at zero traffic

| Resource | Billing model |
|---|---|
| Lambda (6 functions) | Per-invocation/ms; no provisioned concurrency, no VPC/ENIs |
| DynamoDB (2 tables) | `PAY_PER_REQUEST` — no provisioned capacity |
| API Gateway | HTTP API, per-request, no idle cost |
| S3 + CloudFront | Per-GB storage/transfer only |
| Cognito | Free tier covers the first tier of MAUs; $0 with no users active |
| Secrets Manager | Small fixed monthly fee per secret (only non-zero-idle cost) |

No NAT gateways, load balancers, EC2, or RDS anywhere in the stack.

## Payment flow

1. Storefront calls `GET /api/offers` (routed through CloudFront, zero CORS preflight) to list active offers (price, title, description — never the S3 key).
2. On "Buy now", the PayPal JS SDK renders Smart Buttons. `createOrder` calls
   `POST /api/paypal/orders` with only the `offerId`; the Lambda re-reads the
   price from DynamoDB server-side, creates a PayPal order via the REST API,
   and writes an initial `CREATED` order record (24-hour TTL) to DynamoDB locking in the price and currency.
3. On approval, `onApprove` calls `POST /api/paypal/orders/capture` with the
   PayPal order id. The Lambda captures the payment (or recovers via PayPal order status if already captured), verifies the captured
   amount/currency against the pre-locked order, and updates the record to `COMPLETED`
   (30-day TTL) in DynamoDB. The capture endpoint is fully idempotent and safely retryable.
4. The response includes a stable `downloadUrl` (`/api/download/{orderId}`).
   Each hit to that endpoint atomically verifies and increments the download counter in DynamoDB (`ADD downloadCount :1` with `ConditionExpression`), enforces the
   configurable per-order download cap (default 5), and 302-redirects to a
   freshly generated 5-minute presigned S3 GET URL with a user-friendly `Content-Disposition` attachment filename — so the link never goes
   stale even if clicked days later, but the underlying file is never public.

## Admin section

`/admin/` is a static page that redirects to the Cognito Hosted UI
(Authorization Code + PKCE, no secrets in the browser). Once signed in, an
admin can:
- Upload a content file directly to the private `ContentBucket` via a
  presigned PUT URL (the file never transits a Lambda).
- Create/edit/delete offers (title, description, price, currency, active
  flag) which are stored in `OffersTable`.

All `/admin/*` API routes are protected by an API Gateway JWT authorizer
backed by the Cognito user pool.

## Deploying

```bash
cd infra
npm install
npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION>   # first time only
npx cdk deploy
```

After the first deploy:

1. **Create an admin user** (self-sign-up is disabled by design):
   ```bash
   aws cognito-idp admin-create-user \
     --user-pool-id <CognitoUserPoolId output> \
     --username admin@example.com \
     --user-attributes Name=email,Value=admin@example.com Name=email_verified,Value=true \
     --temporary-password 'ChangeMe123!'
   ```

2. **Set PayPal credentials** in Secrets Manager (get sandbox credentials from
   the [PayPal Developer Dashboard](https://developer.paypal.com/dashboard/)):
   ```bash
   aws secretsmanager put-secret-value \
     --secret-id <PayPalSecretArn output> \
     --secret-string '{"clientId":"...","clientSecret":"...","apiBase":"https://api-m.sandbox.paypal.com"}'
   ```
   Switch `apiBase` to `https://api-m.paypal.com` for production.

3. **Set the PayPal JS SDK client id** used by the storefront: edit the
   `paypalClientId` value emitted into `config.js` — either redeploy after
   changing the placeholder in `lib/pay-to-download-stack.ts`, or directly
   overwrite `s3://<SiteBucket>/config.js` and invalidate the CloudFront
   cache path `/config.js`.

4. Visit the `SiteUrl` output to browse offers, and `AdminUrl` to log in and
   create your first offer (upload a PDF, set a price, save).

## Repository layout

```
infra/      CDK app (TypeScript) — stack, Lambda source, package.json
frontend/   Static storefront (/) and admin panel (/admin/), deployed to S3/CloudFront
```

## Notes & production hardening ideas

- CORS on the HTTP API and the content bucket is wide-open (`*`) for the PoC;
  tighten to the CloudFront domain once known.
- Consider PayPal webhooks (`/v1/notifications/webhooks`) as a durable
  fallback to capture in case the browser closes before `onApprove` fires.
- `OffersListFn` uses a `Scan` with a filter — fine for a small catalog; add a
  GSI on `active` (or a fixed partition key with offers as sort keys) if the
  catalog grows large.
- Consider AWS WAF on CloudFront/API Gateway for abuse protection at scale.
