import { z } from 'zod';
import { phoneNumber } from './domain.js';

export const callScopes = ['calls:read', 'calls:write'] as const;
const scope = z.enum(callScopes);
const json = <T extends z.ZodType>(schema: T) => z.string().transform((value, ctx) => {
  try { return JSON.parse(value) as unknown; }
  catch { ctx.addIssue({ code: 'custom', message: 'Expected JSON' }); return z.NEVER; }
}).pipe(schema);
const clients = z.array(z.strictObject({
  id: z.string().min(1),
  token: z.string().min(32),
  scopes: z.array(scope).min(1),
})).superRefine((entries, ctx) => {
  for (const key of ['id', 'token'] as const) {
    if (new Set(entries.map(entry => entry[key])).size !== entries.length) {
      ctx.addIssue({ code: 'custom', message: 'Duplicate client ID or credential' });
    }
  }
});
const https = z.url({ protocol: /^https$/ }).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash && !url.search;
});
const secret = z.string().min(1).optional();
const schema = z.object({
  DATABASE_URL: z.string().min(1),
  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  ENABLE_OUTBOUND: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  ENABLE_INBOUND: z.literal('false').default('false'),
  VOICE_RUNTIME: z.enum(['livekit', 'retell']).default('livekit'),
  REASONING_PROVIDER: z.enum(['codex', 'openrouter']).default('codex'),
  OUTBOUND_ALLOWED_NUMBERS: json(z.array(phoneNumber)).default([]),
  OUTBOUND_MAX_DURATION_SECONDS: z.coerce.number().int().min(60).max(1200).default(120),
  DEFAULT_IDENTITY: z.string().min(1).max(200).default('I am an AI assistant calling on behalf of the person who requested this call.'),
  CARRIER_LABEL: z.string().min(1).default('twilio-sip'),
  SIP_FROM_NUMBER: phoneNumber.optional(),
  RETELL_API_KEY: secret,
  RETELL_AGENT_PROFILES: json(z.record(z.string(), z.strictObject({
    id: z.string().min(1), version: z.number().int().min(0),
  }))).default({}),
  LIVEKIT_URL: z.url({ protocol: /^(http|https|ws|wss)$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash && !url.search && !/(^|\.)livekit\.cloud\.?$/i.test(url.hostname);
  }).optional(),
  LIVEKIT_API_KEY: secret,
  LIVEKIT_API_SECRET: z.string().min(32).optional(),
  LIVEKIT_AGENT_TOKEN_SECRET: z.string().min(32).optional(),
  LIVEKIT_OUTBOUND_TRUNK_ID: z.string().regex(/^ST_[a-zA-Z0-9]+$/).optional(),
  LIVEKIT_VOICE_PROFILES: json(z.record(z.string(), z.strictObject({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/), version: z.number().int().positive(),
  }))).default({}),
  LIVEKIT_RING_SECONDS: z.coerce.number().int().min(5).max(60).default(25),
  VOICE_OPENROUTER_MODEL: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/).optional(),
  VOICE_INTERNAL_PORT: z.coerce.number().int().min(1).max(65535).default(8081),
  MCP_CLIENTS: json(clients).default([]),
  MCP_PUBLIC_URL: https.refine(value => new URL(value).pathname === '/mcp').optional(),
  MCP_OAUTH_APPROVAL_HASH: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  MCP_OAUTH_ISSUER: https.optional(),
  MCP_OAUTH_JWKS_URL: https.optional(),
  MCP_OAUTH_OWNER_SUB: secret,
  MCP_OAUTH_CLIENT_IDS: json(z.array(z.string().min(1))).default([]),
  CONSULT_BLOCKING_MS: z.coerce.number().int().min(250).max(30_000).default(10_000),
  CONSULT_BACKGROUND_MS: z.coerce.number().int().min(250).max(60_000).default(30_000),
  CODEX_HOME: secret,
  CODEX_BIN: z.string().min(1).default('codex'),
  CODEX_MODEL: secret,
  CODEX_UID: z.coerce.number().int().positive().optional(),
  CODEX_GID: z.coerce.number().int().positive().optional(),
});

export type Config = z.infer<typeof schema>;
export type Scope = z.infer<typeof scope>;

export function readConfig(environment = process.env): Config {
  const values = Object.fromEntries(Object.entries(environment).filter(([, value]) => value !== ''));
  const parsed = schema.safeParse(values);
  if (!parsed.success) throw new Error(`Invalid configuration: ${parsed.error.issues.map(issue => issue.path.join('.')).join(', ')}`);
  const config = parsed.data;
  const oauthFields = [config.MCP_PUBLIC_URL, config.MCP_OAUTH_ISSUER, config.MCP_OAUTH_JWKS_URL,
    config.MCP_OAUTH_OWNER_SUB, config.MCP_OAUTH_CLIENT_IDS.length];
  if (oauthFields.slice(1).some(Boolean) && !oauthFields.every(Boolean)) throw new Error('Incomplete MCP OAuth configuration');
  if (config.MCP_OAUTH_APPROVAL_HASH && (!config.MCP_PUBLIC_URL || oauthFields.slice(1).some(Boolean))) {
    throw new Error('Incomplete MCP OAuth configuration: built-in OAuth requires MCP_PUBLIC_URL and its own approval hash');
  }
  if (config.REASONING_PROVIDER !== 'codex') throw new Error('Invalid configuration: OpenRouter reasoning requires the later reasoning milestone');
  if (config.ENABLE_OUTBOUND) {
    const ready = config.VOICE_RUNTIME === 'retell'
      ? config.RETELL_API_KEY && Object.keys(config.RETELL_AGENT_PROFILES).length
      : config.LIVEKIT_URL && config.LIVEKIT_API_KEY && config.LIVEKIT_API_SECRET && config.LIVEKIT_AGENT_TOKEN_SECRET &&
        config.LIVEKIT_OUTBOUND_TRUNK_ID && config.VOICE_OPENROUTER_MODEL && Object.keys(config.LIVEKIT_VOICE_PROFILES).length;
    if (!config.OUTBOUND_ALLOWED_NUMBERS.length || !config.SIP_FROM_NUMBER || !ready || !config.CODEX_HOME) {
      throw new Error('Outbound requires a destination allowlist, SIP caller ID, selected runtime configuration, and a dedicated CODEX_HOME');
    }
  }
  if (Boolean(config.CODEX_UID) !== Boolean(config.CODEX_GID)) throw new Error('Configure both CODEX_UID and CODEX_GID');
  return config;
}
