import type { UserConfig } from 'tsdown';
import { clientBundle } from '../../client/tsdown.client.ts';
import { decoratorPlugin } from '../../typert/generator/lib/types/tsdown-plugin.js';

const host: UserConfig = {
  entry: ['lib/types/index.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  plugins: [decoratorPlugin()],
  deps: { alwaysBundle: [/^@deepseek-ai\//, 'ws', 'zod'] },
};

// The page's half comes from the shared client preset, the harness's half stays self-contained.
export default (options: Parameters<ReturnType<typeof clientBundle>>[0]) => {
  const [, client] = [clientBundle(import.meta.dirname, ['lib/types/index.js'])(options)].flat();
  return [host, client!];
};
