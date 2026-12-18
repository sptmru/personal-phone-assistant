import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const codex = process.env.CODEX_BIN || 'codex';
const version = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim();
if (version !== 'codex-cli 0.179.0') throw new Error('Use codex-cli 0.179.0 to regenerate the App Server contract.');
const directory = mkdtempSync(join(tmpdir(), 'ppa-protocol-'));
try {
  execFileSync(codex, ['app-server', 'generate-ts', '--out', directory]);
  const roots = [
    'InitializeParams', 'v2/GetAccountParams', 'v2/ThreadStartParams', 'v2/ThreadResumeParams',
    'v2/TurnStartParams', 'v2/TurnInterruptParams', 'v2/ListMcpServerStatusParams', 'v2/McpServerToolCallParams',
  ];
  const declarations = new Map();
  function collect(name) {
    if (declarations.has(name)) return;
    const source = readFileSync(join(directory, `${name}.ts`), 'utf8');
    const definition = source.replace(/^\/\/.*\n/gm, '').replace(/^import .*\n/gm, '').trim();
    declarations.set(name, definition);
    for (const match of source.matchAll(/^import type .* from "(.*)";/gm)) {
      collect(relative(directory, resolve(directory, dirname(name), match[1])));
    }
  }
  roots.forEach(collect);
  writeFileSync(new URL('../src/codex/protocol.ts', import.meta.url),
    `// Generated from ${version} by scripts/generate-codex-protocol.mjs.\n\n${[...declarations.values()].join('\n\n')}\n`);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
