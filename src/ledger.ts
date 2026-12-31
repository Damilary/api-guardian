import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import {
  GUARDIAN_LEDGER_SCHEMA_VERSION,
  GUARDIAN_SCHEMA_VERSION,
  assertNoGuardianSecretMaterial,
  type GuardianLedgerEvent,
  type GuardianLedgerEventType,
} from "./contracts/index.js";
import { ledgerHistoryValidator } from "./ledger-history.js";

export const GUARDIAN_LEDGER_FILE = "usage-ledger.jsonl";
export const GUARDIAN_FAILURE_LEDGER_FILE = "guardian-failures.jsonl";
const GENESIS_HASH = null;

export class GuardianLedgerError extends Error {
  constructor(readonly code: "GUARDIAN_LEDGER_INCOMPATIBLE_VERSION" | "GUARDIAN_LEDGER_CORRUPT"
    | "GUARDIAN_LEDGER_LOCK_INIT_FAILED" | "GUARDIAN_LEDGER_LOCK_CLEANUP_FAILED") {
    super(code);
    this.name = "GuardianLedgerError";
  }
}

function corrupt(): never {
  throw new GuardianLedgerError("GUARDIAN_LEDGER_CORRUPT");
}

export interface LedgerTransaction {
  readonly events: readonly GuardianLedgerEvent[];
  append<TPayload>(
    eventType: GuardianLedgerEventType,
    occurredAt: string,
    payload: TPayload,
    eventId?: string,
  ): Promise<GuardianLedgerEvent<TPayload>>;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function hashEvent(value: Omit<GuardianLedgerEvent, "eventHash">): string {
  return createHash("sha256").update(stableStringify(value), "utf8").digest("hex");
}

function isLedgerEvent(candidate: Record<string, unknown>): candidate is Record<string, unknown> & GuardianLedgerEvent {
  return Object.keys(candidate).length === 7 && candidate.schemaVersion === GUARDIAN_LEDGER_SCHEMA_VERSION
    && typeof candidate.eventId === "string"
    && typeof candidate.eventType === "string"
    && ["preflight", "execution_result", "reconciliation", "correction"].includes(candidate.eventType)
    && typeof candidate.occurredAt === "string"
    && Number.isFinite(Date.parse(candidate.occurredAt))
    && new Date(candidate.occurredAt).toISOString() === candidate.occurredAt
    && (candidate.previousHash === null || typeof candidate.previousHash === "string")
    && typeof candidate.eventHash === "string"
    && Object.hasOwn(candidate, "payload");
}

async function readLedgerUnlocked(ledgerPath: string) {
  const validateHistory = ledgerHistoryValidator(corrupt);
  let raw: string;
  try {
    raw = await readFile(ledgerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [] as GuardianLedgerEvent[], needsSeparator: false, validateHistory };
    throw error;
  }
  const lines = raw.split(/\r?\n/u);
  if (raw.endsWith("\n")) lines.pop();
  const records = lines.map((line): Record<string, unknown> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return corrupt();
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) corrupt();
    const record = parsed as Record<string, unknown>;
    if (!Object.hasOwn(record, "schemaVersion") || record.schemaVersion !== GUARDIAN_LEDGER_SCHEMA_VERSION) {
      throw new GuardianLedgerError("GUARDIAN_LEDGER_INCOMPATIBLE_VERSION");
    }
    return record;
  });
  const events: GuardianLedgerEvent[] = [];
  let previousHash: string | null = GENESIS_HASH;
  for (const parsed of records) {
    if (!isLedgerEvent(parsed) || parsed.previousHash !== previousHash) corrupt();
    try {
      const { eventHash, ...unsigned } = parsed;
      if (eventHash !== hashEvent(unsigned)) corrupt();
      assertNoGuardianSecretMaterial(parsed);
    } catch {
      corrupt();
    }
    validateHistory(parsed);
    events.push(parsed);
    previousHash = parsed.eventHash;
  }
  return { events, needsSeparator: !raw.endsWith("\n"), validateHistory };
}

