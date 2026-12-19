import { z } from "zod";
import { CodexBackend } from "../../../packages/reasoning/src/codex.js";
import { OpenRouterBackend } from "../../../packages/reasoning/src/openrouter.js";
import type { LiveLimits } from "../../../packages/persistence/src/outbound-store.js";
import {
	type Config,
	httpsUrl,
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
});

const liveTestBudget = z.object({
	OUTBOUND_LIVE_BUDGET_CENTS: z.coerce.number().int().min(1).max(500),
	OUTBOUND_LIVE_RESERVATION_CENTS: z.coerce.number().int().min(1).max(500),
});
const money = z.coerce.number().int().positive().max(10_000_000);
const productionBudget = z.object({
	OUTBOUND_DAILY_BUDGET_CENTS: money,
	OUTBOUND_MONTHLY_BUDGET_CENTS: money,
	OUTBOUND_TASK_BUDGET_CENTS: money,
	OUTBOUND_ESTIMATE_CENTS_PER_MINUTE: money,
});

const codexSettings = z.object({
	PPA_CODEX_BIN: z.string().startsWith("/"),
	PPA_CODEX_HOME: z.string().startsWith("/"),
	PPA_CODEX_AUTH: z.enum(["chatgpt", "api"]).default("chatgpt"),
	PPA_CODEX_MODEL: z.string().min(1).optional(),
});

const openRouterSettings = z.object({
	OPENROUTER_API_KEY: z.string().min(1),
	OPENROUTER_BASE_URL: httpsUrl.default("https://openrouter.ai/api/v1"),
	OPENROUTER_MODEL: z
		.string()
		.regex(/^[\w.-]+\/[\w.-]+(?:[:][\w.-]+)?$/)
		.refine(
			(value) => value !== "openrouter/auto" && value !== "openrouter/free",
		),
	OPENROUTER_MAX_PROMPT_PRICE: z.coerce.number().min(0).max(1000),
	OPENROUTER_MAX_COMPLETION_PRICE: z.coerce.number().min(0).max(1000),
});

export function isolatedCodex(runtime: NodeJS.ProcessEnv = process.env) {
	const isolated = codexSettings.safeParse(
		Object.fromEntries(
			Object.entries(runtime).filter(([, value]) => value !== ""),
		),
	);
	if (!isolated.success)
		throw new Error("Invalid dedicated Codex configuration");
	return new CodexBackend({
		binary: isolated.data.PPA_CODEX_BIN,
		home: isolated.data.PPA_CODEX_HOME,
		auth: isolated.data.PPA_CODEX_AUTH,
		model: isolated.data.PPA_CODEX_MODEL,
	});
}

export function liveConfig(
	config: Config,
	runtime: NodeJS.ProcessEnv = process.env,
) {
	if (
		(config.APP_MODE !== "live-test" && config.APP_MODE !== "production") ||
		!config.ENABLE_OUTBOUND
	)
		return;
	const environment = Object.fromEntries(
		Object.entries(runtime).filter(([, value]) => value !== ""),
	);
	const parsed = settings.safeParse(environment);
	if (!parsed.success)
		throw new Error(
			`Missing or invalid live worker configuration keys: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
		);
	const env = parsed.data;
	let limits: LiveLimits;
	if (config.APP_MODE === "production") {
		const budget = productionBudget.safeParse(environment);
		if (!budget.success)
			throw new Error(
				`Missing or invalid production budget keys: ${budget.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
			);
		const {
			OUTBOUND_DAILY_BUDGET_CENTS: dailyCents,
			OUTBOUND_MONTHLY_BUDGET_CENTS: monthlyCents,
			OUTBOUND_TASK_BUDGET_CENTS: taskCents,
			OUTBOUND_ESTIMATE_CENTS_PER_MINUTE: centsPerMinute,
		} = budget.data;
		if (
			monthlyCents < dailyCents ||
			dailyCents < taskCents ||
			centsPerMinute > taskCents ||
			config.OUTBOUND_MAX_DURATION_SECONDS > 900
		) {
			throw new Error(
				"Production outbound budget or duration limits are inconsistent",
			);
		}
		limits = {
			mode: "production",
			maxCalls: config.OUTBOUND_PRODUCTION_MAX_CALLS_PER_TASK,
			durationSeconds: config.OUTBOUND_MAX_DURATION_SECONDS,
			productionBudget: {
				dailyCents,
				monthlyCents,
				taskCents,
				centsPerMinute,
				timeZone: config.TELEPHONY_BUDGET_TIMEZONE,
			},
		};
	} else {
		const budget = liveTestBudget.safeParse(environment);
		if (
			!budget.success ||
			budget.data.OUTBOUND_LIVE_RESERVATION_CENTS >
				budget.data.OUTBOUND_LIVE_BUDGET_CENTS ||
			config.OUTBOUND_MAX_DURATION_SECONDS > 90
		) {
			throw new Error(
				"Live test requires a sufficient budget and a duration of at most 90 seconds",
			);
		}
		limits = {
			numbers: config.OUTBOUND_ALLOWED_NUMBERS,
			maxCalls: config.OUTBOUND_LIVE_MAX_CALLS_PER_TASK,
			durationSeconds: config.OUTBOUND_MAX_DURATION_SECONDS,
			budgetCents: budget.data.OUTBOUND_LIVE_BUDGET_CENTS,
			reservationCents: budget.data.OUTBOUND_LIVE_RESERVATION_CENTS,
		};
	}
	const provider = new OpenAiLive({
		apiKey: env.OPENAI_API_KEY,
		projectId: env.OPENAI_PROJECT_ID,
		providerUrl: env.SIP_PROVIDER_URL,
		callerNumber: env.SIP_CALLER_NUMBER,
		username: env.SIP_USERNAME,
		password: env.SIP_PASSWORD,
	});
	const backends: { codex?: CodexBackend; openrouter?: OpenRouterBackend } = {};
	if (config.ENABLE_CODEX_REASONING) backends.codex = isolatedCodex(runtime);
	if (config.ENABLE_OPENROUTER_REASONING) {
		const router = openRouterSettings.safeParse(
			Object.fromEntries(
				Object.entries(runtime).filter(([, value]) => value !== ""),
			),
		);
		if (!router.success)
			throw new Error("Invalid dedicated OpenRouter configuration");
		backends.openrouter = new OpenRouterBackend({
			apiKey: router.data.OPENROUTER_API_KEY,
			baseUrl: router.data.OPENROUTER_BASE_URL,
			model: router.data.OPENROUTER_MODEL,
			maxPromptPrice: router.data.OPENROUTER_MAX_PROMPT_PRICE,
			maxCompletionPrice: router.data.OPENROUTER_MAX_COMPLETION_PRICE,
		});
	}
	return { provider, limits, backends };
}
