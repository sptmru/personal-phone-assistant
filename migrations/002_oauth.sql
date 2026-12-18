CREATE TABLE mcp_oauth_clients (
  id uuid PRIMARY KEY,
  metadata jsonb NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz
);

CREATE TABLE mcp_oauth_authorizations (
  digest text PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES mcp_oauth_clients(id) ON DELETE CASCADE,
  resource text NOT NULL,
  scopes text[] NOT NULL,
  redirect_uri text NOT NULL,
  challenge text NOT NULL,
  state text,
  approved boolean NOT NULL DEFAULT false,
  failures integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL
);

CREATE INDEX mcp_oauth_authorizations_expiry ON mcp_oauth_authorizations(expires_at);

CREATE TABLE mcp_oauth_grants (
  refresh_digest text PRIMARY KEY,
  access_digest text NOT NULL UNIQUE,
  client_id uuid NOT NULL REFERENCES mcp_oauth_clients(id) ON DELETE CASCADE,
  resource text NOT NULL,
  scopes text[] NOT NULL,
  access_expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz NOT NULL
);

CREATE INDEX mcp_oauth_grants_expiry ON mcp_oauth_grants(refresh_expires_at);
