// Flight Log Hub (Calibrating your Plan to Actual Flight Data) — one place to drop G1000 / GTN / Avidyne logs; the hub keeps
// the raw files (your archive), skips repeats (App Conventions §3f) and forwards new ones to SavvyAviation. FlySto and
// Calibrating itself come next (Wayne, 05-Dec-2026: build order 1 hub + Savvy, 2 FlySto, 3 Calibrating pulls, 4 Shortcuts).
//
// Accounts by email address, the Tracking Piston GA Accidents pattern (v0.51–v0.55): POST ?op=signin {email} emails a link
// and a 6-digit code (30 minutes); ?op=verify trades either for a session (`<id>.<token>`, header X-Session) that lasts
// until Sign out. ?op=waiting lets the page that asked sign itself in when the link is tapped in another browser.
//
//   GET  ?op=me                       account, Savvy settings (never the token), counts
//   POST ?op=savvy {token}|{aircraftId}|{clear:true}   check and keep the Savvy token (sealed with HUB_KEY), pick the aircraft
//   POST ?op=upload&name=<file>       body: the log, gzip-compressed by the page (header X-Gzip: 1) or plain
//   GET  ?op=files                    stored logs, newest first, with each one's Savvy state (pending ones re-checked)
//   POST ?op=flysto {token}|{clear:true}   check and keep the FlySto token; logs dated up to FlySto's latest flight count as
//                                     already there (FlySto doesn't skip duplicates, so the hub must not resend them)
//   POST ?op=push&to=savvy|flysto     send stored logs that destination doesn't have yet (up to 5 a call; the page repeats)
//   POST ?op=gconnect {code}          Google Drive: trade the page's authorization code for a refresh token, make the folder
//   GET  ?op=gtoken                   a short-lived Drive access token + folder id, for the page's bulk load straight to Drive
//   POST ?op=gdisconnect              forget the Drive connection (files stay in Drive)
//   GET  ?op=known                    fingerprints and logger keys of every stored log (the bulk load skips these)
//   POST ?op=index {items:[…]}        bulk load: index entries for logs the page put in Drive (no raw copy in Netlify;
//                                     Savvy and FlySto counted as already having them)
//   GET  ?op=catalog                  every stored log, compact (Calibrating syncs from this)
//   GET  ?op=raw&h=<sha>              one stored log's gzip bytes, when the hub keeps a copy (otherwise it's in Drive)
//   POST ?op=forget {name}           remove one stored log from the hub
//   POST ?op=signout | ?op=delete
//
// Storage (Netlify Blobs, store `calibrating-hub`): user/<id> · sess/<id> · emails {sha256(address): id} · files/<id>
// {list} · raw/<id>/<sha256 of the file> (gzip) · sent/<id> {savvy: {<sha>: {fileId, status, at, why}}} · signin-limits · req/<rid>
import { blobs, json, sha, rnd, gzip, gunzip, seal, unseal, sendEmail, emailReady, logHead, savvyAircraft, savvySend, savvyStatus, SAVVY_FINAL, flystoLogs, flystoSend, googleExchange, googleAccess, driveFolder, driveUpload, driveDelete, nameStart, GOOGLE_CLIENT_ID } from '../lib/hub-core.mjs';

