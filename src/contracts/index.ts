import { isExactDecimal, type GuardianExactDecimal } from "../exact-decimal.js";
export type { GuardianExactDecimal } from "../exact-decimal.js";

export const GUARDIAN_SCHEMA_VERSION = "2.1.0" as const;
export const GUARDIAN_LEDGER_SCHEMA_VERSION = "3.0.0" as const;

export type GuardianDecision =
  | "ALLOW"
  | "WARN"
  | "THROTTLE"
  | "APPROVAL_REQUIRED"
  | "HARD_STOP";

export type GuardianMutationClass =
  | "read"
  | "write"
  | "billing"
  | "iam"
  | "production"
  | "financial";

export type GuardianResourceScope = "project" | "account-global";

/** Metadata-only binding for the exact tenant, session, target, and request envelope. */
export interface GuardianResourceBinding {
  readonly tenantRef: string;
  readonly sessionRef: string;
  readonly targetRef: string;
  readonly targetSha256: string;
  readonly requestSha256: string;
}

/** Metadata only. The executor must hash and verify the actual request privately. */
export interface GuardianOperationBinding {
  readonly authenticationRef: string;
  readonly resourceSha256: string;
  readonly requestSha256: string;
  readonly beforeSha256: string;
  readonly afterSha256: string;
  readonly sideEffectClass: "session-restart";
}

export interface GuardianScopedOperationApproval {
  readonly approvalRef: string;
  readonly provider: string;
  readonly accountRef: string;
  readonly service: string;
  readonly operation: string;
  readonly actor: string;
  readonly runtime: string;
  readonly environment: string;
  readonly costLane: string;
  readonly customerOrInternalOwner: string;
  readonly authorityOwnerRef: string;
  readonly evidenceRef: string;
  readonly mutationClass: "write";
  readonly startsAt: string;
  readonly expiresAt: string;
  readonly maximumPermittedRequests: 1;
  readonly binding: GuardianOperationBinding;
  readonly resourceBinding?: GuardianResourceBinding;
}

export interface GuardianPreflightRequest {
  readonly schemaVersion: typeof GUARDIAN_SCHEMA_VERSION;
  readonly requestId: string;
  readonly lineageId: string;
  readonly attempt: number;
  readonly timestamp: string;
  readonly actor: string;
  readonly runtime: string;
  readonly provider: string;
  readonly accountRef: string;
  readonly resourceScope: GuardianResourceScope;
  readonly projectRef: string | null;
  readonly service: string;
  readonly operation: string;
  readonly environment: string;
  readonly costLane: string;
  readonly customerOrInternalOwner: string;
  readonly estimatedUnits: GuardianExactDecimal;
  readonly unitType: string;
  readonly mutationClass: GuardianMutationClass;
  readonly approvalRef: string | null;
  readonly externalNetwork: boolean;
  readonly dryRun: boolean;
  readonly operationBinding?: GuardianOperationBinding;
  readonly resourceBinding?: GuardianResourceBinding;
}

export interface GuardianQuotaSnapshot {
  readonly dimension: string;
  readonly window: string;
  readonly used: number;
  readonly reserved: number;
  readonly requested: number;
  readonly hardLimit: number | null;
}

export interface GuardianFinancialSnapshot {
  readonly currency: string | null;
  readonly consumedMinor: number;
  readonly reservedMinor: number;
  readonly requestedMinor: number | null;
  readonly hardLimitMinor: number | null;
}

export type GuardianSourceFreshnessState = "current" | "stale" | "unknown" | "missing";

export interface GuardianSourceFreshnessRecord {
  readonly sourceId: string;
  readonly state: GuardianSourceFreshnessState;
  readonly checkedAt: string | null;
  readonly nextRefreshAt: string | null;
  readonly refreshWindowMs: number | null;
  readonly confidence: "high" | "medium" | "low" | "unknown" | null;
  readonly discoveryRevision: string | null;
  readonly sha256: string | null;
  readonly contentSha256: string | null;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly retrievedUrl: string | null;
  readonly verificationMethod: "automated-scope-match" | "manual-official-source-review" | null;
}

