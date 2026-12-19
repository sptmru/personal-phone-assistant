import { z } from "zod";
import { scopes } from "./errors.js";

const yes = z
	.enum(["true", "false"])
	.default("false")
	.transform((value) => value === "true");
const optional = z.string().min(1).optional();
export const httpsUrl = z.url().refine((value) => {
	const url = new URL(value);
	return (
		url.protocol === "https:" &&
		!url.username &&
		!url.password &&
		!url.hash &&
		!url.search
	);
});
const client = z.strictObject({
	id: z.string().min(1).max(128),
	token: z.string().min(32).max(2048),
	scopes: z.array(z.enum(scopes)).min(1),
});
function json<T extends z.ZodType>(schema: T, empty: string) {
	return z
		.string()
		.default(empty)
		.transform((value, ctx) => {
			try {
				return JSON.parse(value) as unknown;
			} catch {
				ctx.addIssue({ code: "custom", message: "Invalid JSON" });
				return z.NEVER;
			}
		})
		.pipe(schema);
}
export const phone = z.string().regex(/^\+[1-9]\d{6,14}$/);
const inboundRoute = z.strictObject({
	did: phone,
	trunk: z.string().regex(/^[\w-]{1,64}$/),
	mode: z.enum(["assistant", "task", "owner", "reject"]),
});
const configSchema = z.object({
	DATABASE_URL: z
		.url()
		.refine(
			(value) => /^[a-z]+:/i.test(value) && /^postgres(?:ql)?:/i.test(value),
		),
	APP_MODE: z
		.enum(["disabled", "local-test", "live-test", "production"])
		.default("disabled"),
	HTTP_HOST: z.string().min(1).default("127.0.0.1"),
	HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
	LOG_LEVEL: z
		.enum(["fatal", "error", "warn", "info", "debug", "silent"])
		.default("info"),
	ENABLE_OUTBOUND: yes,
	ENABLE_INBOUND: yes,
	INBOUND_ROUTES: json(z.array(inboundRoute).max(32), "[]"),
	INBOUND_ALLOWED_CALLERS: json(z.array(phone).max(10), "[]"),
	INBOUND_OWNER_CALLERS: json(z.array(phone).max(3), "[]"),
	ENABLE_OWNER_REASONING: yes,
	INBOUND_OWNER_PIN_FILE: z.string().startsWith("/").optional(),
	INBOUND_OWNER_PROMPT_FILE: z.string().startsWith("/").optional(),
	INBOUND_TEST_WINDOW: z
		.string()
		.regex(/^[\w-]{1,64}$/)
		.optional(),
	INBOUND_MAX_CALLS: z.coerce.number().int().min(1).max(5).default(1),
	INBOUND_MAX_DURATION_SECONDS: z.coerce
		.number()
		.int()
		.min(15)
		.max(900)
		.default(60),
	INBOUND_DAILY_MAX_CALLS: z.coerce
		.number()
		.int()
		.positive()
		.max(1000)
		.default(50),
	TELEPHONY_BUDGET_TIMEZONE: z
		.string()
		.refine((value) => {
			try {
				new Intl.DateTimeFormat("en", { timeZone: value });
				return true;
			} catch {
				return false;
			}
		})
		.default("Asia/Yerevan"),
	OUTBOUND_PRODUCTION_MAX_CALLS_PER_TASK: z.coerce
		.number()
		.int()
		.min(1)
		.max(5)
		.default(5),
	OPENAI_WEBHOOK_SECRET: z
		.string()
		.regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
		.optional(),
	OPENAI_INBOUND_API_KEY: optional,
	OPENAI_PROJECT_ID: optional,
	ENABLE_CODEX_REASONING: yes,
	ENABLE_OPENROUTER_REASONING: yes,
	OUTBOUND_LIVE_MAX_CALLS_PER_TASK: z.coerce
		.number()
		.int()
		.min(1)
		.max(3)
		.default(1),
	OUTBOUND_ALLOWED_NUMBERS: json(z.array(phone), "[]"),
	OUTBOUND_MAX_DURATION_SECONDS: z.coerce
		.number()
		.int()
		.min(60)
		.max(1200)
		.default(120),
	PROVIDER_EVENT_RETENTION_DAYS: z.coerce
		.number()
		.int()
		.min(7)
		.max(365)
		.default(30),
	NOTIFICATION_URL: httpsUrl.optional(),
	NOTIFICATION_SECRET: z
		.string()
		.regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
		.optional(),
	NOTIFICATION_NOT_BEFORE: z.iso.datetime({ offset: true }).optional(),
	MCP_CLIENTS: json(z.array(client), "[]"),
	MCP_PUBLIC_URL: httpsUrl
		.refine((value) => new URL(value).pathname === "/mcp")
		.optional(),
	MCP_OAUTH_APPROVAL_HASH: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	MCP_OAUTH_ISSUER: httpsUrl.optional(),
	MCP_OAUTH_JWKS_URL: httpsUrl.optional(),
	MCP_OAUTH_OWNER_SUB: optional,
	MCP_OAUTH_CLIENT_IDS: json(z.array(z.string().min(1)), "[]"),
});
export type Config = z.infer<typeof configSchema>;

