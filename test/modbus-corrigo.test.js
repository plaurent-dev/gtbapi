const { test } = require("node:test");
const assert = require("node:assert/strict");
const ModbusRTU = require("modbus-serial");
const { PROFILE_DEFINITIONS, readDeviceProfile } = require("../src/modbus");
const app = require("../src/app");
app.locals.profileInventoryPool = null;

const params = { host: "10.107.31.4", port: 4196, profile: "corrigo-etd2" };
const input = { 0: 0xff9b, 6: 215, 8: 198, 18: 327, 14: 4200, 15: 3900,
  12: 1234, 13: 987, 118: 75, 119: 95, 1: 753, 120: 0 };
const discrete = { 183: true, 37: 1, 32: false, 33: 0, 41: false, 60: true, 56: false, 54: false,
  7: true, 13: false, 27: true };
const holding = { 610: 3, 515: 2, 882: 1 };
const expectedCalls = [
  ...[6, 8, 0, 18, 14, 15, 12, 13, 118, 119, 1, 120].map(address => ({ fn: 4, address, count: 1 })),
  ...[183, 37, 32, 33, 41, 60, 56, 54, 7, 13, 27].map(address => ({ fn: 2, address, count: 1 })),
  ...[610, 515, 882].map(address => ({ fn: 3, address, count: 1 }))
];

function controller(context, overrides = {}) {
  const calls = [];
  context.mock.method(ModbusRTU.prototype, "connectTCP", async (host, options) => {
    calls.push({ fn: "connect", host, port: options.port });
  });
  context.mock.method(ModbusRTU.prototype, "close", () => { calls.push({ fn: "close" }); });
  for (const [method, fn, registers] of [
    ["readInputRegisters", 4, input], ["readDiscreteInputs", 2, discrete], ["readHoldingRegisters", 3, holding]
  ]) {
    context.mock.method(ModbusRTU.prototype, method, async function (address, count) {
      calls.push({ fn, unitId: this.getID(), address, count });
      assert.equal(count, 1);
      assert.ok(Object.hasOwn(registers, address), `Unexpected FC${fn} address ${address}`);
      if (overrides.read) return overrides.read(fn, address, registers[address]);
      return { data: [registers[address]] };
    });
  }
  for (const method of ["readCoils", "writeCoil", "writeCoils", "writeRegister", "writeRegisters"]) {
    context.mock.method(ModbusRTU.prototype, method, () => assert.fail(`CORRIGO must never call ${method}`));
  }
  return calls;
}

test("CORRIGO reads only FC02/03/04 with exact zero-based addresses and defaults to Unit ID 100", async context => {
  const calls = controller(context);
  const result = await readDeviceProfile(params);
  assert.deepEqual(result, { profile: params.profile, unitId: 100, data: {
    supply_air_temperature_c: 21.5, extract_air_temperature_c: 19.8, outdoor_air_temperature_c: -10.1,
    water_coil_temperature_c: 32.7, supply_air_flow_m3_h: 4200, extract_air_flow_m3_h: 3900,
    supply_duct_pressure_pa: 123.4, extract_duct_pressure_pa: 98.7,
    heating_valve_signal_v: 7.5, exchanger_signal_v: 9.5, exchanger_efficiency_percent: 75.3, cooling_valve_signal_v: 0,
    alarm_any: 1, alarm_filter: 1, alarm_supply_fan: 0, alarm_extract_fan: 0, alarm_fire: 0,
    alarm_heat_exchanger: 1, alarm_frost: 0, alarm_electric_heater_overheat: 0,
    high_speed_override: 1, boost_override: 0, heat_exchanger_running: 1,
    cav_command: 3, vav_command: 2, cop_command: 1
  } });
  assert.deepEqual(calls, [
    { fn: "connect", host: params.host, port: params.port },
    ...expectedCalls.map(call => ({ ...call, unitId: 100 })), { fn: "close" }
  ]);
  assert.equal(PROFILE_DEFINITIONS[params.profile].canChangeUnitId, undefined);
  assert.equal(PROFILE_DEFINITIONS[params.profile].canWriteRelay, undefined);
});

test("CORRIGO exchanger Y2 uses FC04/PDU119, preserves 10 V and rejects values outside its scale", async context => {
  for (const raw of [100, 101, 65535]) {
    const calls = controller(context, { read: async (fn, address, value) => ({
      data: [fn === 4 && address === 119 ? raw : value]
    }) });
    if (raw === 100) assert.equal((await readDeviceProfile(params)).data.exchanger_signal_v, 10);
    else await assert.rejects(readDeviceProfile(params), /CORRIGO invalide : exchanger_signal_v/);
    assert.deepEqual(calls.at(-1), { fn: "close" });
    context.mock.restoreAll();
  }
  const calls = controller(context, { read: async (fn, address, value) => {
    if (fn === 4 && address === 119) throw new Error("Illegal data address");
    return { data: [value] };
  } });
  await assert.rejects(readDeviceProfile(params), /Illegal data address/);
  assert.equal(calls.filter(call => call.fn === 2).length, 0);
  assert.deepEqual(calls.at(-1), { fn: "close" });
});

