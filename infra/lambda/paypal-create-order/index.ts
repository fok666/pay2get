import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, OFFERS_TABLE, ORDERS_TABLE } from "../common/ddb";
import { payPalFetch } from "../common/paypal";
import { badRequest, json, notFound, parseJsonBody, serverError } from "../common/http";
import type { Offer, OrderRecord } from "../common/types";

const PENDING_ORDER_RETENTION_SECONDS = 60 * 60 * 24; // 24h TTL cleans up abandoned checkouts for free

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const parseResult = parseJsonBody<{ offerId?: string }>(event.body);
    if (!parseResult.ok) return parseResult.response;
    const { offerId } = parseResult.data;
    if (!offerId) return badRequest("offerId is required");

    // Price is always re-read from DynamoDB server-side; the client can never
    // influence the charged amount.
    const res = await ddb.send(new GetCommand({ TableName: OFFERS_TABLE, Key: { offerId } }));
    const offer = res.Item as Offer | undefined;
    if (!offer || !offer.active) return notFound("Offer not found");

    const ppRes = await payPalFetch("/v2/checkout/orders", {
      method: "POST",
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: offer.offerId,
            description: offer.title.slice(0, 127),
            amount: { currency_code: offer.priceCurrency, value: offer.priceValue },
          },
        ],
      }),
    });

    if (!ppRes.ok) {
      const text = await ppRes.text();
      console.error("PayPal create order failed", ppRes.status, text);
      return json(502, { message: "Payment provider error" });
    }

    const order = (await ppRes.json()) as { id: string; status: string };

    // Lock in the order details at checkout initiation to protect in-flight purchases
    // against mid-checkout price or catalog changes.
    const now = new Date();
    const orderRecord: OrderRecord = {
      orderId: order.id,
      offerId: offer.offerId,
      status: "CREATED",
      amountValue: offer.priceValue,
      amountCurrency: offer.priceCurrency,
      createdAt: now.toISOString(),
      downloadCount: 0,
      ttl: Math.floor(now.getTime() / 1000) + PENDING_ORDER_RETENTION_SECONDS,
    };
    await ddb.send(new PutCommand({ TableName: ORDERS_TABLE, Item: orderRecord }));

    return json(201, { orderId: order.id, status: order.status });
  } catch (err) {
    return serverError(err);
  }
};
