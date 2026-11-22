// Tables printed from the built package's own POLICY_PRESETS, so the reference pages show
// the values the code runs with.

const PROFILES = ['open', 'guarded', 'kiosk'];
const tick = (v) => '`' + v + '`';

/** A duration the way a person says it: 8 h, 15 min, 60 s, 600 ms. */
function duration(ms) {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms >= 300_000 && ms % 60_000 === 0) return `${ms / 60_000} min`;
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000} s`;
  return `${ms} ms`;
}

function show(field, v) {
  if (Array.isArray(v)) return v.length === 0 ? 'none' : v.map(tick).join(', ');
  if (v !== null && typeof v === 'object') return 'none';
  // a profile that has `false` where another has an object (human.burst in kiosk) has it off, and so has a time of 0
  if (v === undefined || v === false) return 'off';
  if (typeof v === 'number') return /Ms$/.test(field) ? (v === 0 ? 'off' : duration(v)) : String(v);
  return tick(v);
}

/** The three policy presets as one table: a row per field, nested fields written with a dot. */
export function presetTable(presets) {
  const rows = [];
  const walk = (field, get) => {
    const sample = get(presets.open);
    if (sample !== null && typeof sample === 'object' && !Array.isArray(sample) && Object.keys(sample).length > 0) {
      for (const k of Object.keys(sample)) walk(`${field}.${k}`, (p) => get(p)[k]);
      return;
    }
    rows.push(`| ${tick(field)} | ${PROFILES.map((p) => show(field, get(presets[p]))).join(' | ')} |`);
  };
  for (const k of Object.keys(presets.open)) if (k !== 'profile') walk(k, (p) => p[k]);
  return [`| Field | ${PROFILES.map(tick).join(' | ')} |`, '|---|---|---|---|', ...rows].join('\n');
}

/** Requests per second by scope, per profile. */
export function rateTable(presets, scopes) {
  return [`| scope | ${PROFILES.map(tick).join(' | ')} |`, '|---|---|---|---|', ...scopes.map((s) => `| ${tick(s)} | ${PROFILES.map((p) => presets[p].rates[s]).join(' | ')} |`)].join('\n');
}
