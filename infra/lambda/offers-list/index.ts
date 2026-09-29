import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, OFFERS_TABLE } from "../common/ddb";
import { json, serverError } from "../common/http";
import { toPublicOffer, type Offer } from "../common/types";

export const handler: APIGatewayProxyHandlerV2 = async () => {
  try {
    // Small catalog PoC: a full scan with a filter is fine. For scale, switch to a
    // GSI on `active` with a Query.
    const res = await ddb.send(
      new ScanCommand({
        TableName: OFFERS_TABLE,
        FilterExpression: "active = :active",
        ExpressionAttributeValues: { ":active": true },
      })
    );
    const offers = (res.Items ?? []) as Offer[];
    return json(200, { offers: offers.map(toPublicOffer) });
  } catch (err) {
    return serverError(err);
  }
};
