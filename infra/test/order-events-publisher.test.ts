import { describe, test } from "node:test";
import assert from "node:assert";
import type { AttributeValue, DynamoDBRecord, DynamoDBStreamEvent } from "aws-lambda";
import {
  createHandler,
  type EventBridgeClientLike,
  type OrderEventsLogger,
  type PutEventsCommandLike,
  type PutEventsCommandOutputLike,
  type PutEventsEntryLike,
} from "../lambda/order-events-publisher/index";

const FIXED_NOW_MS = 1797156000000; // 2026-12-13T10:00:00.000Z

const ENV_KEYS = [
  "EVENT_BUS_NAME",
  "STAGE",
  "EVENT_SOURCE",
  "INCLUDE_PAYER_EMAIL_IN_EVENTS",
] as const;

async function withEnv(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<void>
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    previous.set(key, process.env[key]);
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      const next = overrides[key];
      if (next === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = next;
      }
    }
  }
  try {
    await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const oldVal = previous.get(key);
      if (oldVal === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = oldVal;
      }
    }
  }
}

function makeOrderImage(
  overrides: Record<string, AttributeValue | undefined> = {}
): Record<string, AttributeValue> {
  const base: Record<string, AttributeValue> = {
    orderId: { S: "PP_ORDER_12345" },
    offerId: { S: "off-10" },
    offerTitle: { S: "Architecture Pack" },
    amountValue: { S: "10" },
    amountCurrency: { S: "USD" },
    status: { S: "COMPLETED" },
    completedAt: { S: "2026-12-13T10:00:00.000Z" },
    createdAt: { S: "2026-12-13T09:00:00.000Z" },
    downloadCount: { N: "0" },
    ttl: { N: "1799748000" },
  };
  const merged: Record<string, AttributeValue> = { ...base };
  for (const [key, val] of Object.entries(overrides)) {
    if (val === undefined) {
      delete merged[key];
    } else {
      merged[key] = val;
    }
  }
  return merged;
}

function makeModifyTransitionRecord(
  sequenceNumber: string,
  newImageOverrides: Record<string, AttributeValue | undefined> = {},
  oldImageOverrides: Record<string, AttributeValue | undefined> = {}
): DynamoDBRecord {
  const orderIdAttr = newImageOverrides.orderId ?? { S: `PP_ORDER_${sequenceNumber}` };
  return {
    eventID: `evt-${sequenceNumber}`,
    eventName: "MODIFY",
    eventSource: "aws:dynamodb",
    dynamodb: {
      SequenceNumber: sequenceNumber,
      OldImage: makeOrderImage({
        orderId: orderIdAttr,
        status: { S: "CREATED" },
        completedAt: undefined,
        ...oldImageOverrides,
      }),
      NewImage: makeOrderImage({
        orderId: orderIdAttr,
        status: { S: "COMPLETED" },
        ...newImageOverrides,
      }),
    },
  };
}

function createFakeEventBridgeClient(
  responder: (entries: PutEventsEntryLike[], callIndex: number) => Promise<PutEventsCommandOutputLike>
): { client: EventBridgeClientLike; calls: PutEventsEntryLike[][] } {
  const calls: PutEventsEntryLike[][] = [];
  const client: EventBridgeClientLike = {
    send: async (command: PutEventsCommandLike) => {
      const entries = [...(command.input.Entries ?? [])];
      const callIndex = calls.length;
      calls.push(entries);
      return responder(entries, callIndex);
    },
  };
  return { client, calls };
}

