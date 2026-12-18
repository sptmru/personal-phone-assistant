import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import { registerMcp } from './adapters/mcp.js';
import { readEvent, readInvocation, verifyRetell } from './adapters/retell.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { awaitBlocking, Tasks } from './tasks.js';

function decodeProviderBody(body: string) {
  try { return JSON.parse(body) as unknown; } catch { return undefined; }
}

export function buildApi(store: Store, config: Config) {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    const code = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    const status = typeof code === 'number' && code >= 400 && code < 500 ? code : 500;
    if (status === 500) process.stderr.write('HTTP handler failed\n');
    return reply.code(status).send({ error: status === 500 ? 'Service unavailable' : 'Invalid request' });
  });
  app.get('/healthz', async (_request, reply) => {
    try { await store.pool.query('SELECT 1'); return { status: 'ok' }; }
    catch { return reply.code(503).send({ status: 'unavailable' }); }
  });
  registerMcp(app, new Tasks(store, config), config);
  void app.register(async provider => {
    provider.removeContentTypeParser('application/json');
    provider.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 2_000_000 }, (_req, body, done) => done(null, body));
    function verified(request: FastifyRequest<{ Body: string }>) {
      return typeof request.body === 'string' && verifyRetell(request.body, request.headers['x-retell-signature'], config.RETELL_API_KEY);
    }
    provider.post<{ Body: string }>('/webhooks/retell', { bodyLimit: 2_000_000 }, async (request, reply) => {
      if (!await verified(request)) return reply.code(401).send();
      const raw = decodeProviderBody(request.body);
      if (raw === undefined) return reply.code(400).send();
      const event = readEvent(raw);
      if (event) await store.recordVoice(event.facts, event.key);
      return reply.code(204).send();
    });
    provider.post<{ Body: string }>('/webhooks/retell/consult', { bodyLimit: 2_000_000 }, async (request, reply) => {
      if (!await verified(request)) return reply.code(401).send();
      const invocation = readInvocation(decodeProviderBody(request.body));
      if (!invocation) return reply.code(400).send({ status: 'invalid' });
      const { facts, mode, question, excerpt, requestKey } = invocation;
      // A valid in-call invocation can establish correlation ahead of the start webhook.
      if (!await store.recordVoice(facts)) return reply.code(200).send({ status: 'unavailable' });
      const budget = mode === 'blocking' ? config.CONSULT_BLOCKING_MS : config.CONSULT_BACKGROUND_MS;
      const item = await store.createConsultation(facts, mode, question, excerpt, budget, requestKey);
      if (!item) return { status: 'unavailable' };
      if (mode === 'background') return { status: 'queued' };
      const disconnected = new AbortController();
      const onClose = () => disconnected.abort();
      reply.raw.once('close', onClose);
      try { return await awaitBlocking(store, item, disconnected.signal); }
      finally { reply.raw.off('close', onClose); }
    });
  });
  return app;
}
