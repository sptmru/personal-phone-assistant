import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import WebSocket from 'ws';
import { ControlError, LiveApi, Observation, resultText } from './protocol.ts';

export type Evidence = (event: string, fields?: Record<string, string | number | boolean>) => void;
export type Backend = (signal: AbortSignal) => Promise<boolean>;

export async function observeCall({
  api, id, inbound, signal, backend, evidence, referTarget,
}: {
  api: LiveApi;
  id: string;
  inbound: boolean;
  signal: AbortSignal;
  backend: Backend;
  evidence: Evidence;
  referTarget?: string;
}) {
  const observation = new Observation(id, inbound ? 'inbound' : 'outbound');
  const work = new AbortController();
  const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  let socket: WebSocket | undefined;
  let attachedOnce = false;
  let reconnects = 0;
  let attachTimer: NodeJS.Timeout | undefined;
  let finalTimer: NodeJS.Timeout | undefined;
  let pickupTimer: NodeJS.Timeout | undefined;
  let closing = false;
  let finished = false;
  let delegationInProgress = false;
  let backendUsed = false;
  let inspectedDelegations = 0;
  let dtmfId: string | undefined;
  let muteId: string | undefined;
  let unmuteId: string | undefined;
  let muteAcknowledged = false;
  let referred = false;
  let latestReplyAt: number | undefined;
  let lastUsageConfirmed = false;
  let pickupObserved = false;
  let transportFailed = false;
  let announceDone: (() => void) | undefined;
  const done = new Promise<void>(resolve => { announceDone = resolve; });

  function send(message: Record<string, string>) {
    if (socket?.readyState !== WebSocket.OPEN || closing || finished) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  function finish() {
    if (finished) return;
    finished = true;
    work.abort();
    clearTimeout(finalTimer);
    clearTimeout(attachTimer);
    clearTimeout(pickupTimer);
    signal.removeEventListener('abort', endCall);
    input.close();
    socket?.terminate();
    announceDone?.();
  }

  function endCall() {
    if (finished || closing) return;
    closing = true;
    work.abort();
    finalTimer = setTimeout(finish, 9_000);
    void api.control(id, 'hangup').then(
      () => evidence('hangup_http_200'),
      error => evidence('hangup_unconfirmed', { status: error instanceof ControlError ? error.status : 0 }),
    );
  }

  async function delegate(delegationId: string, offsetMs: number) {
    if (delegationInProgress || backendUsed || inspectedDelegations >= 3 || closing || finished) return;
    delegationInProgress = true;
    inspectedDelegations++;
    const turnSignal = AbortSignal.any([work.signal, AbortSignal.timeout(27_000)]);
    const started = performance.now();
    let ok = false;
    try {
      const fixture = await observation.inspectFixture(offsetMs, turnSignal);
      evidence('delegation_fixture', fixture);
      if (fixture.matched && !turnSignal.aborted && !observation.gap && !observation.keypadProbe) {
        backendUsed = true;
        ok = await backend(turnSignal);
      }
    } catch { /* No provider exception or model output goes into evidence. */ }
    finally { delegationInProgress = false; }
    if (closing || finished || observation.gap || observation.keypadProbe) return;
    evidence('backend_result', { matched: ok, invoked: backendUsed, ms: Math.round(performance.now() - started) });
    const sent = send({
      type: 'session.commentary.append', event_id: randomUUID(), delegation_id: delegationId,
      content: ok ? resultText : 'The synthetic lookup could not be verified.',
    });
    if (sent) {
      latestReplyAt = performance.now();
      evidence('commentary_submitted');
    }
  }

  function attach() {
    if (finished) return;
    const connection = new WebSocket(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(id)}/attach`, {
      headers: api.headers, handshakeTimeout: 2_500, maxPayload: 2 * 1024 * 1024,
    });
    socket = connection;
    connection.on('open', () => {
      attachedOnce = true;
      evidence('sideband_attached', { reconnects });
    });
    connection.on('error', () => evidence('sideband_error'));
    connection.on('close', () => {
      if (finished) return;
      observation.gap = true;
      evidence('sideband_observation_gap');
      if (reconnects === 0) {
        reconnects++;
        attachTimer = setTimeout(attach, 250);
      } else {
        endCall();
      }
    });
    connection.on('message', raw => {
      let value: unknown;
      try { value = JSON.parse(raw.toString()); } catch { return; }
      const event = observation.read(value);
      if (!event) return;
      switch (event.type) {
        case 'session.closed':
          lastUsageConfirmed = true;
          evidence(event.type, { reason: event.reason, usage_seconds: event.seconds });
          finish();
          break;
        case 'transport.answered':
          pickupObserved = true;
          clearTimeout(pickupTimer);
          evidence(event.type);
          break;
        case 'transport.failed':
          transportFailed = true;
          evidence(event.type, { code: event.code, ...(event.sipStatus && { sip_status: event.sipStatus }),
            ...(event.twilioError && { twilio_error: event.twilioError }) });
          endCall();
          break;
        case 'transport.ringing':
          evidence(event.type);
          break;
        case 'session.delegation.created':
          evidence(event.type, { offset_ms: event.offsetMs });
          void delegate(event.delegationId, event.offsetMs);
          break;
        case 'session.input_transcript.delta':
        case 'session.output_transcript.delta': {
          if (!pickupObserved && observation.state === 'inbound_media') {
            pickupObserved = true;
            clearTimeout(pickupTimer);
            evidence('inbound_input_media_observed');
          }
          const fragments = observation.assistantFragments.slice(-20).map(fragment => fragment.delta).join('');
          evidence(event.type, {
            start_ms: event.start_ms, end_ms: event.end_ms,
            fixture_result_observed: event.type === 'session.output_transcript.delta' &&
              latestReplyAt !== undefined && /synthetic order is ready/i.test(fragments),
          });
          break;
        }
        case 'transport.dtmf.received':
          evidence(event.type, { dummy_match: event.dummyMatched, during_acknowledged_mute: muteAcknowledged });
          break;
        case 'probe.invalid_received_dtmf':
          evidence(event.type);
          break;
        case 'probe.transcript_during_keypad_window':
          evidence(event.type, { source: event.source, during_acknowledged_mute: muteAcknowledged });
          break;
        case 'transport.dtmf.sent':
          evidence(event.type, { command_matches: event.clientEventId === dtmfId && dtmfId !== undefined });
          break;
        case 'session.input_audio.muted':
          if (muteId && event.clientEventId === muteId) {
            muteAcknowledged = true;
            evidence('dummy_keypad_probe_ready');
          }
          break;
        case 'session.input_audio.unmuted':
          if (unmuteId && event.clientEventId === unmuteId) {
            muteAcknowledged = false;
            observation.keypadProbe = false;
            evidence('dummy_keypad_probe_ended');
          }
          break;
        case 'error':
          evidence('sideband_command_error', { dtmf: dtmfId !== undefined && event.clientEventId === dtmfId });
          break;
      }
    });
  }

  input.on('line', command => {
    if (command === 'hangup') return endCall();
    if (inbound && command === 'confirm-inbound-audio' && attachedOnce && observation.state === 'initialized') {
      observation.state = 'inbound_media';
      pickupObserved = true;
      clearTimeout(pickupTimer);
      evidence('operator_confirmed_inbound_audio');
    }
    if (!observation.mediaAvailable || closing || finished) return;
    if (command === 'dtmf' && !dtmfId) {
      dtmfId = randomUUID();
      if (send({ type: 'transport.dtmf.send', event: '5', event_id: dtmfId })) evidence('dtmf_submitted');
    }
    if (command === 'mute-for-dummy-keypad' && !muteId) {
      observation.keypadProbe = true;
      observation.callerFragments.length = 0;
      observation.assistantFragments.length = 0;
      muteId = randomUUID();
      send({ type: 'session.input_audio.mute', event_id: muteId });
    }
    if (command === 'unmute' && muteAcknowledged && !unmuteId) {
      unmuteId = randomUUID();
      send({ type: 'session.input_audio.unmute', event_id: unmuteId });
    }
    if (command === 'refer' && referTarget && !referred) {
      referred = true;
      void api.control(id, 'refer', { target_uri: `tel:${referTarget}` }, signal).then(
        () => evidence('refer_http_200'),
        () => evidence('refer_unconfirmed'),
      );
    }
  });

  pickupTimer = setTimeout(() => {
    evidence(inbound ? 'inbound_media_unobserved_at_deadline' : 'pickup_unobserved_at_deadline');
    endCall();
  }, 45_000);
  signal.addEventListener('abort', endCall, { once: true });
  attach();
  if (signal.aborted) endCall();
  await done;
  if (!lastUsageConfirmed) evidence('final_usage_and_termination_unconfirmed');
  return { finalized: lastUsageConfirmed, pickupObserved, transportFailed };
}
