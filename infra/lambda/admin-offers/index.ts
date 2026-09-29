import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { randomUUID } from "node:crypto";
import { DeleteCommand, GetCommand, PutCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, OFFERS_TABLE } from "../common/ddb";
import { badRequest, json, notFound, parseJsonBody, serverError } from "../common/http";
import type { Offer } from "../common/types";

const PRICE_REGEX = /^\d+(\.\d{1,2})?$/;
const CURRENCY_REGEX = /^[A-Z]{3}$/;

function validateOfferInput(input: {
  priceValue?: unknown;
  priceCurrency?: unknown;
  s3Key?: unknown;
}): string | null {
  if (input.priceValue !== undefined) {
    const val = String(input.priceValue).trim();
    if (!PRICE_REGEX.test(val) || Number(val) <= 0) {
      return "priceValue must be a positive number with at most 2 decimal places (e.g. '9.99')";
    }
  }
  if (input.priceCurrency !== undefined) {
    const cur = String(input.priceCurrency).trim().toUpperCase();
    if (!CURRENCY_REGEX.test(cur)) {
      return "priceCurrency must be a 3-letter uppercase ISO currency code (e.g. 'USD')";
    }
  }
  if (input.s3Key !== undefined) {
    const key = String(input.s3Key).trim();
    if (!key || !key.startsWith("content/")) {
      return "s3Key must be a valid path starting with 'content/'";
    }
  }
  return null;
}

// All routes here sit behind the API Gateway Cognito authorizer (see CDK stack),
// so no additional auth check is needed inside the handler.
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const offerId = event.pathParameters?.offerId;

    if (method === "GET" && !offerId) {
      const res = await ddb.send(new ScanCommand({ TableName: OFFERS_TABLE }));
      return json(200, { offers: res.Items ?? [] });
    }

    if (method === "GET" && offerId) {
      const res = await ddb.send(new GetCommand({ TableName: OFFERS_TABLE, Key: { offerId } }));
      if (!res.Item) return notFound();
      return json(200, res.Item);
    }

    if (method === "POST") {
      const parseResult = parseJsonBody<Record<string, unknown>>(event.body);
      if (!parseResult.ok) return parseResult.response;
      const body = parseResult.data;

      const { title, description, priceValue, priceCurrency, s3Key } = body;
      if (!title || priceValue === undefined || !priceCurrency || !s3Key) {
        return badRequest("title, priceValue, priceCurrency and s3Key are required");
      }

      const validationError = validateOfferInput({ priceValue, priceCurrency, s3Key });
      if (validationError) return badRequest(validationError);

      const now = new Date().toISOString();
      const offer: Offer = {
        offerId: randomUUID(),
        title: String(title).trim(),
        description: description ? String(description).trim() : "",
        priceValue: String(priceValue).trim(),
        priceCurrency: String(priceCurrency).trim().toUpperCase(),
        s3Key: String(s3Key).trim(),
        active: body.active !== false,
        createdAt: now,
        updatedAt: now,
      };
      await ddb.send(new PutCommand({ TableName: OFFERS_TABLE, Item: offer }));
      return json(201, offer);
    }

    if (method === "PUT" && offerId) {
      const parseResult = parseJsonBody<Record<string, unknown>>(event.body);
      if (!parseResult.ok) return parseResult.response;
      const body = parseResult.data;

      const validationError = validateOfferInput(body);
      if (validationError) return badRequest(validationError);

      const allowed = ["title", "description", "priceValue", "priceCurrency", "s3Key", "active"] as const;
      const sets: string[] = [];
      const values: Record<string, unknown> = {};
      const names: Record<string, string> = {};
      for (const field of allowed) {
        if (body[field] === undefined) continue;
        sets.push(`#${field} = :${field}`);
        names[`#${field}`] = field;
        if (field === "priceValue") {
          values[`:${field}`] = String(body[field]).trim();
        } else if (field === "priceCurrency") {
          values[`:${field}`] = String(body[field]).trim().toUpperCase();
        } else if (field === "title" || field === "s3Key") {
          values[`:${field}`] = String(body[field]).trim();
        } else {
          values[`:${field}`] = body[field];
        }
      }
      if (sets.length === 0) return badRequest("No updatable fields provided");
      sets.push("#updatedAt = :updatedAt");
      names["#updatedAt"] = "updatedAt";
      values[":updatedAt"] = new Date().toISOString();

      await ddb.send(
        new UpdateCommand({
          TableName: OFFERS_TABLE,
          Key: { offerId },
          UpdateExpression: `SET ${sets.join(", ")}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ConditionExpression: "attribute_exists(offerId)",
        })
      );
      const res = await ddb.send(new GetCommand({ TableName: OFFERS_TABLE, Key: { offerId } }));
      return json(200, res.Item);
    }

    if (method === "DELETE" && offerId) {
      await ddb.send(new DeleteCommand({ TableName: OFFERS_TABLE, Key: { offerId } }));
      return json(204, {});
    }

    return badRequest("Unsupported route");
  } catch (err: any) {
    if (err?.name === "ConditionalCheckFailedException") return notFound("Offer not found");
    return serverError(err);
  }
};
