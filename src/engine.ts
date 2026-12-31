import { randomUUID } from "node:crypto";

import {
  GUARDIAN_SCHEMA_VERSION,
  isGuardianExecutionResult,
  isGuardianPreflightRequest,
  validateGuardianExecutionResult,
  validateGuardianPreflightRequest,
  type GuardianDecision,
  type GuardianExactDecimal,
  type GuardianExecutionResult,
  type GuardianFinancialSnapshot,
  type GuardianLedgerEvent,
  type GuardianPreflightRequest,
  type GuardianPreflightResponse,
  type GuardianQuotaSnapshot,
  type GuardianSourceFreshnessSummary,
} from "./contracts/index.js";
import { DECIMAL_SCALE, MAX_SAFE_MINOR, estimateWholeMinor, parseScaledDecimal } from "./exact-decimal.js";
import { appendGuardianFailureAudit, stableStringify, withLedgerTransaction } from "./ledger.js";
import type {
  GuardianBoundary,
  GuardianOperation,
  GuardianRegistryBundle,
  GuardianService,
  GuardianSource,
} from "./registry.js";
import { evaluateGuardianSourceFreshness, GuardianRegistryError, validateRegistryBundle } from "./registry.js";

export interface GuardianEngineOptions {
  readonly registries: GuardianRegistryBundle;
  readonly stateDir: string;
  readonly now?: () => Date;
}

export interface GuardianPreflightLedgerPayload {
  readonly request: GuardianPreflightRequest | { readonly redactedInvalidRequest: true };
  readonly response: GuardianPreflightResponse;
}

export interface GuardianExecutionLedgerPayload {
  readonly result: GuardianExecutionResult;
}

export interface GuardianReconciliationLedgerPayload {
  readonly requestId: string;
  readonly status: GuardianExecutionResult["status"];
  readonly reservedUnitsReleased: GuardianExactDecimal;
  readonly consumedUnits: GuardianExactDecimal;
  readonly reservedCostMinorReleased: number | null;
  readonly consumedCostMinor: number | null;
}

interface UsageState {
  readonly minuteUsed: number;
  readonly minuteReserved: number;
  readonly dayUsed: number;
  readonly dayReserved: number;
  readonly monthConsumedMinor: number;
  readonly monthReservedMinor: number;
  readonly financialCurrencyMismatch: boolean;
  readonly financialExposureUncertain: boolean;
}

/** A component of the financial snapshot would not fit the whole-minor-unit contract. */
export class GuardianFinancialRangeError extends Error {
  readonly code = "FINANCIAL_EXPOSURE_OUT_OF_RANGE";
  constructor() {
    super("FINANCIAL_EXPOSURE_OUT_OF_RANGE");
    this.name = "GuardianFinancialRangeError";
  }
}

function isPreflightPayload(payload: unknown): payload is GuardianPreflightLedgerPayload {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  const value = payload as Record<string, unknown>;
  return Object.hasOwn(value, "request") && Object.hasOwn(value, "response");
}

function isExecutionPayload(payload: unknown): payload is GuardianExecutionLedgerPayload {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  return isGuardianExecutionResult((payload as Record<string, unknown>).result);
}


function startOfMinute(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes());
}

function startOfDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function startOfMonth(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function reconciliationRequestId(event: GuardianLedgerEvent): unknown {
  return event.eventType === "reconciliation" && event.payload !== null
    && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? (event.payload as Record<string, unknown>).requestId : null;
}

function settlementIssue(permit: GuardianPreflightLedgerPayload, result: GuardianExecutionResult): string | null {
  if ((result.currency !== null || result.actualCostMinor !== null) && result.currency !== permit.response.currency) {
    return "GUARDIAN_RESULT_CURRENCY_MISMATCH";
  }
  if (result.actualCostMinor === null && isGuardianPreflightRequest(permit.request)) {
    const actual = parseScaledDecimal(result.actualUnits);
    const estimated = parseScaledDecimal(permit.request.estimatedUnits);
    if (actual === null || estimated === null || actual > estimated) return "GUARDIAN_RESULT_AMOUNT_MISMATCH";
  }
  return null;
}

function collectUsage(
  events: readonly GuardianLedgerEvent[],
  request: GuardianPreflightRequest,
  now: Date,
  budgetCurrency: string | null,
): UsageState {
  let minuteUsed = 0;
  let minuteReserved = 0;
  let dayUsed = 0;
  let dayReserved = 0;
  let consumed = 0n;
  let reserved = 0n;
  let financialCurrencyMismatch = false;
  let financialExposureUncertain = false;
  const minuteFloor = startOfMinute(now);
  const dayFloor = startOfDay(now);
  const monthFloor = startOfMonth(now);
  const results = new Map<string, GuardianExecutionResult>();
  const reconciliations = new Map<string, number>();
  for (const event of events) {
    if (event.eventType === "execution_result" && isExecutionPayload(event.payload)) {
      results.set(event.payload.result.requestId, event.payload.result);
    }
    const id = reconciliationRequestId(event);
    if (typeof id === "string") reconciliations.set(id, Date.parse(event.occurredAt));
  }

  for (const event of events) {
    if (event.eventType !== "preflight" || !isPreflightPayload(event.payload) || !isGuardianPreflightRequest(event.payload.request)) continue;
    const priorRequest = event.payload.request;
    const response = event.payload.response;
    if (
      priorRequest.provider !== request.provider
      || priorRequest.accountRef !== request.accountRef
      || priorRequest.resourceScope !== request.resourceScope
      || priorRequest.projectRef !== request.projectRef
      || !priorRequest.externalNetwork
      || response.externalAccessPermitted !== true
    ) continue;
    const occurred = Date.parse(event.occurredAt);
    const result = results.get(priorRequest.requestId);
    const reconciliationTime = reconciliations.get(priorRequest.requestId);
    const pending = result === undefined || reconciliationTime === undefined;
    const sameService = priorRequest.service === request.service;
    if (sameService && occurred >= minuteFloor) {
      if (pending) minuteReserved += 1;
      else minuteUsed += 1;
    }
    if (sameService && occurred >= dayFloor) {
      if (pending) dayReserved += 1;
      else dayUsed += 1;
    }
    const estimate = response.estimatedCostMinor;
    if (!Number.isFinite(occurred) || (reconciliationTime !== undefined && (!Number.isFinite(reconciliationTime) || !result))
        || estimate === null || !Number.isSafeInteger(estimate) || estimate < 0
        || (result && settlementIssue(event.payload, result))) {
      financialExposureUncertain = true;
      continue;
    }
    const actual = result?.actualCostMinor ?? null;
    const held = pending || actual === null;
    // For an interrupted settlement keep at least the original reservation, or
    // the already observed actual charge if that is larger. Unknown stays held.
    const exposure = held ? Math.max(estimate, actual ?? 0) : actual;
    if (exposure === 0) continue;
    if (!held && Math.max(occurred, Date.parse(result.occurredAt), reconciliationTime) < monthFloor) continue;
    if (response.currency !== budgetCurrency) {
      financialCurrencyMismatch = true;
      continue;
    }
    if (held) reserved += BigInt(exposure);
    else consumed += BigInt(exposure);
  }
  if (consumed > MAX_SAFE_MINOR || reserved > MAX_SAFE_MINOR) throw new GuardianFinancialRangeError();
  return {
    minuteUsed, minuteReserved, dayUsed, dayReserved,
    monthConsumedMinor: Number(consumed),
    monthReservedMinor: Number(reserved),
    financialCurrencyMismatch,
    financialExposureUncertain,
  };
}

function buildSnapshots(
  usage: UsageState,
  request: GuardianPreflightRequest,
  service: GuardianService | null,
  boundary: GuardianBoundary | null,
  requestedCostMinor: number | null,
): { readonly quota: readonly GuardianQuotaSnapshot[]; readonly financial: GuardianFinancialSnapshot } {
  const requestedQuota = request.externalNetwork ? 1 : 0;
  return {
    quota: [
      {
        dimension: "provider-request",
        window: "minute",
        used: usage.minuteUsed,
        reserved: usage.minuteReserved,
        requested: requestedQuota,
        hardLimit: service?.quota.minute ?? null,
      },
      {
        dimension: "provider-request",
        window: "day",
        used: usage.dayUsed,
        reserved: usage.dayReserved,
        requested: requestedQuota,
        hardLimit: service?.quota.day ?? null,
      },
    ],
    financial: {
      currency: boundary?.currency ?? service?.currency ?? null,
      consumedMinor: usage.monthConsumedMinor,
      reservedMinor: usage.monthReservedMinor,
      requestedMinor: requestedCostMinor,
      hardLimitMinor: boundary?.monthlyFinancialLimitMinor ?? null,
    },
  };
}

function decisionMessage(decision: GuardianDecision, reasons: readonly string[]): string {
  const detail = reasons.join(", ");
  switch (decision) {
    case "ALLOW": return "The governed operation is within the local policy boundary.";
    case "WARN": return `The operation is permitted with attention required: ${detail}.`;
    case "THROTTLE": return `The local request window is exhausted: ${detail}.`;
    case "APPROVAL_REQUIRED": return `An independently active owner approval is required: ${detail}.`;
    case "HARD_STOP": return `The operation failed closed: ${detail}.`;
  }
}

function invalidRequestIdentity(raw: unknown): { requestId: string; lineageId: string } {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const value = raw as Record<string, unknown>;
    if (typeof value.requestId === "string" && /^gdn-[a-zA-Z0-9-]{8,128}$/.test(value.requestId)) {
      return {
        requestId: value.requestId,
        lineageId: typeof value.lineageId === "string" && /^gln-[a-zA-Z0-9-]{8,128}$/.test(value.lineageId)
          ? value.lineageId
          : `gln-invalid-${randomUUID()}`,
      };
    }
  }
  return { requestId: `gdn-invalid-${randomUUID()}`, lineageId: `gln-invalid-${randomUUID()}` };
}


