import { describe, test } from "node:test";
import assert from "node:assert";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { PayToDownloadStack } from "../lib/pay-to-download-stack";
import { PayToDownload } from "../lib/pay-to-download-construct";

let cachedDefaultTemplate: Template | null = null;
function getDefaultTemplate(): Template {
  if (!cachedDefaultTemplate) {
    const app = new cdk.App();
    const stack = new PayToDownloadStack(app, "PayToDownloadStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    cachedDefaultTemplate = Template.fromStack(stack);
  }
  return cachedDefaultTemplate;
}

describe("PayToDownload CDK Infrastructure", () => {
  test("PayPalCaptureOrderFn has both read and write permissions on OrdersTable", () => {
    const template = getDefaultTemplate();
    const policies = template.findResources("AWS::IAM::Policy");
    const capturePolicyEntry = Object.entries(policies).find(([logicalId]) =>
      logicalId.includes("PayPalCaptureOrderFnServiceRoleDefaultPolicy")
    );
    assert.ok(capturePolicyEntry, "Expected IAM policy for PayPalCaptureOrderFn");

    const statements = capturePolicyEntry[1].Properties.PolicyDocument.Statement as Array<{
      Action: string | string[];
      Effect: string;
    }>;
    const actions = statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
    assert.ok(actions.includes("dynamodb:GetItem"), "Missing dynamodb:GetItem on OrdersTable");
    assert.ok(
      actions.includes("dynamodb:UpdateItem") || actions.includes("dynamodb:PutItem"),
      "Missing dynamodb:UpdateItem or dynamodb:PutItem on OrdersTable"
    );
  });

  test("CloudFront uses viewer-request rewrite, security headers, api/* behavior, and no 403/404 SPA fallback", () => {
    const template = getDefaultTemplate();
    const distributions = template.findResources("AWS::CloudFront::Distribution");
    const distProps = Object.values(distributions)[0].Properties.DistributionConfig;

    assert.strictEqual(
      distProps.CustomErrorResponses,
      undefined,
      "Distribution must not rewrite 403/404 API responses into /index.html"
    );

    assert.ok(
      Array.isArray(distProps.DefaultCacheBehavior.FunctionAssociations) &&
        distProps.DefaultCacheBehavior.FunctionAssociations.some(
          (assoc: { EventType: string }) => assoc.EventType === "viewer-request"
        ),
      "Expected viewer-request CloudFront Function for /admin/ index rewrite"
    );

    assert.ok(
      distProps.DefaultCacheBehavior.ResponseHeadersPolicyId,
      "Expected ResponseHeadersPolicyId on default behavior"
    );

    assert.ok(
      Array.isArray(distProps.CacheBehaviors) &&
        distProps.CacheBehaviors.some((b: { PathPattern: string }) => b.PathPattern === "api/*"),
      "Expected api/* cache behavior"
    );
  });

  test("Cognito domain prefix is derived safely from StackId and honors custom prefix", () => {
    const template = getDefaultTemplate();
    const domains = template.findResources("AWS::Cognito::UserPoolDomain");
    const domainValue = Object.values(domains)[0].Properties.Domain;
    assert.notStrictEqual(domainValue, "pay2dl-oadstack");
    assert.match(JSON.stringify(domainValue), /AWS::StackId/);

    const app = new cdk.App();
    const customStack = new PayToDownloadStack(app, "CustomStack", {
      cognitoDomainPrefix: "my-custom-pay2get",
    });
    const customTemplate = Template.fromStack(customStack);
    customTemplate.hasResourceProperties("AWS::Cognito::UserPoolDomain", {
      Domain: "my-custom-pay2get",
    });
  });

  test("HTTP API registers only canonical /api/* routes with JWT auth on admin routes and throttling", () => {
    const template = getDefaultTemplate();
    template.resourceCountIs("AWS::ApiGatewayV2::Route", 11);

    const routes = Object.values(template.findResources("AWS::ApiGatewayV2::Route")).map(
      (r) => ({
        routeKey: r.Properties.RouteKey as string,
        authType: r.Properties.AuthorizationType as string,
      })
    );

    const expectedPublic = [
      "GET /api/config",
      "GET /api/offers",
      "POST /api/paypal/orders",
      "POST /api/paypal/orders/capture",
      "GET /api/download/{orderId}",
    ];
    for (const key of expectedPublic) {
      const found = routes.find((r) => r.routeKey === key);
      assert.ok(found, `Missing public route ${key}`);
      assert.strictEqual(found.authType, "NONE");
    }

    const expectedAdmin = [
      "GET /api/admin/offers",
      "POST /api/admin/offers",
      "GET /api/admin/offers/{offerId}",
      "PUT /api/admin/offers/{offerId}",
      "DELETE /api/admin/offers/{offerId}",
      "POST /api/admin/uploads",
    ];
    for (const key of expectedAdmin) {
      const found = routes.find((r) => r.routeKey === key);
      assert.ok(found, `Missing admin route ${key}`);
      assert.strictEqual(found.authType, "JWT");
    }

    template.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      StageName: "$default",
      DefaultRouteSettings: {
        ThrottlingRateLimit: 20,
        ThrottlingBurstLimit: 50,
      },
    });
  });

  test("PayPalSecret uses GenerateSecretString so deploys do not overwrite credentials", () => {
    const template = getDefaultTemplate();
    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      GenerateSecretString: Match.objectLike({
        GenerateStringKey: "clientSecret",
      }),
    });
  });

  test("ContentBucket CORS restricts origins when deployFrontend is true and HttpApi sets explicit allowedOrigins", () => {
    const template = getDefaultTemplate();
    const buckets = Object.entries(template.findResources("AWS::S3::Bucket"));
    const contentBucket = buckets.find(([id]) => id.includes("ContentBucket"));
    assert.ok(contentBucket, "Expected ContentBucket");

    const corsRules = contentBucket[1].Properties.CorsConfiguration.CorsRules as Array<{
      AllowedOrigins: unknown[];
    }>;
    assert.notDeepStrictEqual(corsRules[0].AllowedOrigins, ["*"]);

    const app = new cdk.App();
    const extStack = new PayToDownloadStack(app, "ExtOriginStack", {
      allowedOrigins: ["https://blog.example.com"],
    });
    const extTemplate = Template.fromStack(extStack);
    extTemplate.hasResourceProperties("AWS::ApiGatewayV2::Api", {
      CorsConfiguration: Match.objectLike({
        AllowOrigins: ["https://blog.example.com"],
      }),
    });
  });

  test("Headless mode omits CloudFront and SiteBucket while keeping ContentBucket", () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "HeadlessStack");
    new PayToDownload(stack, "Headless", { deployFrontend: false });
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::CloudFront::Distribution", 0);
    template.resourceCountIs("AWS::S3::Bucket", 1);
  });

  test("Cognito client omits localhost callback URLs unless devCallbackUrls is opted in", () => {
    const defaultTpl = getDefaultTemplate();
    const clients = Object.values(defaultTpl.findResources("AWS::Cognito::UserPoolClient"));
    const serialized = JSON.stringify(clients[0].Properties.CallbackURLs ?? []);
    assert.doesNotMatch(serialized, /localhost:5173/);

    const app = new cdk.App();
    const devStack = new PayToDownloadStack(app, "DevStack", {
      devCallbackUrls: ["http://localhost:5173/admin/"],
    });
    const devTpl = Template.fromStack(devStack);
    const devClients = Object.values(devTpl.findResources("AWS::Cognito::UserPoolClient"));
    assert.match(JSON.stringify(devClients[0].Properties.CallbackURLs), /localhost:5173/);
  });
});
