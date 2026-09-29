import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

// Reused across warm invocations; each Lambda still scales to zero when idle.
const client = new DynamoDBClient({});
export const ddb = DynamoDBDocumentClient.from(client, {
  marshallOptions: { removeUndefinedValues: true },
});

export const OFFERS_TABLE = process.env.OFFERS_TABLE ?? "";
export const ORDERS_TABLE = process.env.ORDERS_TABLE ?? "";
