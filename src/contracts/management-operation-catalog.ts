import type { GuardianMutationClass, GuardianResourceScope } from "./index.js";

export const MANAGEMENT_OPERATION_CATALOG_SCHEMA_VERSION = "1.0.0" as const;

export type ManagementOperationCategory =
  | "discovery"
  | "inventory"
  | "authority-probe"
  | "identity-lifecycle"
  | "policy-management"
  | "service-lifecycle"
  | "billing-control"
  | "quota-control"
  | "observability"
  | "data-lifecycle"
  | "deployment-lifecycle"
  | "messaging"
  | "rollback"
  | "verification";

export type ManagementKnowledgeState = "known" | "unknown" | "not-required";

export interface ManagementOperationTaxonomyEntry {
  readonly id: ManagementOperationCategory;
  readonly purpose: string;
  readonly defaultRisk: "low" | "medium" | "high" | "critical";
  readonly allowedMutationClasses: readonly GuardianMutationClass[];
}

export interface ManagementOperationKnowledgeSet {
  readonly state: ManagementKnowledgeState;
  readonly values: readonly string[];
}

export interface ManagementOperationEntry {
  readonly id: string;
  readonly providerId: string;
  readonly serviceId: string;
  readonly apiIdentifier: string;
  readonly providerMethod: string;
  readonly guardianServiceRef: string | null;
  readonly guardianOperationRef: string | null;
  readonly category: ManagementOperationCategory;
  readonly resourceScope: GuardianResourceScope;
  readonly mutationClass: GuardianMutationClass;
  readonly authorityState: "descriptive-only";
  readonly executionState: "registered-hard-stop" | "planned-unverified";
  readonly requiredPermissions: ManagementOperationKnowledgeSet;
  readonly oauthScopes: ManagementOperationKnowledgeSet;
  readonly requestConstraints: {
    readonly mode: "provider-method-contract" | "exact-permission-set";
    readonly exactPermissions: readonly string[];
    readonly wildcardsAllowed: false;
  };
  readonly resourceKinds: readonly string[];
  readonly sideEffect: "none" | "creates-resource" | "mutates-resource" | "destructive";
  readonly reversibility: "not-applicable" | "delete-required" | "provider-recovery-window" | "unknown";
  readonly costKnowledge: "guardian-service-inherited" | "unknown";
  readonly quotaKnowledge: "guardian-service-inherited" | "unknown";
  readonly sourceIds: readonly string[];
}

export interface ManagementOperationCatalog {
  readonly schemaVersion: typeof MANAGEMENT_OPERATION_CATALOG_SCHEMA_VERSION;
  readonly catalogVersion: string;
  readonly generatedAt: string;
  readonly enforcementEffect: "none";
  readonly taxonomy: readonly ManagementOperationTaxonomyEntry[];
  readonly operations: readonly ManagementOperationEntry[];
}

export interface ManagementOperationCatalogImport {
  readonly schemaVersion: typeof MANAGEMENT_OPERATION_CATALOG_SCHEMA_VERSION;
  readonly importId: string;
  readonly createdAt: string;
  readonly mode: "preview-only";
  readonly operations: readonly ManagementOperationEntry[];
}

export interface ManagementOperationCatalogIssue {
  readonly path: string;
  readonly message: string;
}
