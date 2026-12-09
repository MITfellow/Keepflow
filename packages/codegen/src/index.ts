/**
 * @agentstore/codegen — JSON Schema (packages/arp-spec/schemas) →
 * committed TypeScript types + Zod validators
 * (packages/arp-spec/src/generated-ts). See docs/sdk/08-compat-policy.md
 * decision D-1: schemas are the source of truth, generated code is
 * committed, CI fails on drift (`check:ts`).
 */
export { loadSchemas, resolveRef, defsOf, normalizeBase, CodegenError } from "./load.js";
export type { Schema, SchemaFile, SchemaIndex, SchemaObject, ResolvedRef } from "./load.js";
export { generateAll, GENERATED_HEADER, GENERATED_MARKER } from "./gen-ts.js";
export { diffGenerated, formatDrift, hasDrift, normalizeLineEndings } from "./drift.js";
export type { DriftResult } from "./drift.js";
export { generatePython, generatePythonFiles } from "./py.js";
export { generateGo, generateGoFiles, GO_MODULE_TEXT } from "./go.js";
