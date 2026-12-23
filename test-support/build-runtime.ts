/**
 * Vitest global setup (root config): builds the composition runtime into `packages/composition-runtime/dist` when it is
 * missing or older than its sources, so `pnpm test` works on a fresh clone and in CI, where `pnpm build` runs after the
 * tests. The core serves that folder by default (`RUNTIME_DIST_DIR`): a server built without a `distDir` (the live preview
 * sessions of composition-turns.test.ts) answered 404 for the runtime page without it. Tests that render build their own
 * copy into a temporary folder and do not depend on this.
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PKG = join(import.meta.dirname, '..', 'packages', 'composition-runtime');
const DIST = join(PKG, 'dist');
/** What the core serves and the packaged apps copy (the CLI and desktop builds check the same list). */
const OUTPUTS = ['index.html', 'runtime.js', 'layer.js', 'clock.js', 'preview.js'];

function upToDate(): boolean {
  // GitHub-hosted Windows runners can give checkout/build files coarse or non-monotonic mtimes.
  // CI explicitly runs the package build before Vitest, so existence is the reliable readiness check here.
  return OUTPUTS.every((file) => existsSync(join(DIST, file)));
}

export default async function setup(): Promise<void> {
  if (upToDate()) return;
  // tsup is the runtime package's own dev dependency: resolve it from there, and build with its config.
  const { build } = await import(pathToFileURL(createRequire(join(PKG, 'package.json')).resolve('tsup')).href) as { build(o: unknown): Promise<void> };
  const { runtimeBuildOptions } = await import(pathToFileURL(join(PKG, 'tsup.config.ts')).href) as { runtimeBuildOptions(outDir: string): object };
  await build({ ...runtimeBuildOptions(DIST), config: false });
  // tsup's onSuccess hook is not a reliable post-build hook in every execution mode.
  // Copy the HTML explicitly so CLI builds and Vitest global setup produce identical output.
  mkdirSync(DIST, { recursive: true });
  copyFileSync(join(PKG, 'src', 'index.html'), join(DIST, 'index.html'));
  if (!upToDate()) throw new Error(`the composition runtime build did not produce ${OUTPUTS.join(', ')} in ${DIST}`);
}
