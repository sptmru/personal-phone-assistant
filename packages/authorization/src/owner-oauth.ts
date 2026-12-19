import {
	createHash,
	createHmac,
	randomBytes,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import express, { type Response } from "express";
import { and, eq, gt, lte, lt, or, sql } from "drizzle-orm";
import {
	InvalidClientMetadataError,
	InvalidGrantError,
	InvalidRequestError,
	InvalidScopeError,
	InvalidTargetError,
	InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
	AuthorizationParams,
	OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type {
	OAuthClientInformationFull,
	OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Database } from "../../persistence/src/db.js";
import {
	oauthClients,
	oauthGrants,
	oauthRequests,
} from "../../persistence/src/schema.js";
import { type Scope, scopes } from "../../shared-kernel/src/errors.js";

export const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const validToken = /^[A-Za-z0-9_-]{43}$/;
const allowedCallback =
	/^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/;
const freshUntil = (seconds: number) => new Date(Date.now() + seconds * 1000);

function selectScopes(
	requested: string[] | undefined,
	maximum: readonly Scope[],
): Scope[] {
	const wanted = requested?.length ? new Set(requested) : new Set(maximum);
	const selected = maximum.filter((scope) => wanted.has(scope));
	if (selected.length !== wanted.size)
		throw new InvalidScopeError("Requested scope is unavailable.");
	return selected;
}

function form(
	response: Response,
	request: string,
	requested: Scope[],
	failed = false,
) {
	response
		.set({
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"Content-Security-Policy":
				"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
		})
		.type("html")
		.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Approve access</title></head>
<body><main><h1>Approve Personal Phone Assistant access</h1><p>Requested scopes: ${requested.join(", ")}</p>
${failed ? "<p>The approval password was incorrect.</p>" : ""}<form action="/oauth/approve" method="post">
<input type="hidden" name="request" value="${request}"><label>Approval password
<input name="password" type="password" autocomplete="current-password" maxlength="256" required></label>
<button type="submit">Approve</button></form></main></body></html>`);
}

export class OwnerOAuth implements OAuthServerProvider {
	readonly resource: URL;
	readonly issuer: URL;
	private readonly approvalDigest: Buffer;

	constructor(
		private readonly db: Database,
		resource: string,
		approvalHash: string,
	) {
		this.resource = new URL(resource);
		this.issuer = new URL("/", this.resource);
		this.approvalDigest = Buffer.from(approvalHash, "hex");
	}

	private clientResult(info: OAuthClientInformationFull) {
		if (info.token_endpoint_auth_method === "none") return info;
		return {
			...info,
			client_secret_expires_at: 0,
			client_secret: createHmac("sha256", this.approvalDigest)
				.update(`ppa-v2:${this.issuer.href}:${info.client_id}`)
				.digest("base64url"),
		};
	}

	readonly clientsStore: OAuthServerProvider["clientsStore"] = {
		getClient: async (id) => {
			const [row] = await this.db
				.select()
				.from(oauthClients)
				.where(
					and(
						eq(oauthClients.id, id),
						or(
							eq(oauthClients.approved, true),
							gt(oauthClients.registeredAt, freshUntil(-86_400)),
						),
					),
				);
			return row && this.clientResult(row.info);
		},
		registerClient: async (registration) => {
			const method =
				registration.token_endpoint_auth_method ?? "client_secret_post";
			if (
				!["none", "client_secret_post"].includes(method) ||
				!registration.redirect_uris.length ||
				registration.redirect_uris.length > 4 ||
				registration.redirect_uris.some((uri) => !allowedCallback.test(uri)) ||
				registration.grant_types?.some(
					(grant) => !["authorization_code", "refresh_token"].includes(grant),
				) ||
				registration.response_types?.some((type) => type !== "code")
			) {
				throw new InvalidClientMetadataError(
					"Register a ChatGPT authorization-code redirect URI.",
				);
			}
			const id = randomUUID();
			const info: OAuthClientInformationFull = {
				client_id: id,
				client_id_issued_at: Math.floor(Date.now() / 1000),
				client_name: "ChatGPT",
				redirect_uris: registration.redirect_uris,
				token_endpoint_auth_method: method,
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
			};
			await this.db.insert(oauthClients).values({ id, info });
			return this.clientResult(info);
		},
	};

	private assertResource(resource?: URL) {
		if (resource && resource.href !== this.resource.href)
			throw new InvalidTargetError("Invalid MCP resource.");
	}

	async authorize(
		client: OAuthClientInformationFull,
		params: AuthorizationParams,
		response: Response,
	) {
		this.assertResource(params.resource);
		if (
			!validToken.test(params.codeChallenge) ||
			(params.state?.length ?? 0) > 1024
		) {
			throw new InvalidRequestError(
				"An S256 PKCE challenge and bounded state are required.",
			);
		}
		const requested = selectScopes(params.scopes, scopes);
		const request = token();
		await this.db.transaction(async (tx) => {
			await tx
				.delete(oauthRequests)
				.where(lte(oauthRequests.expiresAt, new Date()));
			await tx
				.delete(oauthGrants)
				.where(lte(oauthGrants.refreshExpiresAt, new Date()));
			await tx.insert(oauthRequests).values({
				digest: digest(request),
				clientId: client.client_id,
				resource: this.resource.href,
				scopes: requested,
				redirectUri: params.redirectUri,
				challenge: params.codeChallenge,
				state: params.state,
				expiresAt: freshUntil(600),
			});
		});
		form(response, request, requested);
	}

	readonly approval = express
		.Router()
		.post(
			"/oauth/approve",
			express.urlencoded({ extended: false, limit: "4kb", inflate: false }),
			async (request, response) => {
				const origin = request.get("origin");
				const nonce: unknown = request.body?.request;
				const password: unknown = request.body?.password;
				if (
					(origin && origin !== "null" && origin !== this.resource.origin) ||
					typeof nonce !== "string" ||
					!validToken.test(nonce) ||
					typeof password !== "string" ||
					password.length > 256
				) {
					response
						.status(400)
						.type("text")
						.send("Invalid authorization request. Start again in ChatGPT.");
					return;
				}
				const match = and(
					eq(oauthRequests.digest, digest(nonce)),
					eq(oauthRequests.resource, this.resource.href),
					eq(oauthRequests.approved, false),
					gt(oauthRequests.expiresAt, new Date()),
					lt(oauthRequests.failures, 5),
				);
				if (
					!timingSafeEqual(
						Buffer.from(digest(password), "hex"),
						this.approvalDigest,
					)
				) {
					const [failed] = await this.db
						.update(oauthRequests)
						.set({ failures: sql`${oauthRequests.failures} + 1` })
						.where(match)
						.returning();
					if (failed && failed.failures < 5)
						form(response.status(401), nonce, failed.scopes, true);
					else
						response
							.status(401)
							.type("text")
							.send("Approval failed. Start again in ChatGPT.");
					return;
				}
				const code = token();
				const approved = await this.db.transaction(async (tx) => {
					const [row] = await tx
						.update(oauthRequests)
						.set({
							digest: digest(code),
							approved: true,
							expiresAt: freshUntil(120),
						})
						.where(match)
						.returning();
					if (row)
						await tx
							.update(oauthClients)
							.set({ approved: true })
							.where(eq(oauthClients.id, row.clientId));
					return row;
				});
				if (!approved) {
					response
						.status(400)
						.type("text")
						.send("Authorization request expired.");
					return;
				}
				const redirect = new URL(approved.redirectUri);
				redirect.searchParams.set("code", code);
				if (approved.state !== null)
					redirect.searchParams.set("state", approved.state);
				response
					.set({
						"Cache-Control": "no-store",
						"Referrer-Policy": "no-referrer",
					})
					.redirect(303, redirect.href);
			},
		);

	private validCode(clientId: string, code: string) {
		return and(
			eq(oauthRequests.digest, digest(code)),
			eq(oauthRequests.resource, this.resource.href),
			eq(oauthRequests.clientId, clientId),
			eq(oauthRequests.approved, true),
			gt(oauthRequests.expiresAt, new Date()),
		);
	}

	async challengeForAuthorizationCode(
		client: OAuthClientInformationFull,
		code: string,
	) {
		const [row] = await this.db
			.select({ value: oauthRequests.challenge })
			.from(oauthRequests)
			.where(this.validCode(client.client_id, code));
		if (!row)
			throw new InvalidGrantError("Invalid or expired authorization code.");
		return row.value;
	}

	async exchangeAuthorizationCode(
		client: OAuthClientInformationFull,
		code: string,
		_verifier?: string,
		redirect?: string,
		resource?: URL,
	) {
		this.assertResource(resource);
		return this.db.transaction(async (tx) => {
			const [owner] = await tx
				.delete(oauthRequests)
				.where(
					and(
						this.validCode(client.client_id, code),
						eq(oauthRequests.redirectUri, redirect ?? client.redirect_uris[0]),
					),
				)
				.returning();
			if (!owner)
				throw new InvalidGrantError("Invalid or reused authorization code.");
			const pair = this.newGrant(client.client_id, owner.scopes);
			await tx.insert(oauthGrants).values(pair.record);
			return pair.response;
		});
	}

	async exchangeRefreshToken(
		client: OAuthClientInformationFull,
		refresh: string,
		requested?: string[],
		resource?: URL,
	) {
		this.assertResource(resource);
		return this.db.transaction(async (tx) => {
			const [old] = await tx
				.delete(oauthGrants)
				.where(
					and(
						eq(oauthGrants.refreshDigest, digest(refresh)),
						eq(oauthGrants.clientId, client.client_id),
						eq(oauthGrants.resource, this.resource.href),
						gt(oauthGrants.refreshExpiresAt, new Date()),
					),
				)
				.returning();
			if (!old) throw new InvalidGrantError("Invalid or reused refresh token.");
			const pair = this.newGrant(
				client.client_id,
				selectScopes(requested, old.scopes),
			);
			await tx.insert(oauthGrants).values(pair.record);
			return pair.response;
		});
	}

	private newGrant(clientId: string, granted: Scope[]) {
		const access = token();
		const refresh = token();
		return {
			record: {
				accessDigest: digest(access),
				refreshDigest: digest(refresh),
				clientId,
				resource: this.resource.href,
				scopes: granted,
				accessExpiresAt: freshUntil(3600),
				refreshExpiresAt: freshUntil(2_592_000),
			},
			response: {
				access_token: access,
				refresh_token: refresh,
				token_type: "Bearer",
				expires_in: 3600,
				scope: granted.join(" "),
			},
		};
	}

	async verifyAccessToken(access: string) {
		const [grant] = await this.db
			.select()
			.from(oauthGrants)
			.where(
				and(
					eq(oauthGrants.accessDigest, digest(access)),
					eq(oauthGrants.resource, this.resource.href),
					gt(oauthGrants.accessExpiresAt, new Date()),
				),
			);
		if (!grant) throw new InvalidTokenError("Invalid or expired access token.");
		return {
			clientId: grant.clientId,
			scopes: grant.scopes,
			resource: this.resource,
			token: access,
			expiresAt: Math.floor(grant.accessExpiresAt.getTime() / 1000),
		};
	}

	async revokeToken(
		client: OAuthClientInformationFull,
		request: OAuthTokenRevocationRequest,
	) {
		const key = digest(request.token);
		await this.db
			.delete(oauthGrants)
			.where(
				and(
					eq(oauthGrants.resource, this.resource.href),
					eq(oauthGrants.clientId, client.client_id),
					or(
						eq(oauthGrants.accessDigest, key),
						eq(oauthGrants.refreshDigest, key),
					),
				),
			);
	}

	middleware() {
		const endpoints = express.Router();
		endpoints.use(this.approval);
		const standard = mcpAuthRouter({
			provider: this,
			issuerUrl: this.issuer,
			resourceServerUrl: this.resource,
			scopesSupported: [...scopes],
		});
		endpoints.use((request, response, next) => {
			if (request.path.startsWith("/.well-known/oauth-protected-resource")) {
				next();
				return;
			}
			standard(request, response, next);
		});
		return endpoints;
	}
}
