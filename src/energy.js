const { Pool } = require("pg");
const { z } = require("zod");
const { readEnergyCounters } = require("./modbus");

const targetSchema = z.object({
  host: z.ipv4(), port: z.number().int().min(1).max(65535), unit_id: z.number().int().min(1).max(247),
  profile: z.enum(["lettel-mcx4-300ct-m", "eastron-sdm120ct"])
});
function createEnergyCollector({ pool, subnet, logger, now = Date.now, read = readEnergyCounters }) {
  const status = { enabled: true, last_run: null, error: null, interval_seconds: 60 };
  let running = false, closing = false;
  async function tick() {
    if (running || closing) return;
    running = true;
    const client = await pool.connect().catch(error => {
      running = false; status.error = "Connexion de la collecte energie indisponible.";
      logger.error({ code: error.code || error.name }, "Energy connection failed"); return null;
    });
    if (!client) return;
    let locked = false, releaseError;
    try {
      locked = (await client.query("SELECT pg_try_advisory_lock(715018,1) AS locked")).rows[0].locked;
      if (!locked) { status.error = "Collecte energie deja active dans une autre instance."; return; }
      const { rows } = await client.query(`SELECT DISTINCT host(g.host) AS host,g.port,o.unit_id,o.profile
        FROM public.gtb_objects o JOIN public.gtb_objects g
          ON g.id=o.gateway_id AND g.building_id=o.building_id AND g.kind='gateway'
        WHERE o.kind IN ('sensor','meter') AND o.utility='electricity'
          AND o.profile IN ('lettel-mcx4-300ct-m','eastron-sdm120ct')
        ORDER BY host,g.port,o.unit_id,o.profile LIMIT 201`);
      if (rows.length > 200) throw new Error("Maximum 200 energy targets");
      let failures = 0;
      for (const row of rows) {
        const target = targetSchema.safeParse(row);
        if (!target.success || !row.host.startsWith(`${subnet}.`)) {
          failures++; logger.error({ code: "INVALID_ENERGY_TARGET" }, "Energy target refused"); continue;
        }
        const source = (await client.query(`INSERT INTO public.gtb_energy_sources(host,port,unit_id,profile)
          VALUES($1::inet,$2,$3,$4) ON CONFLICT(host,port,unit_id,profile) DO UPDATE SET profile=EXCLUDED.profile RETURNING id`,
        [row.host, row.port, row.unit_id, row.profile])).rows[0].id;
        const minute = Math.floor(now() / 60000) * 60000;
        const collected = await client.query(`SELECT source_id,error FROM public.gtb_energy_readings
          WHERE source_id=$1 AND time >= $2 AND time < $3 LIMIT 1`,
        [source, new Date(minute).toISOString(), new Date(minute + 60000).toISOString()]);
        if (collected.rows.length) {
          if (collected.rows[0].error) failures++;
          continue;
        }
        let data, error = "";
        try {
          data = await read({ host: row.host, port: row.port, unitId: row.unit_id, profile: row.profile });
          if (!data || !Number.isFinite(data.import_energy_kwh) || data.import_energy_kwh < 0
            || !Number.isFinite(data.active_power_w)) throw new Error("Invalid energy data");
        } catch (failure) {
          failures++; error = "Lecture compteur indisponible ou invalide.";
          logger.error({ code: failure.code || failure.name }, "Energy meter read failed");
        }
        await client.query(`INSERT INTO public.gtb_energy_readings(source_id,time,import_energy_kwh,active_power_w,error)
          VALUES($1,$2,$3,$4,$5)`, [source, new Date(now()).toISOString(),
          error ? null : data.import_energy_kwh, error ? null : data.active_power_w, error]);
      }
      status.last_run = new Date(now()).toISOString();
      status.error = failures ? `${failures} compteur(s) en erreur de collecte.` : null;
    } catch (error) {
      status.error = "Collecte energie indisponible : verifier PostgreSQL, la migration 018 et les droits.";
      logger.error({ code: error.code || error.name }, "Energy collection failed");
    } finally {
      try { if (locked) await client.query("SELECT pg_advisory_unlock(715018,1)"); }
      catch (error) { releaseError = error; status.error = "Verrou de collecte energie non libere."; logger.error({ code: error.code || error.name }, "Energy unlock failed"); }
      finally { client.release(releaseError); running = false; }
    }
  }
  return { status, tick, async close() {
    closing = true;
    while (running) await new Promise(resolve => setTimeout(resolve, 50));
  } };
}
function createEnergyRuntime(env, config, logger) {
  const disabled = { status: { enabled: false, last_run: null, error: null, interval_seconds: 60 }, async close() {} };
  if (!env.ENERGY_COLLECTION_ENABLED || env.ENERGY_COLLECTION_ENABLED === "false") return disabled;
  const subnet = env.ENERGY_COLLECTION_SUBNET || "10.107.31";
  if (env.ENERGY_COLLECTION_ENABLED !== "true" || !config.PGUSER
    || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(subnet) || subnet.split(".").some(part => Number(part) > 255)) {
    disabled.status.error = "Configurer ENERGY_COLLECTION_ENABLED=true, ENERGY_COLLECTION_SUBNET et PGUSER.";
    logger.error({ code: "ENERGY_CONFIG" }, "Energy initialization refused"); return disabled;
  }
  const pool = new Pool({ host: config.PGHOST, port: config.PGPORT, database: config.PGDATABASE,
    user: config.PGUSER, password: config.PGPASSWORD, max: 1, connectionTimeoutMillis: 5000,
    statement_timeout: 10000, query_timeout: 12000, allowExitOnIdle: true,
    options: "-c default_transaction_read_only=off" });
  pool.on("error", error => logger.error({ code: error.code || error.name }, "Energy database connection failed"));
  const collector = createEnergyCollector({ pool, subnet, logger });
  const timer = setInterval(() => { void collector.tick(); }, 60000);
  void collector.tick();
  return { status: collector.status, async close() { clearInterval(timer); await collector.close(); await pool.end(); } };
}
module.exports = { createEnergyCollector, createEnergyRuntime };
