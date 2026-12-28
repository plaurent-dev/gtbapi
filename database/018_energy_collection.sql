-- Apply once in the shared GTB database. Installation performs no Modbus reads.
BEGIN;
CREATE TABLE public.gtb_energy_sources (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  host inet NOT NULL CHECK(family(host)=4 AND masklen(host)=32),
  port integer NOT NULL CHECK(port BETWEEN 1 AND 65535),
  unit_id integer NOT NULL CHECK(unit_id BETWEEN 1 AND 247),
  profile text NOT NULL CHECK(profile IN ('lettel-mcx4-300ct-m','eastron-sdm120ct')),
  UNIQUE(host,port,unit_id,profile)
);
CREATE TABLE public.gtb_energy_readings (
  source_id integer NOT NULL REFERENCES public.gtb_energy_sources(id) ON DELETE RESTRICT,
  time timestamptz NOT NULL,
  import_energy_kwh double precision,
  active_power_w double precision,
  error text NOT NULL DEFAULT '',
  PRIMARY KEY(source_id,time),
  CHECK((error='' AND import_energy_kwh IS NOT NULL AND active_power_w IS NOT NULL)
    OR (error<>'' AND import_energy_kwh IS NULL AND active_power_w IS NULL)),
  CHECK(import_energy_kwh>=0 AND import_energy_kwh NOT IN ('NaN'::float8,'Infinity'::float8,'-Infinity'::float8)),
  CHECK(active_power_w NOT IN ('NaN'::float8,'Infinity'::float8,'-Infinity'::float8))
);
COMMIT;
