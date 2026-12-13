import type { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { json, serverError } from "../common/http";
import type { PaymentProvider } from "../common/payment-provider";
import { defaultPayPalProvider } from "../common/paypal";

export interface PublicConfigDeps {
  paymentProvider?: Pick<PaymentProvider, "getPublicConfig">;
  paypalClientIdOverride?: string;
  maxDownloads?: number;
}

function isConfiguredClientId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim() !== "CHANGE_ME";
}

export function createHandler(deps: PublicConfigDeps = {}): APIGatewayProxyHandlerV2 {
  const paymentProvider = deps.paymentProvider ?? defaultPayPalProvider;

  return async () => {
    try {
      const rawMax = deps.maxDownloads ?? Number(process.env.MAX_DOWNLOADS ?? "5");
      const maxDownloads = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 5;

      const override = deps.paypalClientIdOverride ?? process.env.PAYPAL_CLIENT_ID;
      if (isConfiguredClientId(override)) {
        return json(
          200,
          {
            provider: "paypal",
            configured: true,
            paypalClientId: override.trim(),
            maxDownloads,
          },
          { "Cache-Control": "public, max-age=60" }
        );
      }

      const config = await paymentProvider.getPublicConfig();
      return json(
        200,
        {
          provider: config.provider,
          configured: config.configured,
          paypalClientId: config.paypalClientId,
          maxDownloads,
        },
        { "Cache-Control": "public, max-age=60" }
      );
    } catch (err) {
      return serverError(err);
    }
  };
}

export const handler: APIGatewayProxyHandlerV2 = createHandler();
