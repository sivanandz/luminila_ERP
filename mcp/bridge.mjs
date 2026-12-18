#!/usr/bin/env node
// ESM spawn shim for the Luminila MCP CLI bridge. Node builtins only.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const child = spawn(process.execPath, ['--import', 'tsx', 'mcp/bridge.ts', ...process.argv.slice(2)], {
  cwd: repoRoot,
  stdio: 'inherit',
  shell: false,
  windowsHide: true,
});

child.on('error', (error) => {
  const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN';
  process.stderr.write(`BRIDGE_SPAWN_ERROR: ${code}\n`);
  process.exit(2);
});

child.on('exit', (code) => {
  if (typeof code === 'number') {
    process.exit(code);
  }
  process.exit(1);
});
