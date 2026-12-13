#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { PayToDownloadStack } from "../lib/pay-to-download-stack";

const app = new cdk.App();

function getStringContext(key: string): string | undefined {
  const val = app.node.tryGetContext(key);
  if (typeof val === "string" && val.trim().length > 0) {
    return val.trim();
  }
  return undefined;
}

function getBoolContext(key: string): boolean | undefined {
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

function getNumberContext(key: string): number | undefined {
  const val = app.node.tryGetContext(key);
  if (val === undefined || val === null || val === "") return undefined;
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
}

function getListContext(key: string): string[] | undefined {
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

const stage = getStringContext("stage") ?? "dev";
const stackName = getStringContext("stackName") ?? "PayToDownloadStack";
const removalPolicyRaw = getStringContext("removalPolicy")?.toLowerCase();
const removalPolicy =
  removalPolicyRaw === "retain" ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

const enableLocalDev = getBoolContext("enableLocalDev") === true;

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
};

new PayToDownloadStack(app, stackName, {
  env,
  stage,
  removalPolicy,
  deployFrontend: getBoolContext("deployFrontend"),
  cognitoDomainPrefix: getStringContext("cognitoDomainPrefix"),
  paypalSecretArn: getStringContext("paypalSecretArn"),
  paypalClientId: getStringContext("paypalClientId"),
  paypalApiBase: getStringContext("paypalApiBase"),
  maxDownloads: getNumberContext("maxDownloads"),
  allowedOrigins: getListContext("allowedOrigins"),
  devCallbackUrls: enableLocalDev ? ["http://localhost:5173/admin/"] : [],
  description:
    "Pay-to-download serverless stack: PayPal checkout for DynamoDB-catalogued digital content, delivered via presigned S3 links.",
});
