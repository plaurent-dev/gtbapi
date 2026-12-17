-- Apply once to the shared GTB database after portailgtb migrations 012 to 016.
-- No thermostat is enabled or commanded. The control service owns these tables.
BEGIN;
CREATE TABLE public.gtb_thermostats (
  tenant_id uuid NOT NULL,
  dev_eui text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  settings jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  override_setpoint double precision,
  override_until timestamptz,
  last_desired_key text,
  worker_error text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,dev_eui),
  FOREIGN KEY(tenant_id,dev_eui) REFERENCES public.gtb_lorawan_devices(tenant_id,dev_eui) ON DELETE RESTRICT,
  CHECK(jsonb_typeof(settings)='object'),
  CHECK((override_setpoint IS NULL)=(override_until IS NULL)),
  CHECK(override_setpoint IS NULL OR (override_setpoint BETWEEN 7.5 AND 28.5 AND override_setpoint*2=trunc(override_setpoint*2)))
);
CREATE TABLE public.gtb_thermostat_commands (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  tenant_id uuid NOT NULL,
  dev_eui text NOT NULL,
  desired_key text NOT NULL,
  source text NOT NULL CHECK(source IN ('schedule','override')),
  setpoint double precision NOT NULL CHECK(setpoint BETWEEN 7.5 AND 28.5 AND setpoint*2=trunc(setpoint*2)),
  state text NOT NULL CHECK(state IN ('dispatching','queued','unknown','observed','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz NOT NULL,
  queue_id uuid,
  submitted_at timestamptz,
  observed_at timestamptz,
  error text NOT NULL DEFAULT '',
  FOREIGN KEY(tenant_id,dev_eui) REFERENCES public.gtb_thermostats(tenant_id,dev_eui) ON DELETE RESTRICT,
  UNIQUE(tenant_id,dev_eui,desired_key),
  CHECK(valid_until>created_at)
);
CREATE INDEX gtb_thermostat_commands_device ON public.gtb_thermostat_commands(tenant_id,dev_eui,seq DESC);
CREATE TABLE public.gtb_thermostat_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  dev_eui text NOT NULL,
  actor varchar(160) NOT NULL,
  action text NOT NULL CHECK(action IN ('settings','override','resume','retry')),
  request_id uuid NOT NULL UNIQUE,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(tenant_id,dev_eui) REFERENCES public.gtb_lorawan_devices(tenant_id,dev_eui) ON DELETE RESTRICT
);
CREATE INDEX gtb_thermostat_audit_device ON public.gtb_thermostat_audit(tenant_id,dev_eui,created_at DESC);
COMMIT;
