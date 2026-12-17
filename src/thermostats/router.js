const express = require("express");
const { createHash, timingSafeEqual } = require("node:crypto");
const { z } = require("zod");
const { settingsSchema, setpoint } = require("./schedule");
const { ThermostatError } = require("./service");

const revision = z.number().int().min(0).max(2147483647);
const mutation = { revision, request_id: z.uuid() };
const settings = z.object({ ...mutation, enabled: z.boolean(), settings: settingsSchema }).strict();
const override = z.object({ ...mutation, setpoint, until: z.iso.datetime({ offset: true }) }).strict();
const plain = z.object(mutation).strict();
function createThermostatRouter() {
  const router = express.Router();
  router.use((req, res, next) => {
    const runtime = req.app.locals.thermostats;
    if (!runtime?.apiToken) return res.status(503).json({ error: "Thermostats desactives : configurer THERMOSTAT_API_TOKEN et THERMOSTATS_ENABLED dans GTBApi." });
    const bearer = /^Bearer ([A-Za-z0-9._~+/-]+={0,2})$/i.exec(req.get("authorization") || "");
    const hash = value => createHash("sha256").update(value).digest();
    if (!bearer || !timingSafeEqual(hash(bearer[1]), hash(runtime.apiToken))) {
      res.set("WWW-Authenticate", 'Bearer realm="gtb-thermostats"');
      return res.status(401).json({ error: "Cle Bearer absente ou invalide." });
    }
    if (req.path === "/status" && req.method === "GET") return next();
    if (!runtime.service) return res.status(503).json({ error: runtime.status.error || "Activer et configurer le service thermostats dans GTBApi." });
    next();
  });
  router.use(express.json({ limit: "8kb", inflate: false }));
  const handle = callback => async (req, res) => {
    if (Object.keys(req.query).length) return res.status(400).json({ error: "Aucun parametre de requete attendu." });
    try { await callback(req, res, req.app.locals.thermostats.service); }
    catch (error) {
      if (error instanceof ThermostatError) return res.status(error.status).json({ error: error.message });
      if (["40001","40P01","55P03","23505"].includes(error.code)) return res.status(409).json({ error: "Modification concurrente : actualiser avant de recommencer." });
      if (["42P01","42703","42883"].includes(error.code)) return res.status(409).json({ error: "Appliquer gtbapi/database/017_thermostats.sql et ses droits." });
      req.log.error({ code: error.code || error.name }, "Thermostat API failed");
      res.status(503).json({ error: "Thermostats indisponibles : verifier les connexions et les droits du service." });
    }
  };
  router.get("/status", handle(async (req, res) => res.json(req.app.locals.thermostats.status)));
  router.get("/", handle(async (_req, res, service) => res.json({ thermostats: await service.list() })));
  router.use("/:device", (req, res, next) => /^[0-9a-f]{16}$/.test(req.params.device)
    ? next() : res.status(400).json({ error: "DevEUI invalide." }));
  router.get("/:device/journal", handle(async (req, res, service) => res.json(await service.journal(req.params.device))));
  for (const [path, method, action, schema] of [
    ["settings","put","settings",settings], ["override","post","override",override],
    ["resume","post","resume",plain], ["retry","post","retry",plain]
  ]) {
    router[method](`/:device/${path}`, handle(async (req, res, service) => {
      const parsed = schema.safeParse(req.body);
      const actor = z.string().trim().min(1).max(160).safeParse(req.get("x-thermostat-actor") || "API");
      if (!parsed.success || !actor.success) return res.status(400).json({ error: "Planning, consigne, revision ou identifiant de requete invalide." });
      const thermostat = await service.mutate(req.params.device, action, parsed.data, actor.data);
      res.status(202).json({ accepted: true, thermostat, message: "Configuration acceptee ; ce n est pas une confirmation d application radio." });
    }));
  }
  router.use((error, _req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Maximum 8 Kio pour un planning." });
    if (error.status === 400 || error.status === 415) return res.status(error.status).json({ error: "Envoyer un corps JSON UTF-8 valide, non compresse." });
    next(error);
  });
  return router;
}
module.exports = { createThermostatRouter };
