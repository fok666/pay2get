import * as path from "node:path";
import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { randomUUID } from "node:crypto";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { badRequest, json, parseJsonBody, serverError } from "../common/http";

const defaultS3 = new S3Client({});
const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB

export interface AdminUploadDeps {
  s3Client?: S3Client;
  getSignedUrlFn?: typeof getSignedUrl;
  contentBucket?: string;
  maxUploadBytes?: number;
  uuidFn?: () => string;
}

function sanitizeUploadFilename(rawName: string): string {
  const trimmed = rawName.trim();
  const rawExt = path.posix.extname(trimmed).replace(/[^a-zA-Z0-9.]/g, "");
  const ext = /^\.[a-zA-Z0-9]{1,10}$/.test(rawExt) ? rawExt : "";
  const basePart = ext ? trimmed.slice(0, -ext.length) : trimmed;
  const safeBase = (basePart.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "") || "file").slice(
    0,
    Math.max(1, 100 - ext.length)
  );
  return `${safeBase}${ext}`;
}

export function createHandler(deps: AdminUploadDeps = {}): APIGatewayProxyHandlerV2 {
  const s3Client = deps.s3Client ?? defaultS3;
  const signUrl = deps.getSignedUrlFn ?? getSignedUrl;
  const uuidFn = deps.uuidFn ?? randomUUID;

  return async (event) => {
    try {
      const parseResult = parseJsonBody<{
        fileName?: unknown;
        contentType?: unknown;
        contentLength?: unknown;
      }>(event.body);
      if (!parseResult.ok) return parseResult.response;

      const { fileName, contentType: rawContentType, contentLength } = parseResult.data;
      if (typeof fileName !== "string" || fileName.trim().length === 0) {
        return badRequest("fileName is required");
      }

      if (
        rawContentType !== undefined &&
        (typeof rawContentType !== "string" || /[\r\n\x00-\x1f\x7f]/.test(rawContentType))
      ) {
        return badRequest("Invalid contentType");
      }
      const contentType =
        typeof rawContentType === "string" && rawContentType.trim().length > 0
          ? rawContentType.trim()
          : "application/octet-stream";

      const rawLimit = deps.maxUploadBytes ?? Number(process.env.MAX_UPLOAD_BYTES ?? DEFAULT_MAX_UPLOAD_BYTES);
      const maxUploadBytes =
        Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_MAX_UPLOAD_BYTES;

      let validatedLength: number | undefined;
      if (contentLength !== undefined) {
        if (
          typeof contentLength !== "number" ||
          !Number.isInteger(contentLength) ||
          contentLength <= 0
        ) {
          return badRequest("contentLength must be a positive integer");
        }
        if (contentLength > maxUploadBytes) {
          return json(413, {
            message: `File exceeds maximum allowed upload size of ${maxUploadBytes} bytes`,
          });
        }
        validatedLength = contentLength;
      }

      const contentBucket = deps.contentBucket ?? process.env.CONTENT_BUCKET ?? "";
      const safeName = sanitizeUploadFilename(fileName);
      const s3Key = `content/${uuidFn()}-${safeName}`;

      const uploadUrl = await signUrl(
        s3Client,
        new PutObjectCommand({
          Bucket: contentBucket,
          Key: s3Key,
          ContentType: contentType,
          ...(validatedLength !== undefined ? { ContentLength: validatedLength } : {}),
        }),
        { expiresIn: 300 }
      );

      return json(200, { uploadUrl, s3Key });
    } catch (err) {
      return serverError(err);
    }
  };
}

export const handler: APIGatewayProxyHandlerV2 = createHandler();
