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

export const GUARDIAN_LEDGER_FILE = "usage-ledger.jsonl";
export const GUARDIAN_FAILURE_LEDGER_FILE = "guardian-failures.jsonl";
const GENESIS_HASH = null;
const READABLE_LEDGER_SCHEMA_VERSIONS = new Set<string>(["2.0.0", "2.1.0", GUARDIAN_LEDGER_SCHEMA_VERSION]);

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
        .sort(([left], [right]) => left.localeCompare(right))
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

function isLedgerEvent(value: unknown): value is GuardianLedgerEvent {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.schemaVersion === "string"
    && READABLE_LEDGER_SCHEMA_VERSIONS.has(candidate.schemaVersion)
    && typeof candidate.eventId === "string"
    && ["preflight", "execution_result", "reconciliation", "correction"].includes(String(candidate.eventType))
    && typeof candidate.occurredAt === "string"
    && (candidate.previousHash === null || typeof candidate.previousHash === "string")
    && typeof candidate.eventHash === "string"
    && Object.hasOwn(candidate, "payload");
}

async function readLedgerUnlocked(ledgerPath: string): Promise<{ events: GuardianLedgerEvent[]; needsSeparator: boolean }> {
  let raw: string;
  try {
    raw = await readFile(ledgerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [], needsSeparator: false };
    throw error;
  }
  const lines = raw.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  const events: GuardianLedgerEvent[] = [];
  let previousHash: string | null = GENESIS_HASH;
  for (const [index, line] of lines.entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error(`GUARDIAN_LEDGER_CORRUPT: line ${index + 1} is not JSON`);
    }
    if (!isLedgerEvent(parsed)) {
      throw new Error(`GUARDIAN_LEDGER_CORRUPT: line ${index + 1} has an invalid envelope`);
    }
    if (parsed.previousHash !== previousHash) {
      throw new Error(`GUARDIAN_LEDGER_CORRUPT: line ${index + 1} breaks the hash chain`);
    }
    const { eventHash, ...unsigned } = parsed;
    if (eventHash !== hashEvent(unsigned)) {
      throw new Error(`GUARDIAN_LEDGER_CORRUPT: line ${index + 1} has an invalid hash`);
    }
    assertNoGuardianSecretMaterial(parsed);
    events.push(parsed);
    previousHash = parsed.eventHash;
  }
  return { events, needsSeparator: raw.length > 0 && !raw.endsWith("\n") };
}

async function acquireLock(lockPath: string, timeoutMs: number): Promise<() => Promise<void>> {
  const started = Date.now();
  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`, "utf8");
      await handle.sync();
      return async () => {
        await handle.close();
        await rm(lockPath, { force: true });
      };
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
    }
  }
}

async function appendEventUnlocked<TPayload>(
  ledgerPath: string,
  events: GuardianLedgerEvent[],
  needsSeparator: boolean,
  eventType: GuardianLedgerEventType,
  occurredAt: string,
  payload: TPayload,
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
    const ledger = await readLedgerUnlocked(ledgerPath);
    const { events } = ledger;
    let { needsSeparator } = ledger;
    // Legacy rows are available for read-only inspection, never for accounting
    // or result retries under the new semantics. Do not create a mixed history.
    if (events.some((event) => event.schemaVersion !== GUARDIAN_LEDGER_SCHEMA_VERSION)) {
      throw new Error("GUARDIAN_LEDGER_MIGRATION_REQUIRED");
    }
    return await callback({
      events,
      append: async <TPayload>(eventType: GuardianLedgerEventType, occurredAt: string, payload: TPayload, eventId?: string) => {
        const event = await appendEventUnlocked(ledgerPath, events, needsSeparator, eventType, occurredAt, payload, eventId);
        needsSeparator = false;
        return event;
      },
    });
  } finally {
    await release();
  }
}

export async function readGuardianLedger(stateDir: string): Promise<readonly GuardianLedgerEvent[]> {
  return (await readLedgerUnlocked(path.join(stateDir, GUARDIAN_LEDGER_FILE))).events;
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
