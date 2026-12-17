const { randomUUID } = require("node:crypto");
const { settingsSchema, defaultSettings, profilePattern, isNodon, desired, deadline, encodeSetpoint } = require("./schedule");

class ThermostatError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new ThermostatError(status, message); };
const lockKey = (tenant, device) => `${tenant}:${device}`;
function latestReading(name) {
  const units = name === "battery_percent" ? "('','%')" : "('','C','°C')";
  return `SELECT m.value,coalesce(e.source_time,e.received_at) AS time,e.received_at
  FROM public.gtb_lorawan_events e JOIN public.gtb_lorawan_measurements m
    ON m.tenant_id=e.tenant_id AND m.deduplication_id=e.deduplication_id
  WHERE e.tenant_id=d.tenant_id AND e.dev_eui=d.dev_eui AND e.application_id=d.application_id
    AND e.decode_status='decoded' AND m.name='${name}'
    AND m.unit IN ${units}
  ORDER BY coalesce(e.source_time,e.received_at) DESC LIMIT 1`;
}
const selectDevices = `SELECT d.tenant_id,d.dev_eui,d.name,d.application_id,d.profile_id,d.profile_name,d.present,
  b.name AS building,f.name AS floor,z.name AS zone,
  coalesce(t.enabled,false) AS enabled,coalesce(t.revision,0) AS revision,t.settings,
  t.override_setpoint,t.override_until,t.last_desired_key,coalesce(t.worker_error,'') AS worker_error,
  reading.value AS reported_setpoint,reading.time AS reported_at,
  reading.received_at AS reported_received_at,
  temperature.value AS local_temperature,temperature.time AS temperature_at,
  battery.value AS battery_percent,battery.time AS battery_at,
  (SELECT to_jsonb(c) FROM public.gtb_thermostat_commands c
    WHERE c.tenant_id=d.tenant_id AND c.dev_eui=d.dev_eui ORDER BY c.seq DESC LIMIT 1) AS last_command
  FROM public.gtb_lorawan_devices d
  LEFT JOIN public.gtb_thermostats t ON t.tenant_id=d.tenant_id AND t.dev_eui=d.dev_eui
  LEFT JOIN public.gtb_objects o ON o.id=d.object_id
  LEFT JOIN public.gtb_buildings b ON b.id=o.building_id
  LEFT JOIN public.gtb_floors f ON f.id=o.floor_id
  LEFT JOIN public.gtb_objects z ON z.id=o.zone_id
  LEFT JOIN LATERAL (${latestReading("setpoint_temperature_c")}) reading ON true
  LEFT JOIN LATERAL (${latestReading("local_temperature_c")}) temperature ON true
  LEFT JOIN LATERAL (${latestReading("battery_percent")}) battery ON true
  WHERE d.tenant_id=$1 AND (d.profile_name ~* $2 OR t.dev_eui IS NOT NULL)`;