function validateResourceBindingRequirement(
  request: GuardianPreflightRequest,
  operation: GuardianOperation | undefined,
  scopedApprovalResourceBinding: unknown,
): readonly string[] {
  const errors: string[] = [];
  if (operation?.resourceBinding === "required" && !request.resourceBinding) {
    errors.push("RESOURCE_BINDING_REQUIRED");
  }
  if (scopedApprovalResourceBinding !== undefined || request.resourceBinding !== undefined) {
    if (!request.resourceBinding || scopedApprovalResourceBinding === undefined
        || stableStringify(scopedApprovalResourceBinding) !== stableStringify(request.resourceBinding)) {
      errors.push("SCOPED_APPROVAL_RESOURCE_BINDING_MISMATCH");
    }
  }
  return errors;
}

export class GuardianEngine {
  readonly #registries: GuardianRegistryBundle;
  readonly #stateDir: string;
  readonly #now: () => Date;

  constructor(options: GuardianEngineOptions) {
    let registries: GuardianRegistryBundle;
    try {
      registries = structuredClone(options.registries);
    } catch {
      throw new GuardianRegistryError(["registry bundle could not be copied as data"]);
    }
    const issues = validateRegistryBundle(registries);
    if (issues.length) throw new GuardianRegistryError(issues);
    this.#registries = registries;
    this.#stateDir = options.stateDir;
    this.#now = options.now ?? (() => new Date());
  }

