import { describe, test, type TestContext } from "node:test";
import assert from "node:assert";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { UpdateCommand, GetCommand } from "@aws-sdk/lib-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
  DynamoDBRecord,
  DynamoDBStreamEvent,
} from "aws-lambda";
import { createApp } from "../bin/app";
import type { PaymentProvider } from "../lambda/common/payment-provider";
import type { OrderRecord } from "../lambda/common/types";
import { createHandler as createCaptureHandler } from "../lambda/paypal-capture-order/index";
import {
  createHandler as createPublisherHandler,
  type EventBridgeClientLike,
  type PutEventsCommandLike,
  type PutEventsCommandOutputLike,
} from "../lambda/order-events-publisher/index";

// ---------------------------------------------------------------------------
// Fakes and stubs for external systems only (DynamoDB, PayPal, EventBridge, clock, logger)
// ---------------------------------------------------------------------------

const ORDERS_TABLE_NAME = "orders-table";
const FIXED_NOW_MS = Date.UTC(2026, 11, 13, 10, 0, 0);
const dummyContext = {} as Context;

type Image = Record<string, { S?: string; N?: string }>;

function toImage(item: Record<string, unknown>): Image {
  const image: Image = {};
  for (const [key, value] of Object.entries(item)) {
    if (typeof value === "string") image[key] = { S: value };
    else if (typeof value === "number") image[key] = { N: String(value) };
    else if (value !== undefined) throw new Error(`Unsupported attribute type for ${key}`);
  }
  return image;
}

/** In-memory OrdersTable that serves Get/Update commands and records DynamoDB Stream records. */
class FakeOrdersTable {
  readonly items = new Map<string, Record<string, unknown>>();
  readonly streamRecords: DynamoDBRecord[] = [];
  readonly updateCommands: UpdateCommand[] = [];
  private sequence = 0;

  /** Preloads state without emitting a stream record. */
  seed(order: OrderRecord): void {
    this.items.set(order.orderId, { ...order });
  }

  /** Adds an order and emits an INSERT stream record. */
  insert(order: OrderRecord): void {
    this.items.set(order.orderId, { ...order });
    this.emit("INSERT", undefined, { ...order });
  }

  /** Increments downloadCount and emits a MODIFY stream record (status unchanged). */
  incrementDownloadCount(orderId: string): void {
    const old = this.items.get(orderId);
    assert.ok(old, "order must exist");
    const next = { ...old, downloadCount: Number(old.downloadCount) + 1 };
    this.items.set(orderId, next);
    this.emit("MODIFY", old, next);
  }

  /** Removes an order as a TTL expiry and emits a REMOVE stream record. */
  expire(orderId: string): void {
    const old = this.items.get(orderId);
    assert.ok(old, "order must exist");
    this.items.delete(orderId);
    this.emit("REMOVE", old, undefined, { principalId: "dynamodb.amazonaws.com", type: "Service" });
  }

  private emit(
    eventName: "INSERT" | "MODIFY" | "REMOVE",
    oldItem: Record<string, unknown> | undefined,
    newItem: Record<string, unknown> | undefined,
    userIdentity?: { principalId: string; type: string }
  ): void {
    const keyOrder = (newItem ?? oldItem)?.orderId as string;
    const seq = `seq-${this.sequence++}`;
    this.streamRecords.push({
      eventID: `evt-${seq}`,
      eventName,
      eventSource: "aws:dynamodb",
      ...(userIdentity ? { userIdentity } : {}),
      dynamodb: {
        Keys: { orderId: { S: keyOrder } },
        ...(oldItem ? { OldImage: toImage(oldItem) } : {}),
        ...(newItem ? { NewImage: toImage(newItem) } : {}),
        SequenceNumber: seq,
        StreamViewType: "NEW_AND_OLD_IMAGES",
      },
    } as DynamoDBRecord);
  }

  async send(command: unknown): Promise<Record<string, unknown>> {
    if (command instanceof GetCommand) {
      const item = this.items.get(command.input.Key?.orderId as string);
      return { Item: item ? { ...item } : undefined };
    }
    if (command instanceof UpdateCommand) {
      this.updateCommands.push(command);
      return this.applyUpdate(command);
    }
    throw new Error("FakeOrdersTable: unsupported command");
  }

