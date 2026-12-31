import {
  GUARDIAN_SCHEMA_VERSION,
  isGuardianExecutionResult,
  isGuardianPreflightRequest,
  type GuardianExecutionResult,
  type GuardianLedgerEvent,
  type GuardianPreflightRequest,
} from "./contracts/index.js";
import { parseScaledDecimal } from "./exact-decimal.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCost(value: unknown): value is number | null {
  return value === null || isCount(value);
}

function isNullableText(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isTextList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isNullableTimestamp(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isFreshnessState(value: unknown): boolean {
  return value === "current" || value === "stale" || value === "unknown" || value === "missing";
}

function isNullablePattern(value: unknown, pattern: RegExp): boolean {
  return value === null || (typeof value === "string" && pattern.test(value));
}

function isFreshnessRecord(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, [
    "sourceId", "state", "checkedAt", "nextRefreshAt", "refreshWindowMs", "confidence", "discoveryRevision",
    "sha256", "contentSha256", "httpStatus", "contentType", "retrievedUrl", "verificationMethod",
  ]) && typeof value.sourceId === "string" && isFreshnessState(value.state)
    && isNullableTimestamp(value.checkedAt) && isNullableTimestamp(value.nextRefreshAt)
    && (value.refreshWindowMs === null || (isCount(value.refreshWindowMs) && value.refreshWindowMs > 0))
    && (value.confidence === null || value.confidence === "high" || value.confidence === "medium"
      || value.confidence === "low" || value.confidence === "unknown")
    && isNullablePattern(value.discoveryRevision, /^\d{8}$/)
    && isNullablePattern(value.sha256, /^[a-f0-9]{64}$/) && isNullablePattern(value.contentSha256, /^[a-f0-9]{64}$/)
    && (value.httpStatus === null || (isCount(value.httpStatus) && value.httpStatus >= 200 && value.httpStatus < 300))
    && isNullableText(value.contentType) && isNullablePattern(value.retrievedUrl, /^https:\/\//)
    && (value.verificationMethod === null || value.verificationMethod === "automated-scope-match"
      || value.verificationMethod === "manual-official-source-review");
}

function isFreshnessSummary(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, ["state", "sources"]) && isFreshnessState(value.state)
    && Array.isArray(value.sources) && value.sources.every(isFreshnessRecord);
}

const RESPONSE_KEYS = [
  "schemaVersion", "requestId", "lineageId", "decision", "reasonCodes", "message", "externalAccessPermitted",
  "quotaSnapshots", "financialSnapshot", "estimatedCostMinor", "currency", "pricingSourceIds", "pricingVerifiedAt",
  "policyVersion", "ledgerEventId", "evaluatedAt",
] as const;

function isResponse(value: unknown, event: GuardianLedgerEvent): value is Record<string, unknown> {
  if (!isRecord(value) || value.schemaVersion !== GUARDIAN_SCHEMA_VERSION
      || value.ledgerEventId !== event.eventId || value.evaluatedAt !== event.occurredAt
      || typeof value.requestId !== "string" || typeof value.lineageId !== "string"
      || typeof value.decision !== "string" || !["ALLOW", "WARN", "HARD_STOP", "THROTTLE", "APPROVAL_REQUIRED"].includes(value.decision)
      || typeof value.externalAccessPermitted !== "boolean" || !isCost(value.estimatedCostMinor) || !isNullableText(value.currency)
      || !isTextList(value.reasonCodes) || typeof value.message !== "string" || typeof value.policyVersion !== "string"
      || !isTextList(value.pricingSourceIds) || !isNullableTimestamp(value.pricingVerifiedAt)) return false;
  const hasFreshness = Object.hasOwn(value, "pricingSourceFreshness");
  if (!hasExactKeys(value, hasFreshness ? [...RESPONSE_KEYS, "pricingSourceFreshness"] : RESPONSE_KEYS)
      || (hasFreshness && !isFreshnessSummary(value.pricingSourceFreshness))) return false;
  const financial = value.financialSnapshot;
  return isRecord(financial) && hasExactKeys(financial, ["currency", "consumedMinor", "reservedMinor", "requestedMinor", "hardLimitMinor"])
    && isCount(financial.consumedMinor) && isCount(financial.reservedMinor)
    && isCost(financial.hardLimitMinor) && financial.requestedMinor === value.estimatedCostMinor && isNullableText(financial.currency)
    && Array.isArray(value.quotaSnapshots) && value.quotaSnapshots.every((quota: unknown) =>
      isRecord(quota) && hasExactKeys(quota, ["dimension", "window", "used", "reserved", "requested", "hardLimit"])
      && quota.dimension === "provider-request" && (quota.window === "minute" || quota.window === "day")
      && isCount(quota.used) && isCount(quota.reserved) && isCount(quota.requested) && isCost(quota.hardLimit));
}

/** Validate the accounting records in chain order. An execution without a reconciliation is a valid pending prefix. */
export function ledgerHistoryValidator(corrupt: () => never): (event: GuardianLedgerEvent) => void {
  const permits = new Map<string, { occurredAt: string; units: GuardianPreflightRequest["estimatedUnits"]; cost: number; currency: string }>();
  const requests = new Set<string>();
  const ids = new Set<string>();
  const results = new Map<string, { result: GuardianExecutionResult; ingestedAt: string }>();
  const reconciled = new Set<string>();
  return (event) => {
    const payload = event.payload;
    if (!isRecord(payload) || ids.has(event.eventId)) return corrupt();
    switch (event.eventType) {
      case "preflight": {
        const { request, response } = payload;
        if (!hasExactKeys(payload, ["request", "response"]) || !isResponse(response, event)) return corrupt();
        if (!isGuardianPreflightRequest(request)) {
          if (!isRecord(request) || request.redactedInvalidRequest !== true || Object.keys(request).length !== 1
              || response.externalAccessPermitted || response.decision !== "HARD_STOP") return corrupt();
          break;
        }
        if (request.requestId !== response.requestId || request.lineageId !== response.lineageId || requests.has(request.requestId)) return corrupt();
        if (response.externalAccessPermitted) {
          if (!request.externalNetwork || (response.decision !== "ALLOW" && response.decision !== "WARN")
              || !isCount(response.estimatedCostMinor) || typeof response.currency !== "string") return corrupt();
          permits.set(request.requestId, { occurredAt: event.occurredAt, units: request.estimatedUnits, cost: response.estimatedCostMinor, currency: response.currency });
        }
        requests.add(request.requestId);
        break;
      }
      case "correction": {
        const { requestId, response } = payload;
        if (!hasExactKeys(payload, ["requestId", "response"]) || !isResponse(response, event)
            || typeof requestId !== "string" || !requests.has(requestId) || requestId !== response.requestId
            || response.externalAccessPermitted || response.decision !== "HARD_STOP") return corrupt();
        break;
      }
      case "execution_result": {
        const { result } = payload;
        if (!hasExactKeys(payload, ["result"]) || !isGuardianExecutionResult(result) || results.has(result.requestId)) return corrupt();
        const permit = permits.get(result.requestId);
        if (!permit || result.occurredAt < permit.occurredAt || result.occurredAt > event.occurredAt
            || (result.currency !== null && result.currency !== permit.currency)) return corrupt();
        const permittedUnits = parseScaledDecimal(permit.units);
        const actualUnits = parseScaledDecimal(result.actualUnits);
        if (permittedUnits === null || actualUnits === null || (result.actualCostMinor === null && actualUnits > permittedUnits)) return corrupt();
        results.set(result.requestId, { result, ingestedAt: event.occurredAt });
        break;
      }
      case "reconciliation": {
        const id = payload.requestId;
        if (!hasExactKeys(payload, ["requestId", "status", "reservedUnitsReleased", "consumedUnits", "reservedCostMinorReleased", "consumedCostMinor"])
            || typeof id !== "string" || reconciled.has(id)) return corrupt();
        const execution = results.get(id);
        const permit = permits.get(id);
        if (!execution || !permit || event.occurredAt < execution.ingestedAt || payload.status !== execution.result.status
            || payload.reservedUnitsReleased !== permit.units || payload.consumedUnits !== execution.result.actualUnits
            || payload.consumedCostMinor !== execution.result.actualCostMinor
            || payload.reservedCostMinorReleased !== (execution.result.actualCostMinor === null ? 0 : permit.cost)) return corrupt();
        reconciled.add(id);
      }
    }
    ids.add(event.eventId);
  };
}
