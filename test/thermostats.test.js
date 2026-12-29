const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { PGlite } = require("@electric-sql/pglite");
const { settingsSchema, defaultSettings, desired, deadline, encodeSetpoint, localTime } = require("../src/thermostats/schedule");
const { createService } = require("../src/thermostats/service");
const { createTransport } = require("../src/thermostats/transport");
const { createThermostatRuntime } = require("../src/thermostats/runtime");
const { Device, GetDeviceResponse, DeviceQueueItem, GetDeviceQueueItemsResponse, EnqueueDeviceQueueItemResponse } = require("@chirpstack/chirpstack-api/api/device_pb");
const { Application, GetApplicationResponse } = require("@chirpstack/chirpstack-api/api/application_pb");
const { Timestamp } = require("google-protobuf/google/protobuf/timestamp_pb");
const app = require("../src/app");

const tenant = "11111111-1111-4111-8111-111111111111";
const device = "a840000000000001";
const key = "thermostat-tests-only-not-a-real-secret";
const logger = { error() {} };
const settings = () => ({ ...structuredClone(defaultSettings),
  week: Array.from({ length: 7 }, (_, day) => day < 5 ? [{ start: 480, end: 1080 }] : []) });

test("Paris schedules, exceptions and expiring overrides respect boundaries and DST without extending stale commands", () => {
  const state = { enabled: true, revision: 1, settings: settings() };
  const evaluate = time => desired(state, Date.parse(time));
  assert.equal(evaluate("2026-12-17T06:59:59Z").setpoint, 16);
  assert.equal(evaluate("2026-12-17T07:00:00Z").setpoint, 21);
  assert.equal(evaluate("2026-12-17T17:00:00Z").setpoint, 16);
  state.settings.exceptions = [{ date: "2026-12-17", periods: [] }];
  assert.equal(evaluate("2026-12-17T09:00:00Z").setpoint, 16);
  state.override_setpoint = 23; state.override_until = "2026-12-17T09:03:21Z";
  assert.equal(evaluate("2026-12-17T09:03:20Z").setpoint, 23);
  assert.equal(evaluate("2026-12-17T09:03:21Z").setpoint, 16);
  assert.equal(deadline(state, Date.parse("2026-12-17T09:00:00Z")), Date.parse(state.override_until));
  state.override_until = new Date("2026-12-17T09:03:21.500Z");
  assert.equal(evaluate("2026-12-17T09:03:21.499Z").setpoint, 23);
  assert.equal(deadline(state, Date.parse("2026-12-17T09:00:00Z")), state.override_until.getTime());
  state.override_until = null; state.settings.exceptions = [];
  assert.equal(deadline(state, Date.parse("2026-12-17T06:59:00Z")), Date.parse("2026-12-17T07:00:00Z"));
  state.settings.week[6] = [{ start: 150, end: 210 }];
  assert.equal(evaluate("2026-03-29T00:59:59Z").setpoint, 16);
  assert.equal(evaluate("2026-03-29T01:00:00Z").setpoint, 21, "spring jumps directly to 03:00");
  assert.equal(evaluate("2026-10-25T00:45:00Z").setpoint, 21);
  assert.equal(evaluate("2026-10-25T01:15:00Z").setpoint, 16);
  assert.equal(evaluate("2026-10-25T01:45:00Z").setpoint, 21);
  assert.notEqual(evaluate("2026-10-25T00:45:00Z").key, evaluate("2026-10-25T01:45:00Z").key);
  assert.equal(localTime(Date.parse("2026-12-17T23:00:00Z")).date, "2026-12-18");
  assert.equal(desired({ ...state, enabled: false }, Date.now()), null);
});

test("only half-degree safe setpoints are encoded; NodOn setter is standalone and preserves all other parameters", () => {
  for (const [value, hex] of [[15, "f580801e80808080"], [21, "f580802a80808080"], [21.5, "f580802b80808080"]]) {
    assert.equal(encodeSetpoint(value).toString("hex"), hex);
  }
  for (const value of [0, 7, 29, 21.1, NaN, "21", Infinity]) assert.throws(() => encodeSetpoint(value));
  assert.equal(encodeSetpoint(7.5)[3], 15);
  assert.equal(encodeSetpoint(28.5)[3], 57);
  const valid = settings();
  assert.ok(settingsSchema.safeParse(valid).success);
  assert.equal(settingsSchema.safeParse({ ...valid, exceptions: [{ date: "2026-02-30", periods: [] }] }).success, false);
  assert.equal(settingsSchema.safeParse({ ...valid, timezone: "UTC" }).success, false);
  valid.week[0] = [{ start: 480, end: 600 }, { start: 590, end: 700 }];
  assert.equal(settingsSchema.safeParse(valid).success, false);
});

