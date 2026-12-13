import { createRequire } from 'node:module';

// src/ and dist/ sit beside the same manifest, including in the npm archive.
export const VERSION: string = createRequire(import.meta.url)('../package.json').version;
