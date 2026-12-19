import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  GUARDIAN_SCHEMA_VERSION,
  validateGuardianScopedOperationApproval,
  type GuardianMutationClass,
  type GuardianResourceScope,
  type GuardianScopedOperationApproval,
  type GuardianSourceFreshnessRecord,
  type GuardianSourceFreshnessSummary,
} from "./contracts/index.js";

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
  readonly minorUnitsPerBillingUnit: number | null;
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

async function readJson(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    throw new GuardianRegistryError([
      `${path.basename(filePath)} could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
}

function assertUnique(values: readonly string[], label: string, issues: string[]): void {
  if (new Set(values).size !== values.length) issues.push(`${label} contains duplicate identifiers`);
}

function boundaryIdentity(boundary: GuardianBoundary): string {
  return `${boundary.providerId}/${boundary.accountRef}/${boundary.resourceScope}/${boundary.projectRef ?? "account-global"}`;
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

type Check = (value: unknown) => boolean;
type Fields = Readonly<Record<string, Check>>;
const oneOf = (...values: readonly unknown[]): Check => (value) => values.includes(value);
const optional = (check: Check): Check => (value) => value === undefined || check(value);
const nullable = (check: Check): Check => (value) => value === null || check(value);
const arrayOf = (check: Check): Check => (value) => Array.isArray(value) && Array.from(value).every(check);
const shape = (fields: Fields): Check => (value) => invalidFields(value, fields).length === 0;
const boolean: Check = (value) => typeof value === "boolean";
const nonnegativeInteger: Check = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const positiveInteger: Check = (value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const nonnegativeNumber: Check = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const mutationClass = oneOf("read", "write", "billing", "iam", "production", "financial");
const scope = oneOf("project", "account-global");
const currency: Check = (value) => typeof value === "string" && /^[A-Z]{3}$/.test(value);
const https: Check = (value) => {
  if (typeof value !== "string" || !value.startsWith("https://")) return false;
  try { const url = new URL(value); return !url.username && !url.password; } catch { return false; }
};
const strings = arrayOf(isString);

function invalidFields(value: unknown, fields: Fields): string[] {
  if (!isRecord(value)) return ["must be an object"];
  return [
    ...Object.keys(value).filter((key) => !Object.hasOwn(fields, key)).map(() => "unexpected field"),
    ...Object.entries(fields).filter(([key, check]) => !check(Object.hasOwn(value, key) ? value[key] : undefined))
      .map(([key]) => `invalid ${key}`),
  ];
}

const providerFields: Fields = {
  id: isString, displayName: isString, status: oneOf("bootstrap", "active", "disabled"),
  accountBoundaryRequired: boolean, projectBoundaryRequired: boolean, accountGlobalBoundarySupported: boolean, sourceIds: strings,
};
const serviceFields: Fields = {
  id: isString, providerId: isString, displayName: isString,
  lifecycle: oneOf("bootstrap", "active", "deferred", "separate-enablement-required"),
  pricingMode: oneOf("no-direct-charge", "metered", "source-required"), billingUnit: isString, currency,
  minorUnitsPerBillingUnit: nullable(nonnegativeNumber), sourceIds: strings,
  quota: shape({ minute: nonnegativeInteger, day: nonnegativeInteger }),
  operations: arrayOf(shape({ id: isString, mutationClass, resourceScope: optional(scope), resourceBinding: optional(oneOf("optional", "required")) })),
};
const sourceFields: Fields = {
  id: isString, authority: oneOf("official-provider"), url: https, claimScope: isString,
  checkedAt: isCanonicalTimestamp, nextRefreshAt: isCanonicalTimestamp, confidence: oneOf("high", "medium", "low", "unknown"),
  discoveryRevision: optional(isString), sha256: optional(isString), contentSha256: optional(isString),
  httpStatus: optional(nonnegativeInteger), contentType: optional(isString), retrievedUrl: optional(https),
  verificationMethod: optional(oneOf("automated-scope-match", "manual-official-source-review")), verificationNote: optional(isString),
};
const accountFields: Fields = {
  providerId: isString, accountRef: isString, authorityOwnerRef: nullable(isString), credentialReference: nullable(isString),
  authorityStatus: oneOf("owner-confirmed", "unresolved", "revoked"),
  localAuthenticationStatus: oneOf("authenticated-active", "authenticated-inactive", "unknown"), permittedResourceScopes: arrayOf(scope),
};
const boundaryBase: Fields = {
  providerId: isString, accountRef: isString, costOwner: isString,
  accountVerification: oneOf("verified", "owner-review-required", "revoked"),
  ownershipClass: oneOf("internal", "client-owned", "unclassified"), allowedEnvironments: strings,
  monthlyFinancialLimitMinor: nullable(nonnegativeInteger), currency: nullable(currency),
};
function invalidBoundaryFields(value: unknown): string[] {
  if (!isRecord(value)) return ["must be an object"];
  if (value.resourceScope === "account-global") return invalidFields(value, {
    ...boundaryBase, resourceScope: oneOf("account-global"), projectRef: oneOf(null),
    allowedOperations: strings, allowedScopedMutationOperations: optional(strings),
  });
  if (value.resourceScope !== "project") return ["invalid resourceScope"];
  return invalidFields(value, {
    ...boundaryBase, resourceScope: oneOf("project"), projectRef: isString, projectNumberRef: isString,
    projectStatus: oneOf("active", "migration-source", "disabled", "observed-unverified"),
    billingStatus: oneOf("active", "unlinked", "closed", "unknown"), boundaryMode: oneOf("governed", "audit-read-only"),
    ...(value.boundaryMode === "audit-read-only" ? { allowedOperations: strings } : {}),
  });
}
const policyFields: Fields = {
  schemaVersion: oneOf(GUARDIAN_SCHEMA_VERSION), policyVersion: isString, defaultDecision: oneOf("HARD_STOP"),
  warningRatio: (value) => typeof value === "number" && value > 0 && value < 1,
  maximumAttemptsPerLineage: positiveInteger, lockTimeoutMs: positiveInteger,
  quotaWindows: shape({ minute: oneOf(60), day: oneOf(86400) }),
  approvalRequiredMutationClasses: arrayOf(mutationClass),
  externallyPermittedDecisions: arrayOf(oneOf("ALLOW", "WARN")),
  activeApprovalRefs: strings, supportedEnvironments: strings, scopedOperationApprovals: optional(arrayOf(isRecord)),
};
const compatibilityFields: Fields = {
  schemaVersion: oneOf(GUARDIAN_SCHEMA_VERSION), registryVersion: isString,
  legacyServiceAliases: (value) => isRecord(value) && Object.entries(value).every(([key, alias]) => isString(key) && isString(alias)),
  unsupportedLegacyServices: strings,
};

/** Validate all shapes before reading nested values or checking relationships. */
export function validateRegistryBundle(bundle: unknown): readonly string[] {
  if (!isRecord(bundle)) return ["registry bundle must be an object"];
  const issues = invalidFields(bundle, {
    providers: Array.isArray, services: Array.isArray, sources: Array.isArray, accounts: Array.isArray,
    boundaries: Array.isArray, policy: isRecord, compatibility: isRecord, root: isString,
  });
  if (issues.length) return issues;
  function inspect(label: string, errors: string[]): void {
    issues.push(...errors.map((error) => `${label}: ${error}`));
  }
  const registries = { providers: providerFields, services: serviceFields, sources: sourceFields, accounts: accountFields };
  for (const [name, fields] of Object.entries(registries)) {
    for (const [index, entry] of (bundle[name] as unknown[]).entries()) inspect(`${name}[${index}]`, invalidFields(entry, fields));
  }
  for (const [index, entry] of (bundle.boundaries as unknown[]).entries()) inspect(`boundaries[${index}]`, invalidBoundaryFields(entry));
  inspect("policy", invalidFields(bundle.policy, policyFields));
  inspect("compatibility", invalidFields(bundle.compatibility, compatibilityFields));
  if (issues.length) return issues;
  return validateRegistryRelationships(bundle as unknown as GuardianRegistryBundle);
}

export function assertValidRegistryBundle(bundle: unknown): asserts bundle is GuardianRegistryBundle {
  const issues = validateRegistryBundle(bundle);
  if (issues.length) throw new GuardianRegistryError(issues);
}

function validateRegistryRelationships(bundle: GuardianRegistryBundle): readonly string[] {
  const issues: string[] = [];
  if (bundle.providers.length === 0) issues.push("provider registry is empty");
  if (bundle.services.length === 0) issues.push("service registry is empty");
  if (bundle.sources.length === 0) issues.push("source registry is empty");

  assertUnique(bundle.providers.map((item) => item.id), "providers", issues);
  assertUnique(bundle.services.map((item) => `${item.providerId}/${item.id}`), "services", issues);
  assertUnique(bundle.sources.map((item) => item.id), "sources", issues);
  assertUnique(bundle.accounts.map((item) => `${item.providerId}/${item.accountRef}`), "account identities", issues);
  assertUnique(bundle.boundaries.map(boundaryIdentity), "boundaries", issues);

  const providerIds = new Set(bundle.providers.map((item) => item.id));
  const sourceIds = new Set(bundle.sources.map((item) => item.id));
  for (const provider of bundle.providers) {
    if (!isString(provider.id) || !isString(provider.displayName)) issues.push("provider contains invalid identity fields");
    if (provider.sourceIds.some((sourceId) => !sourceIds.has(sourceId))) {
      issues.push(`provider ${provider.id} references an unknown source`);
    }
  }
  const accountIdentityKeys = new Set(bundle.accounts.map((item) => `${item.providerId}/${item.accountRef}`));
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
    if (service.pricingMode === "no-direct-charge" && service.minorUnitsPerBillingUnit !== 0) {
      issues.push(`service ${service.id} must use a zero price for no-direct-charge mode`);
    }
    if (service.pricingMode === "metered" && (service.minorUnitsPerBillingUnit === null || service.minorUnitsPerBillingUnit < 0)) {
      issues.push(`service ${service.id} is missing a metered price`);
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
    if ((boundary.monthlyFinancialLimitMinor === null) !== (boundary.currency === null)) {
      issues.push(`boundary ${identity} must set currency and monthly financial limit together`);
    }
    if (boundary.monthlyFinancialLimitMinor !== null && (!Number.isInteger(boundary.monthlyFinancialLimitMinor) || boundary.monthlyFinancialLimitMinor < 0)) {
      issues.push(`boundary ${identity} has an invalid financial limit`);
    }
    if (boundary.accountVerification === "verified" && !accountIdentityKeys.has(`${boundary.providerId}/${boundary.accountRef}`)) {
      issues.push(`verified boundary ${identity} has no governed account identity`);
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
                || service?.pricingMode !== "no-direct-charge" || service.minorUnitsPerBillingUnit !== 0 || service.billingUnit !== "request") {
              issues.push(`SCOPED_APPROVAL boundary ${identity} must name an exact zero-direct-charge configuration write`);
            }
          }
        }
      }
    }
  }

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

  return issues;
}

function asArrayRegistry(value: unknown, field: string, file: string): readonly unknown[] {
  if (!isRecord(value) || value.schemaVersion !== GUARDIAN_SCHEMA_VERSION || !Array.isArray(value[field])) {
    throw new GuardianRegistryError([`${file} does not match the Guardian v2 registry envelope`]);
  }
  return value[field];
}

export async function loadGuardianRegistries(root: string): Promise<GuardianRegistryBundle> {
  const serviceRegistryFiles = (await readdir(root))
    .filter((file) => /^services\..+\.v1\.json$/.test(file))
    .sort();
  if (serviceRegistryFiles.length === 0) {
    throw new GuardianRegistryError(["no Guardian service registry files were found"]);
  }
  const [providerDoc, serviceDocs, sourceDoc, accountDoc, boundaryDoc, policyDoc, compatibilityDoc] = await Promise.all([
    readJson(path.join(root, "providers.v1.json")),
    Promise.all(serviceRegistryFiles.map(async (file) => ({ file, document: await readJson(path.join(root, file)) }))),
    readJson(path.join(root, "source-registry.v1.json")),
    readJson(path.join(root, "account-identities.v1.json")),
    readJson(path.join(root, "boundaries.v1.json")),
    readJson(path.join(root, "policies.v1.json")),
    readJson(path.join(root, "compatibility.v1.json")),
  ]);
  const bundle = {
    providers: asArrayRegistry(providerDoc, "providers", "providers.v1.json"),
    services: serviceDocs.flatMap(({ file, document }) => asArrayRegistry(document, "services", file)),
    sources: asArrayRegistry(sourceDoc, "sources", "source-registry.v1.json"),
    accounts: asArrayRegistry(accountDoc, "accounts", "account-identities.v1.json"),
    boundaries: asArrayRegistry(boundaryDoc, "boundaries", "boundaries.v1.json"),
    policy: policyDoc,
    compatibility: compatibilityDoc,
    root,
  };
  assertValidRegistryBundle(bundle);
  return bundle;
}
