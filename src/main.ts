import { buildApi } from './api.js';
import { buildLiveKitApi } from './adapters/livekit-api.js';
import { LiveKitRuntime } from './adapters/livekit.js';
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
      const livekit = config.LIVEKIT_URL && config.LIVEKIT_API_KEY && config.LIVEKIT_API_SECRET && config.LIVEKIT_AGENT_TOKEN_SECRET
        ? new LiveKitRuntime(store, config) : undefined;
      const retell = config.RETELL_API_KEY ? new RetellRuntime(config.RETELL_API_KEY) : undefined;
      const [voice, alternate] = config.VOICE_RUNTIME === 'livekit' ? [livekit, retell] : [retell, livekit];
      const reasoning = config.CODEX_HOME ? new CodexReasoningProvider(config) : undefined;
      try { await new Worker(store, voice, reasoning, config, alternate).run(shutdown.signal); }
      finally { await reasoning?.close(); }
    } else {
      const app = buildApi(store, config);
      const internal = config.LIVEKIT_API_KEY && config.LIVEKIT_API_SECRET && config.LIVEKIT_AGENT_TOKEN_SECRET
        ? buildLiveKitApi(store, config) : undefined;
      try {
        await internal?.listen({ port: config.VOICE_INTERNAL_PORT, host: '0.0.0.0' });
        await app.listen({ port: config.HTTP_PORT, host: '0.0.0.0' });
        process.stdout.write(`HTTP listening on port ${config.HTTP_PORT}\n`);
        if (!shutdown.signal.aborted) await new Promise<void>(done => shutdown.signal.addEventListener('abort', () => done(), { once: true }));
      } finally { await Promise.all([app.close(), internal?.close()]); }
    }
  } finally { await store.pool.end(); }
}

main().catch(error => {
  const safe = error instanceof Error && /^(Invalid configuration|Incomplete MCP OAuth|Outbound requires|A worker running|Configure both)/.test(error.message);
  process.stderr.write(`${safe ? error.message : 'Service startup or worker execution failed'}\n`);
  process.exitCode = 1;
});
