/**
 * Recognising the AveoOps Assets schema.
 *
 * Shared by the Phase 0 readiness check (src/checks/assetsCheck.js) and the
 * Phase 1 aircraft lookup (src/turnaround/assetsAircraft.js), so both always
 * agree on which schema is "ours". Pure module: no Forge imports.
 */
import { ASSETS_SCHEMA_NAME, ASSETS_SCHEMA_KEY } from '../config.js';

/** Lower-cases and trims a value so comparisons ignore case and stray spaces. */
export const normalise = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

/** The values that identify the AveoOps schema, already normalised. */
const SCHEMA_IDENTIFIERS = new Set([normalise(ASSETS_SCHEMA_NAME), normalise(ASSETS_SCHEMA_KEY)]);

/**
 * True when a schema from the list API is the AveoOps schema.
 *
 * The API returns three text fields per schema: `displayName` (what admins see,
 * e.g. "AveoOps Airport"), `objectSchemaKey` (e.g. "AVEO") and `name` (which on
 * the development site holds "aveoops_airport"). Any of them may match either
 * identifier, case-insensitively.
 *
 * @param {object} schema One entry from `values` in the schema list response.
 */
export function isAveoOpsSchema(schema) {
  return [schema.displayName, schema.objectSchemaKey, schema.name].some((field) =>
    SCHEMA_IDENTIFIERS.has(normalise(field)),
  );
}

/** A short "Display name (key)" label for a schema, used in findings. */
export const describeSchema = (schema) =>
  `${schema.displayName ?? schema.name}${schema.objectSchemaKey ? ` (${schema.objectSchemaKey})` : ''}`;
