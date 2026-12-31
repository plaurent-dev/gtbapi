const ModbusRTU = require("modbus-serial");
const config = require("./config");
const { setTimeout: delay } = require("node:timers/promises");

const REGISTER_DEFINITION = [
  { address: 0x00, name: "serial_number", count: 1 },
  { address: 0x16, name: "intensity", count: 2 },
  { address: 0x3c, name: "seconds_minutes", count: 1 },
  { address: 0x3d, name: "days_weeks", count: 1 },
  { address: 0x3e, name: "date_month", count: 1 },
  { address: 0x3f, name: "year", count: 1 }
];

const PROFILE_DEFINITIONS = {
  "stm8-4relay": {
    defaultUnitId: 1,
    canWriteRelay: true,
    canReadDigitalInputs: true,
    fields: Array.from({ length: 4 }, (_, address) => ({
      name: `relay_${address + 1}`, type: "coil", address, count: 1, decode: "bit"
    }))
  },
  "polier-mm80lmzmod": {
    defaultUnitId: 91,
    fields: [
      { name: "serial_number", type: "holding", address: 0x00, count: 1, decode: "uint16" },
      { name: "intensity", type: "holding", address: 0x16, count: 2, decode: "float32be" },
      { name: "seconds_minutes", type: "holding", address: 0x3c, count: 1, decode: "seconds_minutes_bcd" },
      { name: "days_weeks", type: "holding", address: 0x3d, count: 1, decode: "day_month_bcd" },
      { name: "date_month", type: "holding", address: 0x3e, count: 1, decode: "day_month_bcd" },
      { name: "year", type: "holding", address: 0x3f, count: 1, decode: "year_bcd" }
    ]
  },
  "eastron-sdm120ct": {
    defaultUnitId: 1,
    canChangeUnitId: true,
    fields: [
      { name: "device_address", type: "holding", address: 0x0014, count: 2, decode: "float32be" },
      { name: "voltage_v", type: "input", address: 0x0000, count: 2, decode: "float32be" },
      { name: "current_a", type: "input", address: 0x0006, count: 2, decode: "float32be" },
      { name: "active_power_w", type: "input", address: 0x000c, count: 2, decode: "float32be" },
      { name: "power_factor", type: "input", address: 0x001e, count: 2, decode: "float32be" },
      { name: "frequency_hz", type: "input", address: 0x0046, count: 2, decode: "float32be" },
      { name: "import_energy_kwh", type: "input", address: 0x0048, count: 2, decode: "float32be" },
      { name: "export_energy_kwh", type: "input", address: 0x004a, count: 2, decode: "float32be" },
      { name: "total_energy_kwh", type: "input", address: 0x0156, count: 2, decode: "float32be" }
    ]
  },
  "lettel-mcx4-300ct-m": {
    defaultUnitId: 1,
    // LETTEL MCX4_table_modbus_fr.pdf, pp. 1-4 and 17: FC04, PDU addresses, float32 high word first.
    fields: [
      ...[
        ["voltage", "v", 0x0000], ["current", "a", 0x0006],
        ["active_power", "w", 0x000c], ["reactive_power", "var", 0x0012],
        ["apparent_power", "va", 0x0018], ["power_factor", "", 0x001e]
      ].flatMap(([name, unit, address]) => [1, 2, 3].map(phase => ({
        name: `${name}_l${phase}${unit ? `_${unit}` : ""}`,
        type: "input", address: address + (phase - 1) * 2, count: 2, decode: "float32be"
      }))),
      ...[
        ["voltage_l1_l2_v", 0x002a], ["voltage_l2_l3_v", 0x002c], ["voltage_l3_l1_v", 0x002e],
        ["frequency_hz", 0x0030], ["active_power_w", 0x0032], ["reactive_power_var", 0x0034],
        ["apparent_power_va", 0x0036], ["power_factor", 0x0038], ["total_current_a", 0x003c],
        ["voltage_v", 0x003e], ["current_a", 0x0042], ["neutral_current_a", 0x0044],
        ["import_energy_kwh", 0x0500], ["export_energy_kwh", 0x0502], ["total_energy_kwh", 0x0504],
        ["import_reactive_energy_kvarh", 0x0508], ["export_reactive_energy_kvarh", 0x050a],
        ["total_reactive_energy_kvarh", 0x050c], ["apparent_energy_kvah", 0x0510]
      ].map(([name, address]) => ({ name, type: "input", address, count: 2, decode: "float32be" }))
    ]
  },
  "ts85-b": {
    defaultUnitId: 1,
    fields: [
      { name: "temperature_c", type: "holding", address: 0x0000, count: 1, decode: "int16_tenths" },
      { name: "humidity_percent", type: "holding", address: 0x0001, count: 1, decode: "uint16_tenths" },
      { name: "co2_ppm", type: "holding", address: 0x0002, count: 1, decode: "uint16" }
    ]
  },
  "corrigo-etd2": {
    defaultUnitId: 100,
    // NT-50897200-CAD-O-INTEGRAL-ETD2-FR-260325, pp. 90-92: point N -> PDU N-1.
    fields: [
      { name: "supply_air_temperature_c", type: "input", address: 6, count: 1, decode: "int16_tenths" },
      { name: "extract_air_temperature_c", type: "input", address: 8, count: 1, decode: "int16_tenths" },
      { name: "outdoor_air_temperature_c", type: "input", address: 0, count: 1, decode: "int16_tenths" },
      { name: "water_coil_temperature_c", type: "input", address: 18, count: 1, decode: "int16_tenths" },
      { name: "supply_air_flow_m3_h", type: "input", address: 14, count: 1, decode: "uint16" },
      { name: "extract_air_flow_m3_h", type: "input", address: 15, count: 1, decode: "uint16" },
      { name: "supply_duct_pressure_pa", type: "input", address: 12, count: 1, decode: "uint16_tenths" },
      { name: "extract_duct_pressure_pa", type: "input", address: 13, count: 1, decode: "uint16_tenths" },
      { name: "heating_valve_signal_v", type: "input", address: 118, count: 1, decode: "uint16_tenths" },
      // Regin Corrigo ventilation 3.0 p.18 / 3.6 p.20: Cor_ExchCV1, point 120, scale 10.
      { name: "exchanger_signal_v", type: "input", address: 119, count: 1, decode: "uint16_tenths" },
      // Regin Corrigo 3.6 p.13 (scale 10 p.8): Cor_Efficiency, point 30002.
      { name: "exchanger_efficiency_percent", type: "input", address: 1, count: 1, decode: "uint16_tenths" },
      { name: "cooling_valve_signal_v", type: "input", address: 120, count: 1, decode: "uint16_tenths" },
      ...[
        ["alarm_any", 184], ["alarm_filter", 38], ["alarm_supply_fan", 33],
        ["alarm_extract_fan", 34], ["alarm_fire", 42], ["alarm_heat_exchanger", 61],
        ["alarm_frost", 57], ["alarm_electric_heater_overheat", 55],
        ["high_speed_override", 8], ["boost_override", 14], ["heat_exchanger_running", 28]
      ].map(([name, point]) => ({ name, type: "discrete", address: point - 1, count: 1, decode: "bit" })),
      { name: "cav_command", type: "holding", address: 610, count: 1, decode: "uint16" },
      { name: "vav_command", type: "holding", address: 515, count: 1, decode: "uint16" },
      { name: "cop_command", type: "holding", address: 882, count: 1, decode: "uint16" }
    ]
  },
  "tuf-2000m": {
    defaultUnitId: 1,
    fields: [
      { name: "flow_rate_m3_h", type: "holding", address: 0, count: 2, decode: "float32be" },
      { name: "energy_flow_rate_gj_h", type: "holding", address: 2, count: 2, decode: "float32be" },
      { name: "velocity_m_s", type: "holding", address: 4, count: 2, decode: "float32be" },
      { name: "fluid_sound_speed_m_s", type: "holding", address: 6, count: 2, decode: "float32be" },
      { name: "net_total_m3", type: "holding", address: 112, count: 2, decode: "float32be" },
      { name: "positive_total_m3", type: "holding", address: 114, count: 2, decode: "float32be" },
      { name: "negative_total_m3", type: "holding", address: 116, count: 2, decode: "float32be" },
      { name: "net_energy_gj", type: "holding", address: 118, count: 2, decode: "float32be" },
      { name: "positive_energy_gj", type: "holding", address: 120, count: 2, decode: "float32be" },
      { name: "negative_energy_gj", type: "holding", address: 122, count: 2, decode: "float32be" },
      { name: "flow_today_m3", type: "holding", address: 124, count: 2, decode: "float32be" },
      { name: "flow_this_month_m3", type: "holding", address: 126, count: 2, decode: "float32be" },
      { name: "temperature_1_c", type: "holding", address: 32, count: 2, decode: "float32be" },
      { name: "temperature_2_c", type: "holding", address: 34, count: 2, decode: "float32be" },
      { name: "error_code", type: "holding", address: 71, count: 1, decode: "uint16" },
      { name: "working_step_signal_quality", type: "holding", address: 91, count: 1, decode: "uint16" },
      { name: "flow_rate_unit_code", type: "holding", address: 1436, count: 1, decode: "uint16" },
      { name: "totalizer_unit_code", type: "holding", address: 1437, count: 1, decode: "uint16" },
      { name: "totalizer_multiplier", type: "holding", address: 1438, count: 1, decode: "uint16" },
      { name: "energy_multiplier", type: "holding", address: 1439, count: 1, decode: "uint16" },
      { name: "energy_rate_unit_code", type: "holding", address: 1440, count: 1, decode: "uint16" },
      { name: "device_address", type: "holding", address: 1441, count: 1, decode: "uint16" }
    ]
  }
};

