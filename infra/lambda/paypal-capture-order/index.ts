import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, ORDERS_TABLE } from "../common/ddb";
import { badRequest, json, notFound, parseJsonBody, serverError } from "../common/http";
import { amountsMatch, isValidOrderId } from "../common/money";
import type { PaymentProvider } from "../common/payment-provider";
import { defaultPayPalProvider, PaymentProviderError } from "../common/paypal";
import type { OrderRecord } from "../common/types";

export interface CaptureOrderDeps {
  ddbClient?: Pick<typeof ddb, "send">;
  ordersTable?: string;
  paymentProvider?: Pick<PaymentProvider, "captureOrder">;
  publicApiBaseUrl?: string;
  orderRetentionDays?: number;
  nowFn?: () => number;
  onOrderCompleted?: (order: OrderRecord) => Promise<void>;
}

export function createHandler(deps: CaptureOrderDeps = {}): APIGatewayProxyHandlerV2 {
  const client = deps.ddbClient ?? ddb;
  const paymentProvider = deps.paymentProvider ?? defaultPayPalProvider;
  const nowFn = deps.nowFn ?? (() => Date.now());

  return async (event) => {
    try {
      const parseResult = parseJsonBody<{ orderId?: unknown }>(event.body);
      if (!parseResult.ok) return parseResult.response;
      const paypalOrderId = parseResult.data.orderId;
      if (!isValidOrderId(paypalOrderId)) {
        return badRequest("Valid orderId is required");
      }

      const ordersTable = deps.ordersTable ?? ORDERS_TABLE;

      // 1. Verify pre-created order exists before touching the payment provider.
      const existingOrderRes = await client.send(
        new GetCommand({ TableName: ordersTable, Key: { orderId: paypalOrderId } })
      );
      const existingOrder = existingOrderRes.Item as OrderRecord | undefined;
      if (!existingOrder) {
        return notFound("Order not found");
      }

      const requestHost = event.headers?.["x-forwarded-host"] ?? event.requestContext.domainName;
      const requestProto = event.headers?.["x-forwarded-proto"] ?? "https";
      const rawBase =
        deps.publicApiBaseUrl ||
        process.env.PUBLIC_API_BASE_URL ||
        process.env.API_BASE_URL ||
        `${requestProto}://${requestHost}/api`;
      const downloadBase = rawBase.replace(/\/+$/, "");

      if (existingOrder.status === "COMPLETED") {
        return json(200, {
          orderId: existingOrder.orderId,
          downloadUrl: `${downloadBase}/download/${existingOrder.orderId}`,
        });
      }

      // 2. Capture on payment provider (self-heals on ORDER_ALREADY_CAPTURED).
      const capture = await paymentProvider.captureOrder(paypalOrderId);
      if (capture.status !== "COMPLETED") {
        return json(402, { message: `Payment not completed (status: ${capture.status})` });
      }
      if (capture.captureStatus !== "COMPLETED" || !capture.amountValue || !capture.amountCurrency) {
        return json(402, { message: "Payment verification failed" });
      }

      // 3. Defense-in-depth: validate captured amount in minor units against locked OrderRecord.
      if (
        !amountsMatch(
          capture.amountValue,
          capture.amountCurrency,
          existingOrder.amountValue,
          existingOrder.amountCurrency
        )
      ) {
        console.error(
          "Amount mismatch",
          { value: capture.amountValue, currency: capture.amountCurrency },
          existingOrder.amountValue,
          existingOrder.amountCurrency
        );
        return json(402, { message: "Payment amount mismatch" });
      }

      // 4. Transition CREATED -> COMPLETED atomically without resetting downloadCount.
      const rawDays = deps.orderRetentionDays ?? Number(process.env.ORDER_RETENTION_DAYS ?? "30");
      const retentionSeconds =
        (Number.isFinite(rawDays) && rawDays > 0 ? rawDays : 30) * 60 * 60 * 24;
      const nowMs = nowFn();
      const completedAt = new Date(nowMs).toISOString();
      const ttl = Math.floor(nowMs / 1000) + retentionSeconds;

      const setClauses = ["#status = :completed", "completedAt = :completedAt", "#ttl = :ttl"];
      const exprNames: Record<string, string> = {
        "#status": "status",
        "#ttl": "ttl",
      };
      const exprValues: Record<string, unknown> = {
        ":completed": "COMPLETED",
        ":created": "CREATED",
        ":completedAt": completedAt,
        ":ttl": ttl,
      };
      if (capture.payerEmail) {
        setClauses.push("payerEmail = :payerEmail");
        exprValues[":payerEmail"] = capture.payerEmail;
      }

      let completedOrder: OrderRecord;
      try {
        const updateRes = await client.send(
          new UpdateCommand({
            TableName: ordersTable,
            Key: { orderId: existingOrder.orderId },
            UpdateExpression: `SET ${setClauses.join(", ")}`,
            ConditionExpression: "attribute_exists(orderId) AND #status = :created",
            ExpressionAttributeNames: exprNames,
            ExpressionAttributeValues: exprValues,
            ReturnValues: "ALL_NEW",
          })
        );
        completedOrder = (updateRes.Attributes as OrderRecord | undefined) ?? {
          ...existingOrder,
          status: "COMPLETED",
          completedAt,
          payerEmail: capture.payerEmail ?? existingOrder.payerEmail,
          ttl,
        };
      } catch (err: unknown) {
        if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
          const reRead = await client.send(
            new GetCommand({ TableName: ordersTable, Key: { orderId: existingOrder.orderId } })
          );
          const latest = reRead.Item as OrderRecord | undefined;
          if (latest && latest.status === "COMPLETED") {
            return json(200, {
              orderId: latest.orderId,
              downloadUrl: `${downloadBase}/download/${latest.orderId}`,
            });
          }
          return notFound("Order not found");
        }
        throw err;
      }

      if (deps.onOrderCompleted) {
        try {
          await deps.onOrderCompleted(completedOrder);
        } catch (hookErr) {
          console.error("onOrderCompleted hook failed", hookErr);
        }
      }

      return json(200, {
        orderId: existingOrder.orderId,
        downloadUrl: `${downloadBase}/download/${existingOrder.orderId}`,
      });
    } catch (err) {
      if (err instanceof PaymentProviderError) {
        return json(err.statusCode, { message: err.message });
      }
      return serverError(err);
    }
  };
}

export const handler: APIGatewayProxyHandlerV2 = createHandler();
