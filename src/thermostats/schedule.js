const { z } = require("zod");

const setpoint = z.number().finite().min(7.5).max(28.5).refine(value => Number.isInteger(value * 2));
const period = z.object({ start: z.number().int().min(0).max(1439), end: z.number().int().min(1).max(1440) })
  .strict().refine(value => value.start < value.end);
const periods = z.array(period).max(6).refine(values => {
  const sorted = [...values].sort((a, b) => a.start - b.start);
  return sorted.every((value, index) => !index || sorted[index - 1].end <= value.start);
}, "Plages horaires superposees");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
const settingsSchema = z.object({
  timezone: z.literal("Europe/Paris"),
  comfort: setpoint, reduced: setpoint,
  week: z.array(periods).length(7),
  exceptions: z.array(z.object({ date, periods }).strict()).max(20)
    .refine(values => new Set(values.map(value => value.date)).size === values.length, "Dates dupliquees")
}).strict();
const defaultSettings = {
  timezone: "Europe/Paris", comfort: 21, reduced: 16,
  week: Array.from({ length: 7 }, () => []), exceptions: []
};
const profilePattern = "^(nodon[-_ ]?)?trv[-_ ]8[-_ ]1[-_ ]00$";
const isNodon = name => new RegExp(profilePattern, "i").test(name.trim());
const formatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "longOffset"
});
function localTime(time) {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(time)).map(part => [part.type, part.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  return { date: day, offset: parts.timeZoneName, day: (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7,
    minute: Number(parts.hour) * 60 + Number(parts.minute) };
}
function desired(state, now) {
  if (!state.enabled) return null;
  if (state.override_until && new Date(state.override_until).getTime() > now) {
    return { setpoint: state.override_setpoint, source: "override", key: `${state.revision}:override` };
  }
  const local = localTime(now), settings = state.settings;
  const exception = settings.exceptions.find(value => value.date === local.date);
  const windows = [...(exception ? exception.periods : settings.week[local.day])].sort((a, b) => a.start - b.start);
  const active = windows.findIndex(value => local.minute >= value.start && local.minute < value.end);
  const segment = windows.filter(value => value.end <= local.minute).length;
  return { setpoint: active >= 0 ? settings.comfort : settings.reduced, source: "schedule",
    key: `${state.revision}:${local.date}:${local.offset}:${active >= 0 ? `comfort:${active}` : `reduced:${segment}`}` };
}
function deadline(state, now) {
  const current = desired(state, now);
  let end = now + 10 * 60000;
  if (current?.source === "override") end = Math.min(end, new Date(state.override_until).getTime());
  // Only the next ten minutes matter: minute-based Paris rules also cover DST gaps/folds.
  for (let time = Math.floor(now / 60000) * 60000 + 60000; time < end; time += 60000) {
    if (desired(state, time)?.key !== current?.key) return time;
  }
  return end;
}
function encodeSetpoint(value) {
  const checked = setpoint.parse(value);
  return Buffer.from([0xf5, 0x80, 0x80, checked * 2, 0x80, 0x80, 0x80, 0x80, 0xf4]);
}
module.exports = { settingsSchema, setpoint, defaultSettings, profilePattern, isNodon, localTime, desired, deadline, encodeSetpoint };