const norm = e => String(e || '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/;
const ID_RE = /^[a-z0-9]{16}$/;
const otp6 = () => { const b = new Uint32Array(1); crypto.getRandomValues(b); return String(b[0] % 1e6).padStart(6, '0'); };
const SIGNIN_MIN = 30, SIGNIN_TRIES = 5, SIGNIN_GAP_S = 60, SIGNIN_DAY = 40;
const MAX_RAW = 60 * 1024 * 1024;       // a long G1000 log is ~10 MB; the page sends it gzipped (~1–2 MB)
const PUSH_PER_CALL = 5;

async function newSession(B, id) {
  const tok = rnd(32);
  const s = (await B.get('sess/' + id)) || { h: [] };
  s.h = [{ h: await sha(tok), at: new Date().toISOString() }, ...(s.h || [])].slice(0, 20);
  await B.set('sess/' + id, s);
  return `${id}.${tok}`;
}
async function fromSession(B, req) {
  const m = /^([a-z0-9]{16})\.([a-z0-9]{32})$/.exec(String(req.headers.get('x-session') || ''));
  if (!m) return null;
  const s = await B.get('sess/' + m[1]);
  const h = await sha(m[2]);
  if (!s || !(s.h || []).some(x => x.h === h)) return null;
  const u = await B.get('user/' + m[1]);
  return u ? { u, id: m[1], h } : null;
}

const pubUser = (u, extra = {}) => ({
  email: u.email, created: u.created,
  savvy: u.savvy ? { set: !!u.savvy.box, aircraftId: u.savvy.aircraftId || null, tail: u.savvy.tail || '', aircraft: u.savvy.aircraft || [] } : { set: false },
  flysto: u.flysto ? { set: !!u.flysto.box, latestDay: u.flysto.latestDay || '', count: u.flysto.count || 0 } : { set: false },
  gdrive: u.gdrive ? { set: !!u.gdrive.box, link: u.gdrive.link || '', folder: u.gdrive.folder || '' } : { set: false }, googleClientId: GOOGLE_CLIENT_ID,
  ...extra,
});
const destRow = s => s ? { status: s.status || (s.ok === false ? 'not sent' : 'sent'), why: s.why || '', at: s.at } : null;
const startOf = f => f.startUtc ? { startUtc: f.startUtc, startLocal: '' } : { startUtc: '', startLocal: nameStart(f.name) };
const fileRow = (f, sent) => ({ name: f.name, size: f.size, kind: f.kind, sysId: f.sysId, airframe: f.airframe, ...startOf(f), at: f.at,
  savvy: destRow((sent.savvy || {})[f.h]), flysto: destRow((sent.flysto || {})[f.h]), gdrive: destRow((sent.gdrive || {})[f.h]), bulk: !!f.bulk });
const ready = (u, to) => to === 'savvy' ? !!(u.savvy && u.savvy.box && u.savvy.aircraftId) : to === 'gdrive' ? !!(u.gdrive && u.gdrive.box && u.gdrive.folderId) : !!(u.flysto && u.flysto.box);
const DRIVE_FOLDER = 'Flight Log Hub';
const gCache = new Map();   // user id -> {access, exp}, for this function instance only
async function gAccess(u) {
  const c = gCache.get(u.id);
  if (c && c.exp - Date.now() > 120e3) return { ok: true, ...c };
  const r = await googleAccess(await unseal(u.gdrive.box));
  if (r.ok) gCache.set(u.id, { access: r.access, exp: r.exp });
  return r;
}
async function sendToDrive(u, f, bytes, sent) {
  sent.gdrive = sent.gdrive || {};
  const a = await gAccess(u);
  const r = a.ok ? await driveUpload(a.access, u.gdrive.folderId, f.name, bytes).catch(e => ({ ok: false, why: String(e.message || e) })) : a;
  sent.gdrive[f.h] = r.ok ? { status: 'sent', id: r.id, at: new Date().toISOString() } : { ok: false, status: 'not sent', why: r.why, at: new Date().toISOString() };
  return sent.gdrive[f.h];
}
// FlySto keeps no duplicate check of its own: a log dated on or before the latest flight FlySto had when it was
// connected counts as already there and is not sent. Two flights on that day: the second one waits for "Send to
// FlySto" (better a missed send than a doubled flight). Logs the hub sends itself are kept apart by their own send
// records, so a send no longer moves that date (v0.7.4, 06-Dec-2026: it had, and the second of two new 03-Dec
// flights was then taken as already there).
const flystoHas = (u, f) => !!(u.flysto && u.flysto.latestDay && f.startUtc && f.startUtc.slice(0, 10) <= u.flysto.latestDay);

async function sendToFlysto(u, f, bytes, sent) {
  sent.flysto = sent.flysto || {};
  const r = await flystoSend(await unseal(u.flysto.box), f.name, bytes).catch(e => ({ ok: false, why: String(e.message || e) }));
  sent.flysto[f.h] = r.ok ? { status: 'sent', http: r.http, note: r.note || '', at: new Date().toISOString() }
    : { ok: false, status: 'not sent', why: r.why, at: new Date().toISOString() };
  return sent.flysto[f.h];
}
const markThere = (sent, f) => { sent.flysto = sent.flysto || {}; sent.flysto[f.h] = { status: 'there', at: new Date().toISOString() }; return sent.flysto[f.h]; };

async function sendToSavvy(B, u, id, f, bytes, sent) {
  const token = await unseal(u.savvy.box);
  const r = await savvySend(token, u.savvy.aircraftId, f.name, bytes).catch(e => ({ ok: false, why: String(e.message || e) }));
  sent.savvy = sent.savvy || {};
  sent.savvy[f.h] = r.ok ? { fileId: r.fileId, status: r.status, at: new Date().toISOString() }
    : { ok: false, status: 'not sent', why: r.why, fileId: r.fileId || null, at: new Date().toISOString() };
  return sent.savvy[f.h];
}

export default async (req, context) => {
  const url = new URL(req.url);
  const op = url.searchParams.get('op') || '';
  const B = blobs(context);
  if (!B.ok) return json(503, { error: 'Storage unavailable' });
  const appUrl = `${url.origin}/hub/`;   // the preview's own address on a branch deploy

  try {
    // ---- sign-in ----
    if (op === 'signin' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const raw = String(body.email || '').trim(), e = norm(raw);
      if (!EMAIL_RE.test(e)) return json(400, { error: 'That isn\'t an email address.' });
      if (!emailReady()) return json(503, { error: 'Email sending is not set up on this site yet.' });
      const eh = await sha(e), day = new Date().toISOString().slice(0, 10);
      const rl = (await B.get('signin-limits')) || {};
      if (rl.day !== day) { rl.day = day; rl.n = 0; rl.last = {}; }
      if (rl.last[eh] && Date.now() - rl.last[eh] < SIGNIN_GAP_S * 1e3) return json(429, { error: 'We just sent one. Check your inbox (and spam), or wait a minute to send another.' });
      if (rl.n >= SIGNIN_DAY) return json(429, { error: 'Too many sign-in emails today. Try again tomorrow.' });
      rl.last[eh] = Date.now(); rl.n++;
      await B.set('signin-limits', rl);
      const index = (await B.get('emails')) || {};
      let u = index[eh] ? await B.get('user/' + index[eh]) : null;
      if (!u) {
        u = { id: rnd(16), email: raw, created: new Date().toISOString() };
        index[eh] = u.id;
        await B.set('emails', index);
      }
      const code = otp6(), lt = rnd(24), rid = rnd(32);
      if (u.signin && u.signin.rid) await B.del('req/' + u.signin.rid).catch(() => {});
      u.signin = { oh: await sha(code), lh: await sha(lt), exp: Date.now() + SIGNIN_MIN * 60e3, tries: 0, rid };
      await B.set('req/' + rid, { id: u.id, exp: u.signin.exp, ok: false });
      await B.set('user/' + u.id, u);
      // the link goes back to the app that asked (Calibrating's step 1 asks with from: 'calibrating')
      const fromCal = body.from === 'calibrating';
      const link = fromCal ? `${url.origin}/#hubs=${u.id}.${lt}` : `${appUrl}#s=${u.id}.${lt}`;
      const r = await sendEmail(u.email, `Sign in to the Flight Log Hub (code ${code})`,
        `Tap to sign in${fromCal ? ' (opens Calibrating your Plan to Actual Flight Data)' : ''}:\n${link}\n\nThe page where you asked signs itself in, whichever browser this link opens in. The link works for ${SIGNIN_MIN} minutes.\n\nOr type this code on that page: ${code}\n\nIf you didn't ask for this, ignore this email; nothing changes.\n\n--\nFlight Log Hub · Calibrating your Plan to Actual Flight Data (GeezerGeek Pilot)`);
      if (!r.ok) return json(502, { error: 'The email didn\'t go out: ' + (r.why || 'HTTP ' + r.status) });
      return json(200, { ok: true, minutes: SIGNIN_MIN, rid });
    }

    if (op === 'verify' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      let u = null;
      if (body.email != null) {
        const index = (await B.get('emails')) || {};
        const id = index[await sha(norm(body.email))];
        u = id ? await B.get('user/' + id) : null;
        const s = u && u.signin;
        if (!s || Date.now() > s.exp || s.tries >= SIGNIN_TRIES) return json(400, { error: 'That code has expired. Send a new one.' });
        if (s.oh !== await sha(String(body.otp || '').replace(/\D/g, ''))) {
          s.tries++; await B.set('user/' + u.id, u);
          return json(400, { error: s.tries >= SIGNIN_TRIES ? 'Too many wrong codes. Send a new one.' : 'That code isn\'t right. Check the newest email.' });
        }
      } else {
        const id = String(body.id || '');
        u = ID_RE.test(id) ? await B.get('user/' + id) : null;
        if (!(u && body.lt && u.signin && Date.now() <= u.signin.exp && u.signin.lh === await sha(String(body.lt))))
          return json(400, { error: 'That link has expired or was replaced by a newer one. Enter your email to get a new one.' });
      }
      if (u.signin && u.signin.rid) {
        const rq = await B.get('req/' + u.signin.rid);
        if (rq) await B.set('req/' + u.signin.rid, { ...rq, ok: true });
      }
      delete u.signin;
      await B.set('user/' + u.id, u);
      return json(200, pubUser(u, { session: await newSession(B, u.id) }));
    }

    if (op === 'waiting' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const rid = String(body.rid || '');
      if (!/^[a-z0-9]{32}$/.test(rid)) return json(400, { error: 'Bad request' });
      const rq = await B.get('req/' + rid);
      if (!rq || Date.now() > rq.exp) return json(410, { error: 'That sign-in request has expired. Send a new code.' });
      if (!rq.ok) return json(200, { waiting: true });
      await B.del('req/' + rid);
      const u = await B.get('user/' + rq.id);
      if (!u) return json(410, { error: 'Account not found' });
      return json(200, pubUser(u, { session: await newSession(B, u.id) }));
    }

    // ---- everything below needs a session ----
    const S = await fromSession(B, req);
    if (!S) return json(401, { error: 'Signed out. Enter your email to sign in.' });
    const { u, id } = S;

    if (op === 'me') {
      const files = (await B.get('files/' + id)) || { list: [] };
      const sent = (await B.get('sent/' + id)) || {};
      // v0.7.4 repair, once per account: before v0.7.4 a send moved FlySto's "already there" date to the sent log's
      // day. Put it back to the newest day the hub marked as already there before any send, and let logs after that
      // day that were marked already there be sent again ("Send to FlySto").
      if (u.flysto && u.flysto.box && !u.flysto.v074) {
        const dayOf = h => { const f = files.list.find(x => x.h === h); return f && f.startUtc ? f.startUtc.slice(0, 10) : ''; };
        const fs = sent.flysto || {};
        const sentDays = Object.keys(fs).filter(h => fs[h].status === 'sent').map(dayOf).filter(Boolean).sort();
        if (sentDays.length && u.flysto.latestDay && u.flysto.latestDay === sentDays[sentDays.length - 1]) {
          const firstSent = sentDays[0];
          const there = Object.keys(fs).filter(h => fs[h].status === 'there').map(dayOf).filter(d => d && d < firstSent).sort();
          const base = there[there.length - 1] || '';
          if (base) {
            u.flysto.latestDay = base;
            for (const h of Object.keys(fs)) if (fs[h].status === 'there' && dayOf(h) > base) delete fs[h];
            await B.set('sent/' + id, sent);
          }
        }
        u.flysto.v074 = true; await B.set('user/' + id, u);
      }
      const savvyHas = Object.values(sent.savvy || {}).filter(s => s.ok !== false).length;
      return json(200, pubUser(u, { stored: files.list.length, savvyHas }));
    }

    if (op === 'savvy' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      if (body.clear) { delete u.savvy; await B.set('user/' + id, u); return json(200, pubUser(u)); }
      if (body.token != null) {
        const token = String(body.token).trim();
        if (!/^[A-Za-z0-9-]{16,80}$/.test(token)) return json(400, { error: 'That doesn\'t look like a Savvy token (Account → 3rd Party Apps in Savvy).' });
        const r = await savvyAircraft(token);
        if (!r.ok) return json(400, { error: r.why });
        u.savvy = { box: await seal(token), aircraft: r.aircraft, aircraftId: r.aircraft.length === 1 ? r.aircraft[0].id : null, tail: r.aircraft.length === 1 ? r.aircraft[0].tail : '' };
        await B.set('user/' + id, u);
        return json(200, pubUser(u));
      }
      if (body.aircraftId != null) {
        const a = ((u.savvy && u.savvy.aircraft) || []).find(x => String(x.id) === String(body.aircraftId));
        if (!a) return json(400, { error: 'That aircraft isn\'t on the Savvy account.' });
        u.savvy.aircraftId = a.id; u.savvy.tail = a.tail;
        await B.set('user/' + id, u);
        return json(200, pubUser(u));
      }
      return json(400, { error: 'Nothing to change' });
    }

    if (op === 'flysto' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      if (body.clear) { delete u.flysto; await B.set('user/' + id, u); return json(200, pubUser(u)); }
      const token = String(body.token || '').trim();
      if (!/^[A-Za-z0-9._~+\/=-]{8,400}$/.test(token)) return json(400, { error: 'That doesn\'t look like a FlySto token (flysto.net → Account → API).' });
      const r = await flystoLogs(token);
      if (!r.ok) return json(400, { error: r.why });
      u.flysto = { box: await seal(token), latestDay: r.latestDay, count: r.count, shape: r.shape, at: new Date().toISOString() };
      const files = (await B.get('files/' + id)) || { list: [] };
      const sent = (await B.get('sent/' + id)) || {};
      let marked = 0;
      for (const f of files.list) if (!(sent.flysto || {})[f.h] && flystoHas(u, f)) { markThere(sent, f); marked++; }
      await B.set('sent/' + id, sent);
      await B.set('user/' + id, u);
      return json(200, pubUser(u, { marked, shape: r.shape }));
    }

    if (op === 'gconnect' && req.method === 'POST') {
      if (req.headers.get('x-requested-with') !== 'XmlHttpRequest') return json(400, { error: 'Bad request' });
      const body = await req.json().catch(() => ({}));
      const r = await googleExchange(String(body.code || ''), url.origin);
      if (!r.ok) return json(400, { error: r.why });
      const prevRefresh = u.gdrive && u.gdrive.box ? await unseal(u.gdrive.box).catch(() => '') : '';
      const refresh = r.refresh || prevRefresh;
      if (!refresh) return json(400, { error: 'Google gave no lasting permission. At myaccount.google.com → Security → Third-party connections, remove Flight Log Hub, then connect again.' });
      let folderId = u.gdrive && u.gdrive.folderId, link = u.gdrive && u.gdrive.link;
      if (!folderId) {
        const fo = await driveFolder(r.access, DRIVE_FOLDER);
        if (!fo.ok) return json(400, { error: fo.why });
        folderId = fo.id; link = fo.link;
      }
      u.gdrive = { box: await seal(refresh), folderId, link, folder: DRIVE_FOLDER, at: new Date().toISOString() };
      gCache.set(u.id, { access: r.access, exp: r.exp });
      await B.set('user/' + id, u);
      return json(200, pubUser(u));
    }
    if (op === 'gdisconnect' && req.method === 'POST') { delete u.gdrive; gCache.delete(u.id); await B.set('user/' + id, u); return json(200, pubUser(u)); }
    if (op === 'gtoken') {
      if (!ready(u, 'gdrive')) return json(400, { error: 'Connect Google Drive first.' });
      const a = await gAccess(u);
      if (!a.ok) return json(400, { error: a.why });
      return json(200, { access: a.access, exp: a.exp, folderId: u.gdrive.folderId });
    }
    if (op === 'catalog') {
      const files = (await B.get('files/' + id)) || { list: [] };
      const sent = (await B.get('sent/' + id)) || {};
      const rows = files.list.map(f => {
        const d = (sent.gdrive || {})[f.h];
        return { h: f.h, name: f.name, size: f.size, kind: f.kind, sysId: f.sysId, airframe: f.airframe, ...startOf(f),
          raw: !f.bulk, driveId: d && d.ok !== false && d.id ? d.id : null };
      });
      return json(200, { files: rows, drive: ready(u, 'gdrive') });
    }
    if (op === 'raw') {
      const h = String(url.searchParams.get('h') || '');
      if (!/^[0-9a-f]{64}$/.test(h)) return json(400, { error: 'Bad request' });
      const gz = await B.getBytes(`raw/${id}/${h}`);
      if (!gz) return json(404, { error: 'The hub keeps no copy of that log; it is in Google Drive.' });
      return new Response(gz, { status: 200, headers: { 'content-type': 'application/gzip', 'cache-control': 'private, max-age=86400' } });
    }
    if (op === 'known') {
      const files = (await B.get('files/' + id)) || { list: [] };
      return json(200, { h: files.list.map(f => f.h), keys: files.list.map(f => f.logKey).filter(Boolean), names: files.list.map(f => f.name) });
    }
    if (op === 'index' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
      const files = (await B.get('files/' + id)) || { list: [] };
      const sent = (await B.get('sent/' + id)) || {};
      const hs = new Set(files.list.map(f => f.h)), ks = new Set(files.list.map(f => f.logKey).filter(Boolean));
      let added = 0, dup = 0;
      const at = new Date().toISOString();
      for (const it of items) {
        const h = String(it.h || '');
        if (!/^[0-9a-f]{64}$/.test(h)) continue;
        if (hs.has(h) || (it.logKey && ks.has(it.logKey))) { dup++; continue; }
        const f = { h, name: String(it.name || '').slice(0, 120), size: +it.size || 0, kind: String(it.kind || ''), sysId: String(it.sysId || ''), airframe: String(it.airframe || ''),
          startUtc: String(it.startUtc || ''), logKey: String(it.logKey || ''), at, bulk: true };
        files.list.push(f); hs.add(h); if (f.logKey) ks.add(f.logKey); added++;
        for (const k of ['savvy', 'flysto']) { sent[k] = sent[k] || {}; sent[k][h] = { status: 'there', at }; }
        sent.gdrive = sent.gdrive || {};
        sent.gdrive[h] = it.driveId ? { status: 'sent', id: String(it.driveId), at } : { ok: false, status: 'not sent', why: 'not copied', at };
      }
      await B.set('files/' + id, files);
      await B.set('sent/' + id, sent);
      return json(200, { added, dup, total: files.list.length });
    }

    if (op === 'upload' && req.method === 'POST') {
      const name = String(url.searchParams.get('name') || '').split(/[\\/]/).pop().replace(/[^\w.\- ]/g, '_').slice(0, 120);
      if (!name) return json(400, { error: 'No file name' });
      let body = new Uint8Array(await req.arrayBuffer());
      const wasGz = req.headers.get('x-gzip') === '1';
      const rawBytes = wasGz ? await gunzip(body) : body;
      if (rawBytes.length > MAX_RAW) return json(413, { error: 'That file is too big for a flight log.' });
      const head = logHead(new TextDecoder().decode(rawBytes.subarray(0, 200000)));
      if (!head) return json(200, { result: 'skipped', name, why: 'Not a G1000, GTN or Avidyne data log.' });
      const h = await sha(rawBytes);
      const files = (await B.get('files/' + id)) || { list: [] };
      const sameContent = files.list.find(f => f.h === h);
      if (sameContent) return json(200, { result: sameContent.name === name ? 'stored' : 'renamed', name, storedAs: sameContent.name });
      const sameFlight = head.logKey && files.list.find(f => f.logKey === head.logKey && f.name !== name);
      if (sameFlight) return json(200, { result: 'renamed', name, storedAs: sameFlight.name });
      // Same name, new content (a longer copy of the same log): the newer file replaces the record (§3f: a re-read updates).
      const prev = files.list.findIndex(f => f.name === name);
      await B.setBytes(`raw/${id}/${h}`, wasGz ? body : await gzip(rawBytes));
      body = null;
      const f = { h, name, size: rawBytes.length, kind: head.kind, sysId: head.sysId, airframe: head.airframe, startUtc: head.startUtc, logKey: head.logKey, at: new Date().toISOString() };
      if (prev >= 0) files.list.splice(prev, 1);
      files.list.push(f);
      await B.set('files/' + id, files);
      let savvy = null, flysto = null, gdrive = null;
      if (ready(u, 'savvy') || ready(u, 'flysto') || ready(u, 'gdrive')) {
        const sent = (await B.get('sent/' + id)) || {};
        if (ready(u, 'gdrive')) gdrive = await sendToDrive(u, f, rawBytes, sent);
        if (ready(u, 'savvy')) savvy = await sendToSavvy(B, u, id, f, rawBytes, sent);
        if (ready(u, 'flysto')) flysto = flystoHas(u, f) ? markThere(sent, f) : await sendToFlysto(u, f, rawBytes, sent);
        await B.set('sent/' + id, sent);
        if (flysto && flysto.status === 'sent') await B.set('user/' + id, u);
      }
      return json(200, { result: prev >= 0 ? 'updated' : 'added', name, startUtc: head.startUtc, kind: head.kind, savvy, flysto, gdrive });
    }

    if (op === 'files') {
      const files = (await B.get('files/' + id)) || { list: [] };
      const sent = (await B.get('sent/' + id)) || {};
      // re-check up to 12 logs Savvy is still parsing, the longest-unchecked first, so a big batch is worked through
      // in turn rather than the same few being asked about each time
      if (u.savvy && u.savvy.box) {
        const pend = Object.entries(sent.savvy || {}).filter(([, s]) => s.fileId && s.ok !== false && !SAVVY_FINAL.has(s.status))
          .sort((a, b) => String(a[1].checked || a[1].at).localeCompare(String(b[1].checked || b[1].at))).slice(0, 12);
        if (pend.length) {
          const token = await unseal(u.savvy.box);
          const now = new Date().toISOString();
          await Promise.all(pend.map(async ([, s]) => {
            const st = await savvyStatus(token, s.fileId).catch(() => null);
            if (st) s.status = st;
            s.checked = now;
          }));
          await B.set('sent/' + id, sent);
        }
      }
      const key = f => f.startUtc || nameStart(f.name) || f.at;
      const rows = files.list.slice().sort((a, b) => key(b).localeCompare(key(a))).slice(0, 300).map(f => fileRow(f, sent));
      const notIn = to => files.list.filter(f => { const s = (sent[to] || {})[f.h]; return !s || s.ok === false; }).length;
      return json(200, { files: rows, total: files.list.length, savvyNotSent: ready(u, 'savvy') ? notIn('savvy') : null, flystoNotSent: ready(u, 'flysto') ? notIn('flysto') : null,
        gdriveNotSent: ready(u, 'gdrive') ? files.list.filter(f => !f.bulk && (!(sent.gdrive || {})[f.h] || sent.gdrive[f.h].ok === false)).length : null });
    }

    if (op === 'push' && req.method === 'POST') {
      const to = ['flysto', 'gdrive'].includes(url.searchParams.get('to')) ? url.searchParams.get('to') : 'savvy';
      if (!ready(u, to)) return json(400, { error: to === 'savvy' ? 'Add your Savvy token and aircraft first.' : to === 'gdrive' ? 'Connect Google Drive first.' : 'Add your FlySto token first.' });
      const files = (await B.get('files/' + id)) || { list: [] };
      const sent = (await B.get('sent/' + id)) || {};
      // "Send to FlySto" is the user's explicit choice, so it sends even logs dated on FlySto's last day
      const todo = files.list.filter(f => { if (f.bulk) return false; const s = (sent[to] || {})[f.h]; return !s || s.ok === false || (to === 'flysto' && url.searchParams.get('force') === '1' && s.status === 'there'); });
      const done = [];
      for (const f of todo.slice(0, PUSH_PER_CALL)) {
        const gz = await B.getBytes(`raw/${id}/${f.h}`);
        if (!gz) continue;
        const bytes = await gunzip(gz);
        const r = to === 'savvy' ? await sendToSavvy(B, u, id, f, bytes, sent) : to === 'gdrive' ? await sendToDrive(u, f, bytes, sent) : await sendToFlysto(u, f, bytes, sent);
        done.push({ name: f.name, result: r });
        await B.set('sent/' + id, sent);
      }
      if (to === 'flysto') await B.set('user/' + id, u);
      return json(200, { sent: done, remaining: Math.max(0, todo.length - done.length) });
    }

    // one stored log out of the hub (its archive copy and its send records); Savvy and FlySto keep what they have
    if (op === 'forget' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const files = (await B.get('files/' + id)) || { list: [] };
      const i = files.list.findIndex(f => f.name === String(body.name || ''));
      if (i < 0) return json(404, { error: 'No stored log by that name.' });
      const [f] = files.list.splice(i, 1);
      await B.set('files/' + id, files);
      await B.del(`raw/${id}/${f.h}`).catch(() => {});
      const sent = (await B.get('sent/' + id)) || {};
      // its copy in the user's Drive goes too, so the hub stays the one list (Savvy and FlySto keep theirs)
      const dv = (sent.gdrive || {})[f.h];
      let driveGone = null;
      if (dv && dv.id && ready(u, 'gdrive')) { const a = await gAccess(u); driveGone = a.ok ? await driveDelete(a.access, dv.id).catch(() => false) : false; }
      for (const k of Object.keys(sent)) if (sent[k] && sent[k][f.h]) delete sent[k][f.h];
      await B.set('sent/' + id, sent);
      // ask FlySto again for its latest flight, so a removed test or mistaken log no longer moves the "already there" date
      let flystoLatest = null;
      if (u.flysto && u.flysto.box) {
        const r = await flystoLogs(await unseal(u.flysto.box)).catch(() => null);
        if (r && r.ok) { if (!u.flysto.latestDay || r.latestDay < u.flysto.latestDay) u.flysto.latestDay = r.latestDay; u.flysto.count = r.count; await B.set('user/' + id, u); flystoLatest = u.flysto.latestDay; }
      }
      return json(200, { ok: true, removed: f.name, flystoLatest, driveGone });
    }

    if (op === 'signout' && req.method === 'POST') {
      const s = (await B.get('sess/' + id)) || { h: [] };
      s.h = (s.h || []).filter(x => x.h !== S.h);
      await B.set('sess/' + id, s);
      return json(200, { ok: true });
    }

    if (op === 'delete' && req.method === 'POST') {
      const files = (await B.get('files/' + id)) || { list: [] };
      for (const f of files.list) await B.del(`raw/${id}/${f.h}`).catch(() => {});
      for (const k of ['files/', 'sent/', 'sess/', 'user/']) await B.del(k + id);
      const index = (await B.get('emails')) || {};
      delete index[await sha(norm(u.email))];
      await B.set('emails', index);
      return json(200, { ok: true });
    }

    return json(400, { error: 'Unknown request' });
  } catch (e) {
    return json(500, { error: String(e && e.message || e) });
  }
};
