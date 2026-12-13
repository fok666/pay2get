import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { randomUUID } from "node:crypto";
import { DeleteCommand, GetCommand, PutCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, OFFERS_TABLE } from "../common/ddb";
import { badRequest, json, noContent, notFound, parseJsonBody, serverError } from "../common/http";
import { normalizeCurrency, normalizePrice, validateS3Key } from "../common/money";
import type { Offer } from "../common/types";

export interface AdminOffersDeps {
  ddbClient?: Pick<typeof ddb, "send">;
  offersTable?: string;
  uuidFn?: () => string;
  nowFn?: () => number;
}

// All routes here sit behind the API Gateway Cognito authorizer (see CDK construct).
export function createHandler(deps: AdminOffersDeps = {}): APIGatewayProxyHandlerV2 {
  const client = deps.ddbClient ?? ddb;
  const uuidFn = deps.uuidFn ?? randomUUID;
  const nowFn = deps.nowFn ?? (() => Date.now());

  return async (event) => {
    try {
      const tableName = deps.offersTable ?? OFFERS_TABLE;
      const method = event.requestContext.http.method;
      const offerId = event.pathParameters?.offerId;

      if (method === "GET" && !offerId) {
        const offers: Offer[] = [];
        let exclusiveStartKey: Record<string, unknown> | undefined;
        do {
          const res = await client.send(
            new ScanCommand({ TableName: tableName, ExclusiveStartKey: exclusiveStartKey })
          );
          if (res.Items) offers.push(...(res.Items as Offer[]));
          exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
        } while (exclusiveStartKey);

        offers.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
        return json(200, { offers });
      }

      if (method === "GET" && offerId) {
        const res = await client.send(new GetCommand({ TableName: tableName, Key: { offerId } }));
        if (!res.Item) return notFound();
        return json(200, res.Item);
      }

      if (method === "POST") {
        const parseResult = parseJsonBody<Record<string, unknown>>(event.body);
        if (!parseResult.ok) return parseResult.response;
        const body = parseResult.data;

        if (typeof body.title !== "string" || body.title.trim().length === 0) {
          return badRequest("title must be a non-empty string");
        }
        if (body.description !== undefined && typeof body.description !== "string") {
          return badRequest("description must be a string");
        }
        if (body.active !== undefined && typeof body.active !== "boolean") {
          return badRequest("active must be a boolean");
        }

        const currencyRes = normalizeCurrency(body.priceCurrency);
        if (!currencyRes.ok) return badRequest(currencyRes.error);

        const priceRes = normalizePrice(body.priceValue, currencyRes.value);
        if (!priceRes.ok) return badRequest(priceRes.error);

        const s3KeyRes = validateS3Key(body.s3Key);
        if (!s3KeyRes.ok) return badRequest(s3KeyRes.error);

        const now = new Date(nowFn()).toISOString();
        const offer: Offer = {
          offerId: uuidFn(),
          title: body.title.trim(),
          description: typeof body.description === "string" ? body.description.trim() : "",
          priceValue: priceRes.value,
          priceCurrency: currencyRes.value,
          s3Key: s3KeyRes.value,
          active: body.active !== false,
          createdAt: now,
          updatedAt: now,
        };
        await client.send(new PutCommand({ TableName: tableName, Item: offer }));
        return json(201, offer);
      }

      if (method === "PUT" && offerId) {
        const parseResult = parseJsonBody<Record<string, unknown>>(event.body);
        if (!parseResult.ok) return parseResult.response;
        const body = parseResult.data;

        const sets: string[] = [];
        const values: Record<string, unknown> = {};
        const names: Record<string, string> = {};

        if (body.title !== undefined) {
          if (typeof body.title !== "string" || body.title.trim().length === 0) {
            return badRequest("title must be a non-empty string");
          }
          sets.push("#title = :title");
          names["#title"] = "title";
          values[":title"] = body.title.trim();
        }

        if (body.description !== undefined) {
          if (typeof body.description !== "string") {
            return badRequest("description must be a string");
          }
          sets.push("#description = :description");
          names["#description"] = "description";
          values[":description"] = body.description.trim();
        }

        if (body.active !== undefined) {
          if (typeof body.active !== "boolean") {
            return badRequest("active must be a boolean");
          }
          sets.push("#active = :active");
          names["#active"] = "active";
          values[":active"] = body.active;
        }

        if (body.s3Key !== undefined) {
          const s3KeyRes = validateS3Key(body.s3Key);
          if (!s3KeyRes.ok) return badRequest(s3KeyRes.error);
          sets.push("#s3Key = :s3Key");
          names["#s3Key"] = "s3Key";
          values[":s3Key"] = s3KeyRes.value;
        }

        let targetCurrency: string | undefined;
        if (body.priceCurrency !== undefined) {
          const currencyRes = normalizeCurrency(body.priceCurrency);
          if (!currencyRes.ok) return badRequest(currencyRes.error);
          targetCurrency = currencyRes.value;
          sets.push("#priceCurrency = :priceCurrency");
          names["#priceCurrency"] = "priceCurrency";
          values[":priceCurrency"] = targetCurrency;
        }

        if (body.priceValue !== undefined) {
          if (!targetCurrency) {
            const existingRes = await client.send(
              new GetCommand({ TableName: tableName, Key: { offerId } })
            );
            const existing = existingRes.Item as Offer | undefined;
            if (!existing) return notFound("Offer not found");
            targetCurrency = existing.priceCurrency;
          }
          const priceRes = normalizePrice(body.priceValue, targetCurrency);
          if (!priceRes.ok) return badRequest(priceRes.error);
          sets.push("#priceValue = :priceValue");
          names["#priceValue"] = "priceValue";
          values[":priceValue"] = priceRes.value;
        }

        if (sets.length === 0) return badRequest("No updatable fields provided");

        sets.push("#updatedAt = :updatedAt");
        names["#updatedAt"] = "updatedAt";
        values[":updatedAt"] = new Date(nowFn()).toISOString();

        const updateRes = await client.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { offerId },
            UpdateExpression: `SET ${sets.join(", ")}`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
            ConditionExpression: "attribute_exists(offerId)",
            ReturnValues: "ALL_NEW",
          })
        );
        return json(200, updateRes.Attributes);
      }

      if (method === "DELETE" && offerId) {
        await client.send(
          new DeleteCommand({
            TableName: tableName,
            Key: { offerId },
            ConditionExpression: "attribute_exists(offerId)",
          })
        );
        return noContent();
      }

      return badRequest("Unsupported route");
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
        return notFound("Offer not found");
      }
      return serverError(err);
    }
  };
}

export const handler: APIGatewayProxyHandlerV2 = createHandler();