  private applyUpdate(command: UpdateCommand): Record<string, unknown> {
    const input = command.input;
    const orderId = input.Key?.orderId as string;
    const names = input.ExpressionAttributeNames ?? {};
    const values = input.ExpressionAttributeValues ?? {};
    const resolveName = (token: string): string => names[token] ?? token;
    const old = this.items.get(orderId);

    for (const clause of (input.ConditionExpression ?? "").split(" AND ").filter(Boolean)) {
      const exists = /^attribute_exists\((\w+)\)$/.exec(clause.trim());
      const equals = /^(\S+) = (\S+)$/.exec(clause.trim());
      let ok: boolean;
      if (exists) ok = old !== undefined;
      else if (equals) ok = old !== undefined && old[resolveName(equals[1])] === values[equals[2]];
      else throw new Error(`FakeOrdersTable: unsupported condition ${clause}`);
      if (!ok) {
        const err = new Error("The conditional request failed");
        err.name = "ConditionalCheckFailedException";
        throw err;
      }
    }
    assert.ok(old, "order must exist");

    const expression = (input.UpdateExpression ?? "").replace(/^SET\s+/, "");
    const next: Record<string, unknown> = { ...old };
    for (const assignment of expression.split(",")) {
      const [lhs, rhs] = assignment.split("=").map((s) => s.trim());
      next[resolveName(lhs)] = values[rhs];
    }
    this.items.set(orderId, next);
    this.emit("MODIFY", old, next);
    return { Attributes: { ...next } };
  }
}

/** In-memory EventBridge that records PutEvents commands and answers via a scripted behavior. */
class FakeEventBridge implements EventBridgeClientLike {
  readonly calls: PutEventsCommandLike[] = [];

  constructor(
    private readonly respond: (
      command: PutEventsCommandLike
    ) => Promise<PutEventsCommandOutputLike> = async (command) => ({
      FailedEntryCount: 0,
      Entries: (command.input.Entries ?? []).map((_, i) => ({ EventId: `evt-${i}` })),
    })
  ) {}

  async send(command: PutEventsCommandLike): Promise<PutEventsCommandOutputLike> {
    this.calls.push(command);
    return this.respond(command);
  }
}

/**
 * Intercepts EventBridgeClient.prototype.send for the rest of the test, so any EventBridge
 * PutEvents issued through the real SDK client by code under test (e.g. the capture handler,
 * which has no injectable EventBridge dependency) is counted and fails the call loudly.
 */
function spyOnRealEventBridgeSends(t: TestContext): () => number {
  const spy = t.mock.method(EventBridgeClient.prototype, "send", (async () => {
    throw new Error("Unexpected real EventBridge send");
  }) as never);
  return () => spy.mock.callCount();
}

function paymentStub(payerEmail: string, calls: string[] = []): Pick<PaymentProvider, "captureOrder"> {
  return {
    async captureOrder(orderId: string) {
      calls.push(orderId);
      return {
        orderId,
        status: "COMPLETED",
        captureStatus: "COMPLETED",
        amountValue: "10.00",
        amountCurrency: "USD",
        payerEmail,
      };
    },
  };
}

function createdOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    orderId: "PP_ORDER_12345",
    offerId: "off-10",
    offerTitle: "Architecture Pack",
    s3Key: "content/uuid-pack.zip",
    status: "CREATED",
    amountValue: "10",
    amountCurrency: "USD",
    createdAt: "2026-12-13T09:00:00.000Z",
    downloadCount: 0,
    ttl: Math.floor(FIXED_NOW_MS / 1000) + 3600,
    ...overrides,
  };
}

function captureEvent(orderId: string): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "POST /api/paypal/orders/capture",
    rawPath: "/api/paypal/orders/capture",
    rawQueryString: "",
    headers: { host: "d123.cloudfront.net", "x-forwarded-proto": "https" },
    body: JSON.stringify({ orderId }),
    requestContext: {
      accountId: "123456789012",
      apiId: "api-id",
      domainName: "d123.cloudfront.net",
      domainPrefix: "d123",
      http: {
        method: "POST",
        path: "/api/paypal/orders/capture",
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "node-test",
      },
      requestId: "req-1",
      routeKey: "POST /api/paypal/orders/capture",
      stage: "$default",
      time: "2026-12-13T10:00:00Z",
      timeEpoch: FIXED_NOW_MS,
    },
    isBase64Encoded: false,
  };
}

