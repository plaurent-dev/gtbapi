const express = require("express");
const { z } = require("zod");
const pinoHttp = require("pino-http");
const config = require("./config");
const logger = require("./logger");
const {
  readMeter,
  discoverUnitIds,
  readRawRegisters,
  readDeviceProfile,
  changeUnitId,
  writeRelay,
  readRelayInputs,
  PROFILE_DEFINITIONS
} = require("./modbus");
const { discoverMeters } = require("./discovery");
const { publishMeasurements } = require("./publisher");
const { createProfileInventoryPool, readProfileInventory } = require("./profile-inventory");
const { createMeasurementsPool, createMeasurementsRouter } = require("./measurements");
const { createThermostatRouter } = require("./thermostats/router");

const app = express();
app.disable("x-powered-by");
app.locals.profileInventoryPool = createProfileInventoryPool(config);
app.locals.measurementsPool = createMeasurementsPool(config);
app.locals.measurementsApiKey = config.MEASUREMENTS_API_KEY;
app.locals.lorawanStatus = { enabled: false, mqttConnected: false, lastSync: null, lastEvent: null,
  error: null, syncError: null, ingestionError: null };
app.locals.energyStatus = { enabled: false, last_run: null, error: null, interval_seconds: 60 };
app.locals.corrigoHistoryStatus = { enabled: false, last_run: null, error: null, interval_seconds: 60,
  sources: 0, database: config.PGDATABASE };

function zodIssues(error) {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message
  }));
}

app.use(
  pinoHttp({
    logger,
    customLogLevel: (req, res, err) => {
      if (err || res.statusCode >= 500) return "error";
      if (res.statusCode >= 400) return "warn";
      if (res.statusCode >= 300) return "silent";
      return "info";
    }
  })
);
app.use("/api/v1/meter/measurements", createMeasurementsRouter());
app.use("/api/v1/thermostats", createThermostatRouter());
app.use(express.json({ limit: "100kb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime: process.uptime() });
});
app.get("/api/v1/lorawan/status", (req, res) => res.json(req.app.locals.lorawanStatus));
app.get("/api/v1/energy/status", (req, res) => res.json(req.app.locals.energyStatus));
app.get("/api/v1/corrigo-history/status", (req, res) => res.json(req.app.locals.corrigoHistoryStatus));

const readQuerySchema = z.object({
  host: z.string().optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  unitId: z.coerce.number().int().min(1).max(247).optional(),
  timeoutMs: z.coerce.number().int().min(100).max(30000).optional(),
  publish: z
    .string()
    .optional()
    .transform((v) => v === "true")
});

app.get("/api/v1/meter/read", async (req, res, next) => {
  try {
    const parsed = readQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid query", details: zodIssues(parsed.error) });
    }

    const { host = config.MODBUS_HOST, port, unitId, timeoutMs, publish } = parsed.data;
    if (!host) {
      return res.status(400).json({
        error: "Missing host",
        message: "Provide ?host=x.x.x.x or set MODBUS_HOST in .env"
      });
    }

    const data = await readMeter({ host, port, unitId, timeoutMs });

    if (publish) {
      publishMeasurements(data);
    }

    return res.json({
      target: { host, port: port ?? config.MODBUS_PORT, unitId: unitId ?? config.MODBUS_UNIT_ID },
      timestamp: new Date().toISOString(),
      data
    });
  } catch (err) {
    return next(err);
  }
});

const discoverQuerySchema = z.object({
  subnet: z.string().optional(),
  from: z.coerce.number().int().min(1).max(254).optional(),
  to: z.coerce.number().int().min(1).max(254).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  unitId: z.coerce.number().int().min(1).max(247).optional(),
  timeoutMs: z.coerce.number().int().min(100).max(5000).optional(),
  concurrency: z.coerce.number().int().min(1).max(256).optional(),
  verifyModbus: z
    .string()
    .optional()
    .transform((v) => v !== "false")
});

app.get("/api/v1/meter/discover", async (req, res, next) => {
  try {
    const parsed = discoverQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid query", details: zodIssues(parsed.error) });
    }

    const result = await discoverMeters(parsed.data);
    return res.json({
      count: result.length,
      result
    });
  } catch (err) {
    return next(err);
  }
});

const discoverUnitIdQuerySchema = z.object({
  host: z.string().min(1),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  fromUnitId: z.coerce.number().int().min(1).max(247).optional(),
  toUnitId: z.coerce.number().int().min(1).max(247).optional(),
  timeoutMs: z.coerce.number().int().min(100).max(5000).optional(),
  probe: z.enum(["holding", "input", "both"]).optional()
});

app.get("/api/v1/meter/discover-unitid", async (req, res, next) => {
  try {
    const parsed = discoverUnitIdQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid query", details: zodIssues(parsed.error) });
    }

    const {
      host,
      port,
      fromUnitId,
      toUnitId,
      timeoutMs,
      probe
    } = parsed.data;

    const result = await discoverUnitIds({
      host,
      port,
      fromUnitId,
      toUnitId,
      timeoutMs,
      probe
    });

    return res.json({
      target: { host, port: port ?? config.MODBUS_PORT },
      range: {
        fromUnitId: fromUnitId ?? 1,
        toUnitId: toUnitId ?? 247
      },
      probe: probe ?? "both",
      count: result.length,
      result
    });
  } catch (err) {
    return next(err);
  }
});