export interface GuardianSourceFreshnessSummary {
  readonly state: GuardianSourceFreshnessState;
  readonly sources: readonly GuardianSourceFreshnessRecord[];
}

export interface GuardianPreflightResponse {
  readonly schemaVersion: typeof GUARDIAN_SCHEMA_VERSION;
  readonly requestId: string;
  readonly lineageId: string;
  readonly decision: GuardianDecision;
  readonly reasonCodes: readonly string[];
  readonly message: string;
  readonly externalAccessPermitted: boolean;
  readonly quotaSnapshots: readonly GuardianQuotaSnapshot[];
  readonly financialSnapshot: GuardianFinancialSnapshot;
  readonly estimatedCostMinor: number | null;
  readonly currency: string | null;
  readonly pricingSourceIds: readonly string[];
  readonly pricingVerifiedAt: string | null;
  /** Additive evidence status; always emitted by the Guardian runtime. */
  readonly pricingSourceFreshness?: GuardianSourceFreshnessSummary;
  readonly policyVersion: string;
  readonly ledgerEventId: string;
  readonly evaluatedAt: string;
}

export type GuardianExecutionStatus = "succeeded" | "failed" | "cancelled";

export interface GuardianExecutionResult {
  readonly schemaVersion: typeof GUARDIAN_SCHEMA_VERSION;
  readonly requestId: string;
  readonly occurredAt: string;
  readonly status: GuardianExecutionStatus;
  readonly actualUnits: GuardianExactDecimal;
  readonly actualCostMinor: number | null;
  readonly currency: string | null;
  readonly providerUsageRef: string | null;
  readonly errorCode: string | null;
}

export type GuardianLedgerEventType =
  | "preflight"
  | "execution_result"
  | "reconciliation"
  | "correction";

export interface GuardianLedgerEvent<TPayload = unknown> {
  readonly schemaVersion: typeof GUARDIAN_LEDGER_SCHEMA_VERSION;
  readonly eventId: string;
  readonly eventType: GuardianLedgerEventType;
  readonly occurredAt: string;
  readonly previousHash: string | null;
  readonly payload: TPayload;
  readonly eventHash: string;
}

export interface GuardianContractIssue {
  readonly path: string;
  readonly message: string;
}

const EXACT_REQUEST_KEYS = [
  "schemaVersion",
  "requestId",
  "lineageId",
  "attempt",
  "timestamp",
  "actor",
  "runtime",
  "provider",
  "accountRef",
  "resourceScope",
  "projectRef",
  "service",
  "operation",
  "environment",
  "costLane",
  "customerOrInternalOwner",
  "estimatedUnits",
  "unitType",
  "mutationClass",
  "approvalRef",
  "externalNetwork",
  "dryRun",
] as const;

const EXACT_RESULT_KEYS = [
  "schemaVersion",
  "requestId",
  "occurredAt",
  "status",
  "actualUnits",
  "actualCostMinor",
  "currency",
  "providerUsageRef",
  "errorCode",
] as const;

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,159}$/;
const REQUEST_ID = /^gdn-[a-zA-Z0-9][a-zA-Z0-9-]{7,127}$/;
const LINEAGE_ID = /^gln-[a-zA-Z0-9][a-zA-Z0-9-]{7,127}$/;
const APPROVAL_ID = /^apr-[a-zA-Z0-9][a-zA-Z0-9-]{7,127}$/;
const SECRET_VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\bBearer\s+[a-z0-9._~+/=-]{12,}/i,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\b(?:sk|ghp|github_pat)_[0-9A-Za-z_-]{16,}/i,
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function containsSecretLikeValue(value: unknown): boolean {
  if (typeof value === "string") {
    return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
  }
  if (Array.isArray(value)) return value.some(containsSecretLikeValue);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, nested]) => {
    if (/(?:secret|password|token|credential|authorization|cookie|private.?key|api.?key)/i.test(key)) {
      return nested !== null && nested !== "";
    }
    return containsSecretLikeValue(nested);
  });
}

