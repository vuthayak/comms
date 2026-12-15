import { createRequire } from 'node:module';
import { readAsset, standalone } from './runtime.ts';

// src/ and dist/ sit beside the same manifest, including in the npm archive.
export const VERSION: string = standalone ? readAsset('version').toString() : createRequire(import.meta.url)('../package.json').version;
