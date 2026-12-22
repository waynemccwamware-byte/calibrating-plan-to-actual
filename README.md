# Calibrating your Plan to Actual Flight Data

A GeezerGeek Pilot app. Load engine-data logs (G1000 SD card, Avidyne Entegra engine logs `Engine_*.log`, or a bulk download from FlySto) and your ForeFlight plans, and see:

- **Plan vs. actual:** how far ForeFlight's ETE and fuel are from what you fly, with suggested speed and fuel-flow bias, the time and fuel to add, and the headwind/tailwind share of cruise time.
- **Expected performance vs. density altitude:** fuel flow and TAS curves from your own records (current configuration only), with a panel-DA readout and a gridded cockpit image to save into ForeFlight Documents.

Everything runs in the browser; logs are never uploaded.

One airplane per set of stored flights (v0.9.20): logs from a different tail number, or with no tail number and a different logger, stop and ask (replace the stored airplane's flights, add only the matching ones, or cancel) before anything is saved.

- `site/index.html` — the whole app (single file). Netlify publishes `site/`.
- Plan files: JSON from Claude with the ForeFlight connector (the app shows the request to copy), or a CSV from the template in the app.

- Avidyne Entegra engine logs (6-s rows, no airspeed): fuel flow vs. DA, plan vs. actual and GAMI spread work; the TAS chart and wind split are left out for them.

## Flight Log Hub (preview, 05-Dec-2026)

`site/hub/` + `netlify/functions/hub.mjs` (+ `netlify/lib/hub-core.mjs`). Unlike the app above, the hub **does** upload logs:
you sign in by email, drop the SD card's `data_log` files once, and the hub keeps the raw files (your archive), skips
repeats (App Conventions §3f: same content, then same logger + first time stamp to the minute) and forwards new ones to
SavvyAviation. Build order (Wayne, 05-Dec-2026): 1 hub + Savvy, 2 FlySto, 3 Calibrating loads from the hub, 4 Mac and
iPhone Shortcuts.

- Sign-in: Tracking Piston GA Accidents' email pattern (link + 6-digit code, 30 min; the asking page signs itself in).
- Savvy: File Upload API V2 (github.com/savvyaviation/api-docs, read 05-Dec-2026). The user's Savvy token
  (Account → 3rd Party Apps) is checked with `get-aircraft`, then kept AES-GCM-sealed with `HUB_KEY`; never returned.
  Savvy's own `duplication` / `flight_duplication` states are shown as they come back.
- The page gzips each file before sending (Netlify function bodies max 6 MB); the server keeps it gzipped in Blobs.
- Env vars (Functions scope, secret): `HUB_KEY` (32 random bytes, base64: `openssl rand -base64 32`), `RESEND_API_KEY`
  (same Resend key as Tracking; sender hub@alerts.wamware.com, domain already verified). Optional `HUB_FROM`.
- Storage: Blobs store `calibrating-hub` (see the header of `hub.mjs`).
- FlySto (v0.2): `POST https://www.flysto.net/public-api/log-upload` with `Authorization: Bearer <token>` and a zip holding
  one log; `GET /public-api/logs?type=all` lists logs. No official doc found; taken from github.com/elvinzhou/g3xuploader.
  FlySto doesn't skip repeats, so on connecting, stored logs dated up to FlySto's latest flight count as already there,
  and later uploads on or before that day are not sent ("Send stored logs to FlySto" sends any that were missed).
- Google Drive (v0.5): each user's own Drive, scope `drive.file` only (Google: "Recommended, Non-sensitive"). Cloud
  project `geezergeek-flight-log-hub`, consent screen In production since 21-Dec-2026 (in Testing, Google ends the permission after 7 days), Web client
  for https://calibrating-plan-to-actual.netlify.app only (previews can't connect Drive). The page gets a code with
  Google Identity Services (accounts.google.com/gsi/client, popup); `gconnect` trades it for a refresh token sealed
  with `HUB_KEY` (env `GOOGLE_CLIENT_SECRET`). New uploads are copied to the "Flight Log Hub" Drive folder by the server.
- Bulk load (v0.5): the page reads each file, skips ones the hub has (same fingerprint or logger + start minute),
  uploads the rest straight to Drive with a short-lived token from `gtoken`, and sends index entries to `index`
  (no raw copy in Netlify Blobs; Savvy and FlySto counted as already having them). Three files at a time; resumable
  by choosing the same folder again. The page's `logHead` copies the server's (hub-core.mjs): keep the two in step.