async function fixture(context) {
  const db = new PGlite(); context.after(() => db.close());
  await db.exec(`CREATE TABLE public.gtb_buildings(id integer PRIMARY KEY,name text);
    CREATE TABLE public.gtb_floors(id integer PRIMARY KEY,name text);
    CREATE TABLE public.gtb_objects(id integer PRIMARY KEY,building_id integer,floor_id integer,zone_id integer,name text);
    CREATE TABLE public.gtb_lorawan_devices(tenant_id uuid,dev_eui text,name text,application_id uuid,profile_id uuid,
      profile_name text,present boolean,object_id integer,PRIMARY KEY(tenant_id,dev_eui));
    CREATE TABLE public.gtb_lorawan_events(tenant_id uuid,deduplication_id uuid,dev_eui text,application_id uuid,
      source_time timestamptz,received_at timestamptz,decode_status text);
    CREATE TABLE public.gtb_lorawan_measurements(tenant_id uuid,deduplication_id uuid,name text,unit text,value double precision);
    INSERT INTO public.gtb_lorawan_devices VALUES('${tenant}','${device}','Bureau',
      '22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','NodOn-TRV-8-1-00',true,NULL);`);
  await db.exec(readFileSync(join(__dirname, "..", "database", "017_thermostats.sql"), "utf8"));
  const pool = { query: (...args) => db.query(...args),
    connect: async () => ({ query: (...args) => db.query(...args), release() {} }) };
  let time = Date.parse("2026-12-17T09:00:00Z"), failSend = false, foreignQueue = false;
  const sent = [], queue = [];
  const transport = {
    validate: async () => {},
    queue: async () => [...queue.filter(item => item.expiresAt > time), ...(foreignQueue ? [{ id: randomUUID(), expiresAt: null }] : [])],
    enqueue: async (target, bytes, expiresAt) => {
      sent.push({ target, bytes, expiresAt });
      if (failSend) throw new Error("RPC deadline");
      const id = randomUUID(); queue.push({ id, expiresAt }); return id;
    }
  };
  const service = createService({ pool, tenantId: tenant, transport, logger, now: () => time });
  return { db, pool, service, sent, queue, transport, setTime: value => { time = value; }, time: () => time,
    failSend: value => { failSend = value; }, foreignQueue: value => { foreignQueue = value; } };
}
const change = (revision, enabled = true) => ({ revision, request_id: randomUUID(), enabled, settings: settings() });

test("durable control is opt-in, idempotent and expires superseded queue items without deleting unrelated work", async context => {
  const f = await fixture(context);
  await f.service.tick(); assert.equal(f.sent.length, 0);
  const saved = await f.service.mutate(device, "settings", change(0, false), "admin");
  assert.equal(saved.enabled, false);
  await f.service.tick(); assert.equal(f.sent.length, 0);
  const body = change(1);
  await f.service.mutate(device, "settings", body, "admin");
  await f.service.mutate(device, "settings", body, "admin");
  assert.equal((await f.service.list())[0].revision, 2);
  await assert.rejects(f.service.mutate(device, "settings", { ...body, enabled: false }, "admin"), { status: 409 });
  f.foreignQueue(true); await f.service.tick(); assert.equal(f.sent.length, 0);
  assert.match((await f.service.list())[0].worker_error, /File ChirpStack/);
  f.foreignQueue(false); await f.service.tick(); assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].bytes.toString("hex"), "f580802a80808080");
  assert.equal(f.sent[0].expiresAt, f.time() + 600000);
  await f.service.tick(); assert.equal(f.sent.length, 1);
  const override = { revision: 2, request_id: randomUUID(), setpoint: 23, until: new Date(f.time() + 1800000).toISOString() };
  await f.service.mutate(device, "override", override, "api:test");
  await f.service.tick(); assert.equal(f.sent.length, 1, "do not reorder a command already in the radio queue");
  f.setTime(f.time() + 600001); await f.service.tick();
  assert.equal(f.sent.length, 2); assert.equal(f.sent[1].bytes[3], 46);
  const commands = (await f.service.journal(device)).commands;
  assert.equal(commands[0].state, "queued"); assert.equal(commands[1].state, "expired");
  assert.equal((await f.service.journal(device)).audit.length, 3);
  await f.service.mutate(device, "settings", change(3, false), "admin");
  f.setTime(f.time() + 2000000); await f.service.tick(); assert.equal(f.sent.length, 2);
});

