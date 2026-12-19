import { z } from 'zod';

export const model = 'gpt-live-1.2';
export const e164 = z.string().regex(/^\+[1-9]\d{6,14}$/);
export const sessionId = z.string().min(1).max(256);
export const resultText = 'The synthetic order is ready.';

export const trunkSchema = z.object({
  provider_url: z.string().regex(/^sips:[a-z0-9-]+\.pstn(?:\.[a-z0-9-]+)?\.twilio\.com(?::5061)?(?:;transport=tcp)?$/i),
  auth: z.object({ type: z.literal('digest'), username: z.string().min(1), password: z.string().min(1) }),
  caller_number: e164,
});

export function sessionConfig() {
  return {
    model,
    store: false,
    instructions: 'You are an AI in a controlled synthetic SIP test. Speak briefly. ' +
      'When asked to check the test order, delegate the lookup to the backend and keep talking naturally. ' +
      'Report the result only after the backend supplies it. Do not ask for PINs or other private data.',
    audio: { output: { voice: 'marin' } },
    delegation: { type: 'client' },
  } as const;
}

export function outboundRequest(destination: string, trunk: z.infer<typeof trunkSchema>) {
  return {
    session: sessionConfig(),
    transport: { type: 'sip', destination, trunk: { ...trunk, audio_codec_preferences: ['PCMU', 'PCMA'] } },
  };
}

const createResult = z.object({
  session: z.object({ id: sessionId }),
  transport: z.object({ type: z.literal('sip') }),
});

export class ControlError extends Error {
  readonly status: number;
  readonly outcome: 'rejected' | 'unknown';

  constructor(status: number, outcome: 'rejected' | 'unknown') {
    super('Live API request failed');
    this.status = status;
    this.outcome = outcome;
  }
}

export class LiveApi {
  readonly headers: Record<string, string>;
  private readonly send: typeof fetch;

  constructor(headers: Record<string, string>, send: typeof fetch = fetch) {
    this.headers = headers;
    this.send = send;
  }

  async request(path: string, method: 'GET' | 'POST', expected: number, body?: unknown, signal?: AbortSignal) {
    let response: Response;
    try {
      response = await this.send(`https://api.openai.com/v1/${path}`, {
        method,
        headers: { ...this.headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(8_000), ...(signal ? [signal] : [])]),
        redirect: 'error',
      });
    } catch {
      throw new ControlError(0, 'unknown');
    }
    if (response.status !== expected) {
      await response.body?.cancel().catch(() => undefined);
      const definitive = [400, 401, 403, 404, 422, 429].includes(response.status);
      throw new ControlError(response.status, definitive ? 'rejected' : 'unknown');
    }
    return response;
  }

  async create(destination: string, trunk: z.infer<typeof trunkSchema>, signal: AbortSignal) {
    const response = await this.request('live/sessions', 'POST', 201, outboundRequest(destination, trunk), signal);
    try {
      return createResult.parse(await response.json()).session.id;
    } catch {
      throw new ControlError(201, 'unknown');
    }
  }

  control(id: string, action: 'accept' | 'reject' | 'hangup' | 'refer', body?: unknown, signal?: AbortSignal) {
    return this.request(`live/sessions/${encodeURIComponent(id)}/${action}`, 'POST', 200, body, signal);
  }
}

const sipHeaders = z.array(z.object({ name: z.string(), value: z.string() })).max(100);
const incoming = z.object({
  type: z.enum(['live.transport.incoming', 'live.call.incoming']),
  data: z.object({ type: z.literal('sip').optional(), session_id: sessionId, sip_headers: sipHeaders }),
});

function headerNumber(headers: z.infer<typeof sipHeaders>, name: string) {
  const values = headers.filter(header => header.name.toLowerCase() === name);
  if (values.length !== 1) return;
  return /(?:^|<)sips?:(\+[1-9]\d{6,14})@[^\s,<>]+(?:>|$)/i.exec(values[0].value)?.[1];
}

export function incomingTestSession(value: unknown, caller: string, did: string) {
  const parsed = incoming.safeParse(value);
  if (!parsed.success) return;
  const { type, data } = parsed.data;
  if (type === 'live.transport.incoming' && data.type !== 'sip') return;
  if (headerNumber(data.sip_headers, 'from') !== caller) return;
  const to = headerNumber(data.sip_headers, 'to');
  if (to ? to !== did : headerNumber(data.sip_headers, 'diversion') !== did) return;
  return data.session_id;
}

const eventHeader = z.object({ type: z.string(), event_id: z.string() });
const dtmfEventType = z.object({ type: z.literal('transport.dtmf.received') });
const transcript = z.object({ delta: z.string(), start_ms: z.number(), end_ms: z.number() });
const delegated = z.object({
  delegation: z.object({ id: z.string(), target: z.literal('client') }),
  offset_ms: z.number(),
});
const closed = z.object({
  session: z.object({ id: sessionId }),
  reason: z.enum(['close_requested', 'expired', 'content', 'remote_hangup', 'connection_lost']),
  usage: z.object({ seconds: z.number().nonnegative() }),
});

