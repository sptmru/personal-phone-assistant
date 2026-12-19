export class AppError extends Error {
	constructor(
		readonly code: string,
		readonly statusCode: number,
		message: string,
	) {
		super(message);
	}
}

export const scopes = ["calls:read", "calls:write"] as const;
export type Scope = (typeof scopes)[number];
export type Actor = { id: string; scopes: readonly Scope[] };

export function requireScope(actor: Actor, scope: Scope) {
	if (!actor.scopes.includes(scope)) {
		throw new AppError("FORBIDDEN", 403, `Required scope: ${scope}`);
	}
}
