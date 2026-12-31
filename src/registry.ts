import { createHash } from "node:crypto";

import {
  GUARDIAN_SCHEMA_VERSION,
  validateGuardianScopedOperationApproval,
  type GuardianMutationClass,
  type GuardianResourceScope,
  type GuardianScopedOperationApproval,
  type GuardianSourceFreshnessRecord,
  type GuardianSourceFreshnessSummary,
} from "./contracts/index.js";
import { checkRegistryEnvelope, registryShapeIssues } from "./registry-schema.js";
import { parseScaledDecimal, type GuardianExactDecimal } from "./exact-decimal.js";
import { readRegistryFiles } from "./registry-files.js";

export interface GuardianSource {
  readonly id: string;
  readonly authority: "official-provider";
  readonly url: string;
  readonly claimScope: string;
  readonly checkedAt: string;
  readonly nextRefreshAt: string;
  readonly confidence: "high" | "medium" | "low" | "unknown";
  readonly discoveryRevision?: string;
  readonly sha256?: string;
  readonly contentSha256?: string;
  readonly httpStatus?: number;
  readonly contentType?: string;
  readonly retrievedUrl?: string;
  readonly verificationMethod?: "automated-scope-match" | "manual-official-source-review";
  readonly verificationNote?: string;
}

export interface GuardianProvider {
  readonly id: string;
  readonly displayName: string;
  readonly status: "bootstrap" | "active" | "disabled";
  readonly accountBoundaryRequired: boolean;
  readonly projectBoundaryRequired: boolean;
  readonly accountGlobalBoundarySupported: boolean;
  readonly sourceIds: readonly string[];
}

export interface GuardianOperation {
  readonly id: string;
  readonly mutationClass: GuardianMutationClass;
  readonly resourceScope?: GuardianResourceScope;
  readonly resourceBinding?: "optional" | "required";
}

export interface GuardianService {
  readonly id: string;
  readonly providerId: string;
  readonly displayName: string;
  readonly lifecycle: "bootstrap" | "active" | "deferred" | "separate-enablement-required";
  readonly pricingMode: "no-direct-charge" | "metered" | "source-required";
  readonly billingUnit: string;
  readonly currency: string;
  readonly minorUnitsPerBillingUnit: GuardianExactDecimal | null;
  readonly sourceIds: readonly string[];
  readonly quota: { readonly minute: number; readonly day: number };
  readonly operations: readonly GuardianOperation[];
}

interface GuardianBoundaryBase {
  readonly providerId: string;
  readonly accountRef: string;
  readonly accountVerification: "verified" | "owner-review-required" | "revoked";
  readonly resourceScope: GuardianResourceScope;
  readonly costOwner: string;
  readonly ownershipClass: "internal" | "client-owned" | "unclassified";
  readonly allowedEnvironments: readonly string[];
  readonly monthlyFinancialLimitMinor: number | null;
  readonly currency: string | null;
}

interface GuardianProjectBoundaryBase extends GuardianBoundaryBase {
  readonly resourceScope: "project";
  readonly projectRef: string;
  readonly projectNumberRef: string;
  readonly projectStatus: "active" | "migration-source" | "disabled" | "observed-unverified";
  readonly billingStatus: "active" | "unlinked" | "closed" | "unknown";
}

export interface GuardianGovernedProjectBoundary extends GuardianProjectBoundaryBase {
  readonly boundaryMode: "governed";
}

export interface GuardianAuditProjectBoundary extends GuardianProjectBoundaryBase {
  readonly boundaryMode: "audit-read-only";
  readonly ownershipClass: "unclassified";
  readonly allowedOperations: readonly string[];
}

export type GuardianProjectBoundary = GuardianGovernedProjectBoundary | GuardianAuditProjectBoundary;

export interface GuardianAccountGlobalBoundary extends GuardianBoundaryBase {
  readonly resourceScope: "account-global";
  readonly projectRef: null;
  readonly allowedOperations: readonly string[];
  /** Never a generic write grant; requires an exact one-shot approval and request binding. */
  readonly allowedScopedMutationOperations?: readonly string[];
}

export type GuardianBoundary = GuardianProjectBoundary | GuardianAccountGlobalBoundary;

