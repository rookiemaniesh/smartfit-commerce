// Cross-service payload validation. Loads the JSON Schemas from
// shared/schemas — the single source of truth both services read — and
// compiles Ajv validators. Producing OR consuming a queue payload without
// passing it through here is a bug: the schemas are what stop the TS and
// Python codebases drifting apart silently.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
// Our schemas declare draft 2020-12, which the default Ajv build doesn't
// know; the 2020 build does.
import { Ajv2020 as Ajv } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';

// ajv-formats is CJS; under NodeNext its default import types as the module
// namespace even though the runtime value is the callable plugin. One cast
// here beats fighting the interop in every call site.
const addFormats = addFormatsModule as unknown as (ajv: Ajv) => Ajv;

/**
 * Locate the shared schema directory in both layouts: repo checkout
 * (../shared/schemas relative to service-a/) and Docker image
 * (./shared/schemas under /app).
 */
function schemasDir(): string {
  const candidates = [
    process.env.SCHEMAS_DIR,
    path.resolve(process.cwd(), 'shared/schemas'),
    path.resolve(process.cwd(), '../shared/schemas'),
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'tryon-job.schema.json'))) return candidate;
  }
  throw new Error(`shared schemas not found; looked in: ${candidates.join(', ')}`);
}

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);

/** Compile one schema file into a validator. */
function load(file: string): ValidateFunction {
  return ajv.compile(JSON.parse(readFileSync(path.join(schemasDir(), file), 'utf8')));
}

const validators = {
  'tryon-job': load('tryon-job.schema.json'),
  notification: load('notification.schema.json'),
  'order-side-effect': load('order-side-effect.schema.json'),
} as const;

/**
 * Assert a payload matches its cross-service schema; throws with the Ajv
 * error list otherwise. Called on both produce (fail before enqueueing a
 * malformed job) and consume (fail fast on payloads from a drifted peer).
 */
export function assertValid(schema: keyof typeof validators, payload: unknown): void {
  const validator = validators[schema];
  if (!validator(payload)) {
    throw new Error(
      `payload failed ${schema} schema: ${ajv.errorsText(validator.errors, { separator: '; ' })}`,
    );
  }
}