function createFakeLogger(): {
  logger: OrderEventsLogger;
  calls: unknown[][];
  structuredRecords: () => Record<string, unknown>[];
  serializedLogs: () => string;
} {
  const calls: unknown[][] = [];
  const logger: OrderEventsLogger = {
    error: (...args: unknown[]) => {
      calls.push(args);
    },
  };

  function structuredRecords(): Record<string, unknown>[] {
    const records: Record<string, unknown>[] = [];
    for (const args of calls) {
      for (const arg of args) {
        if (typeof arg === "string") {
          try {
            const parsed: unknown = JSON.parse(arg);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              records.push(parsed as Record<string, unknown>);
            }
          } catch {
            // ignore non-JSON log prefixes
          }
        } else if (arg && typeof arg === "object" && !Array.isArray(arg) && !(arg instanceof Error)) {
          records.push(arg as Record<string, unknown>);
        }
      }
    }
    return records;
  }

  function serializedLogs(): string {
    return calls
      .map((args) =>
        args
          .map((arg) => {
            if (typeof arg === "string") return arg;
            if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
            try {
              return JSON.stringify(arg);
            } catch {
              return String(arg);
            }
          })
          .join(" ")
      )
      .join("\n");
  }

  return { logger, calls, structuredRecords, serializedLogs };
}

function assertLogsOmitSensitiveFields(
  structuredRecords: Record<string, unknown>[],
  serializedLogs: string,
  sensitiveValues: string[]
): void {
  for (const value of sensitiveValues) {
    assert.strictEqual(
      serializedLogs.includes(value),
      false,
      `Expected logs not to contain sensitive value "${value}"`
    );
  }
  for (const record of structuredRecords) {
    for (const forbiddenKey of ["s3Key", "downloadUrl", "payerEmail", "credentials"]) {
      assert.strictEqual(
        forbiddenKey in record,
        false,
        `Expected structured log record not to contain key "${forbiddenKey}"`
      );
    }
  }
}

