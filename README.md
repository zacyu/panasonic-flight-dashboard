# Flight Tracker

A live flight dashboard built entirely from an airliner's **in-flight entertainment / Wi-Fi
system**. While onboard, it reads the IFE's internal position and status feeds, renders them as a
2D map, a cockpit-instrument panel, and a textured 3D globe, and (optionally) broadcasts the data
out to a public page so friends can follow the flight in real time.

No external or paid flight API is involved — if the aircraft's Wi-Fi can't see it, neither can this
dashboard.

**Live demo:** https://flight-tracker.guguke.workers.dev/ — shows the flight live while one is in
progress; between flights it waits for the next broadcast.

![Flight Tracker — live TPE→SFO flight: map, status panel, and altitude/speed/temp/wind profiles](docs/screenshot.png)

> Built and tested against **United Wi-Fi** and **ANA** (both on Panasonic Avionics IFE).
> `server.py` and `uplink.py` auto-detect whichever onboard feed is reachable, or you can pick one
> with `PROVIDER=united` / `PROVIDER=panasonic`.

---

## Features

- **Map & profile** — Leaflet map with the flown track (altitude-colored), planned route, and a
  heading-aligned aircraft marker; charts for altitude, ground/air speed, outside-air temp, and
  wind, all on a *time-since-departure* (hh:mm:ss) axis.
- **Cockpit** — six-pack style instruments (ASI with aircraft-type-aware limits, altimeter, VSI,
  heading, ADI, ground speed) plus a derived-Mach / TAS / wind data block.
- **3D path** — the route and flown path on a Blue Marble globe with country borders.
- **Live broadcast** — an onboard agent pushes compact snapshots to a Cloudflare Worker so a public
  viewer stays up even when the in-flight link blips.
- **Mobile-friendly** viewer and an **About** dialog with data-source explanation and credits.

---

## How it works

Two Panasonic Avionics IFE backends are supported (auto-detected by default, reachable only from the
aircraft network):

### 1. United Wi-Fi (`www.unitedwifi.com`)

| Source | Endpoint | Provides |
| --- | --- | --- |
| FlightAware track | `POST /flightaware/v1//graphql` (`flightById`) | per-minute lat/lon, altitude, heading, planned route |
| FLIFO status | `GET /api/flight/portal/v1/flifo` | airspeed, ground speed, OAT, wind, gates, ETA, status |

### 2. Generic Panasonic InFlight (`services.inflightpanasonic.aero` — ANA, etc.)

| Source | Endpoint | Provides |
| --- | --- | --- |
| Live telemetry | `GET /inflight/services/flightdata/v2/flightdata` | 1 Hz lat/lon, altitude, ground speed, true heading, OAT, wind, takeoff time, flight/tail/type |
| Airport lookup | `GET /inflight/services/airport_info/v1/multi_airport_info` | city names + origin/destination coordinates (for the great-circle route, distance, and ETA) |

A few quirks worth knowing (documented inline where they matter):

- **United:** the GraphQL proxy is hard-scoped to the current aircraft — `flightById(id:...)`
  ignores the id and always returns *this* flight. `clock` is quantized to whole minutes with ~5
  sub-samples each, and `gs` is always null, so the track is reduced to one point per minute.
  FLIFO's `airSpeedMPH` is biased high and disagrees with `airSpeedKPH`, so the code prefers the
  self-consistent **KPH** fields.
- **Generic Panasonic (e.g. ANA):** `flightdata/v2` only reports the current 1 Hz state (no
  pre-existing track history or planned route), so `server.py` and `uplink.py` accumulate per-minute
  track points locally (cached in `/tmp` and re-seeded from the Worker on restart) and generate a
  great-circle route + ETA from `airport_info`. When internet is available (disable with `FR24=0`),
  it also backfills the flown track since takeoff plus gates/schedule/ETA from Flightradar24's
  public feed while continuing to stamp live onboard OAT, wind, and 1 Hz position on new minutes.

### Architecture

```
  ┌─────────────────┐   aircraft Wi-Fi    ┌──────────────────┐  public internet
  │  United Wi-Fi   │◄────────────────────│  uplink.py       │──────────────────┐
  │  IFE endpoints  │  fetch + reduce     │  (onboard agent) │  POST /ingest    │
  └─────────────────┘                     └──────────────────┘  (Bearer token)  │
                                                                                ▼
                                                          ┌────────────────────────────┐
   friends' browsers ──── GET /  +  GET /state ──────────►│  Cloudflare Worker + KV    │
                                                          │  meta + immutable t0..tN   │
                                                          └────────────────────────────┘
```

To keep uploads small over the flaky link, the per-minute track is split into **immutable 30-point
chunks** that upload once; each cycle only FLIFO + the live tail (~6 KB) is re-sent. The Worker
reassembles `meta + t0..tN + tail` into one snapshot on `/state`, so the viewer sees a single blob.

---

## Repository layout

```
index.html            Dev shell: head + markup; links styles.css and js/*.js (CDN libraries)
styles.css            All viewer styles
js/
  util.js             Shared constants, helpers, global state (loaded first)
  map.js              Leaflet map + track rendering
  flifo.js            FLIFO status panel + speed sanitizer
  cockpit.js          SVG six-pack instruments + derived attitude/Mach
  charts.js           Chart.js setup + line helpers
  data.js             Resilient /state loader, demo + paste fallbacks
  app.js              Event wiring + boot (loaded last)
  three3d.js          3D globe + flight path (ES module; window-bridged)
build.py              Inlines + minifies the above into cf/public/index.html
server.py             Local proxy + snapshot source for development (Python stdlib only)
uplink.py             Onboard broadcaster: fetch → reduce → push chunks to the Worker
cf/
  worker.js              Cloudflare Worker: /ingest (token-gated) + /state + static assets
  wrangler.toml.example  Worker config template — copy to wrangler.toml and fill in your KV id
  public/index.html      Built (minified) single-file viewer — generated by build.py
```

