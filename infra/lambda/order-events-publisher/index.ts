import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import type {
  AttributeValue,
  Callback,
  Context,
  DynamoDBBatchResponse,
  DynamoDBRecord,
  DynamoDBStreamEvent,
  DynamoDBStreamHandler,
} from "aws-lambda";
import {
  mapOrderRecordToEventEntry,
  type MapOrderEventOptions,
  type OrderCompletedEventEntry,
  type OrderRecordInput,
} from "./mapper";

export interface PutEventsEntryLike {
  EventBusName?: string;
  Source?: string;
  DetailType?: string;
  Time?: Date;
  Detail?: string;
}

export interface PutEventsCommandLike {
  input: {
    Entries?: PutEventsEntryLike[];
  };
}

export interface PutEventsResultEntryLike {
  EventId?: string;
  ErrorCode?: string;
  ErrorMessage?: string;
}

export interface PutEventsCommandOutputLike {
  FailedEntryCount?: number;
  Entries?: PutEventsResultEntryLike[];
}

export interface EventBridgeClientLike {
  send(command: PutEventsCommandLike): Promise<PutEventsCommandOutputLike>;
}

export interface OrderEventsLogger {
  error: (...args: unknown[]) => void;
}

export interface OrderEventsPublisherDeps {
  eventBridgeClient?: EventBridgeClientLike;
  eventBusName?: string;
  stage?: string;
  eventSource?: string;
  includePayerEmailInEvents?: boolean;
  nowFn?: () => number;
  logger?: OrderEventsLogger;
}

export type OrderEventsPublisherHandler = (
  event: DynamoDBStreamEvent,
  context?: Context,
  callback?: Callback<DynamoDBBatchResponse | void>
) => Promise<DynamoDBBatchResponse>;

const MAX_PUT_EVENTS_BATCH_SIZE = 10;
const MAX_PUT_EVENTS_ATTEMPTS = 3; // 1 initial attempt + 2 immediate in-invocation retries

const NON_RETRYABLE_ERROR_CODES = new Set<string>([
  "AccessDeniedException",
  "InvalidAccountIdException",
  "InvalidArgument",
  "MalformedDetail",
  "RedactionFailure",
  "NotAuthorizedForSourceException",
  "NotAuthorizedForDetailTypeException",
]);

interface PreparedOrderEvent {
  sequenceNumber: string;
  orderId: string;
  entry: OrderCompletedEventEntry;
}

interface StructuredErrorLog {
  errorCode: string;
  errorMessage: string;
  sequenceNumber?: string;
  orderId?: string;
  sequenceNumbers?: string[];
}

let defaultEventBridgeClient: EventBridgeClientLike | undefined;

/** Returns a lazily initialized singleton EventBridgeClient wrapped in EventBridgeClientLike. */
function getDefaultEventBridgeClient(): EventBridgeClientLike {
  if (!defaultEventBridgeClient) {
    const client = new EventBridgeClient({});
    defaultEventBridgeClient = {
      send: (command) =>
        client.send(
          command instanceof PutEventsCommand
            ? command
            : new PutEventsCommand({ Entries: command.input.Entries })
        ),
    };
  }
  return defaultEventBridgeClient;
}

/** Emits a single-line JSON structured error log containing only safe diagnostic fields. */
function logStructuredError(logger: OrderEventsLogger, payload: StructuredErrorLog): void {
  logger.error(JSON.stringify(payload));
}

/** Matches only DynamoDB Stream MODIFY records transitioning status from CREATED to COMPLETED. */
function isCompletedTransition(record: DynamoDBRecord): boolean {
  return (
    record.eventName === "MODIFY" &&
    record.dynamodb?.OldImage?.status?.S === "CREATED" &&
    record.dynamodb?.NewImage?.status?.S === "COMPLETED"
  );
}

/** Decodes S and N DynamoDB AttributeValues from a stream NewImage into a plain record for mapping. */
function decodeOrderImage(image: Record<string, AttributeValue> | undefined): OrderRecordInput {
  const decoded: Record<string, unknown> = {};
  if (!image) {
    return decoded;
  }
  for (const [key, attr] of Object.entries(image)) {
    if (!attr) {
      continue;
    }
    if (attr.S !== undefined) {
      decoded[key] = attr.S;
    } else if (attr.N !== undefined) {
      const trimmed = attr.N.trim();
      if (trimmed.length > 0) {
        decoded[key] = Number(trimmed);
      }
    }
  }
  return decoded;
}

