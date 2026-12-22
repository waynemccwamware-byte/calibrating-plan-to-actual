// Flight Log Hub — shared server code for netlify/functions/hub.mjs (not a function itself).
// Dependency-free on purpose (App Conventions §1: no npm install, no build step).
//
// Pieces:
//   blobs      — dependency-free Netlify Blobs client (Tracking Piston GA Accidents' common.mjs, plus raw bytes)
//   seal/open  — AES-GCM for the service tokens kept per account (key: secret env var HUB_KEY)
//   sendEmail  — sign-in emails through Resend (secret env var RESEND_API_KEY; sender domain alerts.wamware.com)
//   logHead    — reads a log's first lines: kind (G1000 / GTN / Avidyne), system ID, airframe, first time stamp
//   savvy*     — SavvyAviation File Upload API, V2 (github.com/savvyaviation/api-docs, read 05-Dec-2026)

export const STORE = 'calibrating-hub';
export const APP_URL = 'https://calibrating-plan-to-actual.netlify.app/hub/';
const env = k => (globalThis.Netlify ? Netlify.env.get(k) : process.env[k]);

// ---------------------------------------------------------------- Blobs
function blobsContext() {
  const raw = globalThis.netlifyBlobsContext
    || (globalThis.Netlify && globalThis.Netlify.env && globalThis.Netlify.env.get('NETLIFY_BLOBS_CONTEXT'))
    || (typeof process !== 'undefined' && process.env ? process.env.NETLIFY_BLOBS_CONTEXT : '');
  if (typeof raw !== 'string' || !raw) return {};
  try { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch (e) { return {}; }
}

export function blobs(context) {
  const ctx = blobsContext();
  if (!ctx.siteID && context && context.site && context.site.id) ctx.siteID = context.site.id;
  const ok = !!(ctx.siteID && ctx.token && ctx.edgeURL);
  const url = (base, key) => new URL(`/${ctx.siteID}/${STORE}/${encodeURIComponent(key)}`, base).toString();
  const need = () => { if (!ok) throw new Error('Blobs context unavailable'); };
  const auth = { authorization: `Bearer ${ctx.token}` };
  return {
    ok,
    async get(key) {
      need();
      const r = await fetch(url(ctx.uncachedEdgeURL || ctx.edgeURL, key), { headers: auth });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`Blobs GET ${key}: HTTP ${r.status}`);
      const t = await r.text();
      try { return JSON.parse(t); } catch (e) { return null; }
    },
    async set(key, value) {
      need();
      const r = await fetch(url(ctx.edgeURL, key), { method: 'PUT', headers: { ...auth, 'content-type': 'text/plain' }, body: JSON.stringify(value) });
      if (!r.ok) throw new Error(`Blobs PUT ${key}: HTTP ${r.status}`);
    },
    async del(key) {
      need();
      const r = await fetch(url(ctx.edgeURL, key), { method: 'DELETE', headers: auth });
      if (!r.ok && r.status !== 404) throw new Error(`Blobs DELETE ${key}: HTTP ${r.status}`);
    },
    async getBytes(key) {
      need();
      const r = await fetch(url(ctx.uncachedEdgeURL || ctx.edgeURL, key), { headers: auth });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`Blobs GET ${key}: HTTP ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    },
    async setBytes(key, bytes) {
      need();
      const r = await fetch(url(ctx.edgeURL, key), { method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: bytes });
      if (!r.ok) throw new Error(`Blobs PUT ${key}: HTTP ${r.status}`);
    },
  };
}

// ---------------------------------------------------------------- small helpers
export const json = (status, obj, headers = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});
export const sha = async t => {
  const data = typeof t === 'string' ? new TextEncoder().encode(t) : t;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(b => b.toString(16).padStart(2, '0')).join('');
};
export const rnd = (n, a = 'abcdefghijkmnpqrstuvwxyz23456789') => { const b = new Uint8Array(n); crypto.getRandomValues(b); return [...b].map(x => a[x % a.length]).join(''); };

export async function gunzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
export async function gzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// ---------------------------------------------------------------- service tokens at rest
// AES-GCM with HUB_KEY (32 random bytes, base64; a secret on the Netlify site). Without HUB_KEY nothing is stored.
async function key() {
  const k = env('HUB_KEY');
  if (!k) throw new Error('HUB_KEY is not set on this Netlify site');
  return crypto.subtle.importKey('raw', Buffer.from(k, 'base64'), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function seal(text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), new TextEncoder().encode(text)));
  return Buffer.from(iv).toString('base64') + '.' + Buffer.from(ct).toString('base64');
}
export async function unseal(box) {
  if (!box) return '';
  const [iv, ct] = String(box).split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(iv, 'base64') }, await key(), Buffer.from(ct, 'base64'));
  return new TextDecoder().decode(pt);
}

// ---------------------------------------------------------------- email (Resend)
export const emailReady = () => !!env('RESEND_API_KEY');
export async function sendEmail(to, subject, text) {
  const k = env('RESEND_API_KEY');
  if (!k) return { ok: false, why: 'Email sending is not set up on this site yet (RESEND_API_KEY).' };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env('HUB_FROM') || 'Calibrating Flight Log Hub <hub@alerts.wamware.com>', to: [to], subject: String(subject).slice(0, 200), text }),
  });
  let why = '';
  if (!r.ok) { try { why = (await r.json()).message || ''; } catch (e) { /* ignore */ } }
  return { ok: r.ok, status: r.status, why };
}

// ---------------------------------------------------------------- log head
// The first lines are enough to tell what a file is and which logger session it holds.
// G1000 / G1000 NXi / Perspective: line 1 "#airframe_info, ... airframe_name="…", system_id="…"", then a units line, then
// column names ("Lcl Date, Lcl Time, UTCOfst, …"), then one row per second. GTN 650/750 logs use the same layout.
// Avidyne Entegra: line 1 "Avidyne Engine Data Log; DAU Software ID: n", line 2 the start date and time (taken as UTC).
// logKey = logger + first time stamp to the minute (UTC). The G1000 starts a new file at each power-up, so this names
// one power-up; it catches a renamed copy of the same log (App Conventions §3f, "belt and braces").
export function logHead(text) {
  const head = text.slice(0, 400000).split(/\r?\n/, 600);   // a log's first rows can be undated until the GPS has a fix
  if (/^﻿?\s*Avidyne Engine Data Log/i.test(head[0] || '')) {
    const sw = (/DAU Software ID:\s*(\S+)/i.exec(head[0]) || [])[1] || '';
    const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})/.exec(head[1] || '');
    if (!m) return null;
    const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    const t = `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}T${String(m[4]).padStart(2, '0')}:${m[5]}`;
    return { kind: 'Avidyne', sysId: sw ? 'DAU ' + sw : '', airframe: '', startUtc: t, logKey: ['avidyne', sw, t].join('|') };
  }
  const meta = {};
  let hdr = -1;
  for (let i = 0; i < head.length; i++) {
    const l = head[i];
    if (/^#airframe_info/i.test(l)) l.replace(/(\w+)="([^"]*)"/g, (m, k, v) => { meta[k] = v; return m; });
    if (!l.startsWith('#') && /(^|,)lcltime(,|$)/.test(l.toLowerCase().replace(/\s+/g, ''))) { hdr = i; break; }
  }
  if (hdr < 0) return null;
  const names = head[hdr].split(',').map(s => s.toLowerCase().replace(/\s+/g, ''));
  const iD = names.indexOf('lcldate'), iT = names.indexOf('lcltime'), iO = names.indexOf('utcofst');
  let startUtc = '';
  for (let i = hdr + 1; i < head.length && !startUtc; i++) {
    const f = (head[i] || '').split(',');
    const d = (f[iD] || '').trim(), t = (f[iT] || '').trim(), o = (f[iO] || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{1,2}:\d{2}/.test(t)) continue;
    const om = /^([+-])?(\d{1,2}):?(\d{2})?/.exec(o);
    const offMin = om ? (om[1] === '-' ? -1 : 1) * (+om[2] * 60 + +(om[3] || 0)) : 0;
    const local = Date.parse(`${d}T${t.length < 8 ? '0' + t : t}Z`);
    if (isFinite(local)) startUtc = new Date(local - offMin * 60e3).toISOString().slice(0, 16);
  }
  const kind = /gtn/i.test(meta.airframe_name || '') || names.includes('fqtyc') ? 'GTN' : 'G1000';
  const sysId = meta.system_id || '', airframe = meta.airframe_name || '';
  return { kind, sysId, airframe, startUtc, logKey: startUtc ? [kind.toLowerCase(), sysId || airframe, startUtc].join('|') : '' };
}

// ---------------------------------------------------------------- SavvyAviation (File Upload API V2)
const SAVVY = 'https://apps.savvyaviation.com';
export async function savvyAircraft(token) {
  const fd = new FormData(); fd.set('token', token);
  const r = await fetch(`${SAVVY}/get-aircraft/`, { method: 'POST', body: fd, redirect: 'follow' });
  if (r.status === 401 || r.status === 403) return { ok: false, why: 'Savvy did not accept that token.' };
  if (!r.ok) return { ok: false, why: `Savvy answered HTTP ${r.status}.` };
  const list = await r.json().catch(() => null);
  if (!Array.isArray(list)) return { ok: false, why: 'Savvy did not accept that token.' };
  return { ok: true, aircraft: list.map(a => ({ id: a.id, tail: a.registration_no })) };
}
// Step 1 asks Savvy for a presigned S3 form, step 2 posts the file to S3 (HTTP 204), step 3 (savvyStatus) reads how
// Savvy's parsing went. Final states: success, duplication, flight_duplication, partial, failure, timeout,
// file_not_found, unable_to_compute_hash.
export async function savvySend(token, aircraftId, name, bytes) {
  const fd = new FormData(); fd.set('token', token); fd.set('filename', name);
  const r1 = await fetch(`${SAVVY}/request_upload_url/${encodeURIComponent(aircraftId)}/`, { method: 'POST', body: fd, redirect: 'follow' });
  const j = await r1.json().catch(() => null);
  if (!r1.ok || !j || j.status !== 'OK' || !j.upload_url) return { ok: false, why: `Savvy refused the upload (HTTP ${r1.status}${j && j.error ? ', ' + j.error : ''}).` };
  const s3 = new FormData();
  for (const [k, v] of Object.entries(j.fields || {})) s3.set(k, v);
  s3.set('file', new Blob([bytes], { type: 'text/csv' }), name);   // file goes last, as S3 requires
  const r2 = await fetch(j.upload_url, { method: 'POST', body: s3 });
  if (r2.status !== 204 && !r2.ok) return { ok: false, why: `Savvy's storage refused the file (HTTP ${r2.status}).`, fileId: j.id };
  return { ok: true, fileId: j.id, status: 'parsing' };
}
export async function savvyStatus(token, fileId) {
  const r = await fetch(`${SAVVY}/upload_status/${encodeURIComponent(fileId)}/`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'follow' });
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  return j && j.status ? String(j.status).replace(/\s*\(.*\)$/, '').trim() : null;
}
// ---------------------------------------------------------------- FlySto (public API, token from flysto.net/account/api)
// No official doc found (05-Dec-2026). Endpoints from the open-source G3X uploader github.com/elvinzhou/g3xuploader
// (flysto.py, FLYSTO_UPLOAD_DESIGN.md): GET /public-api/logs?type=all lists logs; POST /public-api/log-upload takes a zip
// holding one log (Content-Type application/zip). Both with Authorization: Bearer <token>. Its notes say FlySto does not
// skip duplicates, so the hub's own record decides what to send. Upload by token was unconfirmed there; tested here.
const FLYSTO = 'https://www.flysto.net';
const listOf = j => Array.isArray(j) ? j : (j && (j.logs || j.data || j.items || j.results || j.content)) || [];
const dayOf = v => { const s = String(v || ''); const m = /^(\d{4}-\d{2}-\d{2})/.exec(s); if (m) return m[1]; const t = Date.parse(s + ' UTC'); return isFinite(t) ? new Date(t).toISOString().slice(0, 10) : ''; };
export function flystoLogDay(l) {
  return dayOf(l.takeoff || l.takeoffTime || l.takeoff_time || l.start || l.startTime || l.landing || l.landingTime) || dayOf(l.date);
}
export async function flystoLogs(token) {
  const r = await fetch(`${FLYSTO}/public-api/logs?type=all`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (r.status === 401 || r.status === 403) return { ok: false, why: `FlySto did not accept that token (HTTP ${r.status}).` };
  const text = await r.text();
  if (!r.ok) return { ok: false, why: `FlySto answered HTTP ${r.status}.` };
  let j = null; try { j = JSON.parse(text); } catch (e) { return { ok: false, why: 'FlySto answered with something other than JSON.' }; }
  const list = listOf(j);
  const days = list.map(flystoLogDay).filter(Boolean).sort();
  // shape: field names only (no values), to see what FlySto sends
  const shape = { top: Array.isArray(j) ? 'array' : Object.keys(j || {}).slice(0, 12), item: list[0] ? Object.keys(list[0]).slice(0, 25) : [] };
  return { ok: true, count: list.length, latestDay: days[days.length - 1] || '', shape };
}

// Minimal zip (one deflated file), dependency-free.
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
export async function zipOne(name, bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const data = new Uint8Array(await new Response(s).arrayBuffer());
  const nm = new TextEncoder().encode(name), crc = crc32(bytes);
  const loc = new DataView(new ArrayBuffer(30));
  loc.setUint32(0, 0x04034b50, true); loc.setUint16(4, 20, true); loc.setUint16(8, 8, true);
  loc.setUint32(14, crc, true); loc.setUint32(18, data.length, true); loc.setUint32(22, bytes.length, true); loc.setUint16(26, nm.length, true);
  const cen = new DataView(new ArrayBuffer(46));
  cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(10, 8, true);
  cen.setUint32(16, crc, true); cen.setUint32(20, data.length, true); cen.setUint32(24, bytes.length, true); cen.setUint16(28, nm.length, true);
  const cenOff = 30 + nm.length + data.length;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, 1, true); end.setUint16(10, 1, true);
  end.setUint32(12, 46 + nm.length, true); end.setUint32(16, cenOff, true);
  const parts = [new Uint8Array(loc.buffer), nm, data, new Uint8Array(cen.buffer), nm, new Uint8Array(end.buffer)];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export async function flystoSend(token, name, bytes) {
  const zip = await zipOne(name, bytes);
  const r = await fetch(`${FLYSTO}/public-api/log-upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/zip' }, body: zip });
  let body = ''; try { body = (await r.text()).slice(0, 300); } catch (e) { /* ignore */ }
  if (r.ok) return { ok: true, status: 'sent', http: r.status, note: body.slice(0, 120) };
  return { ok: false, why: `FlySto refused the upload (HTTP ${r.status}${body ? ': ' + body.replace(/\s+/g, ' ').slice(0, 120) : ''}).` };
}

export const SAVVY_FINAL = new Set(['success', 'duplication', 'flight_duplication', 'partial', 'failure', 'timeout', 'file_not_found', 'unable_to_compute_hash']);

// ---------------------------------------------------------------- Google Drive (each user's own Drive, scope drive.file)
// Google Cloud project geezergeek-flight-log-hub (05-Dec-2026), consent screen In production since 21-Dec-2026 (in Testing, Google ends the permission after 7 days), Web client below.
// The page gets an authorization code with Google Identity Services (initCodeClient, popup); the server trades it for a
// refresh token (sealed with HUB_KEY) using GOOGLE_CLIENT_SECRET. drive.file only reaches files this app creates.
export const GOOGLE_CLIENT_ID = '1025137370531-vj3rj80nf6ue6ifvf2u2pt9bc52apu1s.apps.googleusercontent.com';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export async function googleExchange(code, origin) {
  const secret = env('GOOGLE_CLIENT_SECRET');
  if (!secret) return { ok: false, why: 'GOOGLE_CLIENT_SECRET is not set on this site.' };
  let last = '';
  for (const redirect of [origin, 'postmessage']) {   // Google's guide: the calling page's origin; older GIS used "postmessage"
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: GOOGLE_CLIENT_ID, client_secret: secret, redirect_uri: redirect, grant_type: 'authorization_code' }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return { ok: true, refresh: j.refresh_token || '', access: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1e3 };
    last = j.error_description || j.error || ('HTTP ' + r.status);
    if (j.error !== 'redirect_uri_mismatch') break;
  }
  return { ok: false, why: 'Google refused the sign-in: ' + last };
}
export async function googleAccess(refresh) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: env('GOOGLE_CLIENT_SECRET') || '', refresh_token: refresh, grant_type: 'refresh_token' }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, why: j.error === 'invalid_grant' ? 'Google Drive access was withdrawn; connect Drive again.' : 'Google answered ' + (j.error || r.status) };
  return { ok: true, access: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1e3 };
}
export async function driveFolder(access, name) {
  const r = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,webViewLink', { method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' }) });
  const j = await r.json().catch(() => ({}));
  return r.ok ? { ok: true, id: j.id, link: j.webViewLink } : { ok: false, why: 'Drive refused to make the folder (' + ((j.error && j.error.message) || r.status) + ').' };
}
// Resumable upload (works for any size): start a session, then send the bytes.
export async function driveUpload(access, folderId, name, bytes) {
  const r1 = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', { method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'text/csv', 'X-Upload-Content-Length': String(bytes.length) },
    body: JSON.stringify({ name, parents: [folderId] }) });
  const loc = r1.headers.get('location');
  if (!r1.ok || !loc) return { ok: false, why: 'Drive refused the upload (HTTP ' + r1.status + ').' };
  const r2 = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': 'text/csv' }, body: bytes });
  const j = await r2.json().catch(() => ({}));
  return r2.ok && j.id ? { ok: true, id: j.id } : { ok: false, why: 'Drive upload failed (HTTP ' + r2.status + ').' };
}

// Drive: delete one file the app made (drive.file covers it)
export async function driveDelete(access, fileId) {
  const r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId), { method: 'DELETE', headers: { Authorization: `Bearer ${access}` } });
  return r.ok || r.status === 404;
}
// When a log's rows carry no date in the part read, its file name (log_YYMMDD_HHMMSS_…) gives the start in local time.
export function nameStart(name) {
  const m = /log_(\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})/.exec(String(name || ''));
  return m ? `20${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}` : '';
}