  async preflight(rawRequest: unknown): Promise<GuardianPreflightResponse> {
    const now = this.#now();
    const evaluatedAt = now.toISOString();
    const eventId = `gev-${randomUUID()}`;
    const issues = validateGuardianPreflightRequest(rawRequest);
    if (issues.length > 0 || !isGuardianPreflightRequest(rawRequest)) {
      const identity = invalidRequestIdentity(rawRequest);
      const response: GuardianPreflightResponse = {
        schemaVersion: GUARDIAN_SCHEMA_VERSION,
        ...identity,
        decision: "HARD_STOP",
        reasonCodes: ["CONTRACT_INVALID"],
        message: `The operation failed closed: ${issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}.`,
        externalAccessPermitted: false,
        quotaSnapshots: [],
        financialSnapshot: {
          currency: null,
          consumedMinor: 0,
          reservedMinor: 0,
          requestedMinor: null,
          hardLimitMinor: null,
        },
        estimatedCostMinor: null,
        currency: null,
        pricingSourceIds: [],
        pricingVerifiedAt: null,
        pricingSourceFreshness: { state: "unknown", sources: [] },
        policyVersion: this.#registries.policy.policyVersion,
        ledgerEventId: eventId,
        evaluatedAt,
      };
      await withLedgerTransaction(this.#stateDir, this.#registries.policy.lockTimeoutMs, async (transaction) => {
        await transaction.append("preflight", evaluatedAt, { request: { redactedInvalidRequest: true }, response }, eventId);
      });
      return response;
    }

