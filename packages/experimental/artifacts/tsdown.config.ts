import type { UserConfig } from 'tsdown';
import { clientBundle } from '../../client/tsdown.client.ts';

const host: UserConfig = {
  entry: ['lib/types/index.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  // Only the harness's own copy of this module can write into a conversation. Everything else comes along.
  deps: { neverBundle: ['@deepseek-ai/dsh-session'], alwaysBundle: [/^@deepseek-ai\/(?!dsh-session$)/, 'zod'] },
};

export default (options: Parameters<ReturnType<typeof clientBundle>>[0]) => {
  const [, client] = [clientBundle(import.meta.dirname, ['lib/types/index.js'])(options)].flat();
  return [host, client!];
};
