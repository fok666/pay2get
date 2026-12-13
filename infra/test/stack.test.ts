import { describe, test } from "node:test";
import assert from "node:assert";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as events from "aws-cdk-lib/aws-events";
import { PayToDownloadStack } from "../lib/pay-to-download-stack";
import { PayToDownload } from "../lib/pay-to-download-construct";

interface CfnResourceShape {
  Type?: string;
  DeletionPolicy?: string;
  Properties?: {
    Environment?: { Variables?: Record<string, unknown> };
    LoggingConfig?: { LogGroup?: { Ref?: string } };
    PolicyDocument?: {
      Statement?: Array<{
        Effect?: string;
        Action?: string | string[];
        Resource?: unknown;
        Condition?: Record<string, Record<string, string>>;
      }>;
    };
    Queues?: unknown[];
    StreamSpecification?: Record<string, unknown>;
    SqsManagedSseEnabled?: boolean;
    MessageRetentionPeriod?: number;
    RetentionInDays?: number;
    Runtime?: string;
    Architectures?: string[];
    MemorySize?: number;
    Timeout?: number;
    EventSourceArn?: unknown;
    FunctionName?: unknown;
    StartingPosition?: string;
    BatchSize?: number;
    BisectBatchOnFunctionError?: boolean;
    MaximumRetryAttempts?: number;
    FunctionResponseTypes?: string[];
    FilterCriteria?: unknown;
    DestinationConfig?: unknown;
    ProvisionedPollerConfig?: unknown;
  };
}

