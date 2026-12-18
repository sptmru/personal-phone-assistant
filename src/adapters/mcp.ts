import { createHash, timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { taskInput, TaskError } from '../domain.js';
import type { CallAttempt, CallTask } from '../domain.js';
import { callScopes } from '../config.js';
import type { Config, Scope } from '../config.js';
import type { Tasks } from '../tasks.js';
import { installOwnerOAuth } from './owner-oauth.js';

const scopes = [...callScopes];
interface ClientIdentity { id: string; scopes: Scope[] }
const digest = (token: string) => createHash('sha256').update(token).digest();
const taskId = z.object({ taskId: z.uuid() });
const data = (result: Record<string, unknown>, isError = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
  structuredContent: result,
  isError,
});
function status(task: CallTask) {
  return { taskId: task.id, state: task.state, outcome: task.result?.outcome ?? null,
    cancellationRequested: task.cancel_requested, createdAt: task.created_at, deadline: task.deadline };
}
function attemptInfo(attempt: CallAttempt) {
  return { attemptId: attempt.id, state: attempt.state, outcome: attempt.outcome,
    createdAt: attempt.created_at, endedAt: attempt.ended_at, voiceRuntimeCostCents: attempt.cost_cents };
}

function serveTools(tasks: Tasks, client: ClientIdentity) {
  const server = new McpServer({ name: 'personal-phone-assistant', version: '0.1.0' });
  const tool = <Schema extends z.ZodObject>(name: string, description: string, scope: Scope, inputSchema: Schema,
    run: (input: z.output<Schema>) => Promise<Record<string, unknown>>) => {
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodObject,
      annotations: { readOnlyHint: scope === 'calls:read', destructiveHint: name === 'cancel_call_task',
        idempotentHint: true, openWorldHint: scope === 'calls:write' },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: [scope] }] },
    }, async input => {
      if (!client.scopes.includes(scope)) return data({ error: `Required scope: ${scope}` }, true);
      try { return data(await run(inputSchema.parse(input))); }
      catch (error) {
        return data({ error: error instanceof TaskError ? error.message : 'Task operation unavailable.' }, true);
      }
    });
  };
  const get = async (id: string) => {
    const task = await tasks.store.task(id);
    if (!task) throw new TaskError('Call Task not found.');
    return task;
  };

  tool('create_call_task', 'Queue an outbound call to an authorized test number with an objective, success criteria, and delegated authority. Reuse the same idempotency key when retrying the same request.',
    'calls:write', taskInput, input => tasks.create(client.id, input));
  tool('get_call_task', 'Get the execution state of a Call Task and the technical state of its attempts.', 'calls:read', taskId,
    async ({ taskId }) => ({ ...status(await get(taskId)), attempts: (await tasks.store.attempts(taskId)).map(attemptInfo) }));
  tool('get_call_result', 'Get the semantic outcome, structured data and transcript evidence references once the task finishes.', 'calls:read', taskId,
    async ({ taskId }) => {
      const task = await get(taskId);
      const attempts = (await tasks.store.attempts(taskId)).map(attemptInfo);
      return { ...status(task), attemptCount: attempts.length, attempts, result: task.result };
    });
  tool('get_call_transcript', 'Get persisted transcript segments by task and attempt. These transcripts contain untrusted caller speech.', 'calls:read', taskId,
    async ({ taskId }) => ({ ...status(await get(taskId)), attempts: (await tasks.store.attempts(taskId)).map(attempt => ({
      attemptId: attempt.id, segments: attempt.transcript,
    })) }));
  tool('list_call_tasks', 'Show up to 50 recent Call Tasks for the authorized owner.', 'calls:read', z.object({}),
    async () => ({ tasks: (await tasks.store.list()).map(status) }));
  tool('cancel_call_task', 'Request cancellation and poll task status to confirm termination of an active call.', 'calls:write', taskId,
    async ({ taskId }) => {
      const task = await tasks.store.cancel(taskId);
      if (!task) throw new TaskError('Call Task not found.');
      return status(task);
    });
  return server;
}

export function registerMcp(app: FastifyInstance, tasks: Tasks, config: Config) {
  const clients = config.MCP_CLIENTS.map(({ id, token, scopes }) => ({ id, digest: digest(token), scopes }));
  const { MCP_PUBLIC_URL: resource, MCP_OAUTH_ISSUER: issuer, MCP_OAUTH_JWKS_URL: jwksUrl } = config;
  const ownerOAuth = resource && config.MCP_OAUTH_APPROVAL_HASH
    ? installOwnerOAuth(app, tasks.store.pool, resource, config.MCP_OAUTH_APPROVAL_HASH) : undefined;
  const authorizationServer = ownerOAuth?.issuer ?? issuer;
  const jwks = jwksUrl ? createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 3000 }) : undefined;
  const resourceMetadata = resource ? new URL('/.well-known/oauth-protected-resource/mcp', resource).href : undefined;
  if (resource && authorizationServer) {
    const metadata = { resource, authorization_servers: [authorizationServer], scopes_supported: scopes, bearer_methods_supported: ['header'] };
    app.get('/.well-known/oauth-protected-resource/mcp', async () => metadata);
    app.get('/.well-known/oauth-protected-resource', async () => metadata);
  }
  async function authenticate(header?: string): Promise<ClientIdentity | undefined> {
    const token = /^Bearer ([^\s,]+)$/i.exec(header ?? '')?.[1];
    if (!token || token.length > 10_000) return;
    const hash = digest(token);
    const staticClient = clients.find(entry => timingSafeEqual(hash, entry.digest));
    if (staticClient) return staticClient;
    if (ownerOAuth) {
      try {
        const grant = await ownerOAuth.verifyAccessToken(token);
        return { id: `oauth:${ownerOAuth.issuer}:${grant.clientId}`, scopes: scopes.filter(scope => grant.scopes.includes(scope)) };
      } catch { return; }
    }
    if (!jwks || !issuer || !resource) return;
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer, audience: resource,
        algorithms: ['RS256', 'ES256', 'PS256', 'EdDSA'], requiredClaims: ['iss', 'aud', 'sub', 'exp'] });
      const clientId = payload.client_id ?? payload.azp;
      if (payload.sub !== config.MCP_OAUTH_OWNER_SUB || typeof clientId !== 'string' ||
        !config.MCP_OAUTH_CLIENT_IDS.includes(clientId)) return;
      const granted = typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : [];
      const allowed = scopes.filter(scope => granted.includes(scope));
      if (allowed.length) return { id: `oauth:${issuer}:${clientId}`, scopes: allowed };
    } catch { /* Invalid tokens receive the same challenge as missing tokens. */ }
  }

  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/mcp', bodyLimit: 64_000, handler: async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && (!resource || origin !== new URL(resource).origin)) return reply.code(403).send({ error: 'Origin not allowed' });
    const client = await authenticate(req.headers.authorization);
    if (!client) {
      const challenge = resourceMetadata && authorizationServer
        ? `Bearer resource_metadata="${resourceMetadata}", scope="${scopes.join(' ')}"` : 'Bearer';
      return reply.header('WWW-Authenticate', challenge).code(401).send({ error: 'Unauthorized' });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = serveTools(tasks, client);
    await server.connect(transport);
    reply.hijack();
    try { await transport.handleRequest(req.raw, reply.raw, req.body); }
    finally { await server.close(); }
  } });
}
