import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  PROVIDER_CAPABILITY_CATALOG_SCHEMA_VERSION,
  type ProviderCapabilityCatalog,
  type ProviderCapabilityCatalogImport,
  type ProviderCatalogIssue,
  type ProviderCatalogProvider,
  type ProviderCatalogServiceOverlay,
} from "./contracts/index.js";
import type { GuardianRegistryBundle } from "./registry.js";

const IDENTIFIER = /^[a-z0-9][a-z0-9._:/-]{1,159}$/;
const SECRET_KEY = /(?:secret|password|token|credential|cookie|private.?key|api.?key)/i;
const SECRET_VALUE = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[a-z0-9._~+/=-]{12,}|\bAIza[0-9A-Za-z_-]{20,}|\b(?:sk|ghp|github_pat)_[0-9A-Za-z_-]{16,})/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function hasSecretMaterial(value: unknown): boolean {
  if (typeof value === "string") return SECRET_VALUE.test(value);
  if (Array.isArray(value)) return value.some(hasSecretMaterial);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) =>
    (SECRET_KEY.test(key) && child !== null && child !== "") || hasSecretMaterial(child),
  );
}

function stringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function unique(values: readonly string[], pathLabel: string, issues: ProviderCatalogIssue[]): void {
  if (new Set(values).size !== values.length) issues.push({ path: pathLabel, message: "contains duplicates" });
}

function validateService(
  raw: unknown,
  pathLabel: string,
  issues: ProviderCatalogIssue[],
): raw is ProviderCatalogServiceOverlay {
  if (!isRecord(raw)) {
    issues.push({ path: pathLabel, message: "must be an object" });
    return false;
  }
  const id = raw.serviceId;
  if (typeof id !== "string" || !IDENTIFIER.test(id)) issues.push({ path: `${pathLabel}.serviceId`, message: "must be a bounded identifier" });
  if (typeof raw.displayName !== "string" || raw.displayName.trim().length === 0) issues.push({ path: `${pathLabel}.displayName`, message: "is required" });
  if (raw.guardianServiceRef !== null && (typeof raw.guardianServiceRef !== "string" || !IDENTIFIER.test(raw.guardianServiceRef))) {
    issues.push({ path: `${pathLabel}.guardianServiceRef`, message: "must be null or a bounded identifier" });
  }
  if (!["registered", "installed-local-only", "planned-unverified", "retired"].includes(String(raw.availability))) {
    issues.push({ path: `${pathLabel}.availability`, message: "is invalid" });
  }
  if (!["descriptive-only", "not-authorized"].includes(String(raw.authorityState))) issues.push({ path: `${pathLabel}.authorityState`, message: "is invalid" });
  for (const field of ["apiIdentifiers", "resourceKinds", "evidenceRefs"] as const) {
    if (!stringArray(raw[field])) issues.push({ path: `${pathLabel}.${field}`, message: "must be a string array" });
  }
  if (!isRecord(raw.authorizationScopes)
    || !["known", "unknown", "not-applicable"].includes(String(raw.authorizationScopes.state))
    || !stringArray(raw.authorizationScopes.values)) {
    issues.push({ path: `${pathLabel}.authorizationScopes`, message: "must contain state and values" });
  } else if (raw.authorizationScopes.state !== "known" && raw.authorizationScopes.values.length > 0) {
    issues.push({ path: `${pathLabel}.authorizationScopes.values`, message: "must be empty unless scope state is known" });
  }
  for (const field of ["freeTierState", "quotaKnowledge", "costKnowledge"] as const) {
    if (!["known", "unknown", "not-applicable"].includes(String(raw[field]))) issues.push({ path: `${pathLabel}.${field}`, message: "is invalid" });
  }
  if (!["eligible", "not-eligible", "unknown", "not-applicable"].includes(String(raw.spendCapEligibility))) {
    issues.push({ path: `${pathLabel}.spendCapEligibility`, message: "is invalid" });
  }
  return true;
}