export interface GuardianAccountIdentity {
  readonly providerId: string;
  readonly accountRef: string;
  readonly authorityOwnerRef: string | null;
  readonly authorityStatus: "owner-confirmed" | "unresolved" | "revoked";
  readonly credentialReference: string | null;
  readonly localAuthenticationStatus: "authenticated-active" | "authenticated-inactive" | "unknown";
  readonly permittedResourceScopes: readonly GuardianResourceScope[];
}

export interface GuardianPolicy {
  readonly schemaVersion: typeof GUARDIAN_SCHEMA_VERSION;
  readonly policyVersion: string;
  readonly defaultDecision: "HARD_STOP";
  readonly warningRatio: number;
  readonly maximumAttemptsPerLineage: number;
  readonly lockTimeoutMs: number;
  readonly quotaWindows: { readonly minute: number; readonly day: number };
  readonly approvalRequiredMutationClasses: readonly GuardianMutationClass[];
  readonly externallyPermittedDecisions: readonly ("ALLOW" | "WARN")[];
  readonly activeApprovalRefs: readonly string[];
  readonly scopedOperationApprovals?: readonly GuardianScopedOperationApproval[];
  readonly supportedEnvironments: readonly string[];
}

export interface GuardianCompatibilityRegistry {
  readonly schemaVersion: typeof GUARDIAN_SCHEMA_VERSION;
  readonly registryVersion: string;
  readonly legacyServiceAliases: Readonly<Record<string, string>>;
  readonly unsupportedLegacyServices: readonly string[];
}

export interface GuardianRegistryBundle {
  readonly providers: readonly GuardianProvider[];
  readonly services: readonly GuardianService[];
  readonly sources: readonly GuardianSource[];
  readonly accounts: readonly GuardianAccountIdentity[];
  readonly boundaries: readonly GuardianBoundary[];
  readonly policy: GuardianPolicy;
  readonly compatibility: GuardianCompatibilityRegistry;
  readonly root: string;
}

export class GuardianRegistryError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`GUARDIAN_REGISTRY_INVALID: ${issues.join("; ")}`);
    this.name = "GuardianRegistryError";
    this.issues = issues;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

export function evaluateGuardianSourceFreshness(
  sourceIds: readonly string[],
  sources: readonly GuardianSource[],
  now: Date,
): GuardianSourceFreshnessSummary {
  const sourceMap = new Map(sources.map((source) => [source.id, source]));
  const records: GuardianSourceFreshnessRecord[] = sourceIds.map((sourceId) => {
    const source = sourceMap.get(sourceId);
    if (!source) return { sourceId, state: "missing", checkedAt: null, nextRefreshAt: null, refreshWindowMs: null, confidence: null, discoveryRevision: null, sha256: null, contentSha256: null, httpStatus: null, contentType: null, retrievedUrl: null, verificationMethod: null };
    const checkedAtMs = Date.parse(source.checkedAt);
    const nextRefreshAtMs = Date.parse(source.nextRefreshAt);
    const timestampsValid = isCanonicalTimestamp(source.checkedAt) && isCanonicalTimestamp(source.nextRefreshAt) && nextRefreshAtMs > checkedAtMs;
    const confidenceValid = ["high", "medium", "low", "unknown"].includes(source.confidence);
    const hasNoDiscoveryReceipt = source.discoveryRevision === undefined && source.sha256 === undefined;
    const hasValidDiscoveryReceipt = typeof source.discoveryRevision === "string" && /^\d{8}$/.test(source.discoveryRevision) && typeof source.sha256 === "string" && /^[a-f0-9]{64}$/.test(source.sha256);
    const receiptValid = hasNoDiscoveryReceipt || hasValidDiscoveryReceipt;
    const hasNoContentReceipt = source.contentSha256 === undefined && source.httpStatus === undefined && source.contentType === undefined && source.retrievedUrl === undefined && source.verificationMethod === undefined;
    const hasValidContentReceipt = typeof source.contentSha256 === "string" && /^[a-f0-9]{64}$/.test(source.contentSha256) && Number.isInteger(source.httpStatus) && (source.httpStatus ?? 0) >= 200 && (source.httpStatus ?? 0) < 300 && isString(source.contentType) && typeof source.retrievedUrl === "string" && source.retrievedUrl.startsWith("https://") && ["automated-scope-match", "manual-official-source-review"].includes(source.verificationMethod ?? "") && isString(source.verificationNote);
    const contentReceiptValid = hasNoContentReceipt || hasValidContentReceipt;
    const metadataValid = source.url.startsWith("https://") && isString(source.claimScope) && timestampsValid && confidenceValid && receiptValid && contentReceiptValid;
    const state = !metadataValid || checkedAtMs > now.getTime() || source.confidence === "unknown" ? "unknown" : nextRefreshAtMs <= now.getTime() ? "stale" : "current";
    return { sourceId, state, checkedAt: timestampsValid ? source.checkedAt : null, nextRefreshAt: timestampsValid ? source.nextRefreshAt : null, refreshWindowMs: timestampsValid ? nextRefreshAtMs - checkedAtMs : null, confidence: confidenceValid ? source.confidence : null, discoveryRevision: source.discoveryRevision ?? null, sha256: source.sha256 ?? null, contentSha256: source.contentSha256 ?? null, httpStatus: source.httpStatus ?? null, contentType: source.contentType ?? null, retrievedUrl: source.retrievedUrl ?? null, verificationMethod: source.verificationMethod ?? null };
  });
  const state = records.length === 0 ? "missing" : records.some((record) => record.state === "missing") ? "missing" : records.some((record) => record.state === "unknown") ? "unknown" : records.some((record) => record.state === "stale") ? "stale" : "current";
  return { state, sources: records };
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new GuardianRegistryError(["required registry document could not be read or parsed"]);
  }
}