function decodeBcdByte(byte) {
  const tens = (byte >> 4) & 0x0f;
  const ones = byte & 0x0f;
  return tens * 10 + ones;
}

function decodeSecondsMinutes(raw) {
  const high = (raw >> 8) & 0xff;
  const low = raw & 0xff;
  return {
    seconds: decodeBcdByte(high),
    minutes: decodeBcdByte(low)
  };
}

function decodeDayMonth(raw) {
  const high = (raw >> 8) & 0xff;
  const low = raw & 0xff;
  return {
    high: decodeBcdByte(high),
    low: decodeBcdByte(low)
  };
}

function decodeYear(raw) {
  const high = (raw >> 8) & 0xff;
  const yy = decodeBcdByte(high);
  return 2000 + yy;
}

function decodeFloat32BE(highReg, lowReg) {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt16BE(highReg, 0);
  buffer.writeUInt16BE(lowReg, 2);
  return buffer.readFloatBE(0);
}

function decodeRegisterValue(definition, registers) {
  if (definition.count === 2) {
    return decodeFloat32BE(registers[0], registers[1]);
  }

  const raw = registers[0];

  if (definition.address === 0x3c) {
    return decodeSecondsMinutes(raw);
  }

  if (definition.address === 0x3f) {
    return decodeYear(raw);
  }

  if (definition.address === 0x3d || definition.address === 0x3e) {
    return decodeDayMonth(raw);
  }

  return raw;
}

