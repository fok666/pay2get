import { describe, test } from "node:test";
import assert from "node:assert";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { PayToDownloadStack } from "../lib/pay-to-download-stack";
import { createApp } from "../bin/app";

interface LambdaShape {
  Properties?: { Environment?: { Variables?: Record<string, unknown> } };
}

function publisherEnv(template: Template): Record<string, unknown> {
  const matches = Object.entries(
    template.findResources("AWS::Lambda::Function") as Record<string, LambdaShape>
  ).filter(([logicalId]) => logicalId.includes("OrderEventsPublisherFn"));
  assert.strictEqual(
    matches.length,
    1,
    `Expected 1 OrderEventsPublisherFn function, found ${matches.length}`
  );
  const vars = matches[0][1].Properties?.Environment?.Variables;
  assert.ok(vars, "Expected OrderEventsPublisherFn Environment.Variables");
  return vars;
}

function synthFromContext(context: Record<string, unknown>): Template {
  const app = new cdk.App({ context });
  const stack = createApp(app);
  return Template.fromStack(stack);
}

describe("PayToDownloadStack order event outputs and CLI context", () => {
  test("Default props export EventBusName, EventBusArn, and OrderEventsDlqUrl referencing the bus and DLQ", () => {
    // GIVEN default stack props
    const app = new cdk.App();
    const stack = new PayToDownloadStack(app, "PayToDownloadStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });

    // WHEN synthesized
    const template = Template.fromStack(stack);

    // THEN the three outputs reference the created bus and DLQ
    const busIds = Object.keys(template.findResources("AWS::Events::EventBus"));
    assert.strictEqual(busIds.length, 1, "Expected 1 AWS::Events::EventBus");
    const dlqIds = Object.keys(template.findResources("AWS::SQS::Queue")).filter((id) =>
      id.includes("OrderEventsDlq")
    );
    assert.strictEqual(dlqIds.length, 1, "Expected 1 OrderEventsDlq queue");

    const outputs = (template.toJSON().Outputs ?? {}) as Record<string, { Value?: unknown }>;
    assert.deepStrictEqual(outputs.EventBusName?.Value, { Ref: busIds[0] });
    assert.deepStrictEqual(outputs.EventBusArn?.Value, { "Fn::GetAtt": [busIds[0], "Arn"] });
    assert.deepStrictEqual(outputs.OrderEventsDlqUrl?.Value, { Ref: dlqIds[0] });
  });

  test("CLI context eventBusName, eventSource, and includePayerEmailInEvents reach the construct", () => {
    // GIVEN a cdk.App with order-event context overrides
    const context = {
      eventBusName: "shared-orders-bus",
      eventSource: "acme.store.orders",
      includePayerEmailInEvents: "true",
    };

    // WHEN createApp builds the stack from that context
    const template = synthFromContext(context);

    // THEN no bus is created and the publisher env carries the overrides
    template.resourceCountIs("AWS::Events::EventBus", 0);
    const env = publisherEnv(template);
    assert.strictEqual(env.EVENT_BUS_NAME, "shared-orders-bus");
    assert.strictEqual(env.EVENT_SOURCE, "acme.store.orders");
    assert.strictEqual(env.INCLUDE_PAYER_EMAIL_IN_EVENTS, "true");
  });

  test("Whitespace-only eventBusName and eventSource context fall back to dedicated bus and pay2get.orders", () => {
    // GIVEN whitespace-only context and omitted includePayerEmailInEvents
    const context = { eventBusName: "   ", eventSource: "   " };

    // WHEN createApp builds the stack from that context
    const template = synthFromContext(context);

    // THEN a dedicated bus is created and defaults apply
    template.resourceCountIs("AWS::Events::EventBus", 1);
    const env = publisherEnv(template);
    assert.strictEqual(env.EVENT_SOURCE, "pay2get.orders");
    assert.strictEqual(env.INCLUDE_PAYER_EMAIL_IN_EVENTS, "false");
  });

  test("CLI context includePayerEmailInEvents=false keeps payerEmail opted out", () => {
    // GIVEN an explicit "false" context value
    const template = synthFromContext({ includePayerEmailInEvents: "false" });

    // THEN the publisher env carries "false", not mere key presence
    assert.strictEqual(publisherEnv(template).INCLUDE_PAYER_EMAIL_IN_EVENTS, "false");
  });
});
