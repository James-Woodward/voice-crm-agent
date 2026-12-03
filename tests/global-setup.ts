import { build } from 'esbuild';

/** The UI tests load web/dist/main.js; build it once before any test runs. */
export default async function globalSetup(): Promise<void> {
  await build({ entryPoints: ['web/main.ts'], bundle: true, format: 'esm', target: 'es2022', outfile: 'web/dist/main.js', logLevel: 'warning' });
}
