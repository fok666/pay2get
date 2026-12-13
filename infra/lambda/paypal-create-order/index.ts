import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, OFFERS_TABLE, ORDERS_TABLE } from "../common/ddb";
import { badRequest, json, notFound, parseJsonBody, serverError } from "../common/http";
import { normalizeCurrency, normalizePrice } from "../common/money";
import type { PaymentProvider } from "../common/payment-provider";
import { defaultPayPalProvider, PaymentProviderError } from "../common/paypal";
import type { Offer, OrderRecord } from "../common/types";

export interface CreateOrderDeps {
  ddbClient?: Pick<typeof ddb, "send">;
  offersTable?: string;
  ordersTable?: string;
  paymentProvider?: Pick<PaymentProvider, "createOrder">;
  pendingOrderRetentionHours?: number;
  nowFn?: () => number;
}

export function createHandler(deps: CreateOrderDeps = {}): APIGatewayProxyHandlerV2 {
  const client = deps.ddbClient ?? ddb;
  const paymentProvider = deps.paymentProvider ?? defaultPayPalProvider;
  const nowFn = deps.nowFn ?? (() => Date.now());

  return async (event) => {
    try {
      const parseResult = parseJsonBody<{ offerId?: unknown }>(event.body);
      if (!parseResult.ok) return parseResult.response;
      const rawOfferId = parseResult.data.offerId;
      if (typeof rawOfferId !== "string" || rawOfferId.trim().length === 0) {
        return badRequest("offerId is required");
      }
      const offerId = rawOfferId.trim();

      const offersTable = deps.offersTable ?? OFFERS_TABLE;
      const ordersTable = deps.ordersTable ?? ORDERS_TABLE;

      // Price is always re-read from DynamoDB server-side; the client can never
      // influence the charged amount.
      const res = await client.send(new GetCommand({ TableName: offersTable, Key: { offerId } }));
      const offer = res.Item as Offer | undefined;
      if (!offer || !offer.active) return notFound("Offer not found");

      const currencyRes = normalizeCurrency(offer.priceCurrency);
      if (!currencyRes.ok) {
        return serverError(new Error(`Invalid stored currency for offer ${offer.offerId}`));
      }
      const priceRes = normalizePrice(offer.priceValue, currencyRes.value);
      if (!priceRes.ok) {
        return serverError(new Error(`Invalid stored price for offer ${offer.offerId}`));
      }

      const order = await paymentProvider.createOrder({
        offerId: offer.offerId,
        description: offer.title,
        amountValue: priceRes.value,
        currency: currencyRes.value,
      });

      const rawHours =
        deps.pendingOrderRetentionHours ??
        Number(process.env.PENDING_ORDER_RETENTION_HOURS ?? "24");
      const retentionSeconds =
        (Number.isFinite(rawHours) && rawHours > 0 ? rawHours : 24) * 60 * 60;

      // Lock in price, currency, title, and s3Key at checkout initiation so mid-checkout
      // edits or subsequent offer deletions never break fulfillment.
      const nowMs = nowFn();
      const orderRecord: OrderRecord = {
        orderId: order.orderId,
        offerId: offer.offerId,
        offerTitle: offer.title,
        s3Key: offer.s3Key,
        status: "CREATED",
        amountValue: priceRes.value,
        amountCurrency: currencyRes.value,
        createdAt: new Date(nowMs).toISOString(),
        downloadCount: 0,
        ttl: Math.floor(nowMs / 1000) + retentionSeconds,
      };
      await client.send(new PutCommand({ TableName: ordersTable, Item: orderRecord }));

      return json(201, { orderId: order.orderId, status: order.status });
    } catch (err) {
      if (err instanceof PaymentProviderError) {
        return json(err.statusCode, { message: err.message });
      }
      return serverError(err);
    }
  };
}

export const handler: APIGatewayProxyHandlerV2 = createHandler();