function decodeByType(decode, registers) {
  if (decode === "uint16") {
    return registers[0];
  }

  if (decode === "int16_tenths") {
    const raw = registers[0];
    return (raw >= 0x8000 ? raw - 0x10000 : raw) / 10;
  }

  if (decode === "uint16_tenths") {
    return registers[0] / 10;
  }

  if (decode === "float32be") {
    return decodeFloat32BE(registers[0], registers[1]);
  }

  if (decode === "seconds_minutes_bcd") {
    return decodeSecondsMinutes(registers[0]);
  }

  if (decode === "day_month_bcd") {
    return decodeDayMonth(registers[0]);
  }

  if (decode === "year_bcd") {
    return decodeYear(registers[0]);
  }

  throw new Error(`Unsupported decode type: ${decode}`);
}

const gatewayReads = new Map();
async function withClient(host, port, unitId, timeoutMs, fn) {
  const key = `${host}:${port}`, previous = gatewayReads.get(key) || Promise.resolve();
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  gatewayReads.set(key, waiting);
  await previous;
  let client;
  try {
    client = new ModbusRTU();
    await client.connectTCP(host, { port });
    client.setID(unitId);
    client.setTimeout(timeoutMs);
    return await fn(client);
  } finally {
    try {
      client?.close();
    } catch (_err) {
      // Ignore close errors.
    }
    release();
    if (gatewayReads.get(key) === waiting) gatewayReads.delete(key);
  }
}

async function readMeter({ host, port = config.MODBUS_PORT, unitId = config.MODBUS_UNIT_ID, timeoutMs = config.MODBUS_TIMEOUT_MS }) {
  if (!host) {
    throw new Error("Modbus host is required");
  }

  return withClient(host, port, unitId, timeoutMs, async (client) => {
    const payload = {};

    for (const definition of REGISTER_DEFINITION) {
      const data = await client.readHoldingRegisters(definition.address, definition.count);
      payload[definition.name] = decodeRegisterValue(definition, data.data);
    }

    return payload;
  });
}

