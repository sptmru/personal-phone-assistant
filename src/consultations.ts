import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyReply } from 'fastify';
import type { Config } from './config.js';
import type { ConsultationMode, RuntimeProvider, TranscriptSegment, VoiceFacts } from './domain.js';
import type { Store } from './store.js';

export class Consultations {
  constructor(private readonly store: Store, private readonly config: Config) {}

  async request(facts: Pick<VoiceFacts, 'providerCallId' | 'attemptId'>, mode: ConsultationMode,
    question: string, excerpt: TranscriptSegment[], requestKey: string, reply: FastifyReply, provider: RuntimeProvider) {
    const budget = mode === 'blocking' ? this.config.CONSULT_BLOCKING_MS : this.config.CONSULT_BACKGROUND_MS;
    const deadline = new Date(Date.now() + budget);
    if (mode === 'background') {
      const item = await this.store.createConsultation(facts, mode, question, excerpt, deadline, requestKey, provider);
      return { status: item ? 'queued' : 'unavailable' };
    }
    const done = new AbortController();
    const onClose = () => done.abort();
    reply.raw.once('close', onClose);
    try {
      const expiry = delay(budget, { status: 'expired' }, { signal: done.signal }).catch(() => ({ status: 'unavailable' }));
      const answer = (async () => {
        const item = await this.store.createConsultation(facts, mode, question, excerpt, deadline, requestKey, provider);
        if (!item) return { status: 'unavailable' };
        const until = Math.min(deadline.valueOf(), item.deadline.valueOf());
        while (Date.now() < until && !done.signal.aborted) {
          const current = await this.store.consultation(item.id);
          if (Date.now() >= until) break;
          if (!current?.deliverable || done.signal.aborted) return { status: 'unavailable' };
          if (current.status === 'completed') return { status: 'completed', answer: current.answer };
          if (current.status === 'expired' || current.status === 'unavailable') return { status: current.status };
          await delay(Math.max(0, Math.min(100, until - Date.now())), undefined, { signal: done.signal }).catch(() => undefined);
        }
        return { status: done.signal.aborted ? 'unavailable' : 'expired' };
      })();
      return await Promise.race([answer, expiry]);
    } finally {
      done.abort();
      reply.raw.off('close', onClose);
    }
  }
}
