# Calibrating your Plan to Actual Flight Data

A GeezerGeek Pilot app. Load engine-data logs (G1000 SD card, Avidyne Entegra engine logs `Engine_*.log`, or a bulk download from FlySto) and your ForeFlight plans, and see:

- **Plan vs. actual:** how far ForeFlight's ETE and fuel are from what you fly, with suggested speed and fuel-flow bias, the time and fuel to add, and the headwind/tailwind share of cruise time.
- **Expected performance vs. density altitude:** fuel flow and TAS curves from your own records (current configuration only), with a panel-DA readout and a gridded cockpit image to save into ForeFlight Documents.

Everything runs in the browser; logs are never uploaded.

One airplane per set of stored flights (v0.9.20): logs from a different tail number, or with no tail number and a different logger, stop and ask (replace the stored airplane's flights, add only the matching ones, or cancel) before anything is saved.

- `site/index.html` — the whole app (single file). Netlify publishes `site/`.
- Plan files: JSON from Claude with the ForeFlight connector (the app shows the request to copy), or a CSV from the template in the app.

- Avidyne Entegra engine logs (6-s rows, no airspeed): fuel flow vs. DA, plan vs. actual and GAMI spread work; the TAS chart and wind split are left out for them.