function createService({ pool, tenantId, transport, logger, now = Date.now }) {
  const status = { enabled: true, last_run: null, error: null, queue_lifetime_seconds: 600 };
  let running = false, closing = false;
  const normalize = row => ({ ...row, settings: row.settings === null ? structuredClone(defaultSettings) : settingsSchema.parse(row.settings) });
  async function list(database = pool, device) {
    const values = [tenantId, profilePattern];
    if (device) values.push(device);
    const { rows } = await database.query(`${selectDevices}${device ? " AND d.dev_eui=$3" : ""} ORDER BY d.name,d.dev_eui LIMIT 1001`, values);
    if (rows.length > 1000) fail(413, "Maximum 1000 thermostats.");
    return rows.map(normalize);
  }
  async function get(database, device) {
    const row = (await list(database, device))[0];
    if (!row) fail(404, "Thermostat absent de ce tenant.");
    return row;
  }
  function controllable(device) {
    if (!device.present || !isNodon(device.profile_name)) fail(422, "Thermostat absent de ChirpStack ou profil NodOn TRV-8-1-00 non confirme.");
  }
  async function mutate(device, action, body, actor) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout='3s'");
      await client.query("SELECT pg_advisory_xact_lock(715017,hashtext($1))", [lockKey(tenantId, device)]);
      const state = await get(client, device);
      const previous = await client.query(`SELECT tenant_id=$2::uuid AND dev_eui=$3 AND action=$4 AND actor=$5
        AND data=$6::jsonb AS same FROM public.gtb_thermostat_audit WHERE request_id=$1`,
      [body.request_id, tenantId, device, action, actor, JSON.stringify(body)]);
      if (previous.rows.length) {
        if (!previous.rows[0].same) fail(409, "Identifiant de requete deja utilise pour une autre modification.");
        await client.query("COMMIT");
        return state;
      }
      if (state.revision !== body.revision) fail(409, "Thermostat modifie : actualiser avant de recommencer.");
      if (action === "settings") {
        if (body.enabled) controllable(state);
        const settings = settingsSchema.parse(body.settings);
        await client.query(`INSERT INTO public.gtb_thermostats(tenant_id,dev_eui,enabled,settings)
          VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(tenant_id,dev_eui) DO UPDATE SET
          enabled=EXCLUDED.enabled,settings=EXCLUDED.settings,revision=gtb_thermostats.revision+1,updated_at=now(),
          override_setpoint=CASE WHEN EXCLUDED.enabled THEN gtb_thermostats.override_setpoint ELSE NULL END,
          override_until=CASE WHEN EXCLUDED.enabled THEN gtb_thermostats.override_until ELSE NULL END,
          worker_error=''`, [tenantId, device, body.enabled, JSON.stringify(settings)]);
      } else {
        if (!state.revision) fail(422, "Enregistrer le planning avant une derogation.");
        if (action !== "resume") {
          controllable(state);
          if (!state.enabled) fail(422, "Activer explicitement le pilotage de ce thermostat.");
        }
        if (action === "override") {
          const end = Date.parse(body.until);
          if (end < now() + 60000 || end > now() + 7 * 86400000) fail(422, "Fin de derogation attendue entre 1 minute et 7 jours.");
          await client.query(`UPDATE public.gtb_thermostats SET override_setpoint=$3,override_until=$4,
            revision=revision+1,worker_error='',updated_at=now() WHERE tenant_id=$1 AND dev_eui=$2`,
          [tenantId, device, body.setpoint, body.until]);
        } else if (action === "resume") {
          await client.query(`UPDATE public.gtb_thermostats SET override_setpoint=NULL,override_until=NULL,
            revision=revision+1,worker_error='',updated_at=now() WHERE tenant_id=$1 AND dev_eui=$2`, [tenantId, device]);
        } else if (action === "retry") {
          await client.query(`UPDATE public.gtb_thermostats SET revision=revision+1,worker_error='',updated_at=now()
            WHERE tenant_id=$1 AND dev_eui=$2`, [tenantId, device]);
        } else fail(400, "Action thermostat inconnue.");
      }
      await client.query(`INSERT INTO public.gtb_thermostat_audit(tenant_id,dev_eui,actor,action,request_id,data)
        VALUES($1,$2,$3,$4,$5,$6::jsonb)`, [tenantId, device, actor, action, body.request_id, JSON.stringify(body)]);
      const saved = await get(client, device);
      await client.query("COMMIT");
      return saved;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  async function journal(device) {
    await get(pool, device);
    const [commands, audit] = await Promise.all([
      pool.query(`SELECT * FROM public.gtb_thermostat_commands WHERE tenant_id=$1 AND dev_eui=$2 ORDER BY seq DESC LIMIT 50`, [tenantId, device]),
      pool.query(`SELECT id,actor,action,created_at,data FROM public.gtb_thermostat_audit
        WHERE tenant_id=$1 AND dev_eui=$2 ORDER BY id DESC LIMIT 50`, [tenantId, device])
    ]);
    return { commands: commands.rows, audit: audit.rows };
  }
  async function processDevice(device) {
    const client = await pool.connect(), key = lockKey(tenantId, device);
    let locked = false;
    try {
      locked = (await client.query("SELECT pg_try_advisory_lock(715017,hashtext($1)) AS locked", [key])).rows[0].locked;
      if (!locked) return;
      const state = await get(client, device);
      let time = now();
      await client.query(`UPDATE public.gtb_thermostat_commands SET state='unknown',error='Envoi interrompu ou non confirme ; pas de renvoi automatique.'
        WHERE tenant_id=$1 AND dev_eui=$2 AND state='dispatching'`, [tenantId, device]);
      if (state.reported_at && Date.parse(state.reported_at) <= time + 60000) {
        await client.query(`UPDATE public.gtb_thermostat_commands SET state='observed',observed_at=$3,error=''
          WHERE tenant_id=$1 AND dev_eui=$2 AND state IN ('queued','unknown','expired')
            AND setpoint=$4 AND created_at<$3::timestamptz AND created_at<$5::timestamptz AND valid_until>=$3::timestamptz`,
        [tenantId, device, state.reported_at, state.reported_setpoint, state.reported_received_at]);
      }
      await client.query(`UPDATE public.gtb_thermostat_commands SET state='expired',
        error=CASE WHEN error='' THEN 'Consigne non observee avant expiration.' ELSE error END
        WHERE tenant_id=$1 AND dev_eui=$2 AND valid_until<=$3 AND state IN ('queued','unknown')`,
      [tenantId, device, new Date(time).toISOString()]);
      if (!state.enabled) return;
      controllable(state);
      let target = desired(state, time);
      if (target.key === state.last_desired_key) {
        const command = await client.query(`SELECT state,error FROM public.gtb_thermostat_commands
          WHERE tenant_id=$1 AND dev_eui=$2 AND desired_key=$3`, [tenantId, device, target.key]);
        const current = command.rows[0];
        await client.query(`UPDATE public.gtb_thermostats SET worker_error=$3 WHERE tenant_id=$1 AND dev_eui=$2`,
          [tenantId, device, current && ["unknown","expired"].includes(current.state) ? current.error : ""]);
        return;
      }
      const uncertain = await client.query(`SELECT id FROM public.gtb_thermostat_commands
        WHERE tenant_id=$1 AND dev_eui=$2 AND queue_id IS NULL AND state='unknown' AND valid_until>$3 LIMIT 1`,
      [tenantId, device, new Date(time).toISOString()]);
      if (uncertain.rows.length) fail(503, "Un envoi precedent reste incertain : attendre son expiration avant une nouvelle commande.");
      await transport.validate(state);
      const queue = await transport.queue(device);
      time = now();
      if (queue.some(item => item.expiresAt === null || item.expiresAt > time)) {
        fail(503, "File ChirpStack non vide : nouvelle consigne en attente du traitement ou de l expiration precedente.");
      }
      target = desired(state, time);
      const expiresAt = deadline(state, time);
      if (expiresAt - time < 5000) return;
      const id = randomUUID();
      // Commit the intent before network I/O; after a crash, never blindly enqueue it again.
      await client.query("BEGIN");
      try {
        await client.query(`INSERT INTO public.gtb_thermostat_commands
          (id,tenant_id,dev_eui,desired_key,source,setpoint,state,created_at,valid_until)
          VALUES($1,$2,$3,$4,$5,$6,'dispatching',$7,$8)`,
        [id, tenantId, device, target.key, target.source, target.setpoint, new Date(time).toISOString(), new Date(expiresAt).toISOString()]);
        await client.query(`UPDATE public.gtb_thermostats SET last_desired_key=$3,worker_error=''
          WHERE tenant_id=$1 AND dev_eui=$2`, [tenantId, device, target.key]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      let queueId;
      try { queueId = await transport.enqueue(device, encodeSetpoint(target.setpoint), expiresAt); }
      catch (error) {
        logger.error({ code: error.code || error.name }, "Thermostat enqueue outcome unknown");
        await client.query(`UPDATE public.gtb_thermostat_commands SET state='unknown',
          error='Envoi non confirme : verifier ChirpStack. Pas de relance automatique.' WHERE id=$1`, [id]);
        fail(503, "Mise en file non confirmee ; verifier le journal avant toute nouvelle demande.");
      }
      await client.query(`UPDATE public.gtb_thermostat_commands SET state='queued',queue_id=$2,submitted_at=$3 WHERE id=$1`,
        [id, queueId, new Date(time).toISOString()]);
    } catch (error) {
      logger.error({ code: error.code || error.name }, "Thermostat processing failed");
      if (locked) await client.query(`UPDATE public.gtb_thermostats SET worker_error=$3 WHERE tenant_id=$1 AND dev_eui=$2`,
        [tenantId, device, error instanceof ThermostatError ? error.message
          : "Commande indisponible : verifier la connexion, les droits et l identite ChirpStack."]);
      throw error;
    } finally {
      let unlockError;
      try { if (locked) await client.query("SELECT pg_advisory_unlock(715017,hashtext($1))", [key]); }
      catch (error) { unlockError = error; throw error; }
      finally { client.release(unlockError); }
    }
  }
  async function tick() {
    if (running || closing) return;
    running = true;
    try {
      let failures = 0;
      for (const device of await list()) {
        if (!device.revision) continue;
        try { await processDevice(device.dev_eui); } catch { failures++; }
      }
      status.last_run = new Date(now()).toISOString();
      status.error = failures ? `${failures} thermostat(s) en erreur : consulter leur etat et le journal.` : null;
    } catch (error) {
      status.error = "Service thermostats indisponible : verifier PostgreSQL et la migration 017.";
      logger.error({ code: error.code || error.name }, "Thermostat scheduler failed");
    } finally { running = false; }
  }
  return { status, list, mutate, journal, tick,
    async close() {
      closing = true;
      while (running) await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
}
module.exports = { createService, ThermostatError };
