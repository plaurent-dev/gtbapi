const { test } = require("node:test");
const assert = require("node:assert/strict");
const ModbusRTU = require("modbus-serial");
const { PGlite } = require("@electric-sql/pglite");
const { readCorrigoMeasurements, readDeviceProfile } = require("../src/modbus");
const { createCorrigoHistoryCollector, createCorrigoHistoryRuntime } = require("../src/corrigo-history");
const app = require("../src/app");

const target = { host: "10.107.31.4", port: 4196, unitId: 100 };
const expected = {
  supply_air_temperature_c: 23.1, extract_air_temperature_c: 20.5,
  outdoor_air_temperature_c: -3, water_coil_temperature_c: 0,
  supply_air_flow_m3_h: 3508, extract_air_flow_m3_h: 3517,
  supply_duct_pressure_pa: 416.1, extract_duct_pressure_pa: 418.1,
  heating_valve_signal_v: 2.2, exchanger_signal_v: 7.5, exchanger_efficiency_percent: 75.3, cooling_valve_signal_v: 0
};
function mockModbus(context, read) {
  const calls = [];
  context.mock.method(ModbusRTU.prototype, "connectTCP", async (host, options) => calls.push({ host, port: options.port }));
  context.mock.method(ModbusRTU.prototype, "close", () => calls.push({ closed: true }));
  context.mock.method(ModbusRTU.prototype, "readInputRegisters", async function(address, count) {
    calls.push({ address, count, unitId: this.getID() });
    return { data: await read(address, this.getID()) };
  });
  return calls;
}
test("CORRIGO history reads twelve FC04 measurements including Y2 and efficiency, preserving zero and negative temperature", async context => {
  const words = { 6: 231, 8: 205, 0: 65506, 18: 0, 14: 3508, 15: 3517, 12: 4161, 13: 4181, 118: 22, 119: 75, 1: 753, 120: 0 };
  const calls = mockModbus(context, async address => [words[address]]);
  for (const method of ["readHoldingRegisters", "readDiscreteInputs", "readCoils", "writeRegister", "writeRegisters", "writeCoil"]) {
    context.mock.method(ModbusRTU.prototype, method, () => assert.fail("History must only read FC04 measurements"));
  }
  assert.deepEqual(await readCorrigoMeasurements(target), { profile: "corrigo-etd2", unitId: 100, data: expected });
  assert.deepEqual(calls.filter(row => row.address !== undefined).map(row => row.address), [6, 8, 0, 18, 14, 15, 12, 13, 118, 119, 1, 120]);
  assert.ok(calls.filter(row => row.address !== undefined).every(row => row.unitId === 100 && row.count === 1));
  assert.deepEqual(calls.at(-1), { closed: true });
  await assert.rejects(readCorrigoMeasurements({ ...target, unitId: undefined }), /Explicit CORRIGO Unit ID/);
  for (const data of [[], [1, 2], ["231"], [-1], [NaN]]) {
    context.mock.method(ModbusRTU.prototype, "readInputRegisters", async () => ({ data }));
    await assert.rejects(readCorrigoMeasurements(target), /CORRIGO invalide/);
    assert.deepEqual(calls.at(-1), { closed: true });
  }
});
test("CORRIGO history and live profile reads share the gateway queue", async context => {
  let release, reached;
  const pending = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { reached = resolve; });
  const calls = mockModbus(context, async (address, unit) => {
    if (address === 6 && unit === 100) { reached(); await pending; }
    return [0];
  });
  context.mock.method(ModbusRTU.prototype, "readDiscreteInputs", async () => ({ data: [false] }));
  context.mock.method(ModbusRTU.prototype, "readHoldingRegisters", async () => ({ data: [0] }));
  const history = readCorrigoMeasurements(target), live = readDeviceProfile({ ...target, unitId: 101, profile: "corrigo-etd2" });
  await started;
  assert.equal(calls.filter(row => row.host).length, 1);
  release(); await Promise.all([history, live]);
  assert.equal(calls.filter(row => row.host).length, 2);
  assert.ok(calls.findIndex(row => row.closed) < calls.findLastIndex(row => row.host));
});
test("saved CORRIGO sources produce real catalogue ID100, deduplicate workers and atomically reject failed intervals", async context => {
  const db = new PGlite(); context.after(() => db.close());
  await db.exec(`CREATE TABLE public.gtb_buildings(id int PRIMARY KEY,site text);
    CREATE TABLE public.gtb_objects(id int PRIMARY KEY,building_id int,kind text,gateway_id int,host inet,port int,
      unit_id int,profile text,history_sensor_id int);
    CREATE TABLE public.mesures_rs485(time timestamptz NOT NULL,capteur_id int NOT NULL,valeur double precision NOT NULL,
      site text NOT NULL DEFAULT 'CORDON_SMB',waveshare_ip inet,mesure text NOT NULL DEFAULT 'valeur',unite text NOT NULL DEFAULT '');
    CREATE INDEX mesures_rs485_history_idx ON public.mesures_rs485(site,waveshare_ip,capteur_id,mesure,time DESC);
    INSERT INTO public.gtb_buildings VALUES(1,'CORDON_SMB');
    INSERT INTO public.gtb_objects VALUES
      (1,1,'gateway',NULL,'10.107.31.4',4196,NULL,'',NULL),
      (2,1,'sensor',1,NULL,NULL,100,'corrigo-etd2',100),
      (3,1,'meter',1,NULL,NULL,100,'corrigo-etd2',100),
      (4,1,'meter',1,NULL,NULL,1,'eastron-sdm120ct',1),
      (5,1,'meter',1,NULL,NULL,10,'eastron-sdm120ct',10),
      (6,1,'sensor',1,NULL,NULL,101,'corrigo-etd2',NULL);
    INSERT INTO public.mesures_rs485 VALUES
      ('2026-12-29T14:00:00Z',1,1000,'CORDON_SMB','10.107.31.4','active_power_w','W'),
      ('2026-12-29T14:00:00Z',10,2000,'CORDON_SMB','10.107.31.4','active_power_w','W');`);
  const pool = { connect: async () => ({ query: (...args) => db.query(...args), release() {} }) };
  let time = Date.parse("2026-12-29T14:01:00Z"), fail = false, data = expected, pause = null, onRead = () => {};
  const reads = [], logs = [], logger = { error: (detail, message) => logs.push({ ...detail, message }) };
  const read = async value => {
    reads.push(value); onRead(); if (pause) await pause;
    if (fail) throw Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
    return { profile: "corrigo-etd2", unitId: value.unitId, data };
  };
  const options = { pool, subnet: "10.107.31", logger, now: () => time, read };
  const collector = createCorrigoHistoryCollector(options);
  await db.exec(`CREATE ROLE corrigo_history_test;
    GRANT USAGE ON SCHEMA public TO corrigo_history_test;
    GRANT SELECT ON public.gtb_objects,public.gtb_buildings TO corrigo_history_test;
    GRANT SELECT,INSERT ON public.mesures_rs485 TO corrigo_history_test;
    SET ROLE corrigo_history_test;`);
  await collector.tick();
  assert.deepEqual(reads, [target]);
  assert.equal(collector.status.sources, 1); assert.equal(collector.status.error, null);
  assert.deepEqual((await db.query("SELECT DISTINCT capteur_id FROM public.mesures_rs485 ORDER BY capteur_id")).rows.map(row => row.capteur_id), [1, 10, 100]);
  const archived = (await db.query("SELECT * FROM public.mesures_rs485 WHERE capteur_id=100 ORDER BY mesure")).rows;
  assert.equal(archived.length, 12);
  assert.ok(archived.every(row => row.site === "CORDON_SMB" && row.waveshare_ip === "10.107.31.4"
    && new Date(row.time).getTime() === time));
  assert.deepEqual(Object.fromEntries(archived.map(row => [row.mesure, row.valeur])), expected);
  assert.equal(archived.find(row => row.mesure === "supply_air_temperature_c").unite, "\u00b0C");
  assert.equal(archived.find(row => row.mesure === "exchanger_signal_v").unite, "V");
  assert.equal(archived.find(row => row.mesure === "exchanger_efficiency_percent").unite, "%");
  await collector.tick();
  await createCorrigoHistoryCollector(options).tick();
  assert.equal(reads.length, 1, "a sequential second worker does not repeat a complete minute");
  await db.exec("RESET ROLE");
  time += 60000;
  let release;
  pause = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { onRead = resolve; });
  const tick = collector.tick(); await started; await collector.tick();
  assert.equal(reads.length, 2, "overlapping ticks do not read the bus twice");
  release(); await tick; pause = null; onRead = () => {};
  fail = true; time += 60000; await collector.tick();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485")).rows[0].n, 26);
  assert.match(collector.status.error, /1 source/); assert.ok(logs.some(row => row.code === "ETIMEDOUT"));
  fail = false; data = { ...expected, outdoor_air_temperature_c: NaN }; time += 60000; await collector.tick();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485")).rows[0].n, 26);
  assert.ok(logs.some(row => row.code === "INVALID_CORRIGO_READING"));
  for (const value of [undefined, 10.1, -0.1]) {
    data = { ...expected, exchanger_signal_v: value }; time += 60000; await collector.tick();
    assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485")).rows[0].n, 26);
    assert.equal(logs.at(-1).code, "INVALID_CORRIGO_READING");
  }
  for (const value of [undefined, 100.1, -0.1, NaN]) {
    data = { ...expected, exchanger_efficiency_percent: value }; time += 60000; await collector.tick();
    assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485")).rows[0].n, 26);
    assert.equal(logs.at(-1).code, "INVALID_CORRIGO_READING");
  }
  data = expected;
  await db.exec("ALTER TABLE public.mesures_rs485 ADD CONSTRAINT failed_field CHECK(mesure <> 'supply_air_flow_m3_h') NOT VALID");
  time += 60000; await collector.tick();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485")).rows[0].n, 26, "a later failed field rolls back earlier inserts");
  await db.exec("ALTER TABLE public.mesures_rs485 DROP CONSTRAINT failed_field");
  await db.exec("UPDATE public.gtb_objects SET history_sensor_id=300 WHERE id IN (2,3)");
  time += 60000; await collector.tick();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485 WHERE capteur_id=300")).rows[0].n, 12);
  assert.equal(reads.at(-1).unitId, 100, "historical ID300 is never used as Modbus Unit ID");
  const count = reads.length;
  await db.exec("INSERT INTO public.gtb_objects VALUES(7,1,'meter',1,NULL,NULL,101,'eastron-sdm120ct',300)");
  time += 60000; await collector.tick();
  assert.equal(reads.length, count); assert.ok(logs.some(row => row.code === "AMBIGUOUS_HISTORY_SOURCE"));
  await db.exec(`DELETE FROM public.gtb_objects WHERE id=7;
    INSERT INTO public.gtb_objects VALUES(8,1,'gateway',NULL,'10.107.35.4',4196,NULL,'',NULL),
      (9,1,'sensor',8,NULL,NULL,100,'corrigo-etd2',400);`);
  time += 60000; await collector.tick();
  assert.ok(reads.every(row => row.host === "10.107.31.4"));
  assert.ok(logs.some(row => row.code === "INVALID_HISTORY_SOURCE"));
  const last = reads.length;
  await db.query(`INSERT INTO public.mesures_rs485 VALUES($1,300,23,'CORDON_SMB','10.107.31.4','supply_air_temperature_c','C')`,
    [new Date(time + 60000).toISOString()]);
  time += 60000; await collector.tick();
  assert.equal(reads.length, last); assert.ok(logs.some(row => row.code === "INCOMPLETE_INTERVAL"));
  time += 60000;
  const legacyTime = new Date(time).toISOString();
  for (const [name, value] of Object.entries(expected).filter(([name]) => !["exchanger_signal_v", "exchanger_efficiency_percent"].includes(name))) {
    await db.query(`INSERT INTO public.mesures_rs485 VALUES($1,300,$2,'CORDON_SMB','10.107.31.4',$3,$4)`,
      [legacyTime, value, name, name.endsWith("_c") ? "\u00b0C" : name.endsWith("_pa") ? "Pa" : name.endsWith("_v") ? "V" : "m3/h"]);
  }
  const previousLogs = logs.length;
  await collector.tick();
  assert.equal(reads.length, last, "an old ten-field interval is not completed with new-time measurements");
  assert.ok(logs.slice(previousLogs).some(row => row.code === "INCOMPLETE_INTERVAL"));
  time += 60000; await collector.tick();
  assert.equal(reads.length, last + 1);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485 WHERE capteur_id=300 AND time=$1",
    [new Date(time).toISOString()])).rows[0].n, 12);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485 WHERE capteur_id=300 AND time=$1",
    [legacyTime])).rows[0].n, 10, "the legacy interval remains unchanged");
  time += 60000;
  const oldY2Time = new Date(time).toISOString();
  for (const [name, value] of Object.entries(expected).filter(([name]) => name !== "exchanger_efficiency_percent")) {
    await db.query(`INSERT INTO public.mesures_rs485 VALUES($1,300,$2,'CORDON_SMB','10.107.31.4',$3,$4)`,
      [oldY2Time, value, name, name.endsWith("_c") ? "\u00b0C" : name.endsWith("_pa") ? "Pa" : name.endsWith("_v") ? "V" : "m3/h"]);
  }
  await collector.tick();
  assert.equal(reads.length, last + 1, "an eleven-field interval is not backfilled with a new-time efficiency");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.mesures_rs485 WHERE capteur_id=300 AND time=$1",
    [oldY2Time])).rows[0].n, 11);
  data = { ...expected, exchanger_efficiency_percent: 0, outdoor_air_temperature_c: 12 };
  time += 60000; await collector.tick();
  const reported = (await db.query("SELECT mesure,valeur FROM public.mesures_rs485 WHERE capteur_id=300 AND time=$1",
    [new Date(time).toISOString()])).rows;
  assert.equal(reported.length, 12);
  assert.equal(reported.find(row => row.mesure === "exchanger_efficiency_percent").valeur, 0,
    "raw reported zero outside calculation conditions is archived unchanged, not replaced or recomputed");
  await collector.close(); await collector.tick(); assert.equal(reads.length, last + 2);
});
test("CORRIGO history is opt-in and reports busy locks, missing configuration and failed database connections", async () => {
  const logger = { error() {} };
  assert.equal(createCorrigoHistoryRuntime({}, {}, logger).status.enabled, false);
  for (const env of [{ CORRIGO_HISTORY_ENABLED: "true" }, { CORRIGO_HISTORY_ENABLED: "TRUE" },
    { CORRIGO_HISTORY_ENABLED: "true", CORRIGO_HISTORY_SUBNET: "999.1.1" }]) {
    assert.equal(createCorrigoHistoryRuntime(env, {}, logger).status.enabled, false);
  }
  const busy = createCorrigoHistoryCollector({ pool: { connect: async () => ({
    query: async () => ({ rows: [{ locked: false }] }), release() {}
  }) }, subnet: "10.107.31", logger, read: () => assert.fail("A busy worker must not read Modbus") });
  await busy.tick(); assert.match(busy.status.error, /autre instance/);
  let calls = 0;
  const broken = createCorrigoHistoryCollector({ pool: { connect: async () => { calls++; throw new Error("DB offline"); } },
    subnet: "10.107.31", logger });
  await broken.tick(); await broken.tick();
  assert.equal(calls, 2); assert.match(broken.status.error, /PostgreSQL/);
});
test("CORRIGO history status is available without triggering a meter read", async context => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  context.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/corrigo-history/status`);
  assert.equal(response.status, 200); assert.equal((await response.json()).enabled, false);
});
test("oversized history catalogues fail before reading any device and report the actual limit", async () => {
  for (const count of [201, 2001]) {
    const collector = createCorrigoHistoryCollector({ subnet: "10.107.31", logger: { error() {} },
      read: () => assert.fail("An oversized catalogue must not read Modbus"),
      pool: { connect: async () => ({
        query: async sql => sql.includes("pg_try_advisory_lock") ? { rows: [{ locked: true }] }
          : sql.includes("SELECT DISTINCT") ? { rows: Array.from({ length: count }, (_, index) => ({
            profile: "corrigo-etd2", site: "CORDON_SMB", host: "10.107.31.4", port: 4196 + index, unit_id: 100, capteur_id: 100 + index
          })) } : { rows: [] },
        release() {}
      }) }
    });
    await collector.tick();
    assert.match(collector.status.error, count === 201 ? /Maximum 200 sources/ : /Maximum 2000 configurations/);
  }
});
