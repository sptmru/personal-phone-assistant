import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Config } from "../../shared-kernel/src/config.js";
import { type Actor, scopes } from "../../shared-kernel/src/errors.js";
import { digest, type OwnerOAuth } from "./owner-oauth.js";

export function authenticator(config: Config, owner?: OwnerOAuth) {
	const staticClients = config.MCP_CLIENTS.map(({ token, ...client }) => ({
		...client,
		digest: Buffer.from(digest(token), "hex"),
	}));
	const issuer = config.MCP_OAUTH_ISSUER;
	const audience = config.MCP_PUBLIC_URL;
	const jwks = config.MCP_OAUTH_JWKS_URL
		? createRemoteJWKSet(new URL(config.MCP_OAUTH_JWKS_URL), {
				timeoutDuration: 3000,
			})
		: undefined;
	return async (header?: string): Promise<Actor | undefined> => {
		const token = /^Bearer ([^\s,]+)$/i.exec(header ?? "")?.[1];
		if (!token || token.length > 10_000) return;
		const hash = Buffer.from(digest(token), "hex");
		const fixed = staticClients.find((client) =>
			timingSafeEqual(hash, client.digest),
		);
		if (fixed) return { id: fixed.id, scopes: fixed.scopes };
		try {
			if (owner) {
				const grant = await owner.verifyAccessToken(token);
				return {
					id: `oauth:${owner.issuer.href}:${grant.clientId}`,
					scopes: scopes.filter((scope) => grant.scopes.includes(scope)),
				};
			}
			if (!issuer || !audience || !jwks) return;
			const { payload } = await jwtVerify(token, jwks, {
				issuer,
				audience,
				requiredClaims: ["iss", "aud", "sub", "exp"],
				algorithms: ["RS256", "ES256", "PS256", "EdDSA"],
			});
			const id = payload.client_id ?? payload.azp;
			if (
				payload.sub !== config.MCP_OAUTH_OWNER_SUB ||
				typeof id !== "string" ||
				!config.MCP_OAUTH_CLIENT_IDS.includes(id)
			)
				return;
			const granted =
				typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
			const rights = scopes.filter((scope) => granted.includes(scope));
			if (rights.length) return { id: `oauth:${issuer}:${id}`, scopes: rights };
		} catch {
			/* Invalid and expired tokens share the unauthenticated response. */
		}
	};
}
