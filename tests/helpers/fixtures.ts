import { readFileSync } from 'node:fs';

/** Offline copy of a live EspoCRM page saved by scripts/save-fixtures.ts. */
export function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
}
