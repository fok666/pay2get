import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, OFFERS_TABLE, ORDERS_TABLE } from "../common/ddb";
import { payPalFetch } from "../common/paypal";
import { badRequest, json, notFound, parseJsonBody, serverError } from "../common/http";
import type { Offer, OrderRecord } from "../common/types";

const ORDER_RETENTION_SECONDS = 60 * 60 * 24 * 30; // 30 days; DynamoDB TTL purges the record after

interface PayPalOrderResponse {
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

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const parseResult = parseJsonBody<{ orderId?: string }>(event.body);
    if (!parseResult.ok) return parseResult.response;
    const paypalOrderId = parseResult.data.orderId;
    if (!paypalOrderId) return badRequest("orderId is required");

    // 1. Idempotency Check: if this order is already COMPLETED in DynamoDB, return immediately
    const existingOrderRes = await ddb.send(
      new GetCommand({ TableName: ORDERS_TABLE, Key: { orderId: paypalOrderId } })
    );
    const existingOrder = existingOrderRes.Item as OrderRecord | undefined;

    const requestHost = event.headers?.["x-forwarded-host"] ?? event.requestContext.domainName;
    const requestProto = event.headers?.["x-forwarded-proto"] ?? "https";
    const downloadBase = process.env.API_BASE_URL || `${requestProto}://${requestHost}/api`;

    if (existingOrder && existingOrder.status === "COMPLETED") {
      return json(200, {
        orderId: existingOrder.orderId,
        downloadUrl: `${downloadBase}/download/${existingOrder.orderId}`,
      });
    }

    // 2. Capture on PayPal (with self-healing fallback if already captured)
    let capture: PayPalOrderResponse | null = null;
    const captureRes = await payPalFetch(`/v2/checkout/orders/${paypalOrderId}/capture`, {
      method: "POST",
    });

    if (captureRes.ok) {
      capture = (await captureRes.json()) as PayPalOrderResponse;
    } else {
      const errorText = await captureRes.text();
      // Self-healing recovery: if already captured on PayPal due to previous retry/drop,
      // fetch the existing order status directly instead of failing.
      if (captureRes.status === 422 || errorText.includes("ORDER_ALREADY_CAPTURED")) {
        const getRes = await payPalFetch(`/v2/checkout/orders/${paypalOrderId}`);
        if (getRes.ok) {
          capture = (await getRes.json()) as PayPalOrderResponse;
        }
      }

      if (!capture) {
        console.error("PayPal capture failed", captureRes.status, errorText);
        return json(502, { message: "Payment capture failed" });
      }
    }

    if (capture.status !== "COMPLETED") {
      return json(402, { message: `Payment not completed (status: ${capture.status})` });
    }

    const unit = capture.purchase_units?.[0];
    const offerId = unit?.reference_id ?? existingOrder?.offerId;
    const paidCapture = unit?.payments?.captures?.[0];
    if (!offerId || !paidCapture || paidCapture.status !== "COMPLETED") {
      return json(402, { message: "Payment verification failed" });
    }

    // 3. Defense-in-depth: Validate captured price against the pre-locked OrderRecord
    // (fallback to OffersTable if pre-order was not cached)
    let expectedPrice = existingOrder?.amountValue;
    let expectedCurrency = existingOrder?.amountCurrency;

    if (!expectedPrice || !expectedCurrency) {
      const offerRes = await ddb.send(new GetCommand({ TableName: OFFERS_TABLE, Key: { offerId } }));
      const offer = offerRes.Item as Offer | undefined;
      if (!offer) return notFound("Offer no longer available");
      expectedPrice = offer.priceValue;
      expectedCurrency = offer.priceCurrency;
    }

    if (
      paidCapture.amount.value !== expectedPrice ||
      paidCapture.amount.currency_code !== expectedCurrency
    ) {
      console.error("Amount mismatch", paidCapture.amount, expectedPrice, expectedCurrency);
      return json(402, { message: "Payment amount mismatch" });
    }

    // 4. Save COMPLETED order with 30-day retention
    const now = new Date();
    const order: OrderRecord = {
      orderId: capture.id,
      offerId,
      status: "COMPLETED",
      amountValue: paidCapture.amount.value,
      amountCurrency: paidCapture.amount.currency_code,
      payerEmail: capture.payer?.email_address,
      createdAt: existingOrder?.createdAt ?? now.toISOString(),
      completedAt: now.toISOString(),
      downloadCount: existingOrder?.downloadCount ?? 0,
      ttl: Math.floor(now.getTime() / 1000) + ORDER_RETENTION_SECONDS,
    };
    await ddb.send(new PutCommand({ TableName: ORDERS_TABLE, Item: order }));

    return json(200, {
      orderId: capture.id,
      downloadUrl: `${downloadBase}/download/${capture.id}`,
    });
  } catch (err) {
    return serverError(err);
  }
};
