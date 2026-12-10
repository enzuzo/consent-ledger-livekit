import { tsImport } from 'tsx/esm/api';

// Node.js 22.14 needs a JavaScript Worker entry point to register tsx explicitly.
await tsImport('./sqlite-writer.ts', import.meta.url);