    return withLedgerTransaction(this.#stateDir, this.#registries.policy.lockTimeoutMs, async (transaction) => {
      // A permit may wait for a competing process. Evaluate expiry only after
      // acquiring the ledger lock, not against the pre-lock wall clock.
      const now = this.#now();
      const evaluatedAt = now.toISOString();
      const existing = transaction.events.find((event) =>
        event.eventType === "preflight"
        && isPreflightPayload(event.payload)
        && isGuardianPreflightRequest(event.payload.request)
        && event.payload.request.requestId === rawRequest.requestId,
      );
      if (existing && isPreflightPayload(existing.payload) && isGuardianPreflightRequest(existing.payload.request)) {
        const identical = stableStringify(existing.payload.request) === stableStringify(rawRequest);
        // An issued external decision is not a reusable ticket, even after policy changes.
        if (identical && !existing.payload.response.externalAccessPermitted) return existing.payload.response;
        const scopedWrite = rawRequest.resourceScope === "account-global" && rawRequest.mutationClass !== "read";
        const reason = !identical ? "REQUEST_ID_CONFLICT" : scopedWrite ? "SCOPED_APPROVAL_REPLAY_DENIED" : "EXTERNAL_PERMIT_REPLAY_DENIED";
        const conflictResponse = this.#buildResponse(rawRequest, now, eventId, "HARD_STOP", [reason], null, null, {
          minuteUsed: 0,
          minuteReserved: 0,
          dayUsed: 0,
          dayReserved: 0,
          monthConsumedMinor: 0,
          monthReservedMinor: 0,
          financialCurrencyMismatch: false,
          financialExposureUncertain: false,
        }, null, [], [], { state: "missing", sources: [] });
        await transaction.append("correction", evaluatedAt, { requestId: rawRequest.requestId, response: conflictResponse }, eventId);
        return conflictResponse;
      }

      const response = this.#evaluate(rawRequest, transaction.events, now, eventId);
      await transaction.append("preflight", evaluatedAt, { request: rawRequest, response }, eventId);
      return response;
    });
  }

  #evaluate(
    request: GuardianPreflightRequest,
    events: readonly GuardianLedgerEvent[],
    now: Date,
    eventId: string,
  ): GuardianPreflightResponse {
    const provider = this.#registries.providers.find((item) => item.id === request.provider) ?? null;
    const service = this.#registries.services.find((item) => item.providerId === request.provider && item.id === request.service) ?? null;
    const operation = service?.operations.find((item) => item.id === request.operation);
    const boundary = this.#registries.boundaries.find((item) =>
      item.providerId === request.provider
      && item.accountRef === request.accountRef
      && item.resourceScope === request.resourceScope
      && item.projectRef === request.projectRef,
    ) ?? null;
    const usage = collectUsage(events, request, now, boundary?.currency ?? service?.currency ?? null);
    const hardStops: string[] = [];
    const approvals: string[] = [];
    const throttles: string[] = [];
    const warnings: string[] = [];
    const units = parseScaledDecimal(request.estimatedUnits);
    let scopedAuthorizationValid = false;

    if (request.resourceScope === "account-global" && request.mutationClass !== "read") {
      const approval = this.#registries.policy.scopedOperationApprovals?.find((item) => item.approvalRef === request.approvalRef);
      const account = this.#registries.accounts.find((item) => item.providerId === request.provider && item.accountRef === request.accountRef);
      const scopedErrors: string[] = [];
      if (!request.operationBinding) scopedErrors.push("SCOPED_MUTATION_BINDING_REQUIRED");
      if (!approval) scopedErrors.push("SCOPED_APPROVAL_MISSING");
      if (approval) {
        if (["provider", "accountRef", "service", "operation", "actor", "runtime", "environment", "costLane", "customerOrInternalOwner", "mutationClass"]
            .some((field) => approval[field as keyof typeof approval] !== request[field as keyof GuardianPreflightRequest])
            || stableStringify(approval.binding) !== stableStringify(request.operationBinding ?? null)) scopedErrors.push("SCOPED_APPROVAL_BINDING_MISMATCH");
        scopedErrors.push(...validateResourceBindingRequirement(request, operation, approval.resourceBinding));
        if (now.getTime() < Date.parse(approval.startsAt) || now.getTime() >= Date.parse(approval.expiresAt)) scopedErrors.push("SCOPED_APPROVAL_OUTSIDE_WINDOW");
        if (account?.localAuthenticationStatus !== "authenticated-active" || account.authorityStatus !== "owner-confirmed"
            || account.credentialReference !== approval.binding.authenticationRef || account.authorityOwnerRef !== approval.authorityOwnerRef) {
          scopedErrors.push("SCOPED_ADMIN_AUTHENTICATION_UNVERIFIED");
        }
        if (events.some((event) => event.eventType === "preflight" && isPreflightPayload(event.payload)
            && isGuardianPreflightRequest(event.payload.request) && event.payload.response.externalAccessPermitted
            && event.payload.request.approvalRef === approval.approvalRef)) scopedErrors.push("SCOPED_APPROVAL_ALREADY_RESERVED");
      }
      if (units !== DECIMAL_SCALE || request.unitType !== "request") scopedErrors.push("SCOPED_APPROVAL_REQUIRES_ONE_REQUEST");
      scopedAuthorizationValid = scopedErrors.length === 0;
      hardStops.push(...scopedErrors);
    }

    const priorLineage = events
      .filter((event) => event.eventType === "preflight" && isPreflightPayload(event.payload) && isGuardianPreflightRequest(event.payload.request))
      .map((event) => (event.payload as GuardianPreflightLedgerPayload).request)
      .filter((prior): prior is GuardianPreflightRequest => isGuardianPreflightRequest(prior) && prior.lineageId === request.lineageId);
    const highestAttempt = Math.max(0, ...priorLineage.map((prior) => prior.attempt));
    if (request.attempt > this.#registries.policy.maximumAttemptsPerLineage) hardStops.push("LINEAGE_ATTEMPT_LIMIT_EXCEEDED");
    if (request.attempt !== highestAttempt + 1) hardStops.push("LINEAGE_ATTEMPT_OUT_OF_SEQUENCE");


    if (!provider || provider.status === "disabled") hardStops.push("PROVIDER_UNKNOWN_OR_DISABLED");
    if (!service) hardStops.push("SERVICE_UNKNOWN");
    if (!boundary) hardStops.push(request.resourceScope === "account-global" ? "ACCOUNT_GLOBAL_BOUNDARY_UNKNOWN" : "ACCOUNT_PROJECT_BOUNDARY_UNKNOWN");
    if (!this.#registries.policy.supportedEnvironments.includes(request.environment)) hardStops.push("ENVIRONMENT_UNSUPPORTED");

    if (boundary) {
      if (boundary.costOwner !== request.customerOrInternalOwner) hardStops.push("COST_OWNER_MISMATCH");
      if (!boundary.allowedEnvironments.includes(request.environment)) hardStops.push("ENVIRONMENT_OUTSIDE_BOUNDARY");
      if (boundary.resourceScope === "project") {
        if (request.mutationClass !== "read") {
          if (boundary.projectStatus === "disabled") hardStops.push("PROJECT_DISABLED");
          if (boundary.billingStatus !== "active") hardStops.push("BILLING_STATE_BLOCKS_MUTATION");
        }
        if (boundary.boundaryMode === "audit-read-only" && request.mutationClass !== "read") {
          hardStops.push("PROJECT_AUDIT_BOUNDARY_READ_ONLY");
        }
      }
      if (request.externalNetwork && boundary.accountVerification !== "verified") hardStops.push("ACCOUNT_AUTHORITY_UNVERIFIED");
    }

    let requestedCostMinor: number | null = null;
    let pricingSources: GuardianSource[] = [];
    let pricingSourceIds: readonly string[] = [];
    let pricingSourceFreshness: GuardianSourceFreshnessSummary = { state: "missing", sources: [] };
    if (service) {
      if (!operation) hardStops.push("OPERATION_NOT_ALLOWLISTED");
      if (operation && operation.mutationClass !== request.mutationClass) hardStops.push("MUTATION_CLASS_MISMATCH");
      if (operation && (operation.resourceScope ?? "project") !== request.resourceScope) hardStops.push("OPERATION_SCOPE_MISMATCH");
      if (operation && operation.resourceBinding === "required" && !request.resourceBinding) hardStops.push("RESOURCE_BINDING_REQUIRED");
      if (operation && operation.resourceBinding === "required" && !scopedAuthorizationValid) {
        hardStops.push("RESOURCE_BOUND_OPERATION_REQUIRES_EXACT_SCOPED_APPROVAL");
      }
      if (
        operation
        && boundary?.resourceScope === "account-global"
        && !boundary.allowedOperations.includes(`${service.id}/${operation.id}`)
        && !(scopedAuthorizationValid && boundary.allowedScopedMutationOperations?.includes(`${service.id}/${operation.id}`))
      ) {
        hardStops.push("ACCOUNT_GLOBAL_OPERATION_NOT_ALLOWLISTED");
      }
      if (
        operation
        && boundary?.resourceScope === "project"
        && boundary.boundaryMode === "audit-read-only"
        && !boundary.allowedOperations.includes(`${service.id}/${operation.id}`)
      ) {
        hardStops.push("PROJECT_AUDIT_OPERATION_NOT_ALLOWLISTED");
      }
      if (service.lifecycle !== "bootstrap" && service.lifecycle !== "active") hardStops.push("SERVICE_NOT_ENABLED");
      if (service.billingUnit !== request.unitType) hardStops.push("BILLING_UNIT_MISMATCH");
      pricingSourceIds = service.sourceIds;
      pricingSources = service.sourceIds
        .map((sourceId) => this.#registries.sources.find((source) => source.id === sourceId))
        .filter((source): source is GuardianSource => source !== undefined);
      pricingSourceFreshness = evaluateGuardianSourceFreshness(service.sourceIds, this.#registries.sources, now);
      if (pricingSourceFreshness.state === "missing") hardStops.push("SOURCE_MISSING");
      else if (pricingSourceFreshness.state !== "current") hardStops.push("SOURCE_STALE_OR_UNVERIFIED");
      if (service.pricingMode === "source-required" || service.minorUnitsPerBillingUnit === null) {
        hardStops.push("PRICE_UNRESOLVED");
      } else {
        const rate = parseScaledDecimal(service.minorUnitsPerBillingUnit);
        requestedCostMinor = units === null || rate === null ? null : estimateWholeMinor(units, rate);
        if (requestedCostMinor === null) hardStops.push("PRICE_ESTIMATE_OUT_OF_RANGE");
        if (request.externalNetwork && rate !== null && rate > 0n && units === 0n) {
          hardStops.push("METERED_ESTIMATE_REQUIRED");
        }
      }
    }

    if (request.externalNetwork && service) {
      const minuteProjected = usage.minuteUsed + usage.minuteReserved + 1;
      const dayProjected = usage.dayUsed + usage.dayReserved + 1;
      if (service.quota.minute === 0 || minuteProjected > service.quota.minute) throttles.push("MINUTE_QUOTA_EXHAUSTED");
      if (service.quota.day === 0 || dayProjected > service.quota.day) throttles.push("DAILY_QUOTA_EXHAUSTED");
      if (service.quota.minute > 0 && minuteProjected / service.quota.minute >= this.#registries.policy.warningRatio) warnings.push("MINUTE_QUOTA_WARNING");
      if (service.quota.day > 0 && dayProjected / service.quota.day >= this.#registries.policy.warningRatio) warnings.push("DAILY_QUOTA_WARNING");
    }

    const projected = BigInt(usage.monthConsumedMinor) + BigInt(usage.monthReservedMinor) + BigInt(requestedCostMinor ?? 0);
    if (projected > MAX_SAFE_MINOR) hardStops.push("FINANCIAL_EXPOSURE_OUT_OF_RANGE");
    if (request.externalNetwork && boundary && service) {
      if (usage.financialExposureUncertain) hardStops.push("FINANCIAL_EXPOSURE_UNCERTAIN");
      if (usage.financialCurrencyMismatch || (boundary.currency !== null && boundary.currency !== service.currency)) {
        hardStops.push("FINANCIAL_CURRENCY_MISMATCH");
      }

      const limit = boundary.monthlyFinancialLimitMinor;
      if ((limit === null || boundary.currency === null) && projected > 0n) {
        hardStops.push("FINANCIAL_LIMIT_MISSING");
      } else if (limit !== null) {
        if (projected > BigInt(limit)) hardStops.push("FINANCIAL_LIMIT_EXCEEDED");
        else if (limit > 0 && Number(projected) / limit >= this.#registries.policy.warningRatio) warnings.push("FINANCIAL_LIMIT_WARNING");
      }
    }

    if (this.#registries.policy.approvalRequiredMutationClasses.includes(request.mutationClass)) {
      if (!scopedAuthorizationValid && (request.approvalRef === null || !this.#registries.policy.activeApprovalRefs.includes(request.approvalRef))) {
        approvals.push("ACTIVE_OWNER_APPROVAL_MISSING");
      }
    }

    let decision: GuardianDecision = "ALLOW";
    let reasons: readonly string[] = ["POLICY_BOUNDARY_SATISFIED"];
    if (hardStops.length > 0) {
      decision = "HARD_STOP";
      reasons = [...new Set(hardStops)];
    } else if (approvals.length > 0) {
      decision = "APPROVAL_REQUIRED";
      reasons = [...new Set(approvals)];
    } else if (throttles.length > 0) {
      decision = "THROTTLE";
      reasons = [...new Set(throttles)];
    } else if (warnings.length > 0) {
      decision = "WARN";
      reasons = [...new Set(warnings)];
    }
    return this.#buildResponse(request, now, eventId, decision, reasons, service, boundary, usage, requestedCostMinor, pricingSources, pricingSourceIds, pricingSourceFreshness);
  }

  #buildResponse(
    request: GuardianPreflightRequest,
    now: Date,
    eventId: string,
    decision: GuardianDecision,
    reasons: readonly string[],
    service: GuardianService | null,
    boundary: GuardianBoundary | null,
    usage: UsageState,
    requestedCostMinor: number | null,
    pricingSources: readonly GuardianSource[],
    pricingSourceIds: readonly string[],
    pricingSourceFreshness: GuardianSourceFreshnessSummary,
  ): GuardianPreflightResponse {
    const snapshots = buildSnapshots(usage, request, service, boundary, requestedCostMinor);
    return {
      schemaVersion: GUARDIAN_SCHEMA_VERSION,
      requestId: request.requestId,
      lineageId: request.lineageId,
      decision,
      reasonCodes: reasons,
      message: decisionMessage(decision, reasons),
      externalAccessPermitted: request.externalNetwork && (decision === "ALLOW" || decision === "WARN")
        && this.#registries.policy.externallyPermittedDecisions.includes(decision),
      quotaSnapshots: snapshots.quota,
      financialSnapshot: snapshots.financial,
      estimatedCostMinor: requestedCostMinor,
      currency: service?.currency ?? null,
      pricingSourceIds,
      pricingVerifiedAt: pricingSourceFreshness.state === "current" && pricingSources.length > 0
        ? pricingSources.map((source) => source.checkedAt).sort().at(0) ?? null
        : null,
      pricingSourceFreshness,
      policyVersion: this.#registries.policy.policyVersion,
      ledgerEventId: eventId,
      evaluatedAt: now.toISOString(),
    };
  }

  async recordExecutionResult(rawResult: unknown): Promise<{ readonly resultEventId: string; readonly reconciliationEventId: string }> {
    return withLedgerTransaction(this.#stateDir, this.#registries.policy.lockTimeoutMs, async (transaction) => {
      const issues = validateGuardianExecutionResult(rawResult);
      if (issues.length > 0 || !isGuardianExecutionResult(rawResult)) {
        await appendGuardianFailureAudit(this.#stateDir, {
          occurredAt: this.#now().toISOString(),
          code: "EXECUTION_RESULT_CONTRACT_INVALID",
          requestId: null,
          detail: issues.map((issue) => `${issue.path}:${issue.message}`).join(";"),
        });
        throw new Error("GUARDIAN_EXECUTION_RESULT_INVALID");
      }
      const preflight = transaction.events.find((event) =>
        event.eventType === "preflight"
        && isPreflightPayload(event.payload)
        && isGuardianPreflightRequest(event.payload.request)
        && event.payload.request.requestId === rawResult.requestId,
      );
      if (!preflight || !isPreflightPayload(preflight.payload) || !isGuardianPreflightRequest(preflight.payload.request)) {
        throw new Error("GUARDIAN_RESULT_WITHOUT_PREFLIGHT");
      }
      if (preflight.payload.response.externalAccessPermitted !== true) throw new Error("GUARDIAN_RESULT_FOR_NON_PERMITTED_REQUEST");
      const existing = transaction.events.find((event) => event.eventType === "execution_result" && isExecutionPayload(event.payload) && event.payload.result.requestId === rawResult.requestId);
      if (existing) {
        if (!isExecutionPayload(existing.payload) || stableStringify(existing.payload.result) !== stableStringify(rawResult)) {
          throw new Error("GUARDIAN_EXECUTION_RESULT_CONFLICT");
        }
        const reconciliation = transaction.events.find((event) => reconciliationRequestId(event) === rawResult.requestId);
        if (reconciliation) return { resultEventId: existing.eventId, reconciliationEventId: reconciliation.eventId };
      }
      const now = this.#now().toISOString();
      if (rawResult.occurredAt < preflight.occurredAt || rawResult.occurredAt > now) throw new Error("GUARDIAN_RESULT_TIME_MISMATCH");
      const issue = settlementIssue(preflight.payload, rawResult);
      if (issue) throw new Error(issue);
      const resultEvent = existing ?? await transaction.append("execution_result", now, { result: rawResult });
      const reconciliation: GuardianReconciliationLedgerPayload = {
        requestId: rawResult.requestId,
        status: rawResult.status,
        reservedUnitsReleased: preflight.payload.request.estimatedUnits,
        consumedUnits: rawResult.actualUnits,
        reservedCostMinorReleased: rawResult.actualCostMinor === null ? 0 : preflight.payload.response.estimatedCostMinor,
        consumedCostMinor: rawResult.actualCostMinor,
      };
      const reconciliationEvent = await transaction.append("reconciliation", now, reconciliation);
      return { resultEventId: resultEvent.eventId, reconciliationEventId: reconciliationEvent.eventId };
    });
  }
}