test("CORRIGO efficiency reads FC04/PDU1 with scale 10, preserves bounds and fails explicitly on an unsupported point", async context => {
  for (const raw of [0, 1000, 1001, 65535]) {
    const calls = controller(context, { read: async (fn, address, value) => ({
      data: [fn === 4 && address === 1 ? raw : value]
    }) });
    if (raw <= 1000) assert.equal((await readDeviceProfile(params)).data.exchanger_efficiency_percent, raw / 10);
    else await assert.rejects(readDeviceProfile(params), /CORRIGO invalide : exchanger_efficiency_percent/);
    assert.deepEqual(calls.at(-1), { fn: "close" });
    context.mock.restoreAll();
  }
  const calls = controller(context, { read: async (fn, address, value) => {
    if (fn === 4 && address === 1) throw new Error("Illegal data address");
    return { data: [value] };
  } });
  await assert.rejects(readDeviceProfile(params), /Illegal data address/);
  assert.deepEqual(calls.at(-1), { fn: "close" });
});

test("CORRIGO preserves zero and supports an explicitly selected gateway and Unit ID", async context => {
  const calls = controller(context, { read: async () => ({ data: [0] }) });
  const result = await readDeviceProfile({ ...params, host: "10.107.31.25", port: 502, unitId: 12 });
  assert.equal(result.unitId, 12);
  assert.ok(Object.values(result.data).every(value => value === 0));
  assert.deepEqual(calls[0], { fn: "connect", host: "10.107.31.25", port: 502 });
  assert.ok(calls.filter(call => typeof call.fn === "number").every(call => call.unitId === 12));
});

for (const [name, result] of [
  ["empty", []], ["extra register", [0, 1]], ["string", ["215"]], ["negative", [-1]],
  ["too large", [65536]], ["fractional", [1.5]], ["non-finite", [NaN]]
]) {
  test(`CORRIGO rejects ${name} register responses without partial success`, async context => {
    const calls = controller(context, { read: async () => ({ data: result }) });
    await assert.rejects(readDeviceProfile(params), /Reponse CORRIGO invalide/);
    assert.deepEqual(calls.at(-1), { fn: "close" });
  });
}

for (const bit of [undefined, 2, "false", null]) {
  test(`CORRIGO rejects invalid discrete status ${String(bit)}`, async context => {
    const calls = controller(context, { read: async (fn, _address, value) => ({ data: [fn === 2 ? bit : value] }) });
    await assert.rejects(readDeviceProfile(params), /CORRIGO invalide : alarm_any/);
    assert.deepEqual(calls.at(-1), { fn: "close" });
  });
}

test("CORRIGO stops and closes on an unsupported point or communication error without inventing normal alarms", async context => {
  const calls = controller(context, { read: async (fn, _address, value) => {
    if (fn === 2) throw new Error("Illegal data address");
    return { data: [value] };
  } });
  await assert.rejects(readDeviceProfile(params), /Illegal data address/);
  assert.equal(calls.filter(call => call.fn === 2).length, 1);
  assert.equal(calls.filter(call => call.fn === 3).length, 0);
  assert.deepEqual(calls.at(-1), { fn: "close" });
});

test("HTTP advertises CORRIGO as read-only, preserves the target and refuses writing routes", async context => {
  const calls = controller(context);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  context.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/meter`;
  const profiles = await (await fetch(`${base}/profiles`)).json();
  const profile = profiles.profiles.find(row => row.name === params.profile);
  assert.equal(profile.defaultUnitId, 100);
  assert.equal(profile.canChangeUnitId, false);
  assert.equal(profile.canWriteRelay, undefined);
  assert.equal(profile.fields.filter(field => field.type === "discrete").length, 11);
  const response = await fetch(`${base}/read-profile?host=10.107.31.4&port=4196&unitId=100&profile=corrigo-etd2`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.target, { host: params.host, port: 4196, unitId: 100 });
  assert.equal(result.data.alarm_filter, 1);
  assert.equal(result.data.supply_air_flow_m3_h, 4200);
  assert.equal(result.data.exchanger_signal_v, 9.5);
  assert.equal(result.data.exchanger_efficiency_percent, 75.3);
  assert.ok(Number.isFinite(Date.parse(result.timestamp)));
  const before = calls.length;
  for (const [route, body] of [
    ["write-relay", { ...params, unitId: 100, relay: 1, state: true, commandConfirmed: true }],
    ["change-unitid", { ...params, unitId: 100, newUnitId: 101, setupConfirmed: true }]
  ]) {
    const denied = await fetch(`${base}/${route}`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(denied.status, 400);
  }
  assert.equal(calls.length, before);
});
