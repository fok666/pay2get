import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ddb, OFFERS_TABLE, ORDERS_TABLE } from "../common/ddb";
import { badRequest, json, notFound, serverError } from "../common/http";
import type { Offer, OrderRecord } from "../common/types";

const s3 = new S3Client({});
const CONTENT_BUCKET = process.env.CONTENT_BUCKET ?? "";
const PRESIGN_EXPIRY_SECONDS = 300; // link generated fresh on each request, so a short TTL is fine
const MAX_DOWNLOADS = Number(process.env.MAX_DOWNLOADS ?? "5");

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const orderId = event.pathParameters?.orderId;
    if (!orderId) return badRequest("orderId is required");

    const orderRes = await ddb.send(new GetCommand({ TableName: ORDERS_TABLE, Key: { orderId } }));
    const order = orderRes.Item as OrderRecord | undefined;
    if (!order || order.status !== "COMPLETED") return notFound("Order not found or not paid");

    const offerRes = await ddb.send(new GetCommand({ TableName: OFFERS_TABLE, Key: { offerId: order.offerId } }));
    const offer = offerRes.Item as Offer | undefined;
    if (!offer) return notFound("Content no longer available");

    // Atomic conditional increment: eliminates race conditions across concurrent requests
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: ORDERS_TABLE,
          Key: { orderId },
          UpdateExpression: "ADD downloadCount :one",
          ConditionExpression:
            "attribute_exists(orderId) AND #status = :completed AND (attribute_not_exists(downloadCount) OR downloadCount < :maxDownloads)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":one": 1,
            ":completed": "COMPLETED",
            ":maxDownloads": MAX_DOWNLOADS,
          },
        })
      );
    } catch (err: any) {
      if (err?.name === "ConditionalCheckFailedException") {
        return json(410, { message: "Download limit reached for this purchase" });
      }
      throw err;
    }

    // Friendly filename for download prompt instead of raw S3 UUID
    const safeTitle = (offer.title || "download")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 60);
    const filename = safeTitle.endsWith(".pdf") ? safeTitle : `${safeTitle}.pdf`;

    const url = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: CONTENT_BUCKET,
        Key: offer.s3Key,
        ResponseContentDisposition: `attachment; filename="${filename}"`,
      }),
      { expiresIn: PRESIGN_EXPIRY_SECONDS }
    );

    return {
      statusCode: 302,
      headers: { Location: url },
      body: "",
    };
  } catch (err) {
    return serverError(err);
  }
};
