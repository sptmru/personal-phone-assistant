import { z } from "zod";
import { CodexBackend } from "../../../packages/reasoning/src/codex.js";
import type { LiveLimits } from "../../../packages/persistence/src/outbound-store.js";
import {
	type Config,
	phone,
} from "../../../packages/shared-kernel/src/config.js";
import { OpenAiLive } from "../../../packages/telephony/src/openai-live.js";

const settings = z.object({
	OPENAI_API_KEY: z.string().min(1),
	OPENAI_PROJECT_ID: z.string().min(1).optional(),
	SIP_PROVIDER_URL: z
		.string()
		.regex(
			/^sips:[a-z0-9-]+\.pstn(?:\.[a-z0-9-]+)?\.twilio\.com(?::5061)?(?:;transport=tcp)?$/i,
		),
	SIP_CALLER_NUMBER: phone,
	SIP_USERNAME: z.string().min(1),
	SIP_PASSWORD: z.string().min(1),
	OUTBOUND_LIVE_BUDGET_CENTS: z.coerce.number().int().min(1).max(500),
	OUTBOUND_LIVE_RESERVATION_CENTS: z.coerce.number().int().min(1).max(500),
});

const codexSettings = z.object({
	PPA_CODEX_BIN: z.string().startsWith("/"),
	PPA_CODEX_HOME: z.string().startsWith("/"),
	PPA_CODEX_AUTH: z.enum(["chatgpt", "api"]).default("chatgpt"),
	PPA_CODEX_MODEL: z.string().min(1).optional(),
});

export function liveConfig(
	config: Config,
	runtime: NodeJS.ProcessEnv = process.env,
) {
	if (config.APP_MODE !== "live-test" || !config.ENABLE_OUTBOUND) return;
	const parsed = settings.safeParse(
		Object.fromEntries(
			Object.entries(runtime).filter(([, value]) => value !== ""),
		),
	);
	if (!parsed.success)
		throw new Error(
			`Missing or invalid live worker configuration keys: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
		);
	const env = parsed.data;
	if (
		env.OUTBOUND_LIVE_RESERVATION_CENTS > env.OUTBOUND_LIVE_BUDGET_CENTS ||
		config.OUTBOUND_MAX_DURATION_SECONDS > 90
	) {
		throw new Error(
			"Live test requires a sufficient budget and a duration of at most 90 seconds",
		);
	}
	const limits: LiveLimits = {
		number: config.OUTBOUND_ALLOWED_NUMBERS[0],
		durationSeconds: config.OUTBOUND_MAX_DURATION_SECONDS,
		budgetCents: env.OUTBOUND_LIVE_BUDGET_CENTS,
		reservationCents: env.OUTBOUND_LIVE_RESERVATION_CENTS,
	};
	const provider = new OpenAiLive({
		apiKey: env.OPENAI_API_KEY,
		projectId: env.OPENAI_PROJECT_ID,
		providerUrl: env.SIP_PROVIDER_URL,
		callerNumber: env.SIP_CALLER_NUMBER,
		username: env.SIP_USERNAME,
		password: env.SIP_PASSWORD,
	});
	const backends: { codex?: CodexBackend } = {};
	if (config.ENABLE_CODEX_REASONING) {
		const isolated = codexSettings.safeParse(
			Object.fromEntries(
				Object.entries(runtime).filter(([, value]) => value !== ""),
			),
		);
		if (!isolated.success)
			throw new Error("Invalid dedicated Codex configuration");
		backends.codex = new CodexBackend({
			binary: isolated.data.PPA_CODEX_BIN,
			home: isolated.data.PPA_CODEX_HOME,
			auth: isolated.data.PPA_CODEX_AUTH,
			model: isolated.data.PPA_CODEX_MODEL,
		});
	}
	return { provider, limits, backends };
}