async function invokeCapture(
  handler: ReturnType<typeof createCaptureHandler>,
  orderId: string
): Promise<APIGatewayProxyStructuredResultV2> {
  const res = await handler(captureEvent(orderId), dummyContext, () => {});
  return res as APIGatewayProxyStructuredResultV2;
}

// ---------------------------------------------------------------------------
// Synthesized CloudFormation helpers
// ---------------------------------------------------------------------------

interface CfnResource {
  Type: string;
  Properties?: Record<string, unknown>;
}

function synth(context: Record<string, unknown> = {}): Template {
  const app = new cdk.App({ context });
  return Template.fromStack(createApp(app));
}

function resourcesOfType(template: Template, type: string): Record<string, CfnResource> {
  return template.findResources(type) as Record<string, CfnResource>;
}

function findFunctionByLogicalIdPart(
  template: Template,
  part: string
): { logicalId: string; vars: Record<string, unknown> } {
  const matches = Object.entries(resourcesOfType(template, "AWS::Lambda::Function")).filter(
    ([logicalId]) => logicalId.includes(part)
  );
  assert.strictEqual(matches.length, 1, `Expected 1 ${part} function, found ${matches.length}`);
  const env = matches[0][1].Properties?.Environment as
    | { Variables?: Record<string, unknown> }
    | undefined;
  assert.ok(env?.Variables, `Expected ${part} Environment.Variables`);
  return { logicalId: matches[0][0], vars: env.Variables };
}

/** Resolves a synthesized env value: literals as-is, { Ref } to an AWS::Events::EventBus Name. */
function resolveEnvValue(template: Template, value: unknown): string {
  if (typeof value === "string") return value;
  const ref = (value as { Ref?: string } | undefined)?.Ref;
  assert.ok(ref, `Unresolvable env value ${JSON.stringify(value)}`);
  const resource = resourcesOfType(template, "AWS::Events::EventBus")[ref];
  assert.ok(resource, `Ref ${ref} is not an AWS::Events::EventBus`);
  const name = resource.Properties?.Name;
  assert.strictEqual(typeof name, "string", "EventBus Name must be a literal string");
  return name as string;
}

function eventBusLogicalId(template: Template): string {
  const ids = Object.keys(resourcesOfType(template, "AWS::Events::EventBus"));
  assert.strictEqual(ids.length, 1, "Expected 1 AWS::Events::EventBus");
  return ids[0];
}

function publisherEnvVars(template: Template): Record<string, string> {
  const { vars } = findFunctionByLogicalIdPart(template, "OrderEventsPublisherFn");
  const resolved: Record<string, string> = {};
  for (const key of ["EVENT_BUS_NAME", "STAGE", "EVENT_SOURCE", "INCLUDE_PAYER_EMAIL_IN_EVENTS"]) {
    resolved[key] = resolveEnvValue(template, vars[key]);
  }
  return resolved;
}

/** Returns the synthesized ESM FilterCriteria patterns for the OrderEventsPublisherFn stream mapping. */
function filterPatterns(template: Template): unknown[] {
  const mappings = Object.values(resourcesOfType(template, "AWS::Lambda::EventSourceMapping"));
  assert.strictEqual(mappings.length, 1, "Expected 1 AWS::Lambda::EventSourceMapping");
  const criteria = mappings[0].Properties?.FilterCriteria as
    | { Filters?: Array<{ Pattern: string }> }
    | undefined;
  assert.ok(criteria?.Filters && criteria.Filters.length > 0, "Expected FilterCriteria.Filters");
  return criteria.Filters.map((f) => JSON.parse(f.Pattern));
}

/** Evaluates a Lambda ESM (EventBridge-style) equality pattern against a stream record. */
function matchesPattern(pattern: unknown, value: unknown): boolean {
  if (Array.isArray(pattern)) {
    for (const allowed of pattern) {
      assert.ok(
        allowed === null || typeof allowed !== "object",
        "Unsupported FilterCriteria operator in synthesized pattern"
      );
    }
    const candidates = Array.isArray(value) ? value : [value];
    return candidates.some((c) => pattern.includes(c));
  }
  if (pattern && typeof pattern === "object") {
    if (!value || typeof value !== "object") return false;
    return Object.entries(pattern).every(([key, sub]) =>
      matchesPattern(sub, (value as Record<string, unknown>)[key])
    );
  }
  throw new Error("Unsupported FilterCriteria pattern node");
}

