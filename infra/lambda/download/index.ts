import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ddb, OFFERS_TABLE, ORDERS_TABLE } from "../common/ddb";
import { badRequest, json, notFound, serverError } from "../common/http";
import { buildDownloadFilename, isValidOrderId } from "../common/money";
import type { Offer, OrderRecord } from "../common/types";

const defaultS3 = new S3Client({});
const PRESIGN_EXPIRY_SECONDS = 300; // link generated fresh on each request

export interface DownloadDeps {
  ddbClient?: Pick<typeof ddb, "send">;
  s3Client?: S3Client;
  getSignedUrlFn?: typeof getSignedUrl;
  offersTable?: string;
  ordersTable?: string;
  contentBucket?: string;
  maxDownloads?: number;
  nowFn?: () => number;
}

export function createHandler(deps: DownloadDeps = {}): APIGatewayProxyHandlerV2 {
  const client = deps.ddbClient ?? ddb;
  const s3Client = deps.s3Client ?? defaultS3;
  const signUrl = deps.getSignedUrlFn ?? getSignedUrl;
  const nowFn = deps.nowFn ?? (() => Date.now());

  return async (event) => {
    try {
      const orderId = event.pathParameters?.orderId;
      if (!isValidOrderId(orderId)) return badRequest("Valid orderId is required");

      const ordersTable = deps.ordersTable ?? ORDERS_TABLE;
      const offersTable = deps.offersTable ?? OFFERS_TABLE;
      const contentBucket = deps.contentBucket ?? process.env.CONTENT_BUCKET ?? "";
      const rawMax = deps.maxDownloads ?? Number(process.env.MAX_DOWNLOADS ?? "5");
      const maxDownloads = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 5;

      const orderRes = await client.send(new GetCommand({ TableName: ordersTable, Key: { orderId } }));
      const order = orderRes.Item as OrderRecord | undefined;
      if (!order || order.status !== "COMPLETED") return notFound("Order not found or not paid");

      const nowSeconds = Math.floor(nowFn() / 1000);
      if (typeof order.ttl === "number" && order.ttl <= nowSeconds) {
        return json(410, { message: "Download link has expired" });
      }

      // Prefer snapshotted s3Key/offerTitle so deleting or editing an offer never
      // breaks fulfillment for already-paid buyers; fall back to OffersTable for older orders.
      let s3Key = order.s3Key;
      let offerTitle = order.offerTitle;
      if (!s3Key) {
        const offerRes = await client.send(
          new GetCommand({ TableName: offersTable, Key: { offerId: order.offerId } })
        );
        const offer = offerRes.Item as Offer | undefined;
        if (!offer) return notFound("Content no longer available");
        s3Key = offer.s3Key;
        offerTitle = offerTitle ?? offer.title;
      }

      // Atomic conditional increment eliminates concurrent download race conditions.
      try {
        await client.send(
          new UpdateCommand({
            TableName: ordersTable,
            Key: { orderId },
            UpdateExpression: "ADD downloadCount :one",
            ConditionExpression:
              "attribute_exists(orderId) AND #status = :completed AND (attribute_not_exists(downloadCount) OR downloadCount < :maxDownloads)",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
              ":one": 1,
              ":completed": "COMPLETED",
              ":maxDownloads": maxDownloads,
            },
          })
        );
      } catch (err: unknown) {
        if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
          return json(410, { message: "Download limit reached for this purchase" });
        }
        throw err;
      }

      const filename = buildDownloadFilename(offerTitle, s3Key);

      const url = await signUrl(
        s3Client,
        new GetObjectCommand({
          Bucket: contentBucket,
          Key: s3Key,
          ResponseContentDisposition: `attachment; filename="${filename}"`,
        }),
        { expiresIn: PRESIGN_EXPIRY_SECONDS }
      );

      return {
        statusCode: 302,
        headers: {
          Location: url,
          "Cache-Control": "no-store",
        },
        body: "",
      };
    } catch (err) {
      return serverError(err);
    }
  };
}

export const handler: APIGatewayProxyHandlerV2 = createHandler();