async function probeMeter({ host, port = config.MODBUS_PORT, unitId = config.MODBUS_UNIT_ID, timeoutMs = config.MODBUS_TIMEOUT_MS }) {
  return withClient(host, port, unitId, timeoutMs, async (client) => {
    const data = await client.readHoldingRegisters(0x00, 1);
    return data.data[0];
  });
}

async function discoverUnitIds({
  host,
  port = config.MODBUS_PORT,
  fromUnitId = 1,
  toUnitId = 247,
  timeoutMs = 400,
  probe = "both"
}) {
  if (!host) {
    throw new Error("Modbus host is required");
  }

  if (fromUnitId > toUnitId) {
    throw new Error("Invalid unit ID range: fromUnitId must be <= toUnitId");
  }

  const client = new ModbusRTU();
  const found = [];

  try {
    await client.connectTCP(host, { port });
    client.setTimeout(timeoutMs);

    for (let unitId = fromUnitId; unitId <= toUnitId; unitId += 1) {
      client.setID(unitId);

      if (probe === "holding" || probe === "both") {
        try {
          const data = await client.readHoldingRegisters(0x00, 1);
          found.push({
            unitId,
            method: "holding",
            address: 0,
            value: data.data
          });
          continue;
        } catch (_err) {
          // Try next probe type.
        }
      }

      if (probe === "input" || probe === "both") {
        try {
          const data = await client.readInputRegisters(0x00, 2);
          found.push({
            unitId,
            method: "input",
            address: 0,
            value: data.data
          });
        } catch (_err) {
          // No response for this unit ID.
        }
      }
    }

    return found;
  } finally {
    try {
      client.close();
    } catch (_err) {
      // Ignore close errors.
    }
  }
}

async function readRawRegisters({
  host,
  port = config.MODBUS_PORT,
  unitId,
  type = "holding",
  address = 0,
  count = 1,
  timeoutMs = config.MODBUS_TIMEOUT_MS
}) {
  if (!host) {
    throw new Error("Modbus host is required");
  }

  if (!unitId) {
    throw new Error("Modbus unitId is required");
  }

  return withClient(host, port, unitId, timeoutMs, async (client) => {
    if (type === "holding") {
      const data = await client.readHoldingRegisters(address, count);
      return data.data;
    }

    if (type === "input") {
      const data = await client.readInputRegisters(address, count);
      return data.data;
    }

    throw new Error("Unsupported register type. Use 'holding' or 'input'.");
  });
}

async function readProfileFields({
  host,
  profile,
  port = config.MODBUS_PORT,
  unitId,
  timeoutMs = config.MODBUS_TIMEOUT_MS
}, fields) {
  if (!host) {
    throw new Error("Modbus host is required");
  }

  const profileDef = PROFILE_DEFINITIONS[profile];
  if (!profileDef) {
    throw new Error(`Unknown profile: ${profile}`);
  }

  const resolvedUnitId = unitId ?? profileDef.defaultUnitId;

  return withClient(host, port, resolvedUnitId, timeoutMs, async (client) => {
    const output = {};

    for (const field of fields || profileDef.fields) {
      let readResult;
      if (field.type === "holding") {
        readResult = await client.readHoldingRegisters(field.address, field.count);
      } else if (field.type === "input") {
        readResult = await client.readInputRegisters(field.address, field.count);
      } else if (field.type === "coil") {
        readResult = await client.readCoils(field.address, field.count);
      } else if (field.type === "discrete") {
        readResult = await client.readDiscreteInputs(field.address, field.count);
      } else {
        throw new Error(`Unsupported field type: ${field.type}`);
      }

      if (field.decode === "bit") {
        const bit = readResult.data?.[0];
        if (![true, false, 0, 1].includes(bit)) throw new Error(field.type === "discrete"
          ? `Reponse CORRIGO invalide : ${field.name}` : "Etat de relais invalide");
        output[field.name] = Number(bit);
      } else {
        if (["corrigo-etd2", "lettel-mcx4-300ct-m"].includes(profile) && (!Array.isArray(readResult.data) || readResult.data.length !== field.count
          || readResult.data.some(value => !Number.isInteger(value) || value < 0 || value > 65535))) {
          throw new Error(`Reponse ${profile === "corrigo-etd2" ? "CORRIGO" : "LETTEL"} invalide : ${field.name}`);
        }
        output[field.name] = decodeByType(field.decode, readResult.data);
        if (profile === "corrigo-etd2" && field.name === "exchanger_signal_v" && output[field.name] > 10) {
          throw new Error(`Reponse CORRIGO invalide : ${field.name} (signal attendu entre 0 et 10 V)`);
        }
        if (profile === "corrigo-etd2" && field.name === "exchanger_efficiency_percent" && output[field.name] > 100) {
          throw new Error(`Reponse CORRIGO invalide : ${field.name} (rendement attendu entre 0 et 100 %)`);
        }
        if (profile === "lettel-mcx4-300ct-m" && !Number.isFinite(output[field.name])) {
          throw new Error(`Valeur LETTEL non finie : ${field.name}`);
        }
      }
    }

    return {
      profile,
      unitId: resolvedUnitId,
      data: output
    };
  });
}

