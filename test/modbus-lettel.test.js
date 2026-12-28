const { test } = require("node:test");
const assert = require("node:assert/strict");
const ModbusRTU = require("modbus-serial");
const { readDeviceProfile } = require("../src/modbus");
const app = require("../src/app");

const target = { host: "10.107.31.5", port: 4196, unitId: 3, profile: "lettel-mcx4-300ct-m" };
const registers = [
  ["voltage_l1_v", 0x0000], ["voltage_l2_v", 0x0002], ["voltage_l3_v", 0x0004],
  ["current_l1_a", 0x0006], ["current_l2_a", 0x0008], ["current_l3_a", 0x000a],
  ["active_power_l1_w", 0x000c], ["active_power_l2_w", 0x000e], ["active_power_l3_w", 0x0010],
  ["reactive_power_l1_var", 0x0012], ["reactive_power_l2_var", 0x0014], ["reactive_power_l3_var", 0x0016],
  ["apparent_power_l1_va", 0x0018], ["apparent_power_l2_va", 0x001a], ["apparent_power_l3_va", 0x001c],
  ["power_factor_l1", 0x001e], ["power_factor_l2", 0x0020], ["power_factor_l3", 0x0022],
  ["voltage_l1_l2_v", 0x002a], ["voltage_l2_l3_v", 0x002c], ["voltage_l3_l1_v", 0x002e],
  ["frequency_hz", 0x0030], ["active_power_w", 0x0032], ["reactive_power_var", 0x0034],
  ["apparent_power_va", 0x0036], ["power_factor", 0x0038], ["total_current_a", 0x003c],
  ["voltage_v", 0x003e], ["current_a", 0x0042], ["neutral_current_a", 0x0044],
  ["import_energy_kwh", 0x0500], ["export_energy_kwh", 0x0502], ["total_energy_kwh", 0x0504],
  ["import_reactive_energy_kvarh", 0x0508], ["export_reactive_energy_kvarh", 0x050a],
  ["total_reactive_energy_kvarh", 0x050c], ["apparent_energy_kvah", 0x0510]
];
function device(context, read) {
  const calls = [];
  context.mock.method(ModbusRTU.prototype, "connectTCP", async (host, options) => calls.push({ type: "connect", host, port: options.port }));
  context.mock.method(ModbusRTU.prototype, "close", () => calls.push({ type: "close" }));
  context.mock.method(ModbusRTU.prototype, "readInputRegisters", async function (address, count) {
    calls.push({ type: "input", address, count, unitId: this.getID() });
    return { data: await read(address, count) };
  });
  for (const method of ["readHoldingRegisters", "readCoils", "readDiscreteInputs", "writeRegister", "writeRegisters", "writeCoil"]) {
    context.mock.method(ModbusRTU.prototype, method, () => assert.fail(`Read-only FC04 LETTEL must not call ${method}`));
  }
  return calls;
}
function float(value) {
  const bytes = Buffer.alloc(4); bytes.writeFloatBE(value);
  return [bytes.readUInt16BE(0), bytes.readUInt16BE(2)];
}
test("LETTEL uses the manufacturer's zero-based FC04 addresses and big-endian example with no duplicate CT scaling", async context => {
  const expected = Object.fromEntries(registers.map(([name]) => [name, name.startsWith("reactive_power") ? -125.5 : 0]));
  Object.assign(expected, { voltage_l1_v: 230.2, frequency_hz: 50, power_factor: 0.875,
    import_energy_kwh: 123456.75, export_energy_kwh: 0, total_energy_kwh: 123456.75 });
  const words = new Map(registers.map(([name, address]) => [address, float(expected[name])]));
  words.set(0, [0x4366, 0x3334]); // Official example, MCX4 table p.17: 230.2 V.
  const calls = device(context, async (address, count) => {
    assert.equal(count, 2); assert.ok(words.has(address), `Unexpected register ${address}`);
    return words.get(address);
  });
  const result = await readDeviceProfile(target);
  assert.equal(result.profile, target.profile); assert.equal(result.unitId, 3);
  assert.equal(Object.keys(result.data).length, 37);
  for (const [name, value] of Object.entries(expected)) assert.ok(Math.abs(result.data[name] - value) < 0.0001, name);
  assert.deepEqual(calls, [{ type: "connect", host: target.host, port: 4196 },
    ...registers.map(([, address]) => ({ type: "input", address, count: 2, unitId: 3 })), { type: "close" }]);
});
for (const [name, data] of [
  ["missing register", [0]], ["extra register", [0, 0, 0]], ["string", ["0", 0]], ["negative word", [-1, 0]],
  ["overflow", [65536, 0]], ["fraction", [1.5, 0]], ["NaN", [0x7fc0, 0]], ["infinite float", [0x7f80, 0]]
]) test(`LETTEL rejects ${name} with no partial result`, async context => {
  const calls = device(context, async address => address === 0x0030 ? data : [0, 0]);
  await assert.rejects(readDeviceProfile(target), /LETTEL/);
  assert.deepEqual(calls.at(-1), { type: "close" });
});
test("LETTEL communication errors propagate and always close the connection", async context => {
  const calls = device(context, async () => { throw new Error("LETTEL timeout"); });
  await assert.rejects(readDeviceProfile(target), /LETTEL timeout/);
  assert.deepEqual(calls.at(-1), { type: "close" });
});
test("HTTP advertises the new read-only profile and reads gateway 10.107.31.5 Unit ID3", async context => {
  const previous = app.locals.profileInventoryPool; app.locals.profileInventoryPool = null;
  context.after(() => { app.locals.profileInventoryPool = previous; });
  const calls = device(context, async () => [0, 0]);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  context.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/meter`;
  const profiles = await (await fetch(`${base}/profiles`)).json();
  const profile = profiles.profiles.find(row => row.name === target.profile);
  assert.equal(profile.defaultUnitId, 1, "factory default is not the user's configured Unit ID");
  assert.equal(profile.canChangeUnitId, false); assert.equal(profile.canWriteRelay, undefined);
  assert.deepEqual(profile.fields.map(row => [row.name, row.address]), registers);
  const query = new URLSearchParams({ host: target.host, port: target.port, unitId: 3, profile: target.profile });
  const response = await fetch(`${base}/read-profile?${query}`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.target, { host: target.host, port: 4196, unitId: 3 });
  assert.ok(Object.values(result.data).every(value => value === 0));
  assert.ok(calls.filter(row => row.type === "input").every(row => row.unitId === 3));
});
