import type { APIGatewayProxyResultV2 } from "aws-lambda";

function corsHeaders(): Record<string, string> {
  if (!process.env.ALLOWED_ORIGIN) {
    return {};
  }
  return {
    "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN,
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  };
}

export function json(
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", ...corsHeaders(), ...extraHeaders },
    body: JSON.stringify(body),
  };
}

export function noContent(): APIGatewayProxyResultV2 {
  const cors = corsHeaders();
  return {
    statusCode: 204,
    ...(Object.keys(cors).length > 0 ? { headers: cors } : {}),
    body: "",
  };
}

export function badRequest(message: string): APIGatewayProxyResultV2 {
  return json(400, { message });
}

export function parseJsonBody<T = Record<string, unknown>>(
  rawBody: string | undefined
): { ok: true; data: T } | { ok: false; response: APIGatewayProxyResultV2 } {
  if (!rawBody || rawBody.trim() === "") {
    return { ok: true, data: {} as T };
  }
  try {
    const data: unknown = JSON.parse(rawBody);
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, response: badRequest("Request body must be a JSON object") };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, response: badRequest("Invalid JSON in request body") };
  }
}

export function notFound(message = "Not found"): APIGatewayProxyResultV2 {
  return json(404, { message });
}

export function serverError(err: unknown): APIGatewayProxyResultV2 {
  console.error(err);
  return json(500, { message: "Internal server error" });
}