function assertUnique(values: readonly string[], label: string, issues: string[]): void {
  if (new Set(values).size !== values.length) issues.push(`${label} contains duplicate identifiers`);
}

function boundaryIdentity(boundary: GuardianBoundary): string {
  return identityKey(boundary.providerId, boundary.accountRef, boundary.resourceScope, boundary.projectRef);
}

function identityKey(...parts: readonly (string | null)[]): string {
  return JSON.stringify(parts);
}

function operationIdentity(serviceId: string, operationId: string): string {
  return `${serviceId}/${operationId}`;
}

function containsEmailAddress(value: unknown): boolean {
  if (typeof value === "string") return /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/.test(value);
  if (Array.isArray(value)) return value.some(containsEmailAddress);
  if (!isRecord(value)) return false;
  return Object.values(value).some(containsEmailAddress);
}

export function validateRegistryBundle(value: unknown): readonly string[] {
  const shapeIssues = registryShapeIssues(value);
  if (shapeIssues.length > 0) return shapeIssues;
  const bundle = value as GuardianRegistryBundle;
  const issues: string[] = [];
  if (bundle.providers.length === 0) issues.push("provider registry is empty");
  if (bundle.services.length === 0) issues.push("service registry is empty");
  if (bundle.sources.length === 0) issues.push("source registry is empty");

  assertUnique(bundle.providers.map((item) => item.id), "providers", issues);
  assertUnique(bundle.services.map((item) => identityKey(item.providerId, item.id)), "services", issues);
  assertUnique(bundle.sources.map((item) => item.id), "sources", issues);
  assertUnique(bundle.accounts.map((item) => identityKey(item.providerId, item.accountRef)), "account identities", issues);
  assertUnique(bundle.boundaries.map(boundaryIdentity), "boundaries", issues);

  const providerIds = new Set(bundle.providers.map((item) => item.id));
  const sourceIds = new Set(bundle.sources.map((item) => item.id));
  for (const provider of bundle.providers) {
    if (!isString(provider.id) || !isString(provider.displayName)) issues.push("provider contains invalid identity fields");
    if (provider.sourceIds.some((sourceId) => !sourceIds.has(sourceId))) {
      issues.push(`provider ${provider.id} references an unknown source`);
    }
  }
  const accountIdentityKeys = new Set(bundle.accounts.map((item) => identityKey(item.providerId, item.accountRef)));
  for (const account of bundle.accounts) {
    if (!providerIds.has(account.providerId) || !isString(account.accountRef)) {
      issues.push(`account identity ${account.accountRef} references an unknown provider or invalid alias`);
    }
    if (containsEmailAddress(account)) {
      issues.push(`account identity ${account.accountRef} contains a prohibited raw email address`);
    }
    if (account.authorityStatus === "owner-confirmed" && (!isString(account.authorityOwnerRef) || !isString(account.credentialReference))) {
      issues.push(`owner-confirmed account identity ${account.accountRef} is missing governed owner or credential references`);
    }
    if (account.permittedResourceScopes.length === 0 || account.permittedResourceScopes.some((scope) => !["project", "account-global"].includes(scope))) {
      issues.push(`account identity ${account.accountRef} has invalid permitted resource scopes`);
    }
    if (account.authorityStatus !== "owner-confirmed" && account.permittedResourceScopes.includes("account-global")) {
      issues.push(`unverified account identity ${account.accountRef} cannot permit account-global scope`);
    }
  }
  for (const source of bundle.sources) {
    if (!isString(source.id) || source.authority !== "official-provider") {
      issues.push("source identity or authority is invalid");
    }
    if (!source.url.startsWith("https://") || !isCanonicalTimestamp(source.checkedAt) || !isCanonicalTimestamp(source.nextRefreshAt) || !isString(source.claimScope)) {
      issues.push(`source ${source.id} has an invalid URL, claim scope or timestamp`);
    }
    if (!( ["high", "medium", "low", "unknown"] as const).includes(source.confidence)) {
      issues.push(`source ${source.id} has an invalid confidence value`);
    }
    if (Date.parse(source.nextRefreshAt) <= Date.parse(source.checkedAt)) {
      issues.push(`source ${source.id} refresh time must follow its checked time`);
    }
    if ((source.discoveryRevision === undefined) !== (source.sha256 === undefined)) {
      issues.push(`source ${source.id} has an incomplete Discovery receipt`);
    }
    if (source.discoveryRevision !== undefined && (!/^\d{8}$/.test(source.discoveryRevision) || !/^[a-f0-9]{64}$/.test(source.sha256 ?? ""))) {
      issues.push(`source ${source.id} has an invalid Discovery revision or SHA-256 receipt`);
    }
    const contentReceiptFields = [source.contentSha256, source.httpStatus, source.contentType, source.retrievedUrl, source.verificationMethod, source.verificationNote];
    const hasAnyContentReceipt = contentReceiptFields.some((value) => value !== undefined);
    const validContentReceipt = typeof source.contentSha256 === "string" && /^[a-f0-9]{64}$/.test(source.contentSha256) && Number.isInteger(source.httpStatus) && (source.httpStatus ?? 0) >= 200 && (source.httpStatus ?? 0) < 300 && isString(source.contentType) && isString(source.retrievedUrl) && source.retrievedUrl.startsWith("https://") && ["automated-scope-match", "manual-official-source-review"].includes(source.verificationMethod ?? "") && isString(source.verificationNote);
    if (hasAnyContentReceipt && !validContentReceipt) issues.push("source " + source.id + " has an incomplete or invalid public-content receipt");
  }
  for (const service of bundle.services) {
    if (!providerIds.has(service.providerId)) issues.push(`service ${service.id} references an unknown provider`);
    if (!isString(service.id) || !isString(service.billingUnit) || !isString(service.currency)) {
      issues.push(`service ${service.id} contains invalid identity or billing fields`);
    }
    if (service.sourceIds.length === 0 || service.sourceIds.some((sourceId) => !sourceIds.has(sourceId))) {
      issues.push(`service ${service.id} does not have a complete official source set`);
    }
    if (!Number.isInteger(service.quota.minute) || service.quota.minute < 0 || !Number.isInteger(service.quota.day) || service.quota.day < 0) {
      issues.push(`service ${service.id} has invalid local quota values`);
    }
    const rate = parseScaledDecimal(service.minorUnitsPerBillingUnit);
    if (service.pricingMode === "no-direct-charge" && rate !== 0n) {
      issues.push(`service ${service.id} must use a zero price for no-direct-charge mode`);
    }
    if (service.pricingMode === "metered" && rate === null) {
      issues.push(`service ${service.id} is missing a metered price`);
    }
    if (service.pricingMode === "source-required" && service.minorUnitsPerBillingUnit !== null) {
      issues.push(`service ${service.id} must not assert a price in source-required mode`);
    }
    assertUnique(service.operations.map((operation) => operation.id), `service ${service.id} operations`, issues);
    for (const operation of service.operations) {
      if (operation.resourceScope !== undefined && !["project", "account-global"].includes(operation.resourceScope)) {
        issues.push(`service ${service.id} operation ${operation.id} has an invalid resource scope`);
      }
      if (operation.resourceBinding !== undefined && !["optional", "required"].includes(operation.resourceBinding)) {
        issues.push(`service ${service.id} operation ${operation.id} has an invalid resource binding requirement`);
      }
    }
  }
  for (const boundary of bundle.boundaries) {
    const identity = boundaryIdentity(boundary);
    if (!providerIds.has(boundary.providerId)) issues.push(`boundary ${identity} references an unknown provider`);
    if (!isString(boundary.accountRef) || !isString(boundary.costOwner)) {
      issues.push(`boundary ${identity} contains invalid identifiers`);
    }
    if (containsEmailAddress(boundary)) issues.push(`boundary ${identity} contains a prohibited raw email address`);
    if (boundary.monthlyFinancialLimitMinor !== null && (!Number.isInteger(boundary.monthlyFinancialLimitMinor) || boundary.monthlyFinancialLimitMinor < 0)) {
      issues.push(`boundary ${identity} has an invalid financial limit`);
    }
    if (boundary.accountVerification === "verified" && !accountIdentityKeys.has(identityKey(boundary.providerId, boundary.accountRef))) {
      issues.push(`verified boundary ${identity} has no governed account identity`);
    }
    if ((boundary.monthlyFinancialLimitMinor === null) !== (boundary.currency === null)) {
      issues.push(`boundary ${identity} requires a limit and a currency together`);
    }
    if (boundary.allowedEnvironments.some((environment) => !bundle.policy.supportedEnvironments.includes(environment))) {
      issues.push(`boundary ${identity} references an unsupported environment`);
    }
    if (boundary.resourceScope === "project") {
      const account = bundle.accounts.find((item) => item.providerId === boundary.providerId && item.accountRef === boundary.accountRef);
      if (!isString(boundary.projectRef) || !isString(boundary.projectNumberRef)) {
        issues.push(`project boundary ${identity} is missing project identifiers`);
      }
      if (boundary.accountVerification === "verified" && account?.authorityStatus !== "owner-confirmed") {
        issues.push(`verified project boundary ${identity} requires owner-confirmed account authority`);
      }
      if (boundary.accountVerification === "verified" && !account?.permittedResourceScopes.includes("project")) {
        issues.push(`account identity ${boundary.accountRef} does not permit project scope`);
      }
      if (boundary.boundaryMode === "audit-read-only") {
        if (boundary.accountVerification !== "verified" || account?.authorityStatus !== "owner-confirmed") {
          issues.push(`audit project boundary ${identity} requires owner-confirmed account authority`);
        }
        if (
          boundary.ownershipClass !== "unclassified"
          || boundary.costOwner !== "unclassified-audit"
          || boundary.projectStatus !== "observed-unverified"
        ) {
          issues.push(`audit project boundary ${identity} must not assert ownership or a verified lifecycle state`);
        }
        if (boundary.monthlyFinancialLimitMinor !== null || boundary.currency !== null) {
          issues.push(`audit project boundary ${identity} must not imply a financial boundary`);
        }
        if (boundary.allowedOperations.length === 0) {
          issues.push(`audit project boundary ${identity} has no allowlisted operations`);
        }
        assertUnique(boundary.allowedOperations, `audit project boundary ${identity} operations`, issues);
        for (const allowed of boundary.allowedOperations) {
          const [serviceId, operationId, ...rest] = allowed.split("/");
          const service = bundle.services.find((item) => item.providerId === boundary.providerId && item.id === serviceId);
          const operation = service?.operations.find((item) => item.id === operationId);
          if (rest.length > 0 || !service || !operation) {
            issues.push(`audit project boundary ${identity} references unknown operation ${allowed}`);
          } else if ((operation.resourceScope ?? "project") !== "project" || operation.mutationClass !== "read") {
            issues.push(`audit project boundary ${identity} cannot allow non-project or mutating operation ${operationIdentity(serviceId, operationId)}`);
          }
        }
      }
    } else {
      const provider = bundle.providers.find((item) => item.id === boundary.providerId);
      const account = bundle.accounts.find((item) => item.providerId === boundary.providerId && item.accountRef === boundary.accountRef);
      if (!provider?.accountGlobalBoundarySupported) issues.push(`provider ${boundary.providerId} does not support account-global boundaries`);
      if (boundary.projectRef !== null) issues.push(`account-global boundary ${identity} must not assert a project`);
      if (boundary.accountVerification !== "verified" || account?.authorityStatus !== "owner-confirmed") {
        issues.push(`account-global boundary ${identity} requires owner-confirmed account authority`);
      }
      if (!account?.permittedResourceScopes.includes("account-global")) {
        issues.push(`account identity ${boundary.accountRef} does not permit account-global scope`);
      }
      if (boundary.monthlyFinancialLimitMinor !== null || boundary.currency !== null) {
        issues.push(`account-global boundary ${identity} must not imply a project financial boundary`);
      }
      if (boundary.allowedOperations.length === 0) issues.push(`account-global boundary ${identity} has no allowlisted operations`);
      for (const allowed of boundary.allowedOperations) {
        const [serviceId, operationId, ...rest] = allowed.split("/");
        const service = bundle.services.find((item) => item.providerId === boundary.providerId && item.id === serviceId);
        const operation = service?.operations.find((item) => item.id === operationId);
        if (rest.length > 0 || !service || !operation) {
          issues.push(`account-global boundary ${identity} references unknown operation ${allowed}`);
        } else if ((operation.resourceScope ?? "project") !== "account-global" || operation.mutationClass !== "read") {
          issues.push(`account-global boundary ${identity} cannot allow non-global or mutating operation ${operationIdentity(serviceId, operationId)}`);
        }
      }
      if (boundary.allowedScopedMutationOperations !== undefined) {
        if (!Array.isArray(boundary.allowedScopedMutationOperations) || boundary.allowedScopedMutationOperations.some((item) => typeof item !== "string")) {
          issues.push(`SCOPED_APPROVAL boundary ${identity} has malformed scoped operations`);
        } else {
          assertUnique(boundary.allowedScopedMutationOperations, `SCOPED_APPROVAL boundary ${identity} operations`, issues);
          for (const allowed of boundary.allowedScopedMutationOperations) {
            const [serviceId, operationId, ...rest] = allowed.split("/");
            const service = bundle.services.find((item) => item.providerId === boundary.providerId && item.id === serviceId);
            const operation = service?.operations.find((item) => item.id === operationId);
            if (rest.length || !operation || operation.resourceScope !== "account-global" || operation.mutationClass !== "write"
                || service?.pricingMode !== "no-direct-charge" || parseScaledDecimal(service.minorUnitsPerBillingUnit) !== 0n || service.billingUnit !== "request") {
              issues.push(`SCOPED_APPROVAL boundary ${identity} must name an exact zero-direct-charge configuration write`);
            }
          }
        }
      }
    }
  }
  if (bundle.policy.schemaVersion !== GUARDIAN_SCHEMA_VERSION || bundle.policy.defaultDecision !== "HARD_STOP") {
    issues.push("policy must be Guardian v2 and fail closed by default");
  }
  if (!Array.isArray(bundle.policy.externallyPermittedDecisions)
      || bundle.policy.externallyPermittedDecisions.some((decision) => decision !== "ALLOW" && decision !== "WARN")) {
    issues.push("externally permitted decisions must be an array containing only ALLOW or WARN");
  }
  if (bundle.policy.warningRatio <= 0 || bundle.policy.warningRatio >= 1) issues.push("policy warning ratio must be between zero and one");
  if (bundle.policy.maximumAttemptsPerLineage < 1) issues.push("policy must allow at least one lineage attempt");
  if (bundle.policy.scopedOperationApprovals !== undefined) {
    if (!Array.isArray(bundle.policy.scopedOperationApprovals)) issues.push("SCOPED_APPROVAL registry must be an array");
    else {
      const refs: string[] = [];
      for (const approval of bundle.policy.scopedOperationApprovals) {
        const approvalIssues = validateGuardianScopedOperationApproval(approval);
        if (approvalIssues.length) {
          issues.push(...approvalIssues.map((issue) => `SCOPED_APPROVAL ${issue.path}: ${issue.message}`));
          continue;
        }
        refs.push(approval.approvalRef);
        const account = bundle.accounts.find((item) => item.providerId === approval.provider && item.accountRef === approval.accountRef);
        const boundary = bundle.boundaries.find((item) => item.providerId === approval.provider && item.accountRef === approval.accountRef && item.resourceScope === "account-global");
        const service = bundle.services.find((item) => item.providerId === approval.provider && item.id === approval.service);
        const operation = service?.operations.find((item) => item.id === approval.operation);
        if (account?.authorityStatus !== "owner-confirmed" || account.credentialReference !== approval.binding.authenticationRef
            || account.authorityOwnerRef !== approval.authorityOwnerRef || boundary?.resourceScope !== "account-global"
            || boundary.costOwner !== approval.customerOrInternalOwner || !boundary.allowedEnvironments.includes(approval.environment)
            || !boundary.allowedScopedMutationOperations?.includes(`${approval.service}/${approval.operation}`)) {
          issues.push(`SCOPED_APPROVAL ${approval.approvalRef} does not bind verified owner/admin/operation authority`);
        }
        if (approval.resourceBinding && operation?.resourceBinding !== "required") {
          issues.push(`SCOPED_APPROVAL ${approval.approvalRef} binds a resource for an operation that does not require resource binding`);
        }
        if (operation?.resourceBinding === "required" && !approval.resourceBinding) {
          issues.push(`SCOPED_APPROVAL ${approval.approvalRef} is missing the required tenant/session/target binding`);
        }
        if (bundle.policy.activeApprovalRefs.includes(approval.approvalRef)) issues.push(`SCOPED_APPROVAL ${approval.approvalRef} must not become a generic approval`);
      }
      assertUnique(refs, "SCOPED_APPROVAL references", issues);
    }
  }
  if (bundle.compatibility.schemaVersion !== GUARDIAN_SCHEMA_VERSION) issues.push("compatibility registry schema is unsupported");
  if (bundle.compatibility.unsupportedLegacyServices.some((id) => Object.hasOwn(bundle.compatibility.legacyServiceAliases, id))) {
    issues.push("compatibility registry both maps and rejects a legacy service");
  }
  return issues;
}

