import path from 'node:path';
import { GuardianEngine } from './engine.js';
import { loadGuardianRegistries } from './registry.js';

export interface CreateGuardianOptions {
  readonly registryRoot: string;
  readonly stateDir: string;
  /** Pin the complete captured registry file set to a reviewed SHA-256. */
  readonly registryPackSha256?: string;
  readonly now?: () => Date;
}

/** No ambient configuration or state discovery: the caller owns both directories. */
export async function createGuardian(options: CreateGuardianOptions): Promise<GuardianEngine> {
  if (typeof options?.registryRoot !== 'string' || typeof options?.stateDir !== 'string') {
    throw new TypeError('Explicit registryRoot and stateDir are required');
  }
  if (!path.isAbsolute(options.registryRoot) || !path.isAbsolute(options.stateDir)) {
    throw new TypeError('registryRoot and stateDir must be absolute paths');
  }
  const registries = await loadGuardianRegistries(options.registryRoot, options.registryPackSha256);
  return new GuardianEngine({ registries, stateDir: options.stateDir, now: options.now });
}

export * from './contracts/index.js';
export * from './engine.js';
export * from './ledger.js';
export * from './registry.js';
export * from './catalog.js';
