import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { lstatSync, mkdirSync, mkdtempSync, openSync, fsyncSync, closeSync, writeFileSync, rmdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Webhook } from 'standardwebhooks';
import { z } from 'zod';
import { observeCall } from './call.ts';
import { checkCodexProfile, subscriptionBackend } from './codex.ts';
import { ControlError, e164, incomingTestSession, LiveApi, model, sessionConfig, trunkSchema } from './protocol.ts';

const scenario = z.enum(['outbound', 'inbound-reject', 'inbound-stub', 'inbound-codex']);
const env = process.env;
const evidence = (event: string, fields: Record<string, string | number | boolean> = {}) => {
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n');
};

function requireValue(name: string) {
  const value = env[name];
  if (!value) {
    evidence('missing_configuration', { name });
    throw new Error('Configuration absent');
  }
  return value;
}

function writeOnce(path: string, value: string) {
  const file = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(file, value);
    fsyncSync(file);
  } finally { closeSync(file); }
}

function syncDirectory(path: string) {
  const directory = openSync(path, 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

async function waitForInbound({
  verifier, callers, port, signal, claim,
}: {
  verifier: Webhook;
  callers: { caller: string; did: string };
  port: number;
  signal: AbortSignal;
  claim: (id: string) => boolean;
}) {
  const listeningSince = Math.floor(Date.now() / 1000);
  let chosen: string | undefined;
  let resolveIncoming: ((id: string) => void) | undefined;
  const incoming = new Promise<string>(resolve => { resolveIncoming = resolve; });
  const server = createServer({ requestTimeout: 4_000, headersTimeout: 3_000 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/openai/webhook') {
      response.writeHead(404).end();
      return;
    }
    request.setTimeout(3_000, () => request.destroy());
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 32_000) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const event = verifier.verify(Buffer.concat(chunks).toString('utf8'), {
        'webhook-id': String(request.headers['webhook-id'] ?? ''),
        'webhook-timestamp': String(request.headers['webhook-timestamp'] ?? ''),
        'webhook-signature': String(request.headers['webhook-signature'] ?? ''),
      });
      const id = incomingTestSession(event, callers.caller, callers.did);
      if (id && chosen === id) {
        response.writeHead(204).end();
        return;
      }
      const timestamp = z.object({ created_at: z.number().int() }).safeParse(event).data?.created_at;
      if (!id || chosen || !timestamp || timestamp < listeningSince || signal.aborted) {
        response.writeHead(403).end();
        return;
      }
      if (!claim(id)) {
        response.writeHead(409).end();
        return;
      }
      chosen = id;
      response.writeHead(204).end(() => resolveIncoming?.(id));
    } catch {
      if (!response.headersSent) response.writeHead(400).end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    evidence('waiting_for_test_webhook');
    return await Promise.race([incoming, new Promise<undefined>(resolve => {
      if (signal.aborted) resolve(undefined);
      else signal.addEventListener('abort', () => resolve(undefined), { once: true });
    })]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function main() {
  const mode = process.argv[2];
  const project = env.OPENAI_PROJECT_ID;
  const codexBinary = env.SPIKE_CODEX_BIN || 'codex';
  if (mode === 'codex-check' && process.argv.length === 3) {
    const workspace = mkdtempSync(join(tmpdir(), 'ppa-codex-check-'));
    try {
      checkCodexProfile(requireValue('SPIKE_CODEX_HOME'), codexBinary, workspace);
      evidence('codex_chatgpt_profile_ready');
    } catch {
      evidence('codex_chatgpt_profile_not_ready');
      process.exitCode = 1;
    } finally { rmSync(workspace, { recursive: true, force: true }); }
    return;
  }
  if (env.OPENAI_LIVE_MODEL && env.OPENAI_LIVE_MODEL !== model) throw new Error('Unexpected Live model');
  if (mode === 'model-check' && process.argv.length === 3) {
    const api = new LiveApi({ Authorization: `Bearer ${requireValue('OPENAI_API_KEY')}`,
      ...(project ? { 'OpenAI-Project': project } : {}) });
    const response = await api.request(`models/${model}`, 'GET', 200);
    z.object({ id: z.literal(model) }).parse(await response.json());
    evidence('model_metadata_visible', { model });
    return;
  }
  const selected = scenario.parse(mode);
  if (process.argv.length !== 4 || process.argv[3] !== '--owner-approved-live') {
    throw new Error('Explicit live operator flag required');
  }
  const path = requireValue('SPIKE_STATE_DIR');
  if (!isAbsolute(path)) throw new Error('An absolute state directory is required');
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) {
    throw new Error('State directory must be private');
  }
  const state = realpathSync(path);
  const stop = Date.parse(requireValue('SPIKE_WINDOW_END'));
  const remaining = stop - Date.now();
  if (!Number.isFinite(remaining) || remaining < 15_000 || remaining > 10 * 60_000) {
    throw new Error('Approval window must end within ten minutes and allow cleanup time');
  }
  const usd = z.coerce.number().finite().positive();
  const approvedCost = usd.parse(requireValue('SPIKE_APPROVED_USD'));
  const estimatedCost = usd.parse(requireValue('SPIKE_ESTIMATED_WINDOW_USD'));
  if (estimatedCost > approvedCost) {
    evidence('estimated_cost_exceeds_approval');
    throw new Error('Expected cost exceeds the approved spend');
  }
  const api = new LiveApi({ Authorization: `Bearer ${requireValue('OPENAI_API_KEY')}`,
    ...(project ? { 'OpenAI-Project': project } : {}) });
  const outbound = selected === 'outbound';
  const trunk = outbound ? trunkSchema.parse({
    provider_url: requireValue('SIP_PROVIDER_URL'),
    caller_number: requireValue('SIP_CALLER_NUMBER'),
    auth: { type: 'digest', username: requireValue('SIP_USERNAME'), password: requireValue('SIP_PASSWORD') },
  }) : undefined;
  const destination = trunk ? e164.parse(requireValue('TEST_DESTINATION')) : undefined;
  const inbound = !outbound ? {
    verifier: new Webhook(requireValue('OPENAI_WEBHOOK_SECRET')),
    callers: { caller: e164.parse(requireValue('TEST_INBOUND_CALLER')), did: e164.parse(requireValue('TEST_INBOUND_DID')) },
    port: z.coerce.number().int().min(1024).max(65535).parse(env.SPIKE_WEBHOOK_PORT ?? 8787),
  } : undefined;
  if (inbound) z.string().regex(/^proj_[A-Za-z0-9]+$/).parse(requireValue('OPENAI_PROJECT_ID'));
  const backend = selected === 'inbound-codex'
    ? subscriptionBackend(state, requireValue('SPIKE_CODEX_HOME'), codexBinary)
    : async (signal: AbortSignal) => {
      await new Promise(resolve => setTimeout(resolve, 1_500));
      return !signal.aborted;
    };
  const referTarget = env.SPIKE_APPROVED_REFER_TARGET ? e164.parse(env.SPIKE_APPROVED_REFER_TARGET) : undefined;
  const manual = new AbortController();
  const interrupt = () => manual.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const active = join(state, 'active');
  let canRelease = true;
  mkdirSync(active, { mode: 0o700 });
  try {
    syncDirectory(state);
    writeOnce(join(state, selected), new Date().toISOString() + '\n');
    syncDirectory(state);
    evidence('scenario_armed', { scenario: selected });
    const windowSignal = AbortSignal.any([manual.signal, AbortSignal.timeout(remaining - 10_000)]);
    const callSignal = () => AbortSignal.any([windowSignal, AbortSignal.timeout(80_000)]);
    let id: string;
    let signal: AbortSignal;
    if (trunk && destination) {
      signal = callSignal();
      canRelease = false;
      id = await api.create(destination, trunk, signal);
      evidence('outbound_http_201_session_initialized');
    } else if (inbound) {
      const pending = await waitForInbound({
        ...inbound, signal: windowSignal,
        claim: id => {
          const dedupKey = createHash('sha256').update(id).digest('hex');
          try {
            writeOnce(join(state, `seen-${dedupKey}`), '\n');
            syncDirectory(state);
            return true;
          } catch { return false; }
        },
      });
      if (!pending) {
        evidence('no_matching_inbound_webhook');
        process.exitCode = 1;
        return;
      }
      id = pending;
      signal = callSignal();
      evidence('signed_inbound_webhook_matched_test_numbers');
    } else throw new Error('Invalid scenario configuration');
    canRelease = false;
    try {
      writeOnce(join(state, `${selected}.session`), id + '\n');
      syncDirectory(state);
    } catch {
      if (outbound) await api.control(id, 'hangup').catch(() => undefined);
      throw new Error('Could not persist session reference');
    }
    if (inbound) {
      if (selected === 'inbound-reject') {
        await api.control(id, 'reject', { status_code: 486 }, signal);
        evidence('inbound_reject_http_200');
        canRelease = true;
        return;
      }
      try {
        await api.control(id, 'accept', { session: { ...sessionConfig(), type: 'live' } }, signal);
      } catch (error) {
        if (error instanceof ControlError && error.outcome === 'unknown') {
          evidence('inbound_accept_outcome_unknown', { status: error.status });
          const observation = await observeCall({
            api, id, inbound: true, signal: AbortSignal.abort(), backend: async () => false, evidence,
          });
          canRelease = observation.finalized;
          process.exitCode = 1;
          return;
        }
        throw error;
      }
      evidence('inbound_accept_http_200_session_initialized');
    }
    const observation = await observeCall({ api, id, inbound: Boolean(inbound), signal, backend, evidence, referTarget });
    canRelease = observation.finalized;
    if (!observation.finalized || !observation.pickupObserved || observation.transportFailed) process.exitCode = 1;
  } catch (error) {
    if (error instanceof ControlError && error.outcome === 'rejected') canRelease = true;
    throw error;
  } finally {
    if (canRelease) rmdirSync(active);
    else evidence('uncertain_state_kept_for_reconciliation');
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

if (import.meta.main) {
  main().catch(error => {
    if (error instanceof ControlError) evidence('control_failed', { status: error.status, outcome: error.outcome });
    else if (error instanceof z.ZodError) evidence('invalid_configuration_or_response');
    else evidence('spike_stopped');
    process.exitCode = 1;
  });
}

export { waitForInbound };
