import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { ArchiveSources } from '../src/archive/types.js';
import { createArchive as archive } from '../extensions/archive.ts';

export type { ArchiveSources } from '../src/archive/types.js';
export const createArchive: (sources: ArchiveSources) => ExtensionFactory = archive;