function asArrayRegistry<T>(value: unknown, field: string, file: string): readonly T[] {
  if (!checkRegistryEnvelope(value, field)) {
    throw new GuardianRegistryError([`${file} does not match the Guardian v2 registry envelope`]);
  }
  return value[field] as readonly T[];
}

export async function loadGuardianRegistries(root: string, expectedPackSha256?: string): Promise<GuardianRegistryBundle> {
  if (expectedPackSha256 !== undefined && (typeof expectedPackSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(expectedPackSha256))) {
    throw new GuardianRegistryError(["registry pack pin must be a lowercase SHA-256 digest"]);
  }
  let capture: Awaited<ReturnType<typeof readRegistryFiles>>;
  try {
    capture = await readRegistryFiles(root);
  } catch {
    throw new GuardianRegistryError(["registry paths must identify readable local files and directories without traversal or links"]);
  }
  if (capture.services.length === 0) {
    throw new GuardianRegistryError(["no Guardian service registry files were found"]);
  }
  if (expectedPackSha256 !== undefined) {
    const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
    const members = [...capture.files].map(([name, bytes]) => [name, sha256(bytes)]);
    if (sha256(JSON.stringify(members)) !== expectedPackSha256) {
      throw new GuardianRegistryError(["registry pack SHA-256 did not match"]);
    }
  }
  const document = (name: string) => parseJson(capture.files.get(name)!);
  const policyDoc = document("policies.v1.json");
  const compatibilityDoc = document("compatibility.v1.json");
  if (!isRecord(policyDoc) || !isRecord(compatibilityDoc)) {
    throw new GuardianRegistryError(["policy or compatibility registry is not an object"]);
  }
  const bundle: GuardianRegistryBundle = {
    providers: asArrayRegistry<GuardianProvider>(document("providers.v1.json"), "providers", "providers.v1.json"),
    services: capture.services.flatMap((file) => asArrayRegistry<GuardianService>(document(file), "services", file)),
    sources: asArrayRegistry<GuardianSource>(document("source-registry.v1.json"), "sources", "source-registry.v1.json"),
    accounts: asArrayRegistry<GuardianAccountIdentity>(document("account-identities.v1.json"), "accounts", "account-identities.v1.json"),
    boundaries: asArrayRegistry<GuardianBoundary>(document("boundaries.v1.json"), "boundaries", "boundaries.v1.json"),
    policy: policyDoc as unknown as GuardianPolicy,
    compatibility: compatibilityDoc as unknown as GuardianCompatibilityRegistry,
    root,
  };
  const issues = validateRegistryBundle(bundle);
  if (issues.length > 0) throw new GuardianRegistryError(issues);
  return bundle;
}
