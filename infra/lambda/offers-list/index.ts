import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, OFFERS_TABLE } from "../common/ddb";
import { json, serverError } from "../common/http";
import { toPublicOffer, type Offer } from "../common/types";

export interface OffersListDeps {
  ddbClient?: Pick<typeof ddb, "send">;
  offersTable?: string;
}

export function createHandler(deps: OffersListDeps = {}): APIGatewayProxyHandlerV2 {
  const client = deps.ddbClient ?? ddb;

  return async () => {
    try {
      const tableName = deps.offersTable ?? OFFERS_TABLE;
      const offers: Offer[] = [];
      let exclusiveStartKey: Record<string, unknown> | undefined;

      do {
        const res = await client.send(
          new ScanCommand({
            TableName: tableName,
            FilterExpression: "active = :active",
            ExpressionAttributeValues: { ":active": true },
            ExclusiveStartKey: exclusiveStartKey,
          })
        );
        if (res.Items) {
          offers.push(...(res.Items as Offer[]));
        }
        exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
      } while (exclusiveStartKey);

      offers.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
      return json(200, { offers: offers.map(toPublicOffer) });
    } catch (err) {
      return serverError(err);
    }
  };
}

export const handler: APIGatewayProxyHandlerV2 = createHandler();