async function readDeviceProfile(options) {
  return readProfileFields(options);
}

async function readCorrigoMeasurements({ host, port, unitId, timeoutMs }) {
  if (!Number.isInteger(unitId) || unitId < 1 || unitId > 247) throw new Error("Explicit CORRIGO Unit ID required");
  return readProfileFields({ host, port, unitId, timeoutMs, profile: "corrigo-etd2" },
    PROFILE_DEFINITIONS["corrigo-etd2"].fields.filter(field => field.type === "input"));
}

const changingGateways = new Set();

async function readEnergyCounters({ host, port = config.MODBUS_PORT, unitId, profile, timeoutMs = 2000 }) {
  if (!host || !["lettel-mcx4-300ct-m", "eastron-sdm120ct"].includes(profile)
    || !Number.isInteger(unitId) || unitId < 1 || unitId > 247) throw new Error("Invalid energy collection target");
  const fields = PROFILE_DEFINITIONS[profile].fields.filter(field => ["import_energy_kwh", "active_power_w"].includes(field.name));
  return withClient(host, port, unitId, timeoutMs, async client => {
    const output = {};
    for (const field of fields) {
      const result = await client.readInputRegisters(field.address, field.count);
      if (!Array.isArray(result.data) || result.data.length !== field.count
        || result.data.some(word => !Number.isInteger(word) || word < 0 || word > 65535)) throw new Error("Invalid energy register response");
      const value = decodeByType(field.decode, result.data);
      if (!Number.isFinite(value) || field.name === "import_energy_kwh" && value < 0) throw new Error("Invalid energy counter value");
      output[field.name] = value;
    }
    return output;
  });
}

async function readRelayInputs({ host, port = config.MODBUS_PORT, unitId, profile, timeoutMs = config.MODBUS_TIMEOUT_MS }) {
  if (!host || profile !== "stm8-4relay" || !Number.isInteger(unitId) || unitId < 1 || unitId > 247) {
    throw Object.assign(new Error("Profil STM8 4 relais et Unit ID entre 1 et 247 requis."), { statusCode: 400 });
  }
  try {
    return await withClient(host, port, unitId, timeoutMs, async client => {
      // Match the vendor's eight-bit request; expose only the first four inputs.
      const result = await client.readDiscreteInputs(0, 8);
      if (!Array.isArray(result.data) || result.data.length < 8
        || result.data.slice(0, 8).some(value => ![true, false, 0, 1].includes(value))) {
        throw new Error("Reponse FC02 invalide");
      }
      return { profile, unitId, data: Object.fromEntries(result.data.slice(0, 4).map((value, index) => [`input_${index + 1}`, Number(value)])) };
    });
  } catch (error) {
    throw Object.assign(new Error("Entrees numeriques indisponibles : aucune lecture FC02 valide. Verifier la communication et la compatibilite du firmware (adresse 0, quantite 8 bits).", { cause: error }), { statusCode: 502 });
  }
}

