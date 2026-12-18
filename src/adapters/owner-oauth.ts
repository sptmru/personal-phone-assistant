import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTargetError, InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { callScopes } from '../config.js';

const callback = /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/;
const clientId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const opaqueToken = /^[A-Za-z0-9_-]{43}$/;
const approvePath = '/oauth/approve';
const accessSeconds = 3600;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');

interface Authorization {
  redirect_uri: string;
  state: string | null;
  scopes: string[];
}

class OwnerOAuth implements OAuthServerProvider {
  readonly issuer: string;
  private readonly approvalHash: Buffer;

  constructor(private readonly pool: Pool, private readonly resource: URL, approvalHash: string) {
    this.issuer = new URL(resource.origin).href;
    this.approvalHash = Buffer.from(approvalHash, 'hex');
  }

  // Return the same confidential-client credential to the SDK after an API restart.
  // The registration record stores only public metadata; the key lives in service configuration.
  private clientInfo(metadata: OAuthClientInformationFull) {
    if (metadata.token_endpoint_auth_method === 'none') return metadata;
    const secret = createHmac('sha256', this.approvalHash)
      .update(`mcp-oauth-client:${this.issuer}:${metadata.client_id}`).digest('base64url');
    return { ...metadata, client_secret: secret, client_secret_expires_at: 0 };
  }

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: async id => {
      if (!clientId.test(id)) return;
      const result = await this.pool.query<{ metadata: OAuthClientInformationFull }>(`SELECT metadata FROM mcp_oauth_clients
        WHERE id = $1 AND (approved_at IS NOT NULL OR registered_at > now() - interval '1 day')`, [id]);
      if (result.rows[0]) return this.clientInfo(result.rows[0].metadata);
    },
    registerClient: async metadata => {
      const method = metadata.token_endpoint_auth_method ?? 'client_secret_post';
      if (metadata.redirect_uris.length < 1 || metadata.redirect_uris.length > 4 ||
        metadata.redirect_uris.some(uri => !callback.test(uri)) || !['none', 'client_secret_post'].includes(method) ||
        metadata.grant_types?.some(grant => !['authorization_code', 'refresh_token'].includes(grant)) ||
        metadata.response_types?.some(type => type !== 'code')) {
        throw new InvalidClientMetadataError('Register a ChatGPT redirect URI with the authorization code grant.');
      }
      const stored: OAuthClientInformationFull = {
        client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: 'ChatGPT', redirect_uris: metadata.redirect_uris, token_endpoint_auth_method: method,
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      };
      await this.pool.query(`DELETE FROM mcp_oauth_clients WHERE approved_at IS NULL AND registered_at <= now() - interval '1 day'`);
      await this.pool.query('INSERT INTO mcp_oauth_clients (id, metadata) VALUES ($1,$2)', [stored.client_id, stored]);
      return this.clientInfo(stored);
    },
  };

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, response: Response) {
    this.validateResource(params.resource);
    if (!opaqueToken.test(params.codeChallenge) || (params.state?.length ?? 0) > 1024) {
      throw new InvalidRequestError('An S256 PKCE challenge and bounded state are required.');
    }
    const scopes = this.requestedScopes(params.scopes, [...callScopes]);
    const request = randomToken();
    await this.pool.query('DELETE FROM mcp_oauth_authorizations WHERE expires_at <= now()');
    await this.pool.query('DELETE FROM mcp_oauth_grants WHERE refresh_expires_at <= now()');
    await this.pool.query(`INSERT INTO mcp_oauth_authorizations
      (digest, client_id, resource, scopes, redirect_uri, challenge, state, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '10 minutes')`,
    [digest(request), client.client_id, this.resource.href, scopes, params.redirectUri, params.codeChallenge, params.state ?? null]);
    sendApproval(response, request, scopes);
  }

  readonly approve = async (request: Request, response: Response) => {
    response.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const origin = request.get('origin');
    const id: unknown = request.body?.request;
    const password: unknown = request.body?.password;
    if ((origin && origin !== this.resource.origin) || typeof id !== 'string' || !opaqueToken.test(id) ||
      typeof password !== 'string' || password.length > 256) {
      response.status(400).type('text').send('Invalid authorization request. Start again in ChatGPT.');
      return;
    }
    if (!timingSafeEqual(Buffer.from(digest(password), 'hex'), this.approvalHash)) {
      const failed = await this.pool.query<{ scopes: string[]; failures: number }>(`UPDATE mcp_oauth_authorizations
        SET failures = failures + 1 WHERE digest = $1 AND resource = $2 AND NOT approved AND expires_at > now() AND failures < 5
        RETURNING scopes, failures`, [digest(id), this.resource.href]);
      const current = failed.rows[0];
      if (current && current.failures < 5) {
        sendApproval(response.status(401), id, current.scopes, true);
        return;
      }
      response.status(401).type('text').send('Approval failed. Start the connection again in ChatGPT.');
      return;
    }
    const code = randomToken();
    const approved = await this.pool.query<Authorization>(`WITH approved AS (
        UPDATE mcp_oauth_authorizations SET digest = $3, approved = true, expires_at = now() + interval '2 minutes'
        WHERE digest = $1 AND resource = $2 AND NOT approved AND expires_at > now() AND failures < 5
        RETURNING client_id, redirect_uri, state, scopes
      ) UPDATE mcp_oauth_clients c SET approved_at = now() FROM approved a WHERE c.id = a.client_id
      RETURNING a.redirect_uri, a.state, a.scopes`, [digest(id), this.resource.href, digest(code)]);
    const pending = approved.rows[0];
    if (!pending) {
      response.status(400).type('text').send('Authorization request expired. Start the connection again in ChatGPT.');
      return;
    }
    const redirect = new URL(pending.redirect_uri);
    redirect.searchParams.set('code', code);
    if (pending.state !== null) redirect.searchParams.set('state', pending.state);
    response.redirect(303, redirect.href);
  };

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string) {
    const found = await this.pool.query<{ challenge: string }>(`SELECT challenge FROM mcp_oauth_authorizations
      WHERE digest = $1 AND client_id = $2 AND resource = $3 AND approved AND expires_at > now()`,
    [digest(code), client.client_id, this.resource.href]);
    if (!found.rows[0]) throw new InvalidGrantError('Invalid or expired authorization code.');
    return found.rows[0].challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirect?: string, resource?: URL) {
    this.validateResource(resource);
    const tokens = this.newTokens();
    // The SDK validates PKCE before calling this method. Consuming the code and issuing
    // both tokens in one statement makes concurrent exchanges single-use.
    const issued = await this.pool.query<{ scopes: string[] }>(`WITH consumed AS (
        DELETE FROM mcp_oauth_authorizations WHERE digest = $1 AND client_id = $2 AND resource = $3
          AND redirect_uri = $4 AND approved AND expires_at > now() RETURNING client_id, resource, scopes
      ) INSERT INTO mcp_oauth_grants (refresh_digest, access_digest, client_id, resource, scopes, access_expires_at, refresh_expires_at)
      SELECT $5,$6,client_id,resource,scopes,now() + interval '1 hour',now() + interval '30 days' FROM consumed RETURNING scopes`,
    [digest(code), client.client_id, this.resource.href, redirect ?? client.redirect_uris[0],
      digest(tokens.refresh_token), digest(tokens.access_token)]);
    if (!issued.rows[0]) throw new InvalidGrantError('Invalid, expired or reused authorization code.');
    return { ...tokens, scope: issued.rows[0].scopes.join(' ') };
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refresh: string, requested?: string[], resource?: URL) {
    this.validateResource(resource);
    const key = digest(refresh);
    const current = await this.pool.query<{ scopes: string[] }>(`SELECT scopes FROM mcp_oauth_grants
      WHERE refresh_digest = $1 AND client_id = $2 AND resource = $3 AND refresh_expires_at > now()`, [key, client.client_id, this.resource.href]);
    if (!current.rows[0]) throw new InvalidGrantError('Invalid or expired refresh token.');
    const scopes = this.requestedScopes(requested, current.rows[0].scopes);
    const tokens = this.newTokens();
    const rotated = await this.pool.query(`UPDATE mcp_oauth_grants SET refresh_digest = $4, access_digest = $5,
      scopes = $6, access_expires_at = now() + interval '1 hour', refresh_expires_at = now() + interval '30 days'
      WHERE refresh_digest = $1 AND client_id = $2 AND resource = $3 AND refresh_expires_at > now()`,
    [key, client.client_id, this.resource.href, digest(tokens.refresh_token), digest(tokens.access_token), scopes]);
    if (!rotated.rowCount) throw new InvalidGrantError('Invalid, expired or reused refresh token.');
    return { ...tokens, scope: scopes.join(' ') };
  }

  async verifyAccessToken(token: string) {
    if (!opaqueToken.test(token)) throw new InvalidTokenError('Invalid access token.');
    const found = await this.pool.query<{ client_id: string; scopes: string[]; access_expires_at: Date }>(`SELECT client_id, scopes, access_expires_at
      FROM mcp_oauth_grants WHERE access_digest = $1 AND resource = $2 AND access_expires_at > now()`, [digest(token), this.resource.href]);
    const value = found.rows[0];
    if (!value) throw new InvalidTokenError('Invalid or expired access token.');
    return { clientId: value.client_id, scopes: value.scopes, resource: this.resource,
      expiresAt: Math.floor(value.access_expires_at.getTime() / 1000), token };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    await this.pool.query(`DELETE FROM mcp_oauth_grants WHERE client_id = $1 AND resource = $2
      AND (access_digest = $3 OR refresh_digest = $3)`, [client.client_id, this.resource.href, digest(request.token)]);
  }

  private validateResource(resource?: URL) {
    if (resource && resource.href !== this.resource.href) throw new InvalidTargetError('Invalid MCP resource.');
  }

  private requestedScopes(requested: string[] | undefined, allowed: string[]) {
    const scopes = [...new Set(requested?.filter(Boolean) ?? [])];
    if (scopes.some(scope => !allowed.includes(scope))) throw new InvalidScopeError('Scope is not permitted.');
    return scopes.length ? scopes : allowed;
  }

  private newTokens(): OAuthTokens & { refresh_token: string } {
    return { access_token: randomToken(), refresh_token: randomToken(), token_type: 'Bearer', expires_in: accessSeconds };
  }
}