test("an uncertain dispatch survives restart without blind retry; only a fresh matching setpoint becomes observed", async context => {
  const f = await fixture(context);
  await f.service.mutate(device, "settings", change(0), "admin");
  f.failSend(true); await f.service.tick();
  assert.equal((await f.service.journal(device)).commands[0].state, "unknown");
  await f.service.tick(); assert.equal(f.sent.length, 1);
  await f.service.mutate(device, "retry", { revision: 1, request_id: randomUUID() }, "admin");
  await f.service.tick(); assert.equal(f.sent.length, 1, "uncertain radio acceptance blocks retries until expiry");
  f.setTime(f.time() + 600001); f.failSend(false); await f.service.tick(); assert.equal(f.sent.length, 2);
  const event = randomUUID(), application = "22222222-2222-4222-8222-222222222222";
  await f.db.query(`INSERT INTO public.gtb_lorawan_events VALUES($1,$2,$3,$4,$5,$5,'decoded')`,
    [tenant, event, device, application, new Date(f.time() - 60000).toISOString()]);
  await f.db.query(`INSERT INTO public.gtb_lorawan_measurements VALUES($1,$2,'setpoint_temperature_c','',21)`, [tenant, event]);
  await f.service.tick(); assert.equal((await f.service.journal(device)).commands[0].state, "queued", "old readback cannot confirm a new command");
  await f.db.query("UPDATE public.gtb_lorawan_events SET source_time=$1,received_at=$2 WHERE deduplication_id=$3",
    [new Date(f.time()).toISOString(), new Date(f.time() + 1000).toISOString(), event]);
  await f.service.tick(); assert.equal((await f.service.journal(device)).commands[0].state, "queued", "a sample exactly at intent time cannot prove subsequent observation");
  await f.db.query("UPDATE public.gtb_lorawan_events SET source_time=$1,received_at=$2 WHERE deduplication_id=$3",
    [new Date(f.time() + 1000).toISOString(), new Date(f.time() - 60000).toISOString(), event]);
  await f.service.tick(); assert.equal((await f.service.journal(device)).commands[0].state, "queued", "a previously received future-dated sample cannot confirm the command");
  f.setTime(f.time() + 60000);
  await f.db.query("UPDATE public.gtb_lorawan_events SET source_time=$1,received_at=$1 WHERE deduplication_id=$2",
    [new Date(f.time()).toISOString(), event]);
  await f.service.tick(); assert.equal((await f.service.journal(device)).commands[0].state, "observed");
});

test("latest temporary override wins and the weekly target is requested again at its precise expiration", async context => {
  const f = await fixture(context);
  await f.service.mutate(device, "settings", change(0), "admin");
  const until = new Date(f.time() + 65000).toISOString();
  await f.service.mutate(device, "override", { revision: 1, request_id: randomUUID(), setpoint: 22, until }, "first");
  await f.service.mutate(device, "override", { revision: 2, request_id: randomUUID(), setpoint: 23, until }, "last");
  await f.service.tick();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].bytes[3], 46);
  assert.equal(f.sent[0].expiresAt, Date.parse(until));
  f.setTime(Date.parse(until) + 1); await f.service.tick();
  assert.equal(f.sent.length, 2); assert.equal(f.sent[1].bytes[3], 42);
  assert.equal((await f.service.journal(device)).commands[0].source, "schedule");
  await f.db.exec("UPDATE public.gtb_lorawan_devices SET present=false");
  await f.service.mutate(device, "retry", { revision: 3, request_id: randomUUID() }, "admin").then(
    () => assert.fail("An absent device must not be commanded"), error => assert.equal(error.status, 422));
  assert.equal(f.sent.length, 2);
});

test("the documented least-privilege role can control and journal; a busy device lock prevents dispatch", async context => {
  const f = await fixture(context);
  await f.db.exec(`CREATE ROLE thermostat_test;
    GRANT USAGE ON SCHEMA public TO thermostat_test;
    GRANT SELECT ON public.gtb_lorawan_devices,public.gtb_lorawan_events,public.gtb_lorawan_measurements,
      public.gtb_objects,public.gtb_buildings,public.gtb_floors TO thermostat_test;
    GRANT SELECT,INSERT,UPDATE ON public.gtb_thermostats,public.gtb_thermostat_commands TO thermostat_test;
    GRANT SELECT,INSERT ON public.gtb_thermostat_audit TO thermostat_test;
    GRANT USAGE,SELECT ON SEQUENCE public.gtb_thermostat_commands_seq_seq,public.gtb_thermostat_audit_id_seq TO thermostat_test;
    SET ROLE thermostat_test;`);
  await f.service.mutate(device, "settings", change(0), "admin");
  const busyPool = { query: (...args) => f.pool.query(...args), connect: async () => ({
    query: (sql, values) => sql.includes("pg_try_advisory_lock") ? { rows: [{ locked: false }] } : f.pool.query(sql, values),
    release() {}
  }) };
  const other = createService({ pool: busyPool, tenantId: tenant, transport: f.transport, logger, now: f.time });
  await other.tick(); assert.equal(f.sent.length, 0);
  await f.service.tick(); assert.equal(f.sent.length, 1);
  assert.equal((await f.service.journal(device)).audit[0].actor, "admin");
  await f.db.exec("RESET ROLE");
});