async function writeRelay({ host, port = config.MODBUS_PORT, unitId, profile, relay, state, commandConfirmed, timeoutMs = config.MODBUS_TIMEOUT_MS }) {
  if (!host || profile !== "stm8-4relay" || commandConfirmed !== true || typeof state !== "boolean"
    || !Number.isInteger(relay) || relay < 1 || relay > 4 || !Number.isInteger(unitId) || unitId < 1 || unitId > 247) {
    throw Object.assign(new Error("Profil STM8 4 relais, canal 1 a 4, etat booleen et confirmation requis."), { statusCode: 400 });
  }
  const gateway = `${host}:${port}`;
  if (changingGateways.has(gateway)) throw Object.assign(new Error("Une commande est deja en cours sur cette passerelle."), { statusCode: 409 });
  changingGateways.add(gateway);
  try {
    return await withClient(host, port, unitId, timeoutMs, async client => {
      const before = await client.readCoils(relay - 1, 1);
      if (![true, false, 0, 1].includes(before.data[0])) throw new Error("Lecture prealable du relais invalide : aucune commande envoyee.");
      try {
        await client.writeCoil(relay - 1, state);
        const result = await client.readCoils(relay - 1, 1);
        if (![true, false, 0, 1].includes(result.data[0]) || Boolean(result.data[0]) !== state) throw new Error("Etat relu different");
      } catch (error) {
        throw Object.assign(new Error("Commande non confirmee : le relais peut avoir change d'etat. Relire les etats avant toute nouvelle commande, sans repetition automatique.", { cause: error }), { statusCode: 502 });
      }
      return { profile, unitId, relay, state, verified: true };
    });
  } finally { changingGateways.delete(gateway); }
}

async function changeUnitId({ host, port = config.MODBUS_PORT, unitId, newUnitId, profile, setupConfirmed, timeoutMs = config.MODBUS_TIMEOUT_MS }) {
  if (!host || profile !== "eastron-sdm120ct" || setupConfirmed !== true ||
      !Number.isInteger(unitId) || unitId < 1 || unitId > 247 ||
      !Number.isInteger(newUnitId) || newUnitId < 1 || newUnitId > 247 || newUnitId === unitId) {
    throw Object.assign(new Error("Profil Eastron, mode SET confirme et deux Unit ID distincts entre 1 et 247 requis."), { statusCode: 400 });
  }
  const gateway = `${host}:${port}`;
  if (changingGateways.has(gateway)) {
    throw Object.assign(new Error("Un changement d'Unit ID est deja en cours sur cette passerelle."), { statusCode: 409 });
  }
  changingGateways.add(gateway);
  try {
    return await withClient(host, port, unitId, timeoutMs, async client => {
      const current = await client.readHoldingRegisters(0x0014, 2);
      if (decodeFloat32BE(...current.data) !== unitId) {
        throw Object.assign(new Error("L'adresse lue dans le compteur ne correspond pas a l'Unit ID cible. Aucune ecriture effectuee."), { statusCode: 409 });
      }
      client.setID(newUnitId);
      for (const probe of [
        () => client.readHoldingRegisters(0x0014, 2),
        () => client.readInputRegisters(0, 2)
      ]) {
        try {
          await probe();
        } catch (error) {
          if (error.errno === "ETIMEDOUT") continue;
          if (!error.modbusCode) throw error;
        }
        throw Object.assign(new Error("Le nouvel Unit ID repond deja sur cette passerelle. Aucune ecriture effectuee."), { statusCode: 409 });
      }
      client.setID(unitId);
      const bytes = Buffer.alloc(4);
      bytes.writeFloatBE(newUnitId);
      try {
        await client.writeRegisters(0x0014, [bytes.readUInt16BE(0), bytes.readUInt16BE(2)]);
        await delay(300);
        client.setID(newUnitId);
        const verified = await client.readHoldingRegisters(0x0014, 2);
        if (decodeFloat32BE(...verified.data) !== newUnitId) throw new Error("Adresse relue differente de l'adresse demandee.");
      } catch (error) {
        throw Object.assign(new Error(`Changement non confirme : ${error.message}. L'adresse peut avoir change. Rechercher les deux Unit ID avant toute nouvelle ecriture ; verifier le mode SET.`), { statusCode: 502 });
      }
      return { previousUnitId: unitId, unitId: newUnitId, verified: true };
    });
  } finally {
    changingGateways.delete(gateway);
  }
}

module.exports = {
  REGISTER_DEFINITION,
  PROFILE_DEFINITIONS,
  readMeter,
  probeMeter,
  discoverUnitIds,
  readRawRegisters,
  readDeviceProfile,
  readCorrigoMeasurements,
  readEnergyCounters,
  readRelayInputs,
  writeRelay,
  changeUnitId
};
