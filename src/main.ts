import { buildApi } from './api.js';
import { RetellRuntime } from './adapters/retell.js';
import { CodexReasoningProvider } from './codex/provider.js';
import { readConfig } from './config.js';
import { Store } from './store.js';
import { Worker } from './worker.js';

async function main() {
  const mode = process.argv[2];
  if (mode !== 'worker' && mode !== 'api') throw new Error('Specify api or worker');
  const config = readConfig();
  if (mode === 'worker' && config.ENABLE_OUTBOUND && process.getuid?.() === 0 && !config.CODEX_UID) {
    throw new Error('A worker running as root requires an unprivileged CODEX_UID and CODEX_GID');
  }
  const shutdown = new AbortController();
  const abort = () => shutdown.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  const store = new Store(config.DATABASE_URL);
  try {
    await store.migrate();
    if (mode === 'worker') {
      const voice = config.RETELL_API_KEY ? new RetellRuntime(config.RETELL_API_KEY) : undefined;
      const reasoning = config.CODEX_HOME ? new CodexReasoningProvider(config) : undefined;
      try { await new Worker(store, voice, reasoning, config).run(shutdown.signal); }
      finally { await reasoning?.close(); }
    } else {
      const app = buildApi(store, config);
      try {
        await app.listen({ port: config.HTTP_PORT, host: '0.0.0.0' });
        process.stdout.write(`HTTP listening on port ${config.HTTP_PORT}\n`);
        if (!shutdown.signal.aborted) await new Promise<void>(done => shutdown.signal.addEventListener('abort', () => done(), { once: true }));
      } finally { await app.close(); }
    }
  } finally { await store.pool.end(); }
}

main().catch(error => {
  const safe = error instanceof Error && /^(Invalid configuration|Incomplete MCP OAuth|Outbound requires|A worker running|Configure both)/.test(error.message);
  process.stderr.write(`${safe ? error.message : 'Service startup or worker execution failed'}\n`);
  process.exitCode = 1;
});