let cachedDefault: { stack: PayToDownloadStack; template: Template } | null = null;
function getDefaultStackAndTemplate(): { stack: PayToDownloadStack; template: Template } {
  if (!cachedDefault) {
    const app = new cdk.App();
    const stack = new PayToDownloadStack(app, "PayToDownloadStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    cachedDefault = { stack, template: Template.fromStack(stack) };
  }
  return cachedDefault;
}

function getDefaultTemplate(): Template {
  return getDefaultStackAndTemplate().template;
}

function findUniqueResource(
  template: Template,
  type: string,
  logicalIdSubstring: string
): [string, CfnResourceShape] {
  const resources = template.findResources(type) as Record<string, CfnResourceShape>;
  const matches = Object.entries(resources).filter(([logicalId]) =>
    logicalId.includes(logicalIdSubstring)
  );
  assert.strictEqual(
    matches.length,
    1,
    `Expected 1 ${type} resource matching "${logicalIdSubstring}", found ${matches.length}`
  );
  return matches[0];
}

function getPutEventsResources(template: Template, fnIdSubstring: string): unknown[] {
  const [, policyResource] = findUniqueResource(
    template,
    "AWS::IAM::Policy",
    `${fnIdSubstring}ServiceRoleDefaultPolicy`
  );
  const statements = policyResource.Properties?.PolicyDocument?.Statement;
  assert.ok(Array.isArray(statements), `Expected PolicyDocument.Statement for ${fnIdSubstring}`);

  const eventStatements = statements.filter((stmt) => {
    const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
    return actions.some((action) => action.startsWith("events:"));
  });
  assert.strictEqual(
    eventStatements.length,
    1,
    `Expected exactly 1 events:* IAM statement for ${fnIdSubstring}`
  );

  const putEventsStmt = eventStatements[0];
  const actions = Array.isArray(putEventsStmt.Action)
    ? putEventsStmt.Action
    : putEventsStmt.Action
      ? [putEventsStmt.Action]
      : [];
  assert.strictEqual(putEventsStmt.Effect, "Allow");
  assert.deepStrictEqual(actions, ["events:PutEvents"]);

  return Array.isArray(putEventsStmt.Resource)
    ? putEventsStmt.Resource
    : putEventsStmt.Resource !== undefined
      ? [putEventsStmt.Resource]
      : [];
}

function resolveCfnArn(resource: unknown): string {
  if (typeof resource === "string") {
    return resource;
  }
  if (
    resource &&
    typeof resource === "object" &&
    "Fn::Join" in resource &&
    Array.isArray((resource as { "Fn::Join": unknown })["Fn::Join"])
  ) {
    const [sep, parts] = (resource as { "Fn::Join": [string, unknown[]] })["Fn::Join"];
    if (typeof sep === "string" && Array.isArray(parts)) {
      return parts
        .map((part) => {
          if (typeof part === "string") {
            return part;
          }
          if (part && typeof part === "object" && "Ref" in part) {
            const ref = (part as { Ref: unknown }).Ref;
            if (ref === "AWS::Partition") {
              return "aws";
            }
          }
          return JSON.stringify(part);
        })
        .join(sep);
    }
  }
  return JSON.stringify(resource);
}

function assertPublisherFunctionConfig(
  template: Template,
  expected: {
    eventBusName: unknown;
    stage: string;
    eventSource: string;
    includePayerEmailInEvents: string;
  }
): [string, CfnResourceShape] {
  const [publisherFnId, publisherFn] = findUniqueResource(
    template,
    "AWS::Lambda::Function",
    "OrderEventsPublisherFn"
  );
  const props = publisherFn.Properties;
  assert.ok(props, "Expected OrderEventsPublisherFn Properties");
  assert.strictEqual(props.Runtime, "nodejs22.x");
  assert.deepStrictEqual(props.Architectures, ["arm64"]);
  assert.strictEqual(props.MemorySize, 256);
  assert.strictEqual(props.Timeout, 15);

  const envVars = props.Environment?.Variables;
  assert.ok(envVars, "Expected OrderEventsPublisherFn Environment.Variables");
  assert.strictEqual(envVars.NODE_OPTIONS, "--enable-source-maps");
  assert.deepStrictEqual(envVars.EVENT_BUS_NAME, expected.eventBusName);
  assert.strictEqual(envVars.STAGE, expected.stage);
  assert.strictEqual(envVars.EVENT_SOURCE, expected.eventSource);
  assert.strictEqual(envVars.INCLUDE_PAYER_EMAIL_IN_EVENTS, expected.includePayerEmailInEvents);

  const logGroupRef = props.LoggingConfig?.LogGroup?.Ref;
  assert.ok(
    typeof logGroupRef === "string" && logGroupRef.length > 0,
    "Expected OrderEventsPublisherFn LoggingConfig.LogGroup.Ref"
  );
  const logGroups = template.findResources("AWS::Logs::LogGroup") as Record<
    string,
    CfnResourceShape
  >;
  const logGroup = logGroups[logGroupRef];
  assert.ok(logGroup, `Expected LogGroup ${logGroupRef}`);
  assert.strictEqual(logGroup.Properties?.RetentionInDays, 14);

  return [publisherFnId, publisherFn];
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

  test("Default props synthesize dedicated EventBus, streamed OrdersTable, OrderEventsDlq with SSL policy, and RETAIN policy propagation", () => {
    const { stack, template } = getDefaultStackAndTemplate();

    assert.ok(stack.app.eventBus, "Expected PayToDownload.eventBus to be defined");
    assert.ok(stack.app.orderEventsDlq, "Expected PayToDownload.orderEventsDlq to be defined");

    template.resourceCountIs("AWS::Events::EventBus", 1);
    const [eventBusLogicalId] = Object.keys(template.findResources("AWS::Events::EventBus"));

    const [, publisherFn] = findUniqueResource(
      template,
      "AWS::Lambda::Function",
      "OrderEventsPublisherFn"
    );
    assert.deepStrictEqual(publisherFn.Properties?.Environment?.Variables?.EVENT_BUS_NAME, {
      Ref: eventBusLogicalId,
    });

    const tables = template.findResources("AWS::DynamoDB::Table") as Record<string, CfnResourceShape>;
    const ordersTable = tables.AppOrdersTable350A0F30;
    assert.ok(ordersTable, "Expected OrdersTable to retain logical ID AppOrdersTable350A0F30");
    assert.deepStrictEqual(ordersTable.Properties?.StreamSpecification, {
      StreamViewType: "NEW_AND_OLD_IMAGES",
    });

    const [dlqLogicalId, dlqResource] = findUniqueResource(
      template,
      "AWS::SQS::Queue",
      "OrderEventsDlq"
    );
    assert.strictEqual(dlqResource.Properties?.SqsManagedSseEnabled, true);
    assert.strictEqual(dlqResource.Properties?.MessageRetentionPeriod, 1209600);
    assert.strictEqual(dlqResource.DeletionPolicy, "Delete");

    const queuePolicies = Object.values(
      template.findResources("AWS::SQS::QueuePolicy") as Record<string, CfnResourceShape>
    );
    const dlqPolicy = queuePolicies.find((policy) =>
      (policy.Properties?.Queues ?? []).some(
        (queueRef) =>
          typeof queueRef === "object" &&
          queueRef !== null &&
          (queueRef as { Ref?: string }).Ref === dlqLogicalId
      )
    );
    assert.ok(dlqPolicy, "Expected AWS::SQS::QueuePolicy targeting OrderEventsDlq");
    const policyStatements = dlqPolicy.Properties?.PolicyDocument?.Statement ?? [];
    assert.ok(
      policyStatements.some(
        (stmt) =>
          stmt.Effect === "Deny" &&
          (stmt.Action === "sqs:*" ||
            (Array.isArray(stmt.Action) && stmt.Action.includes("sqs:*"))) &&
          stmt.Condition?.Bool?.["aws:SecureTransport"] === "false"
      ),
      "Expected OrderEventsDlq QueuePolicy to deny aws:SecureTransport = false"
    );

    const esms = Object.values(
      template.findResources("AWS::Lambda::EventSourceMapping") as Record<string, CfnResourceShape>
    );
    for (const esm of esms) {
      const eventSourceArn = esm.Properties?.EventSourceArn;
      assert.notDeepStrictEqual(eventSourceArn, { "Fn::GetAtt": [dlqLogicalId, "Arn"] });
      assert.doesNotMatch(JSON.stringify(eventSourceArn ?? ""), /:sqs:|OrderEventsDlq/);
    }

    const retainApp = new cdk.App();
    const retainStack = new PayToDownloadStack(retainApp, "RetainOrderEventsStack", {
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      env: { account: "123456789012", region: "us-east-1" },
    });
    const retainTemplate = Template.fromStack(retainStack);
    const [, retainDlq] = findUniqueResource(
      retainTemplate,
      "AWS::SQS::Queue",
      "OrderEventsDlq"
    );
    assert.strictEqual(retainDlq.Properties?.SqsManagedSseEnabled, true);
    assert.strictEqual(retainDlq.Properties?.MessageRetentionPeriod, 1209600);
    assert.strictEqual(retainDlq.DeletionPolicy, "Retain");
  });

  test("Imported props.eventBus takes precedence over eventBusName, creates 0 EventBuses, and scopes events:PutEvents to imported ARN", () => {
    const app = new cdk.App();
    const externalBusArn = "arn:aws:events:us-east-1:123456789012:event-bus/external-orders-bus";
    const externalBusOwnerStack = new cdk.Stack(app, "ExternalBusOwnerStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const importedBus = events.EventBus.fromEventBusArn(
      externalBusOwnerStack,
      "ExternalOrdersBus",
      externalBusArn
    );

    const stack = new PayToDownloadStack(app, "ImportedBusStack", {
      env: { account: "123456789012", region: "us-east-1" },
      eventBus: importedBus,
      eventBusName: "ignored-orders-bus",
    });
    const template = Template.fromStack(stack);

    assert.ok(stack.app.eventBus, "Expected PayToDownload.eventBus to be defined");
    assert.ok(
      stack.app.eventBus === importedBus,
      "Expected PayToDownload.eventBus to match props.eventBus (taking precedence over eventBusName)"
    );
    template.resourceCountIs("AWS::Events::EventBus", 0);

    const [, publisherFn] = findUniqueResource(
      template,
      "AWS::Lambda::Function",
      "OrderEventsPublisherFn"
    );
    const eventBusNameEnv = publisherFn.Properties?.Environment?.Variables?.EVENT_BUS_NAME;
    assert.strictEqual(eventBusNameEnv, "external-orders-bus");
    assert.notStrictEqual(eventBusNameEnv, externalBusArn);
    assert.notStrictEqual(eventBusNameEnv, "ignored-orders-bus");

    const putEventsResources = getPutEventsResources(template, "OrderEventsPublisherFn");
    assert.deepStrictEqual(putEventsResources, [externalBusArn]);
  });

  test("props.eventBusName uses existing bus without creating one, while whitespace-only falls back to a dedicated EventBus", () => {
    const sharedApp = new cdk.App();
    const sharedStack = new PayToDownloadStack(sharedApp, "SharedBusStack", {
      env: { account: "123456789012", region: "us-east-1" },
      eventBusName: "shared-orders-bus",
    });
    const sharedTemplate = Template.fromStack(sharedStack);

    assert.ok(sharedStack.app.eventBus, "Expected eventBus when props.eventBusName is set");
    sharedTemplate.resourceCountIs("AWS::Events::EventBus", 0);
    const [, sharedPublisher] = findUniqueResource(
      sharedTemplate,
      "AWS::Lambda::Function",
      "OrderEventsPublisherFn"
    );
    assert.strictEqual(
      sharedPublisher.Properties?.Environment?.Variables?.EVENT_BUS_NAME,
      "shared-orders-bus"
    );
    const sharedPutResources = getPutEventsResources(sharedTemplate, "OrderEventsPublisherFn");
    assert.strictEqual(sharedPutResources.length, 1);
    assert.strictEqual(
      resolveCfnArn(sharedPutResources[0]),
      "arn:aws:events:us-east-1:123456789012:event-bus/shared-orders-bus"
    );

    const blankApp = new cdk.App();
    const blankStack = new PayToDownloadStack(blankApp, "BlankBusNameStack", {
      env: { account: "123456789012", region: "us-east-1" },
      eventBusName: "   ",
    });
    const blankTemplate = Template.fromStack(blankStack);

    assert.ok(blankStack.app.eventBus, "Expected dedicated eventBus when eventBusName is blank");
    blankTemplate.resourceCountIs("AWS::Events::EventBus", 1);
    const [dedicatedBusId] = Object.keys(blankTemplate.findResources("AWS::Events::EventBus"));
    const [, blankPublisher] = findUniqueResource(
      blankTemplate,
      "AWS::Lambda::Function",
      "OrderEventsPublisherFn"
    );
    const blankBusEnv = blankPublisher.Properties?.Environment?.Variables?.EVENT_BUS_NAME;
    assert.deepStrictEqual(blankBusEnv, { Ref: dedicatedBusId });
    assert.notStrictEqual(blankBusEnv, "   ");
    assert.notStrictEqual(blankBusEnv, "default");

    const blankPutResources = getPutEventsResources(blankTemplate, "OrderEventsPublisherFn");
    assert.deepStrictEqual(blankPutResources, [{ "Fn::GetAtt": [dedicatedBusId, "Arn"] }]);
  });

  test("Headless mode (deployFrontend: false) exposes eventBus and orderEventsDlq and wires DynamoDB EventSourceMapping", () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "HeadlessOrderEventsStack");
    const construct = new PayToDownload(stack, "Headless", { deployFrontend: false });
    const template = Template.fromStack(stack);

    assert.ok(construct.eventBus, "Expected PayToDownload.eventBus in headless mode");
    assert.ok(construct.orderEventsDlq, "Expected PayToDownload.orderEventsDlq in headless mode");
    template.resourceCountIs("AWS::Events::EventBus", 1);
    template.resourceCountIs("AWS::Lambda::EventSourceMapping", 1);
    template.resourceCountIs("AWS::S3::Bucket", 1);
    template.resourceCountIs("AWS::CloudFront::Distribution", 0);
  });

  test("OrderEventsPublisherFn runtime, environment overrides, LogGroup, IAM PutEvents grant, and OrdersTable EventSourceMapping settings", () => {
    const { template: defaultTemplate } = getDefaultStackAndTemplate();
    defaultTemplate.resourceCountIs("AWS::Events::EventBus", 1);
    const [defaultBusId] = Object.keys(defaultTemplate.findResources("AWS::Events::EventBus"));
    const [publisherFnId] = assertPublisherFunctionConfig(defaultTemplate, {
      eventBusName: { Ref: defaultBusId },
      stage: "dev",
      eventSource: "pay2get.orders",
      includePayerEmailInEvents: "false",
    });
    assert.deepStrictEqual(getPutEventsResources(defaultTemplate, "OrderEventsPublisherFn"), [
      { "Fn::GetAtt": [defaultBusId, "Arn"] },
    ]);

    defaultTemplate.resourceCountIs("AWS::Lambda::EventSourceMapping", 1);
    const esms = Object.values(
      defaultTemplate.findResources("AWS::Lambda::EventSourceMapping") as Record<
        string,
        CfnResourceShape
      >
    );
    const [dlqLogicalId] = findUniqueResource(
      defaultTemplate,
      "AWS::SQS::Queue",
      "OrderEventsDlq"
    );
    const esmProps = esms[0].Properties;
    assert.ok(esmProps, "Expected OrdersTable EventSourceMapping Properties");
    assert.deepStrictEqual(esmProps.EventSourceArn, {
      "Fn::GetAtt": ["AppOrdersTable350A0F30", "StreamArn"],
    });
    assert.deepStrictEqual(esmProps.FunctionName, { Ref: publisherFnId });
    assert.strictEqual(esmProps.StartingPosition, "TRIM_HORIZON");
    assert.strictEqual(esmProps.BatchSize, 100);
    assert.strictEqual(esmProps.BisectBatchOnFunctionError, true);
    assert.strictEqual(esmProps.MaximumRetryAttempts, 5);
    assert.deepStrictEqual(esmProps.FunctionResponseTypes, ["ReportBatchItemFailures"]);
    assert.deepStrictEqual(esmProps.FilterCriteria, {
      Filters: [
        {
          Pattern:
            '{"eventName":["MODIFY"],"dynamodb":{"OldImage":{"status":{"S":["CREATED"]}},"NewImage":{"status":{"S":["COMPLETED"]}}}}',
        },
      ],
    });
    assert.deepStrictEqual(esmProps.DestinationConfig, {
      OnFailure: {
        Destination: {
          "Fn::GetAtt": [dlqLogicalId, "Arn"],
        },
      },
    });
    assert.strictEqual(esmProps.ProvisionedPollerConfig, undefined);

    const customApp = new cdk.App();
    const customStack = new PayToDownloadStack(customApp, "CustomPublisherEnvStack", {
      env: { account: "123456789012", region: "us-east-1" },
      stage: "prod",
      eventSource: " acme.store.orders ",
      includePayerEmailInEvents: true,
    });
    const customTemplate = Template.fromStack(customStack);
    customTemplate.resourceCountIs("AWS::Events::EventBus", 1);
    const [customBusId] = Object.keys(customTemplate.findResources("AWS::Events::EventBus"));
    assertPublisherFunctionConfig(customTemplate, {
      eventBusName: { Ref: customBusId },
      stage: "prod",
      eventSource: "acme.store.orders",
      includePayerEmailInEvents: "true",
    });
    assert.deepStrictEqual(getPutEventsResources(customTemplate, "OrderEventsPublisherFn"), [
      { "Fn::GetAtt": [customBusId, "Arn"] },
    ]);

    const wsApp = new cdk.App();
    const wsStack = new PayToDownloadStack(wsApp, "WhitespaceEventSourceStack", {
      env: { account: "123456789012", region: "us-east-1" },
      eventSource: "   ",
    });
    const wsTemplate = Template.fromStack(wsStack);
    wsTemplate.resourceCountIs("AWS::Events::EventBus", 1);
    const [wsBusId] = Object.keys(wsTemplate.findResources("AWS::Events::EventBus"));
    assertPublisherFunctionConfig(wsTemplate, {
      eventBusName: { Ref: wsBusId },
      stage: "dev",
      eventSource: "pay2get.orders",
      includePayerEmailInEvents: "false",
    });
    assert.deepStrictEqual(getPutEventsResources(wsTemplate, "OrderEventsPublisherFn"), [
      { "Fn::GetAtt": [wsBusId, "Arn"] },
    ]);
  });

  test("Zero idle-cost guardrails, 11 API routes, and isolated PayPalCaptureOrderFn permissions/env remain intact", () => {
    const { template } = getDefaultStackAndTemplate();

    template.resourceCountIs("AWS::Events::Archive", 0);
    template.resourceCountIs("AWS::KMS::Key", 0);
    template.resourceCountIs("AWS::Pipes::Pipe", 0);
    template.resourceCountIs("AWS::ApiGatewayV2::Route", 11);

    const templateJson = JSON.stringify(template.toJSON());
    assert.doesNotMatch(templateJson, /ProvisionedPollerConfig/);
    assert.doesNotMatch(templateJson, /ProvisionedConcurrencyConfig/);

    const [, captureFn] = findUniqueResource(
      template,
      "AWS::Lambda::Function",
      "PayPalCaptureOrderFn"
    );
    const captureEnv = captureFn.Properties?.Environment?.Variables ?? {};
    for (const [envKey, envValue] of Object.entries(captureEnv)) {
      assert.doesNotMatch(envKey, /EVENT_BUS|EVENT_SOURCE|INCLUDE_PAYER_EMAIL|DLQ|SQS/i);
      assert.doesNotMatch(JSON.stringify(envValue), /OrderEvents|EventBus/i);
    }

    const [, capturePolicy] = findUniqueResource(
      template,
      "AWS::IAM::Policy",
      "PayPalCaptureOrderFnServiceRoleDefaultPolicy"
    );
    const statements = capturePolicy.Properties?.PolicyDocument?.Statement ?? [];
    const actions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : s.Action ? [s.Action] : []
    );
    for (const action of actions) {
      assert.doesNotMatch(action, /^(events|sqs):/i);
    }
  });
});