/** Splits an array into sequential chunks of at most chunkSize elements. */
function chunkItems<T>(items: T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

type ChunkSendResult =
  | { ok: true; entries: PutEventsResultEntryLike[] }
  | { ok: false; errorCode: string; errorMessage: string };

/** Sends one PutEvents batch and verifies that output.Entries aligns 1-to-1 with pending items. */
async function sendPutEventsChunk(
  client: EventBridgeClientLike,
  pending: PreparedOrderEvent[]
): Promise<ChunkSendResult> {
  try {
    const output = await client.send(
      new PutEventsCommand({
        Entries: pending.map((item) => item.entry),
      })
    );
    if (!output || !Array.isArray(output.Entries) || output.Entries.length !== pending.length) {
      return {
        ok: false,
        errorCode: "InvalidPutEventsResponse",
        errorMessage: "PutEvents response Entries missing or length mismatch",
      };
    }
    return { ok: true, entries: output.Entries };
  } catch (err) {
    return {
      ok: false,
      errorCode: err instanceof Error && err.name ? err.name : "PutEventsFailed",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Classifies positional PutEvents result entries into permanent failures (logged immediately)
 * and retryable items for the next in-invocation attempt.
 */
function partitionChunkAttemptResults(
  pending: PreparedOrderEvent[],
  resultEntries: PutEventsResultEntryLike[],
  isLastAttempt: boolean,
  logger: OrderEventsLogger
): { failed: string[]; retryable: PreparedOrderEvent[] } {
  const failed: string[] = [];
  const retryable: PreparedOrderEvent[] = [];

  for (let i = 0; i < pending.length; i += 1) {
    const item = pending[i];
    const resultEntry = resultEntries[i];
    if (resultEntry && !resultEntry.ErrorCode && resultEntry.EventId) {
      continue;
    }

    const errorCode = resultEntry?.ErrorCode;
    const errorMessage = resultEntry?.ErrorMessage ?? "EventBridge PutEvents entry failed";
    const isNonRetryable = errorCode !== undefined && NON_RETRYABLE_ERROR_CODES.has(errorCode);

    if (isNonRetryable || isLastAttempt) {
      logStructuredError(logger, {
        errorCode: errorCode ?? "PutEventsEntryFailed",
        errorMessage,
        sequenceNumber: item.sequenceNumber,
        orderId: item.orderId,
      });
      failed.push(item.sequenceNumber);
    } else {
      retryable.push(item);
    }
  }

  return { failed, retryable };
}

/**
 * Publishes one PutEvents chunk (<= 10 entries), retrying only retryable failures up to
 * MAX_PUT_EVENTS_ATTEMPTS total attempts, and returns failed sequenceNumbers.
 */
async function publishChunkWithRetries(
  client: EventBridgeClientLike,
  chunk: PreparedOrderEvent[],
  logger: OrderEventsLogger
): Promise<string[]> {
  const failedSequenceNumbers: string[] = [];
  let pending = chunk;

  for (let attempt = 1; attempt <= MAX_PUT_EVENTS_ATTEMPTS && pending.length > 0; attempt += 1) {
    const isLastAttempt = attempt === MAX_PUT_EVENTS_ATTEMPTS;
    const sendResult = await sendPutEventsChunk(client, pending);

    if (!sendResult.ok) {
      if (isLastAttempt) {
        const sequenceNumbers = pending.map((item) => item.sequenceNumber);
        logStructuredError(logger, {
          errorCode: sendResult.errorCode,
          errorMessage: sendResult.errorMessage,
          sequenceNumbers,
        });
        failedSequenceNumbers.push(...sequenceNumbers);
      }
      continue;
    }

    const { failed, retryable } = partitionChunkAttemptResults(
      pending,
      sendResult.entries,
      isLastAttempt,
      logger
    );
    failedSequenceNumbers.push(...failed);
    pending = retryable;
  }

  return failedSequenceNumbers;
}

/** Resolves mapper options per invocation from explicit deps with process.env fallbacks. */
function resolveMapOptions(
  deps: OrderEventsPublisherDeps,
  nowFn: () => number
): MapOrderEventOptions {
  return {
    eventBusName: deps.eventBusName ?? process.env.EVENT_BUS_NAME,
    stage: deps.stage ?? process.env.STAGE,
    eventSource: deps.eventSource ?? process.env.EVENT_SOURCE,
    includePayerEmailInEvents:
      deps.includePayerEmailInEvents ?? process.env.INCLUDE_PAYER_EMAIL_IN_EVENTS === "true",
    nowFn,
  };
}

/**
 * Filters a DynamoDB Stream batch to CREATED->COMPLETED transitions, validates and maps each
 * record, and separates publishable events from pre-PutEvents failures.
 */
function prepareBatchItems(
  records: DynamoDBRecord[],
  mapOptions: MapOrderEventOptions,
  logger: OrderEventsLogger
): {
  matchingSequenceNumbers: string[];
  validItems: PreparedOrderEvent[];
  failedSequenceNumbers: Set<string>;
} {
  const matchingSequenceNumbers: string[] = [];
  const validItems: PreparedOrderEvent[] = [];
  const failedSequenceNumbers = new Set<string>();

  for (const record of records) {
    if (!isCompletedTransition(record)) {
      continue;
    }

    const sequenceNumber = record.dynamodb?.SequenceNumber ?? record.eventID ?? "";
    matchingSequenceNumbers.push(sequenceNumber);

    const decoded = decodeOrderImage(record.dynamodb?.NewImage);
    const orderId = typeof decoded.orderId === "string" ? decoded.orderId.trim() : "";
    const mapped = mapOrderRecordToEventEntry(decoded, mapOptions);

    if (!mapped.ok) {
      logStructuredError(logger, {
        errorCode: mapped.errorCode,
        errorMessage: mapped.errorMessage,
        sequenceNumber,
        ...(orderId.length > 0 ? { orderId } : {}),
      });
      failedSequenceNumbers.add(sequenceNumber);
      continue;
    }

    validItems.push({ sequenceNumber, orderId, entry: mapped.entry });
  }

  return { matchingSequenceNumbers, validItems, failedSequenceNumbers };
}

/**
 * Publishes prepared events in sequential 10-entry PutEvents chunks, short-circuiting trailing
 * chunks after any chunk failure so DynamoDB Stream retries do not duplicate them.
 */
async function publishChunks(
  client: EventBridgeClientLike,
  items: PreparedOrderEvent[],
  logger: OrderEventsLogger
): Promise<string[]> {
  const failedSequenceNumbers: string[] = [];
  const chunks = chunkItems(items, MAX_PUT_EVENTS_BATCH_SIZE);

  for (let i = 0; i < chunks.length; i += 1) {
    const failedInChunk = await publishChunkWithRetries(client, chunks[i], logger);
    if (failedInChunk.length === 0) {
      continue;
    }
    failedSequenceNumbers.push(...failedInChunk);
    // Short-circuit remaining chunks so DynamoDB Streams retry does not duplicate them.
    for (const item of chunks.slice(i + 1).flat()) {
      failedSequenceNumbers.push(item.sequenceNumber);
    }
    break;
  }

  return failedSequenceNumbers;
}

/**
 * Creates the DynamoDB Stream Lambda handler that publishes OrderCompleted events to EventBridge.
 */
export function createHandler(deps: OrderEventsPublisherDeps = {}): OrderEventsPublisherHandler {
  const nowFn = deps.nowFn ?? Date.now;
  const logger = deps.logger ?? console;

  return async (event) => {
    const client = deps.eventBridgeClient ?? getDefaultEventBridgeClient();
    const mapOptions = resolveMapOptions(deps, nowFn);
    const { matchingSequenceNumbers, validItems, failedSequenceNumbers } = prepareBatchItems(
      event.Records ?? [],
      mapOptions,
      logger
    );

    for (const seq of await publishChunks(client, validItems, logger)) {
      failedSequenceNumbers.add(seq);
    }

    return {
      batchItemFailures: matchingSequenceNumbers
        .filter((seq) => failedSequenceNumbers.has(seq))
        .map((itemIdentifier) => ({ itemIdentifier })),
    };
  };
}

export const handler: DynamoDBStreamHandler = createHandler();