const readRawQuerySchema = z.object({
  host: z.string().min(1),
  unitId: z.coerce.number().int().min(1).max(247),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  type: z.enum(["holding", "input"]).default("input"),
  address: z.coerce.number().int().min(0).max(65535).default(0),
  count: z.coerce.number().int().min(1).max(125).default(2),
  timeoutMs: z.coerce.number().int().min(100).max(10000).optional()
});

app.get("/api/v1/meter/read-raw", async (req, res, next) => {
  try {
    const parsed = readRawQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid query", details: zodIssues(parsed.error) });
    }

    const { host, unitId, port, type, address, count, timeoutMs } = parsed.data;
    const data = await readRawRegisters({
      host,
      unitId,
      port,
      type,
      address,
      count,
      timeoutMs
    });

    return res.json({
      target: { host, port: port ?? config.MODBUS_PORT, unitId },
      request: { type, address, count },
      data
    });
  } catch (err) {
    return next(err);
  }
});

app.get("/api/v1/meter/profiles", async (req, res) => {
  const inventory = await readProfileInventory(req.app.locals.profileInventoryPool, Object.keys(PROFILE_DEFINITIONS));
  const profiles = Object.entries(PROFILE_DEFINITIONS).map(([name, def]) => ({
    name,
    defaultUnitId: def.defaultUnitId,
    canChangeUnitId: def.canChangeUnitId === true,
    ...(def.canWriteRelay === true ? { canWriteRelay: true } : {}),
    ...(def.canReadDigitalInputs === true ? { canReadDigitalInputs: true } : {}),
    gateways: inventory.byProfile ? inventory.byProfile.get(name) : null,
    fields: def.fields.map((field) => ({
      name: field.name,
      type: field.type,
      address: field.address,
      count: field.count,
      decode: field.decode
    }))
  }));

  res.json({ count: profiles.length, profiles, gatewaysAvailable: inventory.gatewaysAvailable, gatewaysWarning: inventory.gatewaysWarning });
});

const readProfileQuerySchema = z.object({
  host: z.string().min(1),
  profile: z.enum(Object.keys(PROFILE_DEFINITIONS)),
  unitId: z.coerce.number().int().min(1).max(247).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  timeoutMs: z.coerce.number().int().min(100).max(15000).optional()
});

app.get("/api/v1/meter/read-profile", async (req, res, next) => {
  try {
    const parsed = readProfileQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid query", details: zodIssues(parsed.error) });
    }

    const { host, profile, unitId, port, timeoutMs } = parsed.data;
    const result = await readDeviceProfile({ host, profile, unitId, port, timeoutMs });

    return res.json({
      target: {
        host,
        port: port ?? config.MODBUS_PORT,
        unitId: result.unitId
      },
      profile: result.profile,
      timestamp: new Date().toISOString(),
      data: result.data
    });
  } catch (err) {
    return next(err);
  }
});

const changeUnitIdSchema = z.object({
  host: z.ipv4(),
  port: z.number().int().min(1).max(65535).optional(),
  unitId: z.number().int().min(1).max(247),
  newUnitId: z.number().int().min(1).max(247),
  profile: z.literal("eastron-sdm120ct"),
  setupConfirmed: z.literal(true),
  timeoutMs: z.number().int().min(100).max(15000).optional()
}).strict().refine(value => value.unitId !== value.newUnitId);

app.get("/api/v1/meter/read-relay-inputs", async (req, res, next) => {
  const parsed = z.object({
    host: z.ipv4(), port: z.coerce.number().int().min(1).max(65535).optional(),
    unitId: z.coerce.number().int().min(1).max(247), profile: z.literal("stm8-4relay"),
    timeoutMs: z.coerce.number().int().min(100).max(15000).optional()
  }).strict().safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Parametres de lecture des entrees invalides", details: zodIssues(parsed.error) });
  try {
    const result = await readRelayInputs(parsed.data);
    res.json({ target: { host: parsed.data.host, port: parsed.data.port ?? config.MODBUS_PORT, unitId: result.unitId },
      ...result, timestamp: new Date().toISOString() });
  } catch (error) { next(error); }
});

app.post("/api/v1/meter/change-unitid", async (req, res, next) => {
  const parsed = changeUnitIdSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Parametres de changement d'Unit ID invalides", details: zodIssues(parsed.error) });
  try {
    const result = await changeUnitId(parsed.data);
    return res.json({ target: { host: parsed.data.host, port: parsed.data.port ?? config.MODBUS_PORT, unitId: result.unitId }, ...result });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/v1/meter/write-relay", async (req, res, next) => {
  const parsed = z.object({
    host: z.ipv4(), port: z.number().int().min(1).max(65535).optional(),
    unitId: z.number().int().min(1).max(247), profile: z.literal("stm8-4relay"),
    relay: z.number().int().min(1).max(4), state: z.boolean(), commandConfirmed: z.literal(true),
    timeoutMs: z.number().int().min(100).max(15000).optional()
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Commande de relais invalide", details: zodIssues(parsed.error) });
  try {
    const result = await writeRelay(parsed.data);
    res.json({ target: { host: parsed.data.host, port: parsed.data.port ?? config.MODBUS_PORT, unitId: result.unitId }, ...result });
  } catch (error) { next(error); }
});

app.use((err, _req, res, _next) => {
  logger.error({ err }, "Unhandled error");
  if ([400, 409, 502].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
  res.status(500).json({ error: "Internal server error", message: err.message });
});

module.exports = app;