function validateProvider(raw: unknown, pathLabel: string, issues: ProviderCatalogIssue[]): raw is ProviderCatalogProvider {
  if (!isRecord(raw)) {
    issues.push({ path: pathLabel, message: "must be an object" });
    return false;
  }
  if (typeof raw.id !== "string" || !IDENTIFIER.test(raw.id)) issues.push({ path: `${pathLabel}.id`, message: "must be a bounded identifier" });
  if (typeof raw.displayName !== "string" || raw.displayName.trim().length === 0) issues.push({ path: `${pathLabel}.displayName`, message: "is required" });
  if (raw.guardianProviderRef !== null && (typeof raw.guardianProviderRef !== "string" || !IDENTIFIER.test(raw.guardianProviderRef))) {
    issues.push({ path: `${pathLabel}.guardianProviderRef`, message: "must be null or a bounded identifier" });
  }
  if (!["descriptive-only", "not-authorized"].includes(String(raw.authorityState))) issues.push({ path: `${pathLabel}.authorityState`, message: "is invalid" });
  if (!stringArray(raw.evidenceRefs)) issues.push({ path: `${pathLabel}.evidenceRefs`, message: "must be a string array" });
  if (!Array.isArray(raw.services) || raw.services.length === 0) {
    issues.push({ path: `${pathLabel}.services`, message: "must contain at least one service" });
  } else {
    raw.services.forEach((service, index) => validateService(service, `${pathLabel}.services[${index}]`, issues));
    unique(raw.services.map((service) => isRecord(service) && typeof service.serviceId === "string" ? service.serviceId : ""), `${pathLabel}.services`, issues);
  }
  return true;
}

function validateEnvelope(raw: unknown, kind: "catalog" | "import"): readonly ProviderCatalogIssue[] {
  const issues: ProviderCatalogIssue[] = [];
  if (!isRecord(raw)) return [{ path: "$", message: "must be an object" }];
  if (raw.schemaVersion !== PROVIDER_CAPABILITY_CATALOG_SCHEMA_VERSION) issues.push({ path: "schemaVersion", message: `must be ${PROVIDER_CAPABILITY_CATALOG_SCHEMA_VERSION}` });
  if (kind === "catalog") {
    if (typeof raw.catalogVersion !== "string" || raw.catalogVersion.length === 0) issues.push({ path: "catalogVersion", message: "is required" });
    if (raw.enforcementEffect !== "none") issues.push({ path: "enforcementEffect", message: "must be none" });
  } else {
    if (typeof raw.importId !== "string" || !IDENTIFIER.test(raw.importId)) issues.push({ path: "importId", message: "must be a bounded identifier" });
    if (raw.mode !== "preview-only") issues.push({ path: "mode", message: "must be preview-only" });
  }
  const timestamp = kind === "catalog" ? raw.generatedAt : raw.createdAt;
  if (!isTimestamp(timestamp)) issues.push({ path: kind === "catalog" ? "generatedAt" : "createdAt", message: "must be a canonical UTC timestamp" });
  if (!Array.isArray(raw.providers) || raw.providers.length === 0) {
    issues.push({ path: "providers", message: "must contain at least one provider" });
  } else {
    raw.providers.forEach((provider, index) => validateProvider(provider, `providers[${index}]`, issues));
    unique(raw.providers.map((provider) => isRecord(provider) && typeof provider.id === "string" ? provider.id : ""), "providers", issues);
  }
  if (hasSecretMaterial(raw)) issues.push({ path: "$", message: "secret-like material is prohibited" });
  return issues;
}

export function validateProviderCapabilityCatalog(raw: unknown): readonly ProviderCatalogIssue[] {
  return validateEnvelope(raw, "catalog");
}

export function validateProviderCapabilityCatalogImport(raw: unknown): readonly ProviderCatalogIssue[] {
  return validateEnvelope(raw, "import");
}

