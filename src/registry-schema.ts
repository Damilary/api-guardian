import { GUARDIAN_SCHEMA_VERSION, validateGuardianScopedOperationApproval } from "./contracts/index.js";
import { isExactDecimal } from "./exact-decimal.js";

type Check = (value: unknown) => boolean;
type Fields = Readonly<Record<string, Check>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function object(required: Fields, optional: Fields = {}): Check {
  return (value) => isRecord(value)
    && Object.keys(required).every((key) => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, item]) =>
      (Object.hasOwn(required, key) ? required[key]?.(item) : Object.hasOwn(optional, key) && optional[key]?.(item)) === true);
}

const oneOf = (...choices: readonly (string | number | null)[]): Check => (value) => choices.some((choice) => choice === value);
const matches = (pattern: RegExp): Check => (value) => typeof value === "string" && pattern.test(value);
const nullable = (check: Check): Check => (value) => value === null || check(value);
const arrayOf = (check: Check): Check => (value) => Array.isArray(value)
  && Object.keys(value).length === value.length
  && Array.from(value).every(check);
const uniqueList = (check: Check): Check => (value) => Array.isArray(value) && arrayOf(check)(value)
  && new Set(value).size === value.length;
const nonempty = (check: Check): Check => (value) => Array.isArray(value) && value.length > 0 && check(value);
const text: Check = (value) => typeof value === "string" && value.trim().length > 0;
const identifier = matches(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,159}$/);
const operationPart = matches(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,159}$/);
const operationKey: Check = (value) => typeof value === "string" && value.split("/").length === 2
  && value.split("/").every(operationPart);
