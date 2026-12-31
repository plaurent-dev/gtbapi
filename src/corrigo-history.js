const { Pool } = require("pg");
const { z } = require("zod");
const { readCorrigoMeasurements } = require("./modbus");
const { INSERT_MEASUREMENT_SQL } = require("./measurements");

const fields = {
  supply_air_temperature_c: "\u00b0C", extract_air_temperature_c: "\u00b0C",
  outdoor_air_temperature_c: "\u00b0C", water_coil_temperature_c: "\u00b0C",
  supply_air_flow_m3_h: "m3/h", extract_air_flow_m3_h: "m3/h",
  supply_duct_pressure_pa: "Pa", extract_duct_pressure_pa: "Pa",
  heating_valve_signal_v: "V", exchanger_signal_v: "V", exchanger_efficiency_percent: "%", cooling_valve_signal_v: "V"
};
const fieldNames = Object.keys(fields);
const sourceSchema = z.object({
  site: z.string().min(1).max(200).refine(value => value === value.trim()),
  host: z.ipv4(), port: z.number().int().min(1).max(65535),
  unit_id: z.number().int().min(1).max(247), capteur_id: z.number().int().min(1).max(2147483647)
});
function createCorrigoHistoryCollector({ pool, subnet, logger, now = Date.now, read = readCorrigoMeasurements }) {
  const status = { enabled: true, last_run: null, error: null, interval_seconds: 60, sources: 0 };
  let running = false, closing = false;
  async function collect(client, source) {
    const minute = Math.floor(now() / 60000) * 60000;
    const existing = await client.query(`SELECT time,mesure,unite,valeur FROM public.mesures_rs485
      WHERE site=$1 AND waveshare_ip=$2::inet AND capteur_id=$3
        AND time >= $4 AND time < $5 AND mesure=ANY($6::text[]) LIMIT ${fieldNames.length + 1}`,
    [source.site, source.host, source.capteur_id, new Date(minute).toISOString(),
      new Date(minute + 60000).toISOString(), fieldNames]);
    if (existing.rows.length) {
      const complete = existing.rows.length === fieldNames.length && new Set(existing.rows.map(row => row.mesure)).size === fieldNames.length
        && new Set(existing.rows.map(row => new Date(row.time).getTime())).size === 1
        && existing.rows.every(row => fields[row.mesure] === row.unite && typeof row.valeur === "number"
          && Number.isFinite(row.valeur) && new Date(row.time).getTime() <= now()
          && (row.mesure !== "exchanger_signal_v" || row.valeur >= 0 && row.valeur <= 10)
          && (row.mesure !== "exchanger_efficiency_percent" || row.valeur >= 0 && row.valeur <= 100));
      if (!complete) throw Object.assign(new Error("Historical interval incomplete or duplicated"), { code: "INCOMPLETE_INTERVAL" });
      return;
    }
    const result = await read({ host: source.host, port: source.port, unitId: source.unit_id });
    if (!result || result.profile !== "corrigo-etd2" || result.unitId !== source.unit_id
      || fieldNames.some(name => typeof result.data?.[name] !== "number" || !Number.isFinite(result.data[name]))
      || result.data.exchanger_signal_v < 0 || result.data.exchanger_signal_v > 10
      || result.data.exchanger_efficiency_percent < 0 || result.data.exchanger_efficiency_percent > 100) {
      throw Object.assign(new Error("Invalid CORRIGO measurements"), { code: "INVALID_CORRIGO_READING" });
    }
    const time = new Date(now()).toISOString();
    await client.query("BEGIN");
    try {
      for (const [name, unit] of Object.entries(fields)) {
        const inserted = await client.query(INSERT_MEASUREMENT_SQL,
          [time, source.capteur_id, result.data[name], source.site, source.host, name, unit]);
        if (inserted.rowCount !== 1) throw Object.assign(new Error("Unexpected measurement insert count"), { code: "INSERT_COUNT" });
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
  async function tick() {
    if (running || closing) return;
    running = true;
    let client;
    try { client = await pool.connect(); }
    catch (error) {
      status.error = "Connexion PostgreSQL de l'historique CTA indisponible.";
      logger.error({ code: error.code || error.name }, "CORRIGO history connection failed"); running = false; return;
    }
    let locked = false, releaseError;
    try {
      locked = (await client.query("SELECT pg_try_advisory_lock(715019,1) AS locked")).rows[0].locked;
      if (!locked) { status.error = "Collecte historique CTA deja active dans une autre instance."; return; }
      const { rows } = await client.query(`SELECT DISTINCT o.profile,b.site,host(g.host) AS host,g.port,
          o.unit_id,o.history_sensor_id AS capteur_id
        FROM public.gtb_objects o JOIN public.gtb_buildings b ON b.id=o.building_id
        LEFT JOIN public.gtb_objects g ON g.id=o.gateway_id AND g.building_id=o.building_id AND g.kind='gateway'
        WHERE o.kind IN ('sensor','meter') AND o.history_sensor_id IS NOT NULL
        ORDER BY b.site,host,g.port,o.unit_id,o.profile,o.history_sensor_id LIMIT 2001`);
      if (rows.length > 2000) throw Object.assign(new Error("Maximum 2000 configurations historiques ; reduire le catalogue."),
        { code: "HISTORY_SOURCE_LIMIT" });
      const sources = rows.filter(row => row.profile === "corrigo-etd2");
      if (sources.length > 200) throw Object.assign(new Error("Maximum 200 sources CORRIGO pour la collecte historique."),
        { code: "CORRIGO_SOURCE_LIMIT" });
      status.sources = sources.length;
      let failures = 0;
      for (const row of sources) {
        try {
          const parsed = sourceSchema.safeParse(row);
          if (!parsed.success || !row.host.startsWith(`${subnet}.`)) {
            throw Object.assign(new Error("Invalid saved history source"), { code: "INVALID_HISTORY_SOURCE" });
          }
          const conflict = rows.some(other => {
            const identity = other.site === row.site && other.host === row.host && other.capteur_id === row.capteur_id;
            const target = other.host === row.host && other.port === row.port && other.unit_id === row.unit_id;
            return identity && (!target || other.profile !== row.profile) || target && !identity;
          });
          if (conflict) throw Object.assign(new Error("Ambiguous historical identity"), { code: "AMBIGUOUS_HISTORY_SOURCE" });
          await collect(client, parsed.data);
        } catch (error) {
          if (["42P01", "42703", "42501", "25006"].includes(error.code)) throw error;
          failures++;
          logger.error({ code: error.code || error.name, capteur_id: row.capteur_id }, "CORRIGO history source failed");
        }
      }
      status.last_run = new Date(now()).toISOString();
      status.error = !sources.length ? "Aucune CTA CORRIGO avec capteur_id historique configure sur le plan."
        : failures ? `${failures} source(s) CTA en erreur : verifier configuration, Modbus et les logs GTBApi.` : null;
    } catch (error) {
      status.error = ["HISTORY_SOURCE_LIMIT", "CORRIGO_SOURCE_LIMIT"].includes(error.code) ? error.message
        : "Historique CTA indisponible : verifier la base partagee, les tables et les droits SELECT/INSERT.";
      logger.error({ code: error.code || error.name }, "CORRIGO history collection failed");
    } finally {
      try { if (locked) await client.query("SELECT pg_advisory_unlock(715019,1)"); }
      catch (error) {
        releaseError = error; status.error = "Verrou de collecte historique CTA non libere.";
        logger.error({ code: error.code || error.name }, "CORRIGO history unlock failed");
      } finally { client.release(releaseError); running = false; }
    }
  }
  return { status, tick, async close() {
    closing = true;
    while (running) await new Promise(resolve => setTimeout(resolve, 50));
  } };
}
function createCorrigoHistoryRuntime(env, config, logger) {
  const disabled = { status: { enabled: false, last_run: null, error: null, interval_seconds: 60,
    sources: 0, database: config.PGDATABASE }, async close() {} };
  if (!env.CORRIGO_HISTORY_ENABLED || env.CORRIGO_HISTORY_ENABLED === "false") return disabled;
  const subnet = env.CORRIGO_HISTORY_SUBNET || "10.107.31";
  if (env.CORRIGO_HISTORY_ENABLED !== "true" || !config.PGUSER
    || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(subnet) || subnet.split(".").some(part => Number(part) > 255)) {
    disabled.status.error = "Configurer CORRIGO_HISTORY_ENABLED=true, CORRIGO_HISTORY_SUBNET et PGUSER.";
    logger.error({ code: "CORRIGO_HISTORY_CONFIG" }, "CORRIGO history initialization refused"); return disabled;
  }
  const pool = new Pool({ host: config.PGHOST, port: config.PGPORT, database: config.PGDATABASE,
    user: config.PGUSER, password: config.PGPASSWORD, max: 1, connectionTimeoutMillis: 5000,
    statement_timeout: 10000, query_timeout: 12000, allowExitOnIdle: true,
    options: "-c default_transaction_read_only=off" });
  pool.on("error", error => logger.error({ code: error.code || error.name }, "CORRIGO history database connection failed"));
  const collector = createCorrigoHistoryCollector({ pool, subnet, logger });
  collector.status.database = config.PGDATABASE;
  const timer = setInterval(() => { void collector.tick(); }, 60000);
  void collector.tick();
  return { status: collector.status, async close() { clearInterval(timer); await collector.close(); await pool.end(); } };
}
module.exports = { createCorrigoHistoryCollector, createCorrigoHistoryRuntime };
