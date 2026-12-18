ALTER TABLE call_attempts ADD COLUMN runtime_provider text NOT NULL DEFAULT 'retell'
  CHECK (runtime_provider IN ('retell','livekit'));

CREATE TABLE livekit_attempts (
  attempt_id uuid PRIMARY KEY REFERENCES call_attempts(id),
  room_name text NOT NULL UNIQUE,
  sip_identity text NOT NULL UNIQUE,
  room_sid text,
  dispatch_id text,
  agent_session uuid,
  agent_identity text,
  ready_at timestamptz,
  heartbeat_at timestamptz,
  dial_requested_at timestamptz,
  sip_participant_sid text,
  sip_call_id text UNIQUE,
  carrier_ids jsonb NOT NULL DEFAULT '{}',
  answered_at timestamptz,
  stop_requested_at timestamptz,
  transcript_state text NOT NULL DEFAULT 'pending' CHECK (transcript_state IN ('pending','complete','incomplete'))
);

CREATE TABLE livekit_journal (
  attempt_id uuid NOT NULL REFERENCES livekit_attempts(attempt_id),
  event_key text NOT NULL,
  event_type text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (attempt_id, event_key)
);

CREATE TABLE livekit_transcript_segments (
  attempt_id uuid NOT NULL REFERENCES livekit_attempts(attempt_id),
  sequence integer NOT NULL CHECK (sequence > 0),
  segment jsonb NOT NULL,
  PRIMARY KEY (attempt_id, sequence)
);

CREATE UNIQUE INDEX livekit_transcript_segment_id ON livekit_transcript_segments (attempt_id, (segment->>'id'));

CREATE TABLE livekit_guidance (
  consultation_id uuid PRIMARY KEY REFERENCES consultations(id),
  guidance text NOT NULL,
  acknowledged_at timestamptz
);