const approvalRef = matches(/^apr-[a-zA-Z0-9][a-zA-Z0-9-]{7,127}$/);
const currency = matches(/^[A-Z]{3}$/);
const boolean: Check = (value) => typeof value === "boolean";
const integerBetween = (min: number, max = Number.MAX_SAFE_INTEGER): Check => (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

const httpsUrl: Check = (value) => {
  if (typeof value !== "string" || !value.startsWith("https://") || /[\s\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
};
const mutation = oneOf("read", "write", "billing", "iam", "production", "financial");
const scope = oneOf("project", "account-global");
const identifiers = uniqueList(identifier);
const environments = nonempty(identifiers);
const operationKeys = uniqueList(operationKey);
const sha256 = matches(/^[a-f0-9]{64}$/);
const schemaVersion = oneOf(GUARDIAN_SCHEMA_VERSION);

const sourceShape = object({
  id: identifier, authority: oneOf("official-provider"), url: httpsUrl, claimScope: text,
  checkedAt: text, nextRefreshAt: text, confidence: oneOf("high", "medium", "low", "unknown"),
}, {
  discoveryRevision: matches(/^\d{8}$/), sha256, contentSha256: sha256, httpStatus: integerBetween(200, 299),
  contentType: text, retrievedUrl: httpsUrl, verificationMethod: oneOf("automated-scope-match", "manual-official-source-review"),
  verificationNote: text,
});
const providerShape = object({
  id: identifier, displayName: text, status: oneOf("bootstrap", "active", "disabled"),
  accountBoundaryRequired: boolean, projectBoundaryRequired: boolean, accountGlobalBoundarySupported: boolean, sourceIds: identifiers,
});
const operationShape = object({ id: operationPart, mutationClass: mutation }, {
  resourceScope: scope, resourceBinding: oneOf("optional", "required"),
});
const serviceShape = object({
  id: operationPart, providerId: identifier, displayName: text,
  lifecycle: oneOf("bootstrap", "active", "deferred", "separate-enablement-required"),
  pricingMode: oneOf("no-direct-charge", "metered", "source-required"),
  billingUnit: identifier, currency, minorUnitsPerBillingUnit: nullable(isExactDecimal), sourceIds: nonempty(identifiers),
  quota: object({ minute: integerBetween(0), day: integerBetween(0) }), operations: arrayOf(operationShape),
});
const accountShape = object({
  providerId: identifier, accountRef: identifier, authorityOwnerRef: nullable(identifier),
  authorityStatus: oneOf("owner-confirmed", "unresolved", "revoked"), credentialReference: nullable(identifier),
  localAuthenticationStatus: oneOf("authenticated-active", "authenticated-inactive", "unknown"),
  permittedResourceScopes: nonempty(uniqueList(scope)),
});
const boundaryBase = {
  providerId: identifier, accountRef: identifier, accountVerification: oneOf("verified", "owner-review-required", "revoked"),
  costOwner: identifier, ownershipClass: oneOf("internal", "client-owned", "unclassified"),
  allowedEnvironments: environments, monthlyFinancialLimitMinor: nullable(integerBetween(0)), currency: nullable(currency),
};
const projectBase = {
  ...boundaryBase, resourceScope: oneOf("project"), projectRef: identifier, projectNumberRef: identifier,
  projectStatus: oneOf("active", "migration-source", "disabled", "observed-unverified"),
  billingStatus: oneOf("active", "unlinked", "closed", "unknown"),
};
const boundaryShapes = [
  object({ ...projectBase, boundaryMode: oneOf("governed") }),
  object({ ...projectBase, boundaryMode: oneOf("audit-read-only"), ownershipClass: oneOf("unclassified"), allowedOperations: nonempty(operationKeys) }),
  object({ ...boundaryBase, resourceScope: oneOf("account-global"), projectRef: oneOf(null), allowedOperations: nonempty(operationKeys) },
    { allowedScopedMutationOperations: operationKeys }),
];
const policyShape = object({
  schemaVersion, policyVersion: identifier, defaultDecision: oneOf("HARD_STOP"),
  warningRatio: (v) => typeof v === "number" && v > 0 && v < 1,
  maximumAttemptsPerLineage: integerBetween(1, 100), lockTimeoutMs: integerBetween(1, 2_147_483_647),
  quotaWindows: object({ minute: oneOf(60), day: oneOf(86_400) }),
  approvalRequiredMutationClasses: uniqueList(mutation), externallyPermittedDecisions: uniqueList(oneOf("ALLOW", "WARN")),
  activeApprovalRefs: uniqueList(approvalRef), supportedEnvironments: environments,
}, { scopedOperationApprovals: arrayOf((v) => isRecord(v) && validateGuardianScopedOperationApproval(v).length === 0) });
const compatibilityShape = object({
  schemaVersion, registryVersion: identifier, unsupportedLegacyServices: identifiers,
  legacyServiceAliases: (v) => isRecord(v)
    && Object.entries(v).every(([key, target]) => identifier(key) && identifier(target) && !Object.hasOwn(Object.prototype, key)),
});
const bundleFields: Fields = {
  providers: arrayOf(providerShape), services: arrayOf(serviceShape), sources: arrayOf(sourceShape),
  accounts: arrayOf(accountShape), boundaries: arrayOf((value) => boundaryShapes.some((check) => check(value))),
  policy: policyShape, compatibility: compatibilityShape, root: text,
};

export function checkRegistryEnvelope<K extends string>(value: unknown, field: K): value is Record<K, readonly unknown[]> {
  return object({ schemaVersion, [field]: Array.isArray })(value);
}

export function registryShapeIssues(bundle: unknown): readonly string[] {
  if (!isRecord(bundle) || Object.keys(bundle).some((key) => !Object.hasOwn(bundleFields, key))) return ["invalid registry bundle envelope"];
  return Object.entries(bundleFields).flatMap(([key, check]) => {
    if (Object.hasOwn(bundle, key) && check(bundle[key])) return [];
    if (key === "policy" && isRecord(bundle.policy) && !uniqueList(oneOf("ALLOW", "WARN"))(bundle.policy.externallyPermittedDecisions)) {
      return ["externally permitted decisions must be a unique array containing only ALLOW or WARN"];
    }
    return [`${key} does not match the Guardian v2 runtime schema`];
  });
}
