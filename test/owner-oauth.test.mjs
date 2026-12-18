import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApi } from '../dist/api.js';
import { readConfig } from '../dist/config.js';
import { Store } from '../dist/store.js';

const liveUrl = process.env.TEST_OAUTH_URL;
const database = process.env.TEST_DATABASE_URL;
const redirect = 'https://chatgpt.com/connector/oauth/ppa-smoke-test';
const publicResource = 'https://ppa.example.test/mcp';
const clientConfig = JSON.parse(process.env.MCP_CLIENTS ?? '[]');

async function call(base, token, name, args) {
  const client = new Client({ name: 'owner-oauth-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return await client.callTool({ name, arguments: args });
  } finally { await client.close(); }
}

test('Owner OAuth discovery, ChatGPT registration, approval, S256, scoping, persistence, refresh and revocation',
  { skip: !database && !liveUrl }, async t => {
    const password = liveUrl ? (await readFile(process.env.TEST_OAUTH_PASSWORD_FILE, 'utf8')).trim() : randomBytes(32).toString('hex');
    const legacy = liveUrl ? clientConfig.find(client => client.scopes.includes('calls:read'))?.token : randomBytes(32).toString('hex');
    assert.ok(legacy, 'Read-capable static Codex client is available for compatibility check');
    const resource = liveUrl ?? publicResource;
    const issuer = new URL('/', resource).href;
    const store = liveUrl ? undefined : new Store(database);
    const config = readConfig({ DATABASE_URL: database ?? 'unused', MCP_PUBLIC_URL: resource,
      MCP_OAUTH_APPROVAL_HASH: createHash('sha256').update(password).digest('hex'),
      MCP_CLIENTS: JSON.stringify([{ id: 'legacy-test', token: legacy, scopes: ['calls:read'] }]) });
    let app;
    const start = async () => {
      app = buildApi(store, config);
      return app.listen({ port: 0, host: '127.0.0.1' });
    };
    if (store) await store.migrate();
    let base = liveUrl ? new URL(liveUrl).origin : await start();
    t.after(async () => { await app?.close(); await store?.pool.end(); });
    const send = (path, body, extra) => fetch(new URL(path, base), { method: 'POST', redirect: 'manual', body, ...extra });
    const form = (path, body, headers) => send(path, new URLSearchParams(body), { headers });
    const register = (callback = redirect) => send('/register', JSON.stringify({ client_name: 'Synthetic ChatGPT',
      redirect_uris: [callback], token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'] }), { headers: { 'content-type': 'application/json' } });
    const bearerStatus = token => fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } }).then(x => x.status);
    const canList = async token => {
      const answer = await call(base, token, 'list_call_tasks', {});
      assert.equal(answer.isError, false);
      assert.ok(Array.isArray(answer.structuredContent.tasks));
    };

    const missing = await fetch(`${base}/mcp`);
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
    const discovery = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`).then(x => x.json());
    assert.equal(discovery.resource, resource);
    assert.deepEqual(discovery.authorization_servers, [issuer]);
    const metadata = await fetch(`${base}/.well-known/oauth-authorization-server`).then(x => x.json());
    assert.equal(metadata.issuer, issuer);
    assert.equal(metadata.registration_endpoint, new URL('/register', resource).href);
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
    assert.equal((await register('https://chatgpt.com.attacker.invalid/connector/oauth/test')).status, 400);
    const registered = await register();
    assert.equal(registered.status, 201);
    const { client_id, client_secret } = await registered.json();
    assert.ok(client_id && client_secret);
    const credentials = { client_id, client_secret };
    const code_verifier = randomBytes(32).toString('base64url');
    const state = randomUUID();
    const parameters = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: 'code',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
      resource, scope: 'calls:read', state });
    const authorize = (override = {}) => fetch(`${base}/authorize?${new URLSearchParams({ ...Object.fromEntries(parameters), ...override })}`, { redirect: 'manual' });
    assert.equal((await authorize({ redirect_uri: `${redirect}-other` })).status, 400);
    const invalidTarget = await authorize({ resource: 'https://wrong.test/mcp' });
    assert.equal(new URL(invalidTarget.headers.get('location')).searchParams.get('error'), 'invalid_target');
    const plain = await authorize({ code_challenge_method: 'plain' });
    assert.equal(new URL(plain.headers.get('location')).searchParams.get('error'), 'invalid_request');
    const prompt = await authorize();
    assert.equal(prompt.status, 200);
    assert.match(prompt.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(prompt.headers.get('referrer-policy'), 'strict-origin');
    const page = await prompt.text();
    const request = /name="request" value="([A-Za-z0-9_-]+)"/.exec(page)?.[1];
    assert.ok(request);
    assert.match(page, /read call tasks/);
    assert.doesNotMatch(page, /create and cancel call tasks/);
    assert.equal((await form('/oauth/approve', { request, password: 'wrong-password' })).status, 401);
    assert.equal((await form('/oauth/approve', { request, password }, { origin: 'https://wrong.test' })).status, 400);
    assert.equal((await form('/oauth/approve', { request, password }, { origin: 'null' })).status, 400);
    const approved = await form('/oauth/approve', { request, password }, { origin: new URL(resource).origin });
    assert.equal(approved.status, 303);
    assert.equal(approved.headers.get('referrer-policy'), 'no-referrer');
    const location = new URL(approved.headers.get('location'));
    assert.equal(`${location.origin}${location.pathname}`, redirect);
    assert.equal(location.searchParams.get('state'), state);
    const code = location.searchParams.get('code');
    assert.ok(code);
    assert.equal((await form('/oauth/approve', { request, password })).status, 400);

    const exchange = (override = {}) => form('/token', { ...credentials, grant_type: 'authorization_code', code, code_verifier,
      redirect_uri: redirect, resource, ...override });
    assert.equal((await exchange({ code_verifier: randomBytes(32).toString('base64url') })).status, 400);
    assert.equal((await exchange({ redirect_uri: `${redirect}-other` })).status, 400);
    const tokens = await Promise.all([exchange(), exchange()]);
    assert.deepEqual(tokens.map(x => x.status).sort(), [200, 400]);
    const grant = await tokens.find(x => x.ok).json();
    assert.equal(grant.scope, 'calls:read');
    await canList(grant.access_token);
    await canList(legacy);
    const unauthorized = await call(base, grant.access_token, 'cancel_call_task', { taskId: randomUUID() });
    assert.equal(unauthorized.structuredContent.error, 'Required scope: calls:write');

    if (store) {
      const saved = await store.pool.query('SELECT metadata FROM mcp_oauth_clients WHERE id = $1', [client_id]);
      assert.equal(saved.rows[0].metadata.client_secret, undefined);
      await app.close();
      base = await start();
      await canList(grant.access_token);
    }
    const refresh = (override = {}) => form('/token', { ...credentials, grant_type: 'refresh_token',
      refresh_token: grant.refresh_token, resource, ...override });
    assert.equal((await refresh({ scope: 'calls:write' })).status, 400);
    const rotations = await Promise.all([refresh(), refresh()]);
    assert.deepEqual(rotations.map(x => x.status).sort(), [200, 400]);
    const rotated = await rotations.find(x => x.ok).json();
    assert.equal(await bearerStatus(grant.access_token), 401);
    await canList(rotated.access_token);
    assert.equal((await form('/revoke', { ...credentials, token: rotated.refresh_token })).status, 200);
    assert.equal(await bearerStatus(rotated.access_token), 401);
    assert.equal((await refresh({ refresh_token: rotated.refresh_token })).status, 400);
  });