function sendApproval(response: Response, request: string, scopes: string[], failed = false) {
  response.set({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; form-action 'self' https://chatgpt.com; base-uri 'none'; frame-ancestors 'none'",
    // Keep Origin on the browser's form POST without sending the authorization URL as a referrer.
    'Referrer-Policy': 'strict-origin',
    'X-Content-Type-Options': 'nosniff',
  }).type('html').send(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize Personal Phone Assistant</title>
<h1>Authorize Personal Phone Assistant</h1>
<p>Approve this connection if you started it in ChatGPT.</p>
<p>${scopes.includes('calls:read') ? 'ChatGPT can read call tasks, results and transcripts.' : ''}
${scopes.includes('calls:write') ? 'ChatGPT can create and cancel call tasks within the configured outbound policy.' : ''}</p>
${failed ? '<p>Incorrect owner approval password. Try again.</p>' : ''}
<form action="${approvePath}" method="post">
<input type="hidden" name="request" value="${request}">
<label>Owner approval password <input type="password" name="password" autocomplete="current-password" required></label>
<button type="submit">Authorize ChatGPT</button>
</form></html>`);
}

export function installOwnerOAuth(app: FastifyInstance, pool: Pool, resource: string, approvalHash: string) {
  const resourceUrl = new URL(resource);
  const provider = new OwnerOAuth(pool, resourceUrl, approvalHash);
  const routes = express();
  routes.disable('x-powered-by');
  routes.post(approvePath, express.urlencoded({ extended: false, limit: '4kb', inflate: false }), provider.approve);
  // The tunnel shares a socket peer address. Apply SDK rate limits to that peer
  // without trusting forwarded IP addresses supplied by HTTP clients.
  const rateLimit = { validate: { xForwardedForHeader: false, forwardedHeader: false } };
  routes.use(mcpAuthRouter({
    provider, issuerUrl: new URL(provider.issuer), resourceServerUrl: resourceUrl,
    resourceName: 'Personal Phone Assistant', scopesSupported: [...callScopes],
    authorizationOptions: { rateLimit }, clientRegistrationOptions: { rateLimit, clientIdGeneration: false, clientSecretExpirySeconds: 0 },
    tokenOptions: { rateLimit }, revocationOptions: { rateLimit },
  }));
  // Delegate only the OAuth authorization-server paths, before Fastify reads their bodies.
  for (const url of ['/.well-known/oauth-authorization-server', '/register', '/authorize', approvePath, '/token', '/revoke']) {
    app.route({ method: ['GET', 'POST'], url,
      onRequest: async (request, reply) => {
        reply.hijack();
        routes(request.raw, reply.raw);
      }, handler: async (_request, reply) => reply.code(404).send(),
    });
  }
  return provider;
}