export function validateCatalogAgainstGuardian(
  catalog: ProviderCapabilityCatalog,
  registries: GuardianRegistryBundle,
): readonly ProviderCatalogIssue[] {
  const issues: ProviderCatalogIssue[] = [];
  const providerIds = new Set(registries.providers.map((provider) => provider.id));
  const serviceIds = new Set(registries.services.map((service) => `${service.providerId}/${service.id}`));
  const sourceIds = new Set(registries.sources.map((source) => source.id));
  for (const provider of catalog.providers) {
    if (provider.guardianProviderRef !== null && !providerIds.has(provider.guardianProviderRef)) {
      issues.push({ path: `providers.${provider.id}.guardianProviderRef`, message: "does not exist in Guardian enforcement registry" });
    }
    for (const service of provider.services) {
      if (service.guardianServiceRef !== null && !serviceIds.has(service.guardianServiceRef)) {
        issues.push({ path: `providers.${provider.id}.services.${service.serviceId}.guardianServiceRef`, message: "does not exist in Guardian enforcement registry" });
      }
      for (const evidenceRef of service.evidenceRefs) {
        if (evidenceRef.startsWith("src-") && !sourceIds.has(evidenceRef)) {
          issues.push({ path: `providers.${provider.id}.services.${service.serviceId}.evidenceRefs`, message: `unknown Guardian source ${evidenceRef}` });
        }
      }
    }
  }
  return issues;
}

export async function loadProviderCapabilityCatalog(
  registryRoot: string,
  registries: GuardianRegistryBundle,
): Promise<ProviderCapabilityCatalog> {
  const filePath = path.join(registryRoot, "provider-capability-catalog.v1.json");
  const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  const issues = validateProviderCapabilityCatalog(raw);
  if (issues.length > 0) throw new Error(`PROVIDER_CATALOG_INVALID: ${issues.map((issue) => `${issue.path}:${issue.message}`).join(";")}`);
  const catalog = raw as ProviderCapabilityCatalog;
  const crossIssues = validateCatalogAgainstGuardian(catalog, registries);
  if (crossIssues.length > 0) throw new Error(`PROVIDER_CATALOG_GUARDIAN_MISMATCH: ${crossIssues.map((issue) => `${issue.path}:${issue.message}`).join(";")}`);
  return catalog;
}

export async function loadProviderCapabilityImport(filePath: string): Promise<ProviderCapabilityCatalogImport> {
  const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  const issues = validateProviderCapabilityCatalogImport(raw);
  if (issues.length > 0) throw new Error(`PROVIDER_CATALOG_IMPORT_INVALID: ${issues.map((issue) => `${issue.path}:${issue.message}`).join(";")}`);
  return raw as ProviderCapabilityCatalogImport;
}

export function previewCatalogImport(
  catalog: ProviderCapabilityCatalog,
  candidate: ProviderCapabilityCatalogImport,
): { readonly writesPerformed: 0; readonly providersAdded: readonly string[]; readonly providersUpdated: readonly string[]; readonly servicesAdded: readonly string[]; readonly servicesUpdated: readonly string[] } {
  const currentProviders = new Map(catalog.providers.map((provider) => [provider.id, provider]));
  const providersAdded: string[] = [];
  const providersUpdated: string[] = [];
  const servicesAdded: string[] = [];
  const servicesUpdated: string[] = [];
  for (const provider of candidate.providers) {
    const current = currentProviders.get(provider.id);
    if (!current) providersAdded.push(provider.id);
    else providersUpdated.push(provider.id);
    const currentServices = new Set(current?.services.map((service) => service.serviceId) ?? []);
    for (const service of provider.services) {
      (currentServices.has(service.serviceId) ? servicesUpdated : servicesAdded).push(`${provider.id}/${service.serviceId}`);
    }
  }
  return { writesPerformed: 0, providersAdded, providersUpdated, servicesAdded, servicesUpdated };
}
