const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ModbusRTU = require("modbus-serial");
const { PGlite } = require("@electric-sql/pglite");
const { readEnergyCounters, readDeviceProfile } = require("../src/modbus");
const { createEnergyCollector, createEnergyRuntime } = require("../src/energy");

const target = { host: "10.107.31.5", port: 4196, unitId: 3, profile: "lettel-mcx4-300ct-m" };
const logger = { error() {} };
function words(value) {
  const bytes = Buffer.alloc(4); bytes.writeFloatBE(value);
  return [bytes.readUInt16BE(0),bytes.readUInt16BE(2)];
}
function mock(context, read) {
  const calls = [];
  context.mock.method(ModbusRTU.prototype, "connectTCP", async (host, options) => calls.push({ host, port: options.port }));
  context.mock.method(ModbusRTU.prototype, "close", () => calls.push({ closed: true }));
  context.mock.method(ModbusRTU.prototype, "readInputRegisters", async function(address, count) {
    calls.push({ address, count, unitId: this.getID() }); return { data: await read(address) };
  });
  for (const method of ["readHoldingRegisters","writeRegister","writeRegisters","writeCoil"]) {
    context.mock.method(ModbusRTU.prototype, method, () => assert.fail("Energy collection is read-only FC04"));
  }
  return calls;
}
test("energy collection reads only total imported kWh and active W, with no extra CT scaling or writes", async context => {
  const calls = mock(context, async address => address === 0x500 ? words(123.5) : words(-500));
  assert.deepEqual(await readEnergyCounters(target), { active_power_w: -500, import_energy_kwh: 123.5 });
  assert.deepEqual(calls.filter(row => row.address !== undefined), [
    { address: 0x32, count: 2, unitId: 3 }, { address: 0x500, count: 2, unitId: 3 }
  ]);
  const east = mock(context, async address => address === 0x48 ? words(0) : words(20));
  assert.deepEqual(await readEnergyCounters({ ...target, profile: "eastron-sdm120ct" }), { active_power_w: 20, import_energy_kwh: 0 });
  assert.deepEqual(east.filter(row => row.address !== undefined).map(row => row.address), [12,72]);
  await assert.rejects(readEnergyCounters({ ...target, profile: "ts85-b" }), /Invalid energy/);
});
test("invalid counter values fail and release the Modbus connection", async context => {
  const calls = mock(context, async () => [0x7fc0,0]);
  await assert.rejects(readEnergyCounters(target), /Invalid energy/);
  assert.deepEqual(calls.at(-1), { closed: true });
  context.mock.method(ModbusRTU.prototype, "readInputRegisters", async () => ({ data: words(-1) }));
  await assert.rejects(readEnergyCounters(target), /Invalid energy/);
});
test("background collection and live profile reads share gateway serialization", async context => {
  let release;
  const barrier = new Promise(resolve => { release=resolve; });
  const calls = mock(context, async address => { if (address===0x32) await barrier; return words(0); });
  const first = readEnergyCounters(target), second = readDeviceProfile({ ...target, unitId: 4 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(row => row.host).length, 1);
  release(); await Promise.all([first,second]);
  assert.equal(calls.filter(row => row.host).length, 2);
  const closeIndex = calls.findIndex(row => row.closed), secondConnect = calls.findLastIndex(row => row.host);
  assert.ok(closeIndex < secondConnect);
});
test("collector persists each physical source once, records failed intervals and enforces subnet and source identity", async context => {
  const db=new PGlite(); context.after(()=>db.close());
  await db.exec(`CREATE TABLE public.gtb_objects(id int,building_id int,kind text,utility text,gateway_id int,
    host inet,port int,unit_id int,profile text);
    INSERT INTO public.gtb_objects VALUES
      (1,1,'gateway','none',NULL,'10.107.31.5',4196,NULL,''),
      (2,1,'meter','electricity',1,NULL,NULL,3,'lettel-mcx4-300ct-m'),
      (3,1,'sensor','electricity',1,NULL,NULL,3,'lettel-mcx4-300ct-m'),
      (4,1,'gateway','none',NULL,'10.107.35.5',4196,NULL,''),
      (5,1,'meter','electricity',4,NULL,NULL,3,'lettel-mcx4-300ct-m'),
      (6,1,'sensor','none',1,NULL,NULL,10,'lettel-mcx4-300ct-m');`);
  await db.exec(readFileSync(join(__dirname,"..","database","018_energy_collection.sql"),"utf8"));
  const pool={connect:async()=>({query:(...args)=>db.query(...args),release(){}})};
  let time=Date.parse("2026-12-28T14:00:00Z"), failed=false;
  const reads=[];
  const collector=createEnergyCollector({pool,subnet:"10.107.31",logger,now:()=>time,read:async target=>{
    reads.push(target); if(failed)throw new Error("timeout");
    return {active_power_w:0,import_energy_kwh:120};
  }});
  await collector.tick(); assert.equal(reads.length,1);
  assert.deepEqual(reads[0],target);
  let rows=(await db.query("SELECT * FROM public.gtb_energy_readings")).rows;
  assert.equal(rows.length,1); assert.equal(rows[0].import_energy_kwh,120);
  assert.match(collector.status.error,/1 compteur/);
  await collector.tick(); assert.equal(reads.length,1, "a completed reading in this minute is not repeated by another tick");
  failed=true;time+=60000;await collector.tick();
  rows=(await db.query("SELECT * FROM public.gtb_energy_readings ORDER BY time")).rows;
  assert.equal(rows.length,2);assert.equal(rows[1].import_energy_kwh,null);assert.match(rows[1].error,/indisponible/);
  await db.exec("UPDATE public.gtb_objects SET unit_id=4 WHERE id IN (2,3)");
  failed=false;time+=60000;await collector.tick();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.gtb_energy_sources")).rows[0].n,2);
  assert.equal(reads.at(-1).unitId,4);
  const busy=createEnergyCollector({pool:{connect:async()=>({query:async()=>({rows:[{locked:false}]}),release(){}})},subnet:"10.107.31",logger,read:()=>assert.fail("Second worker must not read")});
  await busy.tick();assert.match(busy.status.error,/autre instance/);
  assert.equal(createEnergyRuntime({}, {}, logger).status.enabled,false);
  assert.equal(createEnergyRuntime({ENERGY_COLLECTION_ENABLED:"true"}, {}, logger).status.enabled,false);
});
