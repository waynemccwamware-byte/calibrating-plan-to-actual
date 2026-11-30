"""Build site/data/engines.json from the FAA aircraft registry's ENGINE.txt (code, mfr, model, type, horsepower, thrust).
Run by .github/workflows/engines.yml monthly. Source: https://registry.faa.gov/database/ReleasableAircraft.zip"""
import csv, io, json, sys, urllib.request, zipfile, datetime
URL = 'https://registry.faa.gov/database/ReleasableAircraft.zip'
req = urllib.request.Request(URL, headers={'User-Agent': 'Mozilla/5.0 (GeezerGeek Pilot engines build)'})
data = urllib.request.urlopen(req, timeout=300).read()
z = zipfile.ZipFile(io.BytesIO(data))
name = next(n for n in z.namelist() if n.upper().endswith('ENGINE.TXT'))
text = z.read(name).decode('utf-8-sig', errors='replace')
rows = []
for r in csv.DictReader(io.StringIO(text)):
    r = {k.strip().upper(): (v or '').strip() for k, v in r.items() if k}
    try: hp = int(r.get('HORSEPOWER') or 0)
    except ValueError: hp = 0
    if hp <= 0: continue
    rows.append({'mfr': r.get('MFR', ''), 'model': r.get('MODEL', ''), 'hp': hp})
out = {'source': URL + ' (' + name + ')', 'built': datetime.date.today().strftime('%d-%b-%Y'), 'rows': rows}
json.dump(out, open('site/data/engines.json', 'w'), separators=(',', ':'))
print(len(rows), 'engines with horsepower')
