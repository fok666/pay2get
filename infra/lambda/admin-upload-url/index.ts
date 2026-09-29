import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { randomUUID } from "node:crypto";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { badRequest, json, parseJsonBody, serverError } from "../common/http";

const s3 = new S3Client({});
const CONTENT_BUCKET = process.env.CONTENT_BUCKET ?? "";

// Behind the Cognito authorizer: lets an admin upload a PDF directly to the
// private content bucket without the file ever passing through a Lambda.
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const parseResult = parseJsonBody<{ fileName?: string; contentType?: string }>(event.body);
    if (!parseResult.ok) return parseResult.response;
    const { fileName, contentType = "application/pdf" } = parseResult.data;
    if (!fileName) return badRequest("fileName is required");

    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const s3Key = `content/${randomUUID()}-${safeName}`;

    const uploadUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket: CONTENT_BUCKET, Key: s3Key, ContentType: contentType }),
      { expiresIn: 300 }
    );

    return json(200, { uploadUrl, s3Key });
  } catch (err) {
    return serverError(err);
  }
};