export function readConfig(
	environment: NodeJS.ProcessEnv = process.env,
): Config {
	const parsed = configSchema.safeParse(
		Object.fromEntries(Object.entries(environment).filter(([, v]) => v !== "")),
	);
	if (!parsed.success)
		throw new Error(
			`Invalid configuration keys: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
		);
	const config = parsed.data;
	if (
		config.APP_MODE === "live-test" &&
		config.ENABLE_OUTBOUND &&
		(config.OUTBOUND_ALLOWED_NUMBERS.length < 1 ||
			config.OUTBOUND_ALLOWED_NUMBERS.length >
				config.OUTBOUND_LIVE_MAX_CALLS_PER_TASK ||
			new Set(config.OUTBOUND_ALLOWED_NUMBERS).size !==
				config.OUTBOUND_ALLOWED_NUMBERS.length)
	) {
		throw new Error(
			"Live test requires a distinct allowlist within the approved maximum calls per task",
		);
	}
	for (const key of ["id", "token"] as const) {
		if (
			new Set(config.MCP_CLIENTS.map((entry) => entry[key])).size !==
			config.MCP_CLIENTS.length
		) {
			throw new Error("Duplicate MCP client ID or credential");
		}
	}
	if (
		new Set(config.INBOUND_ROUTES.map(({ did }) => did)).size !==
		config.INBOUND_ROUTES.length
	) {
		throw new Error("Duplicate inbound DID");
	}
	if (config.OPENAI_WEBHOOK_SECRET && !config.OPENAI_INBOUND_API_KEY) {
		throw new Error(
			"The OpenAI webhook requires Live call control credentials",
		);
	}
	if (config.ENABLE_INBOUND) {
		if (!config.OPENAI_INBOUND_API_KEY || !config.INBOUND_ROUTES.length) {
			throw new Error(
				"Enabled inbound requires Live credentials and a DID route",
			);
		}
		if (
			config.APP_MODE === "live-test" &&
			(!config.INBOUND_TEST_WINDOW ||
				!config.INBOUND_ALLOWED_CALLERS.length ||
				config.INBOUND_MAX_DURATION_SECONDS > 90)
		) {
			throw new Error(
				"Inbound live test requires approved callers, a test window and a duration of at most 90 seconds",
			);
		}
		if (config.APP_MODE !== "live-test" && config.APP_MODE !== "production")
			throw new Error("Inbound requires a Live runtime");
	}

	if (
		config.ENABLE_OWNER_REASONING &&
		(!config.ENABLE_INBOUND ||
			!config.ENABLE_CODEX_REASONING ||
			!config.INBOUND_OWNER_CALLERS.length ||
			!config.INBOUND_OWNER_PIN_FILE ||
			!config.INBOUND_OWNER_PROMPT_FILE ||
			!config.INBOUND_ROUTES.some(({ mode }) => mode === "owner"))
	) {
		throw new Error(
			"Owner reasoning requires a protected inbound owner route and the isolated Codex backend",
		);
	}
	const notification = [
		config.NOTIFICATION_URL,
		config.NOTIFICATION_SECRET,
		config.NOTIFICATION_NOT_BEFORE,
	];
	if (notification.some(Boolean) && !notification.every(Boolean))
		throw new Error(
			"Notification delivery requires a destination, secret and start timestamp",
		);
	const external = [
		config.MCP_OAUTH_ISSUER,
		config.MCP_OAUTH_JWKS_URL,
		config.MCP_OAUTH_OWNER_SUB,
		config.MCP_OAUTH_CLIENT_IDS.length,
	];
	if (
		external.some(Boolean) &&
		(!config.MCP_PUBLIC_URL ||
			!external.every(Boolean) ||
			config.MCP_OAUTH_APPROVAL_HASH)
	) {
		throw new Error("Incomplete or overlapping MCP OAuth configuration");
	}
	if (config.MCP_OAUTH_APPROVAL_HASH && !config.MCP_PUBLIC_URL)
		throw new Error("Owner OAuth requires MCP_PUBLIC_URL");
	return config;
}
