/**
 * The case workspace, as one import for the CLI and the API. The work lives in five modules:
 * cases.ts, documents.ts, document-uploads.ts, dossier.ts and insights.ts. Callers keep
 * importing this file.
 */

export * from './cases.js';
export * from './documents.js';
export * from './document-uploads.js';
export * from './dossier.js';
export * from './insights.js';