export function validateGuardianOperationBinding(value: unknown): readonly GuardianContractIssue[] {
  if (!isRecord(value)) return [{ path: "operationBinding", message: "must be an object" }];
  const issues: GuardianContractIssue[] = [];
  if (!hasExactKeys(value, ["authenticationRef", "resourceSha256", "requestSha256", "beforeSha256", "afterSha256", "sideEffectClass"])) {
    issues.push({ path: "operationBinding", message: "must contain exactly the scoped metadata fields" });
  }
  if (!isIdentifier(value.authenticationRef)) issues.push({ path: "authenticationRef", message: "must be a non-secret alias" });
  for (const field of ["resourceSha256", "requestSha256", "beforeSha256", "afterSha256"] as const) {
    if (typeof value[field] !== "string" || !/^[a-f0-9]{64}$/.test(value[field])) {
      issues.push({ path: field, message: "must be a lowercase SHA-256 digest" });
    }
  }
  if (value.beforeSha256 === value.afterSha256) issues.push({ path: "afterSha256", message: "must identify an actual configuration change" });
  if (value.sideEffectClass !== "session-restart") issues.push({ path: "sideEffectClass", message: "must explicitly acknowledge the session restart" });
  if (containsSecretLikeValue(value)) issues.push({ path: "operationBinding", message: "secret-like material is prohibited" });
  return issues;
}

export function validateGuardianResourceBinding(value: unknown): readonly GuardianContractIssue[] {
  if (!isRecord(value)) return [{ path: "resourceBinding", message: "must be an object" }];
  const issues: GuardianContractIssue[] = [];
  if (!hasExactKeys(value, ["tenantRef", "sessionRef", "targetRef", "targetSha256", "requestSha256"])) {
    issues.push({ path: "resourceBinding", message: "must contain exactly tenant/session/target/request metadata" });
  }
  for (const field of ["tenantRef", "sessionRef", "targetRef"] as const) {
    if (!isIdentifier(value[field])) issues.push({ path: field, message: "must be a bounded non-secret alias" });
  }
  for (const field of ["targetSha256", "requestSha256"] as const) {
    if (typeof value[field] !== "string" || !/^[a-f0-9]{64}$/.test(value[field])) {
      issues.push({ path: field, message: "must be a lowercase SHA-256 digest" });
    }
  }
  if (containsSecretLikeValue(value)) issues.push({ path: "resourceBinding", message: "secret-like material is prohibited" });
  return issues;
}

export function validateGuardianScopedOperationApproval(value: unknown): readonly GuardianContractIssue[] {
  if (!isRecord(value)) return [{ path: "scopedApproval", message: "must be an object" }];
  const issues: GuardianContractIssue[] = [];
  const identifiers = ["provider", "accountRef", "service", "operation", "actor", "runtime", "environment", "costLane", "customerOrInternalOwner", "authorityOwnerRef", "evidenceRef"] as const;
  const optionalKeys = Object.hasOwn(value, "resourceBinding") ? ["resourceBinding"] : [];
  if (!hasExactKeys(value, ["approvalRef", ...identifiers, "mutationClass", "startsAt", "expiresAt", "maximumPermittedRequests", "binding", ...optionalKeys])) {
    issues.push({ path: "scopedApproval", message: "must contain exactly the scoped approval fields" });
  }
  for (const field of identifiers) {
    if (!isIdentifier(value[field])) issues.push({ path: field, message: "must be a bounded non-secret identifier" });
  }
  if (typeof value.approvalRef !== "string" || !APPROVAL_ID.test(value.approvalRef)) issues.push({ path: "approvalRef", message: "must use apr- format" });
  if (value.mutationClass !== "write" || value.maximumPermittedRequests !== 1) {
    issues.push({ path: "scopedApproval", message: "only one exact configuration write is supported" });
  }
  if (!isCanonicalTimestamp(value.startsAt) || !isCanonicalTimestamp(value.expiresAt)
      || Date.parse(String(value.expiresAt)) <= Date.parse(String(value.startsAt))
      || Date.parse(String(value.expiresAt)) - Date.parse(String(value.startsAt)) > 15 * 60 * 1000) {
    issues.push({ path: "expiresAt", message: "requires an increasing canonical UTC window of at most fifteen minutes" });
  }
  issues.push(...validateGuardianOperationBinding(value.binding));
  if (Object.hasOwn(value, "resourceBinding")) {
    issues.push(...validateGuardianResourceBinding(value.resourceBinding));
  }
  if (containsSecretLikeValue(value)) issues.push({ path: "scopedApproval", message: "secret-like material is prohibited" });
  return issues;
}

