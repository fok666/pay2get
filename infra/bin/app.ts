#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { PayToDownloadStack } from "../lib/pay-to-download-stack";

function getStringContext(app: cdk.App, key: string): string | undefined {
  const val = app.node.tryGetContext(key);
  if (typeof val === "string" && val.trim().length > 0) {
    return val.trim();
  }
  return undefined;
}

function getBoolContext(app: cdk.App, key: string): boolean | undefined {
  const val = app.node.tryGetContext(key);
  if (val === undefined || val === null) return undefined;
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return undefined;
}

function getNumberContext(app: cdk.App, key: string): number | undefined {
  const val = app.node.tryGetContext(key);
  if (val === undefined || val === null || val === "") return undefined;
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
}

function getListContext(app: cdk.App, key: string): string[] | undefined {
  const val = app.node.tryGetContext(key);
  if (Array.isArray(val)) {
    return val.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof val === "string" && val.trim().length > 0) {
    return val
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return undefined;
}

/**
 * Instantiates PayToDownloadStack from CDK CLI context on the provided (or new) App.
 */
export function createApp(app: cdk.App = new cdk.App()): PayToDownloadStack {
  const stage = getStringContext(app, "stage") ?? "dev";
  const stackName = getStringContext(app, "stackName") ?? "PayToDownloadStack";
  const removalPolicyRaw = getStringContext(app, "removalPolicy")?.toLowerCase();
  const removalPolicy =
    removalPolicyRaw === "retain" ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

  const enableLocalDev = getBoolContext(app, "enableLocalDev") === true;

  const env = {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
  };

  return new PayToDownloadStack(app, stackName, {
    env,
    stage,
    removalPolicy,
    deployFrontend: getBoolContext(app, "deployFrontend"),
    cognitoDomainPrefix: getStringContext(app, "cognitoDomainPrefix"),
    paypalSecretArn: getStringContext(app, "paypalSecretArn"),
    paypalClientId: getStringContext(app, "paypalClientId"),
    paypalApiBase: getStringContext(app, "paypalApiBase"),
    maxDownloads: getNumberContext(app, "maxDownloads"),
    allowedOrigins: getListContext(app, "allowedOrigins"),
    eventBusName: getStringContext(app, "eventBusName"),
    eventSource: getStringContext(app, "eventSource"),
    includePayerEmailInEvents: getBoolContext(app, "includePayerEmailInEvents"),
    devCallbackUrls: enableLocalDev ? ["http://localhost:5173/admin/"] : [],
    description:
      "Pay-to-download serverless stack: PayPal checkout for DynamoDB-catalogued digital content, delivered via presigned S3 links.",
  });
}

if (require.main === module) {
  createApp();
}