`cf/wrangler.toml` is gitignored because it holds your own KV namespace id; create it from
`wrangler.toml.example` during setup (below). `cf/public/index.html` is also gitignored — it's a
build artifact.

Development is modular (split CSS/JS, no build step — `server.py` serves the files directly). The
**public** viewer is a single minified file produced by `build.py`: the classic scripts share one
global scope and are concatenated in load order, while `three3d.js` stays a module and talks to them
only through `window.update3D` / `window.on3DShown` / `window.__data3D`. `cf/public/index.html` is a
build artifact — re-run `build.py` after changing any source file (see the deploy step).

---

## Prerequisites

- **Python 3.9+** — standard library only, no third-party packages. ([`uv`](https://docs.astral.sh/uv/)
  recommended for running, but plain `python3` works too.)
- **Node.js + [Wrangler](https://developers.cloudflare.com/workers/wrangler/)** and a Cloudflare
  account — only needed to deploy the public viewer.
- To see **live** data you must be **onboard** and connected to the aircraft Wi-Fi. Off-aircraft,
  use the viewer's built-in **Demo** button or paste a saved snapshot.

---

## Local development

Run the proxy and open the dashboard same-origin (the IFE endpoints are CORS-locked, so a
`file://` page can't fetch them directly — `server.py` fetches server-side):

```sh
uv run python server.py          # or: python3 server.py
# → http://localhost:8777/
```

Routes served locally:

- `GET /` — the dashboard (`index.html` + `styles.css` + `js/*.js`, served unbuilt)
- `GET /state` — one assembled snapshot (FLIFO + reduced track), same shape the Worker returns
- `GET /api/flifo`, `GET /api/track`, `GET /api/panasonic` — raw/normalized upstream endpoints for poking at the data

The viewer auto-refreshes `/state` every 30 s. Editing any source file and reloading is the whole dev
loop — no build step locally. Off-aircraft, `/state` will error (the upstream isn't reachable) — use
**Demo** mode in the UI to work on layout/visuals.

`PORT` overrides the listen port (default `8777`), and `PROVIDER` overrides auto-detection
(`auto`, `united`, or `panasonic`).

---

## Deploying the public viewer

One-time setup in `cf/`:

```sh
cd cf
cp wrangler.toml.example wrangler.toml          # your local, gitignored config
npx wrangler login
npx wrangler kv namespace create FLIGHT         # paste the printed id into wrangler.toml
npx wrangler secret put INGEST_TOKEN            # choose a long random string; the uplink uses it
```

Then deploy (re-run this any time a viewer source file or `worker.js` changes):

```sh
uv run python build.py     # minify js/*.js + styles.css into cf/public/index.html
cd cf && npx wrangler deploy
# → https://flight-tracker.<your-subdomain>.workers.dev
```

`build.py` minifies JS with [terser](https://terser.org/) via `npx` (fetched on first run, so it
needs network once); if terser is unavailable it falls back to shipping unminified JS rather than
failing the build.

The Worker exposes:

- `POST /ingest` — accepts a snapshot; requires `Authorization: Bearer <INGEST_TOKEN>`
- `GET /state` — returns the latest assembled snapshot (no-cache, open CORS)
- `GET /*` — serves the static viewer

---

## Running the onboard uplink

From the aircraft (with the Worker already deployed), broadcast snapshots:

```sh
INGEST_URL=https://flight-tracker.<your-subdomain>.workers.dev/ingest \
INGEST_TOKEN=<the-secret-you-set> \
uv run python uplink.py
```

It polls every 30 s, uploading only new track chunks plus FLIFO and the live tail. On startup it
re-seeds environmental history from the Worker so a restart doesn't lose the OAT/wind series.

| Env var | Default | Meaning |
| --- | --- | --- |
| `INGEST_URL` | *(required)* | Worker `/ingest` URL |
| `INGEST_TOKEN` | *(required)* | must match the Worker's `INGEST_TOKEN` secret |
| `PERIOD` | `30` | seconds between broadcasts |
| `CHUNK` | `30` | per-minute points per immutable chunk |
| `PROVIDER` | `auto` | `auto`, `united`, or `panasonic` |

---

## Privacy & security

- The public viewer URL **exposes your live position** while you broadcast. Treat it as public; share
  the link deliberately.
- `/ingest` is the only write path and is **token-gated** — keep `INGEST_TOKEN` secret. It lives as a
  Cloudflare secret and an env var on the onboard machine; never commit it.
- This is a personal, non-commercial hobby project. It is **not affiliated with or endorsed by**
  United Airlines, Panasonic Avionics, or FlightAware.

---

## Credits

- [Leaflet](https://leafletjs.com) (BSD-2-Clause) — 2D map
- [Chart.js](https://www.chartjs.org) (MIT) — profile charts
- [three.js](https://threejs.org) (MIT) and [three-globe](https://github.com/vasturiano/three-globe)
  (MIT) — 3D globe and path
- Map tiles — [Esri](https://www.esri.com) (Dark Gray Canvas / World Imagery) &
  [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL)
- Country borders — [Natural Earth](https://www.naturalearthdata.com) (public domain)
- Globe imagery — NASA [Blue Marble](https://visibleearth.nasa.gov/collection/1484/blue-marble)
  (public domain)
- Flight data — FlightAware & FLIFO feeds, via United Wi-Fi's onboard IFE

---

## License

Released under the [MIT License](LICENSE).
