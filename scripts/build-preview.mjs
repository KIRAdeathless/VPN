import { spawnSync } from 'node:child_process';
const result = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', 'out'], {
  stdio: 'inherit', env: { ...process.env, VITE_PREVIEW_MODE: 'true' },
});
process.exitCode = result.status ?? 1;