export class Observation {
  readonly id: string;
  readonly direction: 'inbound' | 'outbound';
  readonly events = new Set<string>();
  readonly delegations = new Set<string>();
  readonly callerFragments: Array<z.infer<typeof transcript>> = [];
  readonly assistantFragments: Array<z.infer<typeof transcript>> = [];
  state: 'initialized' | 'ringing' | 'answered' | 'inbound_media' | 'failed' | 'closed' = 'initialized';
  gap = false;
  keypadProbe = false;

  constructor(id: string, direction: 'inbound' | 'outbound' = 'outbound') {
    this.id = id;
    this.direction = direction;
  }

  get mediaAvailable() {
    return this.state === 'answered' || this.state === 'inbound_media';
  }

  read(message: unknown) {
    const header = eventHeader.safeParse(message);
    if (!header.success) {
      if (dtmfEventType.safeParse(message).success) return { type: 'probe.invalid_received_dtmf' } as const;
      return;
    }
    if (this.events.has(header.data.event_id)) return;
    const { type, event_id } = header.data;
    this.events.add(event_id);
    const event = message as Record<string, unknown>;
    if ('session_id' in event && event.session_id !== this.id) return;
    if (this.state === 'closed') return;
    if (type === 'session.closed') {
      const parsed = closed.safeParse(event);
      if (!parsed.success || parsed.data.session.id !== this.id) return;
      this.state = 'closed';
      return { type, reason: parsed.data.reason, seconds: parsed.data.usage.seconds } as const;
    }
    if (this.state === 'failed') return;
    switch (type) {
      case 'transport.ringing':
        if (this.direction === 'outbound' && this.state === 'initialized') this.state = 'ringing';
        return { type } as const;
      case 'transport.answered':
        this.state = 'answered';
        return { type } as const;
      case 'transport.failed': {
        this.state = 'failed';
        const error = z.object({ code: z.string().optional(), message: z.string().optional() }).safeParse(event.error).data;
        const code = error?.code && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : 'unknown';
        const sipStatus = /\b(?:SIP(?:\/2\.0)?(?:\s+(?:status|response|error))?|status(?:_code)?)\s*[:=]?\s*([3-6]\d{2})\b/i
          .exec(error?.message ?? '')?.[1];
        const twilioError = /\bTwilio(?:\s+error)?(?:\s+code)?\s*[:=]?\s*(\d{5})\b/i
          .exec(error?.message ?? '')?.[1];
        return { type, code, ...(sipStatus && { sipStatus: Number(sipStatus) }),
          ...(twilioError && { twilioError: Number(twilioError) }) } as const;
      }
      case 'session.input_transcript.delta':
      case 'session.output_transcript.delta': {
        const parsed = transcript.safeParse(event);
        if (!parsed.success) return;
        if (this.keypadProbe) return { type: 'probe.transcript_during_keypad_window', source: type } as const;
        if (this.direction === 'inbound' && this.state === 'initialized' &&
          type === 'session.input_transcript.delta' && parsed.data.delta.trim()) {
          this.state = 'inbound_media';
        }
        const fragments = type === 'session.input_transcript.delta' ? this.callerFragments : this.assistantFragments;
        fragments.push(parsed.data);
        if (fragments.length > 200) fragments.shift();
        return { type, start_ms: parsed.data.start_ms, end_ms: parsed.data.end_ms } as const;
      }
      case 'session.delegation.created': {
        if (this.keypadProbe || !this.mediaAvailable) return;
        const parsed = delegated.safeParse(event);
        if (!parsed.success || this.delegations.has(parsed.data.delegation.id)) return;
        this.delegations.add(parsed.data.delegation.id);
        return { type, delegationId: parsed.data.delegation.id, offsetMs: parsed.data.offset_ms } as const;
      }
      case 'transport.dtmf.received':
        if (typeof event.event === 'string') return { type, dummyMatched: event.event === '5' } as const;
        return { type: 'probe.invalid_received_dtmf' } as const;
      case 'transport.dtmf.sent':
      case 'session.input_audio.muted':
      case 'session.input_audio.unmuted':
        if (typeof event.client_event_id === 'string') return { type, clientEventId: event.client_event_id } as const;
        return;
      case 'error': {
        const error = z.object({ client_event_id: z.string().optional() }).safeParse(event.error);
        return { type, clientEventId: error.data?.client_event_id } as const;
      }
    }
  }

  async inspectFixture(offsetMs: number, signal: AbortSignal) {
    let result = { matched: false, fragments: 0, check: false, test: false, order: false };
    // A delegation can arrive before the last transcript fragment for the turn.
    for (let checks = 0; checks < 10; checks++) {
      if (this.keypadProbe || this.gap || !this.mediaAvailable || signal.aborted) break;
      const recent = this.callerFragments.filter(fragment =>
        fragment.start_ms <= offsetMs + 2_000 && fragment.end_ms >= offsetMs - 8_000);
      const phrase = recent.sort((a, b) => a.start_ms - b.start_ms).map(fragment => fragment.delta)
        .join('').toLowerCase().replace(/[^a-z]+/g, ' ');
      result = {
        matched: /\bcheck (?:the )?test order\b/.test(phrase), fragments: recent.length,
        check: /\bcheck\b/.test(phrase), test: /\btest\b/.test(phrase), order: /\border\b/.test(phrase),
      };
      if (result.matched) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return result;
  }
}