async function acquireLock(lockPath: string, timeoutMs: number): Promise<() => Promise<void>> {
  const started = Date.now();
  while (true) {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      let contention = code === "EEXIST";
      if (code === "EPERM") {
        try {
          await stat(lockPath);
          contention = true;
        } catch (statError) {
          const statCode = (statError as NodeJS.ErrnoException).code;
          if (statCode === "EPERM") contention = true;
          else if (statCode === "ENOENT") contention = true; // The competing process may have released the lock between open() and stat().
          else throw error;
        }
      }
      if (!contention) throw error;
      if (Date.now() - started >= timeoutMs) {
        throw new Error("GUARDIAN_LEDGER_LOCK_TIMEOUT");
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      continue;
    }

    // Only the successful exclusive creator owns this path. An initialization
    // failure is not contention, even when its errno matches an open failure.
    const release = async () => {
      try {
        await handle.close();
        await rm(lockPath, { force: true });
      } catch {
        throw new GuardianLedgerError("GUARDIAN_LEDGER_LOCK_CLEANUP_FAILED");
      }
    };
    try {
      await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`, "utf8");
      await handle.sync();
      return release;
    } catch {
      await release();
      throw new GuardianLedgerError("GUARDIAN_LEDGER_LOCK_INIT_FAILED");
    }
  }
}

async function appendEventUnlocked<TPayload>(
  ledgerPath: string,
  events: GuardianLedgerEvent[],
  eventType: GuardianLedgerEventType,
  occurredAt: string,
  payload: TPayload,
  needsSeparator: boolean,
  validateHistory: (event: GuardianLedgerEvent) => void,
  eventId = `gev-${randomUUID()}`,
): Promise<GuardianLedgerEvent<TPayload>> {
  assertNoGuardianSecretMaterial(payload);
  const unsigned = {
    schemaVersion: GUARDIAN_LEDGER_SCHEMA_VERSION,
    eventId,
    eventType,
    occurredAt,
    previousHash: events.at(-1)?.eventHash ?? GENESIS_HASH,
    payload,
  } as const;
  const event: GuardianLedgerEvent<TPayload> = { ...unsigned, eventHash: hashEvent(unsigned) };
  if (!isLedgerEvent({ ...event })) corrupt();
  validateHistory(event);
  const handle = await open(ledgerPath, "a", 0o600);
  try {
    await handle.writeFile(`${needsSeparator ? "\n" : ""}${JSON.stringify(event)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  events.push(event);
  return event;
}

export async function withLedgerTransaction<T>(
  stateDir: string,
  timeoutMs: number,
  callback: (transaction: LedgerTransaction) => Promise<T>,
): Promise<T> {
  await mkdir(stateDir, { recursive: true });
  const ledgerPath = path.join(stateDir, GUARDIAN_LEDGER_FILE);
  const release = await acquireLock(`${ledgerPath}.lock`, timeoutMs);
  try {
    const { events, needsSeparator, validateHistory } = await readLedgerUnlocked(ledgerPath);
    const previousLength = events.length;
    return await callback({
      events,
      append: async <TPayload>(eventType: GuardianLedgerEventType, occurredAt: string, payload: TPayload, eventId?: string) =>
        appendEventUnlocked(ledgerPath, events, eventType, occurredAt, payload, needsSeparator && events.length === previousLength, validateHistory, eventId),
    });
  } finally {
    await release();
  }
}

export async function readGuardianLedger(stateDir: string): Promise<readonly GuardianLedgerEvent[]> {
  return withLedgerTransaction(stateDir, 5000, async ({ events }) => events);
}

export async function appendGuardianFailureAudit(
  stateDir: string,
  failure: { readonly occurredAt: string; readonly code: string; readonly requestId: string | null; readonly detail: string },
): Promise<void> {
  assertNoGuardianSecretMaterial(failure);
  await mkdir(stateDir, { recursive: true });
  const failurePath = path.join(stateDir, GUARDIAN_FAILURE_LEDGER_FILE);
  const release = await acquireLock(`${failurePath}.lock`, 5000);
  try {
    await appendFile(failurePath, `${JSON.stringify({ schemaVersion: GUARDIAN_SCHEMA_VERSION, ...failure })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } finally {
    await release();
  }
}

export async function guardianStateExists(stateDir: string): Promise<boolean> {
  try {
    await stat(path.join(stateDir, GUARDIAN_LEDGER_FILE));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
