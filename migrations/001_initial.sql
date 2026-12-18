CREATE TABLE call_tasks (
  id uuid PRIMARY KEY,
  client_id text NOT NULL,
  idempotency_key text NOT NULL,
  request jsonb NOT NULL,
  policy jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'finalizing', 'finished')),
  created_at timestamptz NOT NULL DEFAULT now(),
  not_before timestamptz NOT NULL,
  deadline timestamptz NOT NULL,
  cancel_requested boolean NOT NULL DEFAULT false,
  thread_id text,
  result jsonb,
  UNIQUE (client_id, idempotency_key)
);

CREATE INDEX call_tasks_queue ON call_tasks (not_before, created_at) WHERE state = 'queued';

CREATE TABLE call_attempts (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES call_tasks(id),
  state text NOT NULL DEFAULT 'starting' CHECK (state IN ('starting', 'uncertain', 'dialing', 'active', 'ended')),
  outcome text,
  provider_call_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  transcript jsonb,
  cost_cents double precision,
  CHECK (state <> 'ended' OR (ended_at IS NOT NULL AND outcome IS NOT NULL))
);

CREATE INDEX call_attempts_task ON call_attempts(task_id);
CREATE UNIQUE INDEX one_live_attempt ON call_attempts ((true)) WHERE state <> 'ended';

CREATE TABLE voice_events (
  event_key text PRIMARY KEY,
  attempt_id uuid NOT NULL REFERENCES call_attempts(id),
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE consultations (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL REFERENCES call_attempts(id),
  task_id uuid NOT NULL REFERENCES call_tasks(id),
  request_key text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('blocking', 'background')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'expired', 'unavailable')),
  question text NOT NULL,
  excerpt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deadline timestamptz NOT NULL,
  answer text,
  UNIQUE (attempt_id, request_key)
);

CREATE INDEX consultations_queue ON consultations(created_at) WHERE status = 'pending';
