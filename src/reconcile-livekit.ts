import { z } from 'zod';
import { readConfig } from './config.js';
import { Store } from './store.js';

// Run from the trusted deployment after correlating a completed carrier record or SIP trace.
const args = z.tuple([z.uuid(), z.enum(['answered', 'busy', 'no_answer', 'rejected', 'error', 'unknown']),
  z.enum(['carrier_cdr', 'sip_trace']), z.string().regex(/^[A-Za-z0-9._:@-]{1,160}$/)]);
const parsed = args.safeParse(process.argv.slice(2));
if (!parsed.success) {
  process.stderr.write('Usage: reconcile-livekit ATTEMPT_UUID OUTCOME carrier_cdr|sip_trace EVIDENCE_ID\n');
  process.exitCode = 2;
} else {
  const store = new Store(readConfig().DATABASE_URL);
  try {
    if (!await store.livekit.confirmCarrierEnd(...parsed.data)) {
      process.stderr.write('No correlated LiveKit dial request was found.\n');
      process.exitCode = 1;
    } else process.stdout.write('Correlated termination evidence recorded.\n');
  } catch {
    process.stderr.write('Termination evidence could not be recorded.\n');
    process.exitCode = 1;
  } finally { await store.pool.end(); }
}