export function validateGuardianPreflightRequest(
  value: unknown,
): readonly GuardianContractIssue[] {
  const issues: GuardianContractIssue[] = [];
  if (!isRecord(value)) return [{ path: "$", message: "must be an object" }];
  const optionalRequestKeys = [
    ...(Object.hasOwn(value, "operationBinding") ? ["operationBinding"] : []),
    ...(Object.hasOwn(value, "resourceBinding") ? ["resourceBinding"] : []),
  ];
  if (!hasExactKeys(value, [...EXACT_REQUEST_KEYS, ...optionalRequestKeys])) {
    issues.push({ path: "$", message: "must contain exactly the Guardian v2 request fields" });
  }
  if (value.schemaVersion !== GUARDIAN_SCHEMA_VERSION) {
    issues.push({ path: "schemaVersion", message: `must be ${GUARDIAN_SCHEMA_VERSION}` });
  }
  if (typeof value.requestId !== "string" || !REQUEST_ID.test(value.requestId)) {
    issues.push({ path: "requestId", message: "must use the gdn- identifier format" });
  }
  if (typeof value.lineageId !== "string" || !LINEAGE_ID.test(value.lineageId)) {
    issues.push({ path: "lineageId", message: "must use the gln- identifier format" });
  }
  if (!Number.isInteger(value.attempt) || Number(value.attempt) < 1 || Number(value.attempt) > 100) {
    issues.push({ path: "attempt", message: "must be an integer from 1 to 100" });
  }
  if (!isCanonicalTimestamp(value.timestamp)) {
    issues.push({ path: "timestamp", message: "must be a canonical UTC timestamp" });
  }
  for (const field of [
    "actor",
    "runtime",
    "provider",
    "accountRef",
    "service",
    "operation",
    "environment",
    "costLane",
    "customerOrInternalOwner",
    "unitType",
  ] as const) {
    if (!isIdentifier(value[field])) {
      issues.push({ path: field, message: "must be a bounded non-empty identifier" });
    }
  }
  if (value.resourceScope !== "project" && value.resourceScope !== "account-global") {
    issues.push({ path: "resourceScope", message: "must be project or account-global" });
  }
  if (value.resourceScope === "project" && !isIdentifier(value.projectRef)) {
    issues.push({ path: "projectRef", message: "must be a bounded identifier for project-scoped requests" });
  }
  if (value.resourceScope === "account-global" && value.projectRef !== null) {
    issues.push({ path: "projectRef", message: "must be null for account-global requests" });
  }
  if (!isExactDecimal(value.estimatedUnits)) {
    issues.push({ path: "estimatedUnits", message: "must be a nonnegative safe integer or an unsigned exact decimal string with 1–12 fractional digits" });
  }
  if (typeof value.mutationClass !== "string" || !["read", "write", "billing", "iam", "production", "financial"].includes(value.mutationClass)) {
    issues.push({ path: "mutationClass", message: "is not a supported mutation class" });
  }
  if (value.approvalRef !== null && (typeof value.approvalRef !== "string" || !APPROVAL_ID.test(value.approvalRef))) {
    issues.push({ path: "approvalRef", message: "must be null or use the apr- identifier format" });
  }
  if (typeof value.externalNetwork !== "boolean") {
    issues.push({ path: "externalNetwork", message: "must be boolean" });
  }
  if (typeof value.dryRun !== "boolean") {
    issues.push({ path: "dryRun", message: "must be boolean" });
  }
  if (value.dryRun === true && value.externalNetwork === true) {
    issues.push({ path: "externalNetwork", message: "dry-run requests cannot declare external network access" });
  }
  if (Object.hasOwn(value, "operationBinding")) {
    issues.push(...validateGuardianOperationBinding(value.operationBinding));
    if (value.resourceScope !== "account-global" || value.mutationClass !== "write") {
      issues.push({ path: "operationBinding", message: "only exact account-global configuration writes support this binding" });
    }
  }
  if (Object.hasOwn(value, "resourceBinding")) {
    issues.push(...validateGuardianResourceBinding(value.resourceBinding));
  }
  if (containsSecretLikeValue(value)) {
    issues.push({ path: "$", message: "secret-like material is prohibited in Guardian contracts" });
  }
  return issues;
}