describe("order-events-publisher", () => {
  test("ignores INSERT CREATED, MODIFY COMPLETED->COMPLETED downloadCount updates, and TTL REMOVE records", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async (entries) => ({
      FailedEntryCount: 0,
      Entries: entries.map((_, i) => ({ EventId: `evt-${i}` })),
    }));
    const { logger } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });

    const event: DynamoDBStreamEvent = {
      Records: [
        {
          eventID: "evt-insert",
          eventName: "INSERT",
          eventSource: "aws:dynamodb",
          dynamodb: {
            SequenceNumber: "seq-insert",
            NewImage: makeOrderImage({
              orderId: { S: "PP_ORDER_INSERT" },
              status: { S: "CREATED" },
              completedAt: undefined,
            }),
          },
        },
        {
          eventID: "evt-download",
          eventName: "MODIFY",
          eventSource: "aws:dynamodb",
          dynamodb: {
            SequenceNumber: "seq-download",
            OldImage: makeOrderImage({
              orderId: { S: "PP_ORDER_DOWNLOAD" },
              status: { S: "COMPLETED" },
              downloadCount: { N: "0" },
            }),
            NewImage: makeOrderImage({
              orderId: { S: "PP_ORDER_DOWNLOAD" },
              status: { S: "COMPLETED" },
              downloadCount: { N: "1" },
            }),
          },
        },
        {
          eventID: "evt-remove",
          eventName: "REMOVE",
          eventSource: "aws:dynamodb",
          dynamodb: {
            SequenceNumber: "seq-remove",
            OldImage: makeOrderImage({
              orderId: { S: "PP_ORDER_REMOVE" },
              status: { S: "COMPLETED" },
            }),
          },
        },
      ],
    };

    // WHEN
    const result = await handler(event);

    // THEN
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(result, { batchItemFailures: [] });
  });

  test("rejects oversized and invalid records before PutEvents, logs structured errorCodes without secrets/PII, and returns batchItemFailures", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async (entries) => ({
      FailedEntryCount: 0,
      Entries: entries.map((_, i) => ({ EventId: `evt-${i}` })),
    }));
    const { logger, structuredRecords, serializedLogs } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });

    const seq9 = makeModifyTransitionRecord("seq-9", {
      orderId: { S: "PP_ORDER_9" },
      offerId: { S: "o".repeat(65600) },
      s3Key: { S: "content/secret-9.zip" },
      downloadUrl: { S: "https://dl.example/secret-9" },
      payerEmail: { S: "buyer9@example.com" },
      credentials: { M: { clientSecret: { S: "paypal-secret-123" } } },
    });
    const seq10 = makeModifyTransitionRecord("seq-10", {
      orderId: { S: "PP_ORDER_10" },
      amountCurrency: { S: "INVALID" },
      s3Key: { S: "content/secret-10.zip" },
      downloadUrl: { S: "https://dl.example/secret-10" },
      payerEmail: { S: "buyer10@example.com" },
      credentials: { M: { clientSecret: { S: "paypal-secret-123" } } },
    });

    // WHEN
    const result = await handler({ Records: [seq9, seq10] });

    // THEN
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(result, {
      batchItemFailures: [{ itemIdentifier: "seq-9" }, { itemIdentifier: "seq-10" }],
    });

    const records = structuredRecords();
    const logForSeq9 = records.find(
      (r) => r.errorCode === "DetailTooLarge" && r.sequenceNumber === "seq-9"
    );
    const logForSeq10 = records.find(
      (r) => r.errorCode === "InvalidOrderRecord" && r.sequenceNumber === "seq-10"
    );
    assert.ok(logForSeq9, "Expected structured log with errorCode DetailTooLarge for seq-9");
    assert.ok(logForSeq10, "Expected structured log with errorCode InvalidOrderRecord for seq-10");
    assertLogsOmitSensitiveFields(records, serializedLogs(), [
      "content/secret-9.zip",
      "content/secret-10.zip",
      "https://dl.example/secret-9",
      "https://dl.example/secret-10",
      "buyer9@example.com",
      "buyer10@example.com",
      "paypal-secret-123",
    ]);
  });

  test("reads process.env configuration, decodes S and N AttributeValues, and chunks 12 valid records into PutEvents calls of 10 and 2", async () => {
    await withEnv(
      {
        EVENT_BUS_NAME: "orders-bus",
        STAGE: "prod",
        EVENT_SOURCE: "acme.store.orders",
        INCLUDE_PAYER_EMAIL_IN_EVENTS: "true",
      },
      async () => {
        // GIVEN
        const { client, calls } = createFakeEventBridgeClient(async (entries, callIndex) => ({
          FailedEntryCount: 0,
          Entries: entries.map((_, i) => ({ EventId: `evt-${callIndex}-${i}` })),
        }));
        const { logger } = createFakeLogger();
        const handler = createHandler({
          eventBridgeClient: client,
          nowFn: () => FIXED_NOW_MS,
          logger,
        });

        const records = Array.from({ length: 12 }, (_, i) =>
          makeModifyTransitionRecord(`seq-${i}`, {
            orderId: { S: `PP_ORDER_${i}` },
            payerEmail: { S: "buyer@example.com" },
            ttl: { N: "1799748000" },
          })
        );

        // WHEN
        const result = await handler({ Records: records });

        // THEN
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0].length, 10);
        assert.strictEqual(calls[1].length, 2);
        assert.deepStrictEqual(result, { batchItemFailures: [] });

        const allSentEntries = [...calls[0], ...calls[1]];
        assert.strictEqual(allSentEntries.length, 12);
        for (let i = 0; i < allSentEntries.length; i += 1) {
          const entry = allSentEntries[i];
          assert.strictEqual(entry.EventBusName, "orders-bus");
          assert.strictEqual(entry.Source, "acme.store.orders");
          assert.strictEqual(entry.DetailType, "OrderCompleted");
          assert.ok(entry.Time instanceof Date && Number.isFinite(entry.Time.getTime()));
          assert.strictEqual(typeof entry.Detail, "string");
          const detail = JSON.parse(entry.Detail!) as Record<string, unknown>;
          assert.strictEqual(detail.orderId, `PP_ORDER_${i}`);
          assert.strictEqual(detail.stage, "prod");
          assert.strictEqual(detail.payerEmail, "buyer@example.com");
          assert.strictEqual(detail.expiresAt, "2027-01-12T10:00:00.000Z");
        }
      }
    );
  });

  test("defaults Source/stage/payerEmail omission when env vars are unset and retries only retryable and unrecognized PutEvents failures", async () => {
    await withEnv(
      {
        EVENT_BUS_NAME: "orders-bus",
        STAGE: undefined,
        EVENT_SOURCE: undefined,
        INCLUDE_PAYER_EMAIL_IN_EVENTS: undefined,
      },
      async () => {
        // GIVEN
        const { client, calls } = createFakeEventBridgeClient(async (_entries, callIndex) => {
          if (callIndex === 0) {
            return {
              FailedEntryCount: 2,
              Entries: [
                { EventId: "evt-0" },
                { ErrorCode: "ThrottlingException", ErrorMessage: "Rate exceeded" },
                { ErrorCode: "UnknownTransientError", ErrorMessage: "Temporary glitch" },
                { EventId: "evt-3" },
              ],
            };
          }
          return {
            FailedEntryCount: 0,
            Entries: [{ EventId: "evt-1" }, { EventId: "evt-2" }],
          };
        });
        const { logger } = createFakeLogger();
        const handler = createHandler({
          eventBridgeClient: client,
          nowFn: () => FIXED_NOW_MS,
          logger,
        });

        const records = ["seq-0", "seq-1", "seq-2", "seq-3"].map((seq, i) =>
          makeModifyTransitionRecord(seq, {
            orderId: { S: `PP_ORDER_${i}` },
            payerEmail: { S: "buyer@example.com" },
          })
        );

        // WHEN
        const result = await handler({ Records: records });

        // THEN
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0].length, 4);
        for (const entry of calls[0]) {
          assert.strictEqual(entry.EventBusName, "orders-bus");
          assert.strictEqual(entry.Source, "pay2get.orders");
          assert.strictEqual(entry.DetailType, "OrderCompleted");
          const detail = JSON.parse(entry.Detail!) as Record<string, unknown>;
          assert.strictEqual(detail.stage, "dev");
          assert.strictEqual("payerEmail" in detail, false);
        }

        assert.strictEqual(calls[1].length, 2);
        assert.deepStrictEqual(
          calls[1].map((e) => (JSON.parse(e.Detail!) as { orderId: string }).orderId),
          ["PP_ORDER_1", "PP_ORDER_2"]
        );
        assert.deepStrictEqual(result, { batchItemFailures: [] });
      }
    );
  });

  test("retries only failed InternalFailure subset across 2 in-invocation retries (3 total calls) and returns unrecovered item", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async (_entries, callIndex) => {
      if (callIndex === 0) {
        return {
          FailedEntryCount: 1,
          Entries: [
            { EventId: "evt-0" },
            { ErrorCode: "InternalFailure", ErrorMessage: "Internal error" },
            { EventId: "evt-2" },
          ],
        };
      }
      return {
        FailedEntryCount: 1,
        Entries: [{ ErrorCode: "InternalFailure", ErrorMessage: "Internal error" }],
      };
    });
    const { logger } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });

    const records = ["seq-0", "seq-1", "seq-2"].map((seq, i) =>
      makeModifyTransitionRecord(seq, { orderId: { S: `PP_ORDER_${i}` } })
    );

    // WHEN
    const result = await handler({ Records: records });

    // THEN
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[0].length, 3);
    assert.strictEqual(calls[1].length, 1);
    assert.strictEqual((JSON.parse(calls[1][0].Detail!) as { orderId: string }).orderId, "PP_ORDER_1");
    assert.strictEqual(calls[2].length, 1);
    assert.strictEqual((JSON.parse(calls[2][0].Detail!) as { orderId: string }).orderId, "PP_ORDER_1");
    assert.deepStrictEqual(result, { batchItemFailures: [{ itemIdentifier: "seq-1" }] });
  });

  test("does not retry non-retryable MalformedDetail entries, logs structured error without secrets/PII, and returns failed itemIdentifier", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async () => ({
      FailedEntryCount: 1,
      Entries: [
        { EventId: "evt-0" },
        { ErrorCode: "MalformedDetail", ErrorMessage: "Malformed JSON detail" },
        { EventId: "evt-2" },
      ],
    }));
    const { logger, structuredRecords, serializedLogs } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });

    const records = ["seq-0", "seq-1", "seq-2"].map((seq, i) =>
      makeModifyTransitionRecord(seq, {
        orderId: { S: `PP_ORDER_${i}` },
        s3Key: { S: "content/secret.zip" },
        downloadUrl: { S: "https://dl.example/secret" },
        payerEmail: { S: "buyer@example.com" },
        credentials: { M: { clientSecret: { S: "paypal-secret-123" } } },
      })
    );

    // WHEN
    const result = await handler({ Records: records });

    // THEN
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(result, { batchItemFailures: [{ itemIdentifier: "seq-1" }] });

    const logged = structuredRecords();
    const malformedLog = logged.find(
      (r) => r.errorCode === "MalformedDetail" && r.sequenceNumber === "seq-1"
    );
    assert.ok(malformedLog, "Expected structured log with errorCode MalformedDetail for seq-1");
    assert.strictEqual(malformedLog.orderId, "PP_ORDER_1");
    assertLogsOmitSensitiveFields(logged, serializedLogs(), [
      "content/secret.zip",
      "https://dl.example/secret",
      "buyer@example.com",
      "paypal-secret-123",
    ]);
  });

  test("retries whole chunk 3 times and fails all chunk records when PutEvents returns undefined Entries or mismatched Entries length", async () => {
    // GIVEN
    const records = ["seq-0", "seq-1"].map((seq, i) =>
      makeModifyTransitionRecord(seq, { orderId: { S: `PP_ORDER_${i}` } })
    );

    const fakeA = createFakeEventBridgeClient(async () => ({
      FailedEntryCount: 0,
      Entries: undefined,
    }));
    const handlerA = createHandler({
      eventBridgeClient: fakeA.client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger: createFakeLogger().logger,
    });

    const fakeB = createFakeEventBridgeClient(async () => ({
      FailedEntryCount: 0,
      Entries: [{ EventId: "evt-0" }],
    }));
    const handlerB = createHandler({
      eventBridgeClient: fakeB.client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger: createFakeLogger().logger,
    });

    // WHEN
    const resultA = await handlerA({ Records: records });
    const resultB = await handlerB({ Records: records });

    // THEN
    assert.strictEqual(fakeA.calls.length, 3);
    assert.deepStrictEqual(
      fakeA.calls.map((c) => c.length),
      [2, 2, 2]
    );
    assert.deepStrictEqual(resultA, {
      batchItemFailures: [{ itemIdentifier: "seq-0" }, { itemIdentifier: "seq-1" }],
    });

    assert.strictEqual(fakeB.calls.length, 3);
    assert.deepStrictEqual(
      fakeB.calls.map((c) => c.length),
      [2, 2, 2]
    );
    assert.deepStrictEqual(resultB, {
      batchItemFailures: [{ itemIdentifier: "seq-0" }, { itemIdentifier: "seq-1" }],
    });
  });

  test("short-circuits chunk 2 without PutEvents calls when chunk 1 ends with a non-retryable failure", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async (entries) => ({
      FailedEntryCount: 1,
      Entries: entries.map((_, i) =>
        i === 8
          ? { ErrorCode: "MalformedDetail", ErrorMessage: "Detail malformed" }
          : { EventId: `evt-${i}` }
      ),
    }));
    const { logger } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });

    const records = Array.from({ length: 12 }, (_, i) =>
      makeModifyTransitionRecord(`seq-${i}`, { orderId: { S: `PP_ORDER_${i}` } })
    );

    // WHEN
    const result = await handler({ Records: records });

    // THEN
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].length, 10);
    assert.deepStrictEqual(result, {
      batchItemFailures: [
        { itemIdentifier: "seq-8" },
        { itemIdentifier: "seq-10" },
        { itemIdentifier: "seq-11" },
      ],
    });
  });

  test("retries chunk once when PutEvents rejects on attempt 1 and succeeds on attempt 2", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async (entries, callIndex) => {
      if (callIndex === 0) {
        throw new Error("EventBridge network timeout");
      }
      return {
        FailedEntryCount: 0,
        Entries: entries.map((_, i) => ({ EventId: `evt-${i}` })),
      };
    });
    const { logger } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });

    const records = ["seq-0", "seq-1"].map((seq, i) =>
      makeModifyTransitionRecord(seq, { orderId: { S: `PP_ORDER_${i}` } })
    );

    // WHEN
    const result = await handler({ Records: records });

    // THEN
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(
      calls[0].map((e) => (JSON.parse(e.Detail!) as { orderId: string }).orderId),
      ["PP_ORDER_0", "PP_ORDER_1"]
    );
    assert.deepStrictEqual(
      calls[1].map((e) => (JSON.parse(e.Detail!) as { orderId: string }).orderId),
      ["PP_ORDER_0", "PP_ORDER_1"]
    );
    assert.deepStrictEqual(result, { batchItemFailures: [] });
  });

  test("exhausts 3 PutEvents attempts for rejected chunk 1, short-circuits chunk 2, logs structured error safely, and returns all 12 itemIdentifiers in order", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async () => {
      throw new Error("EventBridge unavailable");
    });
    const { logger, structuredRecords, serializedLogs } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });

    const records = Array.from({ length: 12 }, (_, i) =>
      makeModifyTransitionRecord(`seq-${i}`, {
        orderId: { S: `PP_ORDER_${i}` },
        s3Key: { S: "content/secret.zip" },
        downloadUrl: { S: "https://dl.example/secret" },
        payerEmail: { S: "buyer@example.com" },
        credentials: { M: { clientSecret: { S: "paypal-secret-123" } } },
      })
    );

    // WHEN
    const result = await handler({ Records: records });

    // THEN
    assert.strictEqual(calls.length, 3);
    assert.deepStrictEqual(
      calls.map((c) => c.length),
      [10, 10, 10]
    );
    assert.deepStrictEqual(result, {
      batchItemFailures: Array.from({ length: 12 }, (_, i) => ({ itemIdentifier: `seq-${i}` })),
    });

    const logged = structuredRecords();
    assert.ok(logged.length >= 1, "Expected at least one structured error log entry");
    assertLogsOmitSensitiveFields(logged, serializedLogs(), [
      "content/secret.zip",
      "https://dl.example/secret",
      "buyer@example.com",
      "paypal-secret-123",
    ]);
  });

  test("omits payerEmail when INCLUDE_PAYER_EMAIL_IN_EVENTS is explicitly set to \"false\"", async () => {
    await withEnv(
      {
        EVENT_BUS_NAME: "orders-bus",
        STAGE: undefined,
        EVENT_SOURCE: undefined,
        INCLUDE_PAYER_EMAIL_IN_EVENTS: "false",
      },
      async () => {
        // GIVEN
        const { client, calls } = createFakeEventBridgeClient(async () => ({
          FailedEntryCount: 0,
          Entries: [{ EventId: "evt-0" }],
        }));
        const { logger } = createFakeLogger();
        const handler = createHandler({
          eventBridgeClient: client,
          nowFn: () => FIXED_NOW_MS,
          logger,
        });

        const record = makeModifyTransitionRecord("seq-0", {
          orderId: { S: "PP_ORDER_0" },
          payerEmail: { S: "buyer@example.com" },
        });

        // WHEN
        const result = await handler({ Records: [record] });

        // THEN
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].length, 1);
        assert.strictEqual(calls[0][0].EventBusName, "orders-bus");
        assert.strictEqual(calls[0][0].Source, "pay2get.orders");
        assert.strictEqual(calls[0][0].DetailType, "OrderCompleted");
        const detail = JSON.parse(calls[0][0].Detail!) as Record<string, unknown>;
        assert.strictEqual(detail.stage, "dev");
        assert.strictEqual("payerEmail" in detail, false);
        assert.deepStrictEqual(result, { batchItemFailures: [] });
      }
    );
  });

  test("publishes only MODIFY records whose OldImage is CREATED and NewImage is COMPLETED", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async (entries) => ({
      FailedEntryCount: 0,
      Entries: entries.map((_, i) => ({ EventId: `evt-${i}` })),
    }));
    const { logger } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });
    const createdToCreated = makeModifyTransitionRecord("seq-created", {
      orderId: { S: "PP_ORDER_CREATED" },
      status: { S: "CREATED" },
      completedAt: undefined,
    });
    const insertWithTransitionImages: DynamoDBRecord = {
      ...makeModifyTransitionRecord("seq-insert", { orderId: { S: "PP_ORDER_INSERT" } }),
      eventName: "INSERT",
    };
    const removeWithTransitionImages: DynamoDBRecord = {
      ...makeModifyTransitionRecord("seq-remove", { orderId: { S: "PP_ORDER_REMOVE" } }),
      eventName: "REMOVE",
    };
    const validTransition = makeModifyTransitionRecord("seq-valid", {
      orderId: { S: "PP_ORDER_VALID" },
    });

    // WHEN
    const result = await handler({
      Records: [createdToCreated, insertWithTransitionImages, removeWithTransitionImages, validTransition],
    });

    // THEN
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(
      calls[0].map((e) => (JSON.parse(e.Detail!) as { orderId: string }).orderId),
      ["PP_ORDER_VALID"]
    );
    assert.deepStrictEqual(result, { batchItemFailures: [] });
  });

  test("does not retry any spec-listed non-retryable ErrorCode and returns the failed itemIdentifier", async () => {
    const nonRetryableCodes = [
      "AccessDeniedException",
      "InvalidAccountIdException",
      "InvalidArgument",
      "MalformedDetail",
      "RedactionFailure",
      "NotAuthorizedForSourceException",
      "NotAuthorizedForDetailTypeException",
    ];
    for (const errorCode of nonRetryableCodes) {
      // GIVEN
      const { client, calls } = createFakeEventBridgeClient(async () => ({
        FailedEntryCount: 1,
        Entries: [{ EventId: "evt-0" }, { ErrorCode: errorCode, ErrorMessage: "rejected" }],
      }));
      const { logger } = createFakeLogger();
      const handler = createHandler({
        eventBridgeClient: client,
        eventBusName: "orders-bus",
        nowFn: () => FIXED_NOW_MS,
        logger,
      });
      const records = ["seq-0", "seq-1"].map((seq, i) =>
        makeModifyTransitionRecord(seq, { orderId: { S: `PP_ORDER_${i}` } })
      );

      // WHEN
      const result = await handler({ Records: records });

      // THEN
      assert.strictEqual(calls.length, 1, `Expected no retry for ${errorCode}`);
      assert.deepStrictEqual(
        result,
        { batchItemFailures: [{ itemIdentifier: "seq-1" }] },
        `Expected seq-1 to fail for ${errorCode}`
      );
    }
  });

  test("isolates pre-PutEvents rejected records so valid records in the same batch are still published", async () => {
    // GIVEN
    const { client, calls } = createFakeEventBridgeClient(async (entries) => ({
      FailedEntryCount: 0,
      Entries: entries.map((_, i) => ({ EventId: `evt-${i}` })),
    }));
    const { logger } = createFakeLogger();
    const handler = createHandler({
      eventBridgeClient: client,
      eventBusName: "orders-bus",
      nowFn: () => FIXED_NOW_MS,
      logger,
    });
    const records = [
      makeModifyTransitionRecord("seq-0", { orderId: { S: "PP_ORDER_0" } }),
      makeModifyTransitionRecord("seq-1", {
        orderId: { S: "PP_ORDER_1" },
        amountCurrency: { S: "INVALID" },
      }),
      makeModifyTransitionRecord("seq-2", { orderId: { S: "PP_ORDER_2" } }),
      makeModifyTransitionRecord("seq-3", {
        orderId: { S: "PP_ORDER_3" },
        offerId: { S: "o".repeat(65600) },
      }),
      makeModifyTransitionRecord("seq-4", { orderId: { S: "PP_ORDER_4" } }),
    ];

    // WHEN
    const result = await handler({ Records: records });

    // THEN
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(
      calls[0].map((e) => (JSON.parse(e.Detail!) as { orderId: string }).orderId),
      ["PP_ORDER_0", "PP_ORDER_2", "PP_ORDER_4"]
    );
    assert.deepStrictEqual(result, {
      batchItemFailures: [{ itemIdentifier: "seq-1" }, { itemIdentifier: "seq-3" }],
    });
  });
});