test("ChirpStack transport checks live identity and sets binary setpoint, class-A port and expiry without flushing queues", async () => {
  const applicationId = "22222222-2222-4222-8222-222222222222", profileId = "33333333-3333-4333-8333-333333333333";
  const remote = new Device(); remote.setDevEui(device); remote.setApplicationId(applicationId); remote.setDeviceProfileId(profileId);
  const application = new Application(); application.setTenantId(tenant);
  let captured;
  const clients = {
    device: {
      get(request, metadata, _options, callback) {
        assert.equal(request.getDevEui(), device);
        assert.equal(metadata.get("authorization")[0], "Bearer test-radio-token");
        const response = new GetDeviceResponse(); response.setDevice(remote); callback(null, response);
      },
      getQueue(_request, _metadata, _options, callback) {
        const item = new DeviceQueueItem(); item.setId(randomUUID()); item.setExpiresAt(Timestamp.fromDate(new Date("2026-12-17T10:00:00Z")));
        const response = new GetDeviceQueueItemsResponse(); response.setTotalCount(1); response.setResultList([item]); callback(null, response);
      },
      enqueue(request, _metadata, _options, callback) {
        captured = request.getQueueItem();
        const response = new EnqueueDeviceQueueItemResponse(); response.setId(randomUUID()); callback(null, response);
      }, close() {}
    },
    application: {
      get(request, _metadata, _options, callback) {
        assert.equal(request.getId(), applicationId);
        const response = new GetApplicationResponse(); response.setApplication(application); callback(null, response);
      }, close() {}
    }
  };
  const transport = createTransport({ apiToken: "test-radio-token", tenantId: tenant }, clients);
  await transport.validate({ dev_eui: device, application_id: applicationId, profile_id: profileId });
  assert.equal((await transport.queue(device))[0].expiresAt, Date.parse("2026-12-17T10:00:00Z"));
  const expiry = Date.parse("2026-12-17T09:10:00Z");
  await transport.enqueue(device, encodeSetpoint(21.5), expiry);
  assert.equal(captured.getFPort(), 2); assert.equal(captured.getConfirmed(), false);
  assert.equal(captured.getIsEncrypted(), false);
  assert.equal(Buffer.from(captured.getData_asU8()).toString("hex"), "f580802b80808080");
  assert.equal(captured.getExpiresAt().toDate().getTime(), expiry);
  remote.setDeviceProfileId(randomUUID());
  await assert.rejects(transport.validate({ dev_eui: device, application_id: applicationId, profile_id: profileId }), /identity changed/);
  remote.setDeviceProfileId(profileId); remote.setIsDisabled(true);
  await assert.rejects(transport.validate({ dev_eui: device, application_id: applicationId, profile_id: profileId }), /identity changed/);
  remote.setIsDisabled(false); application.setTenantId(randomUUID());
  await assert.rejects(transport.validate({ dev_eui: device, application_id: applicationId, profile_id: profileId }), /tenant mismatch/);
  transport.close();
  assert.equal(createThermostatRuntime({}, {}, logger).service, null);
  assert.equal(createThermostatRuntime({ THERMOSTATS_ENABLED: "true", THERMOSTAT_API_TOKEN: "short" }, {}, logger).service, null);
});

test("protected API authenticates before parsing and returns accepted, not applied; service is disabled by default", async context => {
  const f = await fixture(context), previous = app.locals.thermostats;
  app.locals.thermostats = { apiToken: key, status: f.service.status, service: f.service };
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  context.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); app.locals.thermostats = previous; });
  const url = `http://127.0.0.1:${server.address().port}/api/v1/thermostats`;
  const request = (path, method = "GET", body, token = key) => fetch(`${url}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  });
  assert.equal((await request(`/${device}/settings`, "PUT", "{", "wrong")).status, 401);
  const response = await request(`/${device}/settings`, "PUT", change(0));
  assert.equal(response.status, 202); assert.equal((await response.json()).accepted, true);
  assert.equal(f.sent.length, 0, "an API acceptance is not a radio delivery");
  assert.equal((await request(`/${device}/override`, "POST", { revision: 1, request_id: randomUUID(), setpoint: 30, until: new Date(f.time() + 600000).toISOString() })).status, 400);
  assert.equal((await request(`/${device}/override`, "POST", { revision: 1, request_id: randomUUID(), setpoint: 21, until: new Date(f.time()).toISOString() })).status, 422);
  assert.equal((await request("/0000000000000000/settings", "PUT", change(0))).status, 404);
  app.locals.thermostats.service = null;
  assert.equal((await request("")).status, 503);
});