export function isGuardianPreflightRequest(value: unknown): value is GuardianPreflightRequest {
  return validateGuardianPreflightRequest(value).length === 0;
}

export function validateGuardianExecutionResult(
  value: unknown,
): readonly GuardianContractIssue[] {
  const issues: GuardianContractIssue[] = [];
  if (!isRecord(value)) return [{ path: "$", message: "must be an object" }];
  if (!hasExactKeys(value, EXACT_RESULT_KEYS)) {
    issues.push({ path: "$", message: "must contain exactly the Guardian v2 result fields" });
  }
  if (value.schemaVersion !== GUARDIAN_SCHEMA_VERSION) {
    issues.push({ path: "schemaVersion", message: `must be ${GUARDIAN_SCHEMA_VERSION}` });
  }
  if (typeof value.requestId !== "string" || !REQUEST_ID.test(value.requestId)) {
    issues.push({ path: "requestId", message: "must identify a governed preflight" });
  }
  if (!isCanonicalTimestamp(value.occurredAt)) {
    issues.push({ path: "occurredAt", message: "must be a canonical UTC timestamp" });
  }
  if (value.status !== "succeeded" && value.status !== "failed" && value.status !== "cancelled") {
    issues.push({ path: "status", message: "must be succeeded, failed, or cancelled" });
  }
  if (!isExactDecimal(value.actualUnits)) {
    issues.push({ path: "actualUnits", message: "must be a nonnegative safe integer or an unsigned exact decimal string with 1–12 fractional digits" });
  }
  for (const field of ["actualCostMinor"] as const) {
    if (value[field] !== null && (typeof value[field] !== "number" || !Number.isSafeInteger(value[field]) || value[field] < 0)) {
      issues.push({ path: field, message: "must be null or a non-negative safe integer" });
    }
  }
  for (const field of ["currency", "providerUsageRef", "errorCode"] as const) {
    if (value[field] !== null && !isIdentifier(value[field])) {
      issues.push({ path: field, message: "must be null or a bounded identifier" });
    }
  }
  if (containsSecretLikeValue(value)) {
    issues.push({ path: "$", message: "secret-like material is prohibited in Guardian contracts" });
  }
  return issues;
}

export function isGuardianExecutionResult(value: unknown): value is GuardianExecutionResult {
  return validateGuardianExecutionResult(value).length === 0;
}

export function assertNoGuardianSecretMaterial(value: unknown): void {
  if (containsSecretLikeValue(value)) {
    throw new Error("GUARDIAN_SECRET_MATERIAL_REJECTED");
  }
}

export * from "./provider-catalog.js";
export * from "./management-operation-catalog.js";