function matchedByFilter(template: Template, records: DynamoDBRecord[]): DynamoDBRecord[] {
  const patterns = filterPatterns(template);
  return records.filter((r) => patterns.some((p) => matchesPattern(p, r)));
}

/** Runs the real publisher handler with process.env set from the synthesized Lambda Environment. */
async function runPublisher(
  template: Template,
  records: DynamoDBRecord[],
  eventBridge: FakeEventBridge,
  errorLogs: unknown[][]
): Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }> {
  const env = publisherEnvVars(template);
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    const handler = createPublisherHandler({
      eventBridgeClient: eventBridge,
      nowFn: () => FIXED_NOW_MS,
      logger: { error: (...args: unknown[]) => errorLogs.push(args) },
    });
    const result = await handler({ Records: records } as DynamoDBStreamEvent, dummyContext, () => {});
    return result as { batchItemFailures: Array<{ itemIdentifier: string }> };
  } finally {
    for (const [key, previous] of Object.entries(saved)) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}

function withSilencedConsoleError<T>(fn: (logs: unknown[][]) => Promise<T>): Promise<T> {
  const original = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    logs.push(args);
  };
  return fn(logs).finally(() => {
    console.error = original;
  });
}

function parseBody(res: APIGatewayProxyStructuredResultV2): Record<string, unknown> {
  return JSON.parse(res.body as string) as Record<string, unknown>;
}

function entryDetails(call: PutEventsCommandLike): Array<Record<string, unknown>> {
  return (call.input.Entries ?? []).map((e) => JSON.parse(e.Detail as string));
}

// ---------------------------------------------------------------------------
// Integration tests
// ---------------------------------------------------------------------------

