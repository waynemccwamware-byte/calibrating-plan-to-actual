// FAA registry lookup by N-number: aircraft and engine only (never the owner).
// GET /.netlify/functions/faa?n=211WP  ->  { n, mfr, model, year, engineType, engineMfr, engineModel, hp, hpSource }
// Source: https://registry.faa.gov/AircraftInquiry/Search/NNumberResult (official FAA registry, updated each federal working day).
// Horsepower is not on that page; it comes from site/data/engines.json, built monthly from the FAA's ENGINE.txt reference file.
import { readFile } from 'node:fs/promises';

const cell = (html, label) => {
  const m = new RegExp('data-label="' + label.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '">([^<]*)<', 'i').exec(html);
  if (!m) return null;
  return m[1].replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
};
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

let ENGINES = null;
async function engines(){
  if (ENGINES) return ENGINES;
  for (const p of [new URL('../../site/data/engines.json', import.meta.url), new URL('./engines.json', import.meta.url)]){
    try { ENGINES = JSON.parse(await readFile(p, 'utf8')); return ENGINES; } catch (e) {}
  }
  ENGINES = { rows: [] }; return ENGINES;
}
function findHp(table, mfr, model){
  const nm = norm(model), nf = norm(mfr).slice(0, 4);
  const rows = (table.rows || []).filter(r => r.hp > 0 && (!nf || norm(r.mfr).startsWith(nf)));
  let hit = rows.find(r => norm(r.model) === nm);
  if (!hit) hit = rows.filter(r => nm.startsWith(norm(r.model)) && norm(r.model).length >= 5).sort((a, b) => norm(b.model).length - norm(a.model).length)[0];
  if (!hit) hit = rows.filter(r => norm(r.model).startsWith(nm) && nm.length >= 5)[0];
  return hit ? { hp: hit.hp, matched: hit.mfr + ' ' + hit.model } : null;
}

export default async (req) => {
  const url = new URL(req.url);
  let n = String(url.searchParams.get('n') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (n.startsWith('N')) n = n.slice(1);
  const json = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' } });
  if (!/^[0-9][0-9A-Z]{0,4}$/.test(n)) return json({ error: 'Enter a US N-number, e.g. N211WP.' }, 400);
  let html;
  try {
    const r = await fetch('https://registry.faa.gov/AircraftInquiry/Search/NNumberResult?nNumberTxt=' + encodeURIComponent(n), { headers: { 'user-agent': 'GeezerGeek Pilot app (calibrating-plan-to-actual)' } });
    if (!r.ok) return json({ error: 'The FAA registry answered ' + r.status + '.' }, 502);
    html = await r.text();
  } catch (e) { return json({ error: 'Could not reach the FAA registry.' }, 502); }
  const engineModel = cell(html, 'Engine Model'), engineMfr = cell(html, 'Engine Manufacturer');
  const out = {
    n: 'N' + n,
    mfr: cell(html, 'Manufacturer Name'), model: cell(html, 'Model'), year: cell(html, 'Mfr Year'),
    engineType: cell(html, 'Engine Type'), engineMfr, engineModel, hp: null, hpSource: null
  };
  if (!out.mfr && !engineModel) return json({ error: 'No current FAA registration found for N' + n + '.' }, 404);
  const t = await engines();
  const h = engineModel ? findHp(t, engineMfr, engineModel) : null;
  if (h){ out.hp = h.hp; out.hpSource = 'FAA engine reference file (' + h.matched + (t.built ? ', ' + t.built : '') + ')'; }
  return json(out);
};
