#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createGuardian, GuardianFinancialRangeError, GuardianLedgerError } from './index.js';

const usage = 'Usage: api-guardian <preflight|record-result> <absolute-registry-dir> <absolute-state-dir> <input.json> [--registry-sha256=<sha256>]';

async function main(args: readonly string[]): Promise<number> {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const [command, registryRoot, stateDir, inputPath, pin] = args;
  const pinOption = '--registry-sha256=';
  if ((args.length !== 4 && !(args.length === 5 && pin.startsWith(pinOption)))
      || (command !== 'preflight' && command !== 'record-result')) {
    console.error(usage);
    return 1;
  }
  let input: unknown;
  try {
    input = JSON.parse(await readFile(inputPath, 'utf8'));
  } catch {
    console.error('INPUT_INVALID: provide a readable JSON file');
    return 1;
  }
  try {
    const guardian = await createGuardian({ registryRoot, stateDir, registryPackSha256: pin?.slice(pinOption.length) });
    if (command === 'record-result') {
      console.log(JSON.stringify(await guardian.recordExecutionResult(input)));
      return 0;
    }
    const result = await guardian.preflight(input);
    console.log(JSON.stringify(result));
    return result.decision === 'ALLOW' || result.decision === 'WARN' ? 0 : 2;
  } catch (error) {
    console.error(error instanceof GuardianLedgerError || error instanceof GuardianFinancialRangeError
      ? error.code : 'GUARDIAN_FAILED: check input, explicit directories, policy and state');
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