describe("OrderCompleted events integration (capture -> stream filter -> publisher -> EventBridge)", () => {
  test("Capture survives a throwing onOrderCompleted hook and the stream path emits one canonical event with overrides", async (t) => {
    // GIVEN a stack synthesized from CLI context with a shared bus, custom source, and opt-in payerEmail
    const template = synth({
      stage: "prod",
      eventBusName: "shared-orders-bus",
      eventSource: "acme.store.orders",
      includePayerEmailInEvents: "true",
    });
    const table = new FakeOrdersTable();
    table.seed(createdOrder());
    const realEventBridgeSends = spyOnRealEventBridgeSends(t);
    const publisherEventBridge = new FakeEventBridge();
    const providerCalls: string[] = [];
    let hookCalls = 0;

    // WHEN the real capture handler completes the order with a throwing in-process hook
    const { response, errors } = await withSilencedConsoleError(async (logs) => {
      const handler = createCaptureHandler({
        ddbClient: table as never,
        ordersTable: ORDERS_TABLE_NAME,
        paymentProvider: paymentStub("buyer@example.com", providerCalls),
        nowFn: () => FIXED_NOW_MS,
        onOrderCompleted: async () => {
          hookCalls += 1;
          throw new Error("hook exploded");
        },
      });
      return { response: await invokeCapture(handler, "PP_ORDER_12345"), errors: logs };
    });

    // THEN the hook error is logged and swallowed, HTTP 200 is returned, and capture makes 0 EventBridge calls
    assert.strictEqual(response.statusCode, 200);
    assert.strictEqual(parseBody(response).orderId, "PP_ORDER_12345");
    assert.strictEqual(hookCalls, 1);
    assert.ok(
      errors.some((args) => args[0] === "onOrderCompleted hook failed"),
      "Expected the onOrderCompleted failure to be logged"
    );
    assert.strictEqual(realEventBridgeSends(), 0);
    assert.strictEqual(publisherEventBridge.calls.length, 0);
    assert.deepStrictEqual(providerCalls, ["PP_ORDER_12345"]);

    // AND the CREATED->COMPLETED MODIFY stream record matches the synthesized FilterCriteria
    assert.strictEqual(table.streamRecords.length, 1);
    assert.strictEqual(table.streamRecords[0].eventName, "MODIFY");
    assert.strictEqual(table.streamRecords[0].dynamodb?.OldImage?.status?.S, "CREATED");
    assert.strictEqual(table.streamRecords[0].dynamodb?.NewImage?.status?.S, "COMPLETED");
    const matched = matchedByFilter(template, table.streamRecords);
    assert.strictEqual(matched.length, 1);

    // AND the real publisher emits the canonical event using the synthesized environment
    const publisherLogs: unknown[][] = [];
    const result = await runPublisher(template, matched, publisherEventBridge, publisherLogs);
    assert.deepStrictEqual(result, { batchItemFailures: [] });
    assert.strictEqual(publisherEventBridge.calls.length, 1);
    const entries = publisherEventBridge.calls[0].input.Entries ?? [];
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].EventBusName, "shared-orders-bus");
    assert.strictEqual(entries[0].Source, "acme.store.orders");
    assert.strictEqual(entries[0].DetailType, "OrderCompleted");
    const detail = entryDetails(publisherEventBridge.calls[0])[0];
    assert.strictEqual(detail.orderId, "PP_ORDER_12345");
    assert.strictEqual(detail.offerId, "off-10");
    assert.strictEqual(detail.offerTitle, "Architecture Pack");
    assert.strictEqual(detail.stage, "prod");
    assert.strictEqual(detail.payerEmail, "buyer@example.com");
    assert.strictEqual(detail.amountValue, "10.00");
    assert.strictEqual(detail.amountCurrency, "USD");
    assert.ok(!("s3Key" in detail), "Detail must omit s3Key");
    assert.ok(!("downloadUrl" in detail), "Detail must omit downloadUrl");
    assert.ok(!(entries[0].Detail as string).includes("content/uuid-pack.zip"));
    assert.strictEqual(publisherLogs.length, 0);
  });

  test("Duplicate capture, INSERT, downloadCount MODIFY, and TTL REMOVE never reach EventBridge", async () => {
    // GIVEN a default stack and an order that is already COMPLETED
    const template = synth();
    const table = new FakeOrdersTable();
    const completed = createdOrder({
      orderId: "PP_COMPLETED_1",
      status: "COMPLETED",
      completedAt: "2026-12-13T09:30:00.000Z",
      payerEmail: "buyer@example.com",
    });
    table.seed(completed);
    const providerCalls: string[] = [];

    // WHEN capture is invoked again for the COMPLETED order
    const handler = createCaptureHandler({
      ddbClient: table as never,
      ordersTable: ORDERS_TABLE_NAME,
      paymentProvider: paymentStub("buyer@example.com", providerCalls),
      nowFn: () => FIXED_NOW_MS,
    });
    const response = await invokeCapture(handler, "PP_COMPLETED_1");

    // THEN it performs 0 UpdateCommand writes and returns 200 with orderId and downloadUrl
    assert.strictEqual(response.statusCode, 200);
    const body = parseBody(response);
    assert.strictEqual(body.orderId, "PP_COMPLETED_1");
    assert.strictEqual(body.downloadUrl, "https://d123.cloudfront.net/api/download/PP_COMPLETED_1");
    assert.strictEqual(table.updateCommands.length, 0);
    assert.strictEqual(providerCalls.length, 0);
    assert.strictEqual(table.streamRecords.length, 0, "duplicate capture must not write to the table");

    // AND INSERT (CREATED), COMPLETED->COMPLETED MODIFY, and TTL REMOVE stream records are produced
    table.insert(createdOrder({ orderId: "PP_INSERTED_1" }));
    table.incrementDownloadCount("PP_COMPLETED_1");
    table.expire("PP_COMPLETED_1");
    const records = table.streamRecords;
    assert.deepStrictEqual(
      records.map((r) => r.eventName),
      ["INSERT", "MODIFY", "REMOVE"]
    );
    assert.strictEqual(records[1].dynamodb?.OldImage?.status?.S, "COMPLETED");
    assert.strictEqual(records[1].dynamodb?.NewImage?.status?.S, "COMPLETED");
    assert.strictEqual(records[1].dynamodb?.OldImage?.downloadCount?.N, "0");
    assert.strictEqual(records[1].dynamodb?.NewImage?.downloadCount?.N, "1");

    // THEN the synthesized FilterCriteria matches none of them
    assert.strictEqual(matchedByFilter(template, records).length, 0);

    // AND the real publisher, even when handed all three, makes 0 PutEvents calls
    const eventBridge = new FakeEventBridge();
    const result = await runPublisher(template, records, eventBridge, []);
    assert.strictEqual(eventBridge.calls.length, 0);
    assert.deepStrictEqual(result, { batchItemFailures: [] });
  });

  test("A non-retryable PutEvents rejection leaves capture untouched and reports one batch item failure", async (t) => {
    // GIVEN a default stack and EventBridge rejecting every entry with MalformedDetail
    const template = synth();
    const busId = eventBusLogicalId(template);
    const publisherFn = findFunctionByLogicalIdPart(template, "OrderEventsPublisherFn");
    assert.deepStrictEqual(publisherFn.vars.EVENT_BUS_NAME, { Ref: busId });
    assert.strictEqual(publisherFn.vars.INCLUDE_PAYER_EMAIL_IN_EVENTS, "false");

    const table = new FakeOrdersTable();
    table.seed(createdOrder());
    const realEventBridgeSends = spyOnRealEventBridgeSends(t);
    const publisherEventBridge = new FakeEventBridge(async () => ({
      FailedEntryCount: 1,
      Entries: [{ ErrorCode: "MalformedDetail", ErrorMessage: "Detail is malformed" }],
    }));

    // WHEN the real capture handler completes the order
    const handler = createCaptureHandler({
      ddbClient: table as never,
      ordersTable: ORDERS_TABLE_NAME,
      paymentProvider: paymentStub("buyer@example.com"),
      nowFn: () => FIXED_NOW_MS,
    });
    const response = await invokeCapture(handler, "PP_ORDER_12345");

    // THEN it commits only to OrdersTable and returns 200 with orderId and downloadUrl
    assert.strictEqual(response.statusCode, 200);
    const body = parseBody(response);
    assert.strictEqual(body.orderId, "PP_ORDER_12345");
    assert.strictEqual(typeof body.downloadUrl, "string");
    assert.strictEqual(table.updateCommands.length, 1);
    assert.strictEqual(table.items.get("PP_ORDER_12345")?.status, "COMPLETED");
    assert.strictEqual(realEventBridgeSends(), 0);
    assert.strictEqual(publisherEventBridge.calls.length, 0);

    // AND the real publisher processes the filter-matching MODIFY record
    const matched = matchedByFilter(template, table.streamRecords);
    assert.strictEqual(matched.length, 1);
    const logs: unknown[][] = [];
    const result = await runPublisher(template, matched, publisherEventBridge, logs);

    // THEN it makes exactly 1 PutEvents call (0 in-invocation retries) to the resolved dedicated bus
    const resolvedBusName = resolveEnvValue(template, { Ref: busId });
    assert.strictEqual(publisherEventBridge.calls.length, 1);
    const entries = publisherEventBridge.calls[0].input.Entries ?? [];
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].EventBusName, resolvedBusName);
    assert.strictEqual(entries[0].Source, "pay2get.orders");
    const detail = entryDetails(publisherEventBridge.calls[0])[0];
    assert.strictEqual(detail.stage, "dev");
    assert.ok(!("payerEmail" in detail), "payerEmail must be omitted by default");

    // AND reports the record via ReportBatchItemFailures
    const sequenceNumber = matched[0].dynamodb?.SequenceNumber as string;
    assert.deepStrictEqual(result, { batchItemFailures: [{ itemIdentifier: sequenceNumber }] });
    assert.ok(logs.length >= 1, "Expected a structured error log");
    assert.ok(!JSON.stringify(logs).includes("buyer@example.com"), "logs must not leak payerEmail");

    // AND the ESM / DLQ contract matches the handler's failure reporting
    const mapping = Object.values(resourcesOfType(template, "AWS::Lambda::EventSourceMapping"))[0];
    assert.deepStrictEqual(mapping.Properties?.FunctionResponseTypes, ["ReportBatchItemFailures"]);
    const dlqId = Object.keys(resourcesOfType(template, "AWS::SQS::Queue")).find((id) =>
      id.includes("OrderEventsDlq")
    );
    assert.ok(dlqId, "Expected OrderEventsDlq");
    assert.deepStrictEqual(
      (mapping.Properties?.DestinationConfig as { OnFailure?: { Destination?: unknown } })
        ?.OnFailure?.Destination,
      { "Fn::GetAtt": [dlqId, "Arn"] }
    );
    assert.deepStrictEqual(
      mapping.Properties?.EventSourceArn,
      Object.entries(resourcesOfType(template, "AWS::DynamoDB::Table"))
        .filter(([, t]) => (t.Properties as { StreamSpecification?: unknown }).StreamSpecification)
        .map(([id]) => ({ "Fn::GetAtt": [id, "StreamArn"] }))[0]
    );

    // AND the stack exports the new outputs and still has 11 routes
    const outputs = (template.toJSON().Outputs ?? {}) as Record<string, unknown>;
    for (const name of ["EventBusName", "EventBusArn", "OrderEventsDlqUrl"]) {
      assert.ok(name in outputs, `Expected output ${name}`);
    }
    template.resourceCountIs("AWS::ApiGatewayV2::Route", 11);
  });

  test("An EventBridge outage across 12 captured orders retries chunk 1 three times, skips chunk 2, and fails all 12 items", async (t) => {
    // GIVEN a default stack and EventBridge rejecting every PutEvents call
    const template = synth();
    const busId = eventBusLogicalId(template);
    const publisherFn = findFunctionByLogicalIdPart(template, "OrderEventsPublisherFn");
    assert.deepStrictEqual(publisherFn.vars.EVENT_BUS_NAME, { Ref: busId });
    assert.strictEqual(publisherFn.vars.INCLUDE_PAYER_EMAIL_IN_EVENTS, "false");

    const table = new FakeOrdersTable();
    const orderIds = Array.from({ length: 12 }, (_, i) => `PP_ORDER_${String(i).padStart(4, "0")}`);
    for (const orderId of orderIds) table.seed(createdOrder({ orderId }));
    const realEventBridgeSends = spyOnRealEventBridgeSends(t);
    const publisherEventBridge = new FakeEventBridge(async () => {
      throw new Error("EventBridge unreachable");
    });

    // WHEN the real capture handler completes all 12 orders
    const handler = createCaptureHandler({
      ddbClient: table as never,
      ordersTable: ORDERS_TABLE_NAME,
      paymentProvider: paymentStub("buyer@example.com"),
      nowFn: () => FIXED_NOW_MS,
    });
    for (const orderId of orderIds) {
      const response = await invokeCapture(handler, orderId);
      assert.strictEqual(response.statusCode, 200);
      const body = parseBody(response);
      assert.strictEqual(body.orderId, orderId);
      assert.strictEqual(typeof body.downloadUrl, "string");
    }

    // THEN all commits hit only OrdersTable and produce 12 filter-matching records seq-0..seq-11
    assert.strictEqual(table.updateCommands.length, 12);
    assert.strictEqual(realEventBridgeSends(), 0);
    assert.strictEqual(publisherEventBridge.calls.length, 0);
    const matched = matchedByFilter(template, table.streamRecords);
    const expectedSeqs = Array.from({ length: 12 }, (_, i) => `seq-${i}`);
    assert.deepStrictEqual(
      matched.map((r) => r.dynamodb?.SequenceNumber),
      expectedSeqs
    );

    // WHEN the real publisher processes the 12-record batch
    const logs: unknown[][] = [];
    const result = await runPublisher(template, matched, publisherEventBridge, logs);

    // THEN chunk 1 is attempted 3 times and chunk 2 is never sent
    const resolvedBusName = resolveEnvValue(template, { Ref: busId });
    assert.strictEqual(publisherEventBridge.calls.length, 3);
    for (const call of publisherEventBridge.calls) {
      const entries = call.input.Entries ?? [];
      assert.strictEqual(entries.length, 10);
      assert.ok(entries.every((e) => e.EventBusName === resolvedBusName));
      assert.ok(entries.every((e) => e.Source === "pay2get.orders"));
      const details = entryDetails(call);
      assert.deepStrictEqual(
        details.map((d) => d.orderId),
        orderIds.slice(0, 10)
      );
      assert.ok(details.every((d) => d.stage === "dev"));
      assert.ok(details.every((d) => !("payerEmail" in d)));
    }
    const sentOrderIds = new Set(
      publisherEventBridge.calls.flatMap((call) => entryDetails(call).map((d) => d.orderId))
    );
    assert.ok(!sentOrderIds.has("PP_ORDER_0010") && !sentOrderIds.has("PP_ORDER_0011"));

    // AND all 12 items are reported failed, in order
    assert.deepStrictEqual(result, {
      batchItemFailures: expectedSeqs.map((itemIdentifier) => ({ itemIdentifier })),
    });
    assert.ok(!JSON.stringify(logs).includes("buyer@example.com"), "logs must not leak payerEmail");
  });
});
