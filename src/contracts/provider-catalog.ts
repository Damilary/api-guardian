export const PROVIDER_CAPABILITY_CATALOG_SCHEMA_VERSION = "1.0.0" as const;

export type CatalogKnowledgeState = "known" | "unknown" | "not-applicable";
export type CatalogAvailability =
  | "registered"
  | "installed-local-only"
  | "planned-unverified"
  | "retired";
export type CatalogAuthorityState = "descriptive-only" | "not-authorized";
export type SpendCapEligibility = "eligible" | "not-eligible" | "unknown" | "not-applicable";

export interface ProviderCatalogScopeSet {
  readonly state: CatalogKnowledgeState;
  readonly values: readonly string[];
}

export interface ProviderCatalogServiceOverlay {
  readonly serviceId: string;
  readonly displayName: string;
  readonly guardianServiceRef: string | null;
  readonly availability: CatalogAvailability;
  readonly authorityState: CatalogAuthorityState;
  readonly apiIdentifiers: readonly string[];
  readonly authorizationScopes: ProviderCatalogScopeSet;
  readonly resourceKinds: readonly string[];
  readonly freeTierState: CatalogKnowledgeState;
  readonly spendCapEligibility: SpendCapEligibility;
  readonly quotaKnowledge: CatalogKnowledgeState;
  readonly costKnowledge: CatalogKnowledgeState;
  readonly evidenceRefs: readonly string[];
}

export interface ProviderCatalogProvider {
  readonly id: string;
  readonly displayName: string;
  readonly guardianProviderRef: string | null;
  readonly authorityState: CatalogAuthorityState;
  readonly evidenceRefs: readonly string[];
  readonly services: readonly ProviderCatalogServiceOverlay[];
}

export interface ProviderCapabilityCatalog {
  readonly schemaVersion: typeof PROVIDER_CAPABILITY_CATALOG_SCHEMA_VERSION;
  readonly catalogVersion: string;
  readonly generatedAt: string;
  readonly enforcementEffect: "none";
  readonly providers: readonly ProviderCatalogProvider[];
}

export interface ProviderCapabilityCatalogImport {
  readonly schemaVersion: typeof PROVIDER_CAPABILITY_CATALOG_SCHEMA_VERSION;
  readonly importId: string;
  readonly createdAt: string;
  readonly mode: "preview-only";
  readonly providers: readonly ProviderCatalogProvider[];
}

export interface ProviderCatalogIssue {
  readonly path: string;
  readonly message: string;
}
