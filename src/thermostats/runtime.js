const { Pool } = require("pg");
const { parseConfig } = require("../lorawan/runtime");
const { createService } = require("./service");
const { createTransport } = require("./transport");

function createThermostatRuntime(env, config, logger) {
  const status = { enabled: false, last_run: null, error: null, queue_lifetime_seconds: 600 };
  const token = env.THERMOSTAT_API_TOKEN || "";
  const validToken = /^[A-Za-z0-9._~+/-]{32,}={0,2}$/.test(token);
  let service, pool, transport, timer;
  const disabled = () => ({ status, apiToken: validToken ? token : "", service: null, async close() {} });
  if (!env.THERMOSTATS_ENABLED || env.THERMOSTATS_ENABLED === "false") return disabled();
  try {
    if (env.THERMOSTATS_ENABLED !== "true" || !validToken || !config.PGUSER) throw new Error("Activer THERMOSTATS_ENABLED=true, PGUSER et un THERMOSTAT_API_TOKEN d au moins 32 caracteres.");
    const radio = parseConfig(env, config);
    if (!radio) throw new Error("Configurer et activer la collecte LORAWAN_ENABLED avant le pilotage.");
    pool = new Pool({ host: config.PGHOST, port: config.PGPORT, database: config.PGDATABASE,
      user: config.PGUSER, password: config.PGPASSWORD, max: 2, connectionTimeoutMillis: 5000,
      statement_timeout: 10000, query_timeout: 12000, allowExitOnIdle: true,
      options: "-c default_transaction_read_only=off" });
    pool.on("error", error => logger.error({ code: error.code || error.name }, "Thermostat PostgreSQL connection failed"));
    transport = createTransport(radio);
    service = createService({ pool, tenantId: radio.tenantId, transport, logger });
    timer = setInterval(() => { void service.tick(); }, 30000);
    void service.tick();
    return { status: service.status, apiToken: token, service,
      async close() {
        clearInterval(timer); await service.close(); transport.close(); await pool.end();
      }
    };
  } catch (error) {
    status.error = error.message;
    logger.error({ code: error.code || error.name }, "Thermostat initialization refused");
    transport?.close();
    if (pool) void pool.end().catch(cleanupError => logger.error({ code: cleanupError.code || cleanupError.name }, "Thermostat cleanup failed"));
    return disabled();
  }
}
module.exports = { createThermostatRuntime };
