#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { PayToDownloadStack } from "../lib/pay-to-download-stack";

const app = new cdk.App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
};

new PayToDownloadStack(app, "PayToDownloadStack", {
  env,
  description: "Pay-to-download PoC: PayPal checkout for DynamoDB-catalogued digital content, delivered via presigned S3 links, served through CloudFront.",
});
