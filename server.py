#!/usr/bin/env python3
"""Local proxy + static server for the in-flight Wi-Fi flight tracker.

Supports two onboard Panasonic Avionics Wi-Fi backends:
  - United Wi-Fi (www.unitedwifi.com): FlightAware GraphQL track + FLIFO status
  - Generic Panasonic InFlight (services.inflightpanasonic.aero — ANA, etc.):
    1 Hz flightdata/v2 live telemetry + airport_info, with local track accumulation

Select with PROVIDER=auto|united|panasonic (default: auto).

Run:  python3 server.py     (or: uv run python server.py)
Then open http://localhost:8777/
"""
import concurrent.futures
import json
import math
import os
import re
import tempfile
import threading
import time
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = "https://www.unitedwifi.com"
GRAPHQL = f"{BASE}/flightaware/v1//graphql"
FLIFO = f"{BASE}/api/flight/portal/v1/flifo"

PANASONIC_BASE = os.environ.get(
    "PANASONIC_BASE", "https://services.inflightpanasonic.aero"
).rstrip("/")
PANA_FLIGHTDATA = f"{PANASONIC_BASE}/inflight/services/flightdata/v2/flightdata"
PANA_AIRPORTS = f"{PANASONIC_BASE}/inflight/services/airport_info/v1/multi_airport_info"

PROVIDER = os.environ.get("PROVIDER", "auto").strip().lower()
SAMPLE_PERIOD = int(os.environ.get("SAMPLE_PERIOD", "20"))  # Panasonic track sampler
TRACK_CACHE = os.environ.get(
    "TRACK_CACHE", os.path.join(tempfile.gettempdir(), "panasonic-flight-track.json")
)
HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("PORT", "8777"))

KKT = 0.539957  # kph -> kt
ENV_FIELDS = ("oatC", "windKt", "windDir", "asKt", "gsKt")
COMPASS16 = (
    "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
    "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
)

TRACK_QUERY = (
    "query GetFlightTracks {\n flight0: flightById(id: \"\") {\n id\n"
    "  planList\n"
    "  trackList { latitude longitude clock gs heading altitude type }\n }\n}"
)

_provider_lock = threading.Lock()
_active_provider = None
_airport_cache = {}
_track_lock = threading.Lock()
_pana_flight_id = None
_pana_track = {}  # minute-quantized clock -> point dict


def upstream(url, data=None, retries=4, extra_headers=None, timeout=20):
    """Fetch (or POST to) a URL, retrying through the flaky in-flight Wi-Fi.

    Retries on any network error and on 5xx/429 responses, with capped
    exponential backoff. Raises the last error only after all attempts fail.
    Reused by uplink.py to push snapshots, hence the optional extra_headers.
    """
    # A browser-ish UA is required: Cloudflare's bot protection 403s the default
    # "Python-urllib/x" user-agent, which would block pushes to the Worker.
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; flight-tracker-uplink/1.0)",
    }
    if extra_headers:
        headers.update(extra_headers)
    last = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(
                url, data=data.encode() if isinstance(data, str) else data,
                headers=headers, method="POST" if data else "GET",
            )
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            last = e
            if e.code not in (429, 500, 502, 503, 504):
                raise  # client errors won't fix themselves
        except Exception as e:  # connection reset / DNS / timeout — typical mid-flight
            last = e
        if attempt < retries - 1:
            time.sleep(min(0.5 * 2 ** attempt, 4))  # 0.5, 1, 2s
    raise last


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _parse_dms(s):
    """Parse Panasonic airport_info DMS strings like '47.26.56N' / '122.18.34W'."""
    m = re.match(r"^\s*(\d+)\.(\d+)\.(\d+(?:\.\d+)?)\s*([NSEW])\s*$", str(s or ""), re.I)
    if not m:
        return None
    val = float(m.group(1)) + float(m.group(2)) / 60.0 + float(m.group(3)) / 3600.0
    return -val if m.group(4).upper() in ("S", "W") else val


def _haversine_nm(lat1, lon1, lat2, lon2):
    r = 3440.065
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(h)))


def _great_circle_plan(lat1, lon1, lat2, lon2, steps=64):
    """Great-circle polyline between two points as [lon, lat] pairs (matches FlightAware)."""
    p1, l1 = math.radians(lat1), math.radians(lon1)
    p2, l2 = math.radians(lat2), math.radians(lon2)
    v1 = (math.cos(p1) * math.cos(l1), math.cos(p1) * math.sin(l1), math.sin(p1))
    v2 = (math.cos(p2) * math.cos(l2), math.cos(p2) * math.sin(l2), math.sin(p2))
    dot = max(-1.0, min(1.0, v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]))
    omega = math.acos(dot)
    if omega < 1e-6:
        return [[round(lon1, 4), round(lat1, 4)], [round(lon2, 4), round(lat2, 4)]]
    sin_o = math.sin(omega)
    pts = []
    for i in range(steps + 1):
        f = i / steps
        a = math.sin((1 - f) * omega) / sin_o
        b = math.sin(f * omega) / sin_o
        x = a * v1[0] + b * v2[0]
        y = a * v1[1] + b * v2[1]
        z = a * v1[2] + b * v2[2]
        lat = math.degrees(math.atan2(z, math.hypot(x, y)))
        lon = math.degrees(math.atan2(y, x))
        pts.append([round(lon, 4), round(lat, 4)])
    return pts


def _deg_to_compass16(deg):
    v = _num(deg)
    if v is None:
        return ""
    return COMPASS16[int((v % 360) / 22.5 + 0.5) % 16]


def _parse_utc_iso(s):
    s = (s or "").strip()
    for fmt in ("%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%MZ"):
        try:
            return datetime.strptime(s, fmt).replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            pass
    return None


def _fmt_utc_hm(ts):
    return time.strftime("%H:%MZ", time.gmtime(ts))


def _split_flight_num(raw):
    s = (raw or "").strip()
    m = re.match(r"^([A-Za-z]{2,3})\s*(\d+[A-Za-z]?)$", s)
    return (m.group(1).upper(), m.group(2)) if m else ("", s)


def _fetch_airports(*icaos):
    """Look up airport metadata (city names + coordinates) from Panasonic, cached."""
    missing = [c for c in icaos if c and c not in _airport_cache]
    if missing:
        try:
            url = f"{PANA_AIRPORTS}?icao_codes={','.join(missing)}"
            rows = json.loads(upstream(url, retries=2, timeout=6))
            for item in rows or []:
                body = (item or {}).get("body") or {}
                icao = body.get("icao")
                if not icao:
                    continue
                cities = body.get("city") or {}
                city = (cities.get("en") or body.get("airport") or "").strip()
                _airport_cache[icao] = {
                    "icao": icao,
                    "iata": (body.get("iata") or "").strip(),
                    "city": city,
                    "lat": _parse_dms(body.get("latt")),
                    "lon": _parse_dms(body.get("long")),
                }
        except Exception:
            pass
    return [_airport_cache.get(c) or {} for c in icaos]


def _load_disk_track(flight_id):
    if not TRACK_CACHE or not flight_id:
        return []
    try:
        with open(TRACK_CACHE, encoding="utf-8") as f:
            cached = json.load(f)
        if cached.get("flight_id") == flight_id and isinstance(cached.get("points"), list):
            return cached["points"]
    except Exception:
        pass
    return []


def _save_disk_track(flight_id, pts):
    if not TRACK_CACHE or not flight_id:
        return
    try:
        tmp = TRACK_CACHE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"flight_id": flight_id, "points": pts}, f)
        os.replace(tmp, TRACK_CACHE)
    except Exception:
        pass


def seed_panasonic_track(flight_id, track_list):
    """Merge historical track points (e.g. from the Worker on uplink restart) into
    the Panasonic accumulator for the matching flight_id."""
    global _pana_flight_id
    if not flight_id or not track_list:
        return
    with _track_lock:
        if _pana_flight_id != flight_id:
            _pana_flight_id = flight_id
            _pana_track.clear()
        for p in track_list:
            if not p or p.get("latitude") is None or p.get("longitude") is None or p.get("clock") is None:
                continue
            clk = int(p["clock"])
            if clk not in _pana_track:
                pt = {
                    "latitude": p["latitude"], "longitude": p["longitude"],
                    "clock": clk, "heading": p.get("heading"),
                    "altitude": p.get("altitude"),
                }
                for k in ENV_FIELDS:
                    if p.get(k) is not None:
                        pt[k] = p[k]
                _pana_track[clk] = pt


def _record_panasonic_point(flight_id, pt):
    global _pana_flight_id
    with _track_lock:
        if _pana_flight_id != flight_id:
            _pana_flight_id = flight_id
            _pana_track.clear()
            for p in _load_disk_track(flight_id):
                if p.get("clock") is not None and p.get("latitude") is not None and p.get("longitude") is not None:
                    _pana_track[int(p["clock"])] = p
        if pt is not None:
            _pana_track[pt["clock"]] = pt
        pts = [dict(_pana_track[c]) for c in sorted(_pana_track)]
    if pt is not None:
        _save_disk_track(flight_id, pts)
    return pts


def detect_provider():
    """Detect which onboard Wi-Fi provider is reachable (cached once resolved)."""
    global _active_provider
    if PROVIDER in ("united", "panasonic", "ana"):
        return "panasonic" if PROVIDER == "ana" else PROVIDER
    with _provider_lock:
        if _active_provider:
            return _active_provider

        def _probe(url):
            try:
                return json.loads(upstream(url, retries=1, timeout=3))
            except Exception:
                return None

        pool = concurrent.futures.ThreadPoolExecutor(max_workers=2)
        f_ua = pool.submit(_probe, FLIFO)
        f_pa = pool.submit(_probe, PANA_FLIGHTDATA)
        # Wait briefly for United (preferred when both exist); don't block 10s on
        # multi-IP TLS timeouts when Panasonic already answered on the local IFE.
        concurrent.futures.wait([f_ua, f_pa], timeout=2.5)
        ua = f_ua.result() if f_ua.done() else None
        pa = f_pa.result() if f_pa.done() else None
        pool.shutdown(wait=False, cancel_futures=True)

        if isinstance(ua, dict) and (ua.get("flightNumber") or ua.get("originAirportCode")):
            _active_provider = "united"
        elif isinstance(pa, dict) and ("current_coordinates" in pa or "flight_number" in pa):
            _active_provider = "panasonic"
        else:
            raise RuntimeError("Neither United Wi-Fi nor Panasonic InFlight API is reachable")
        return _active_provider


def get_provider():
    return detect_provider()


def reduce_points(track_list):
    """Collapse the raw trackList to one point per minute and drop dead fields.

    The proxy quantizes `clock` to whole minutes but returns ~5 sub-minute
    samples sharing each clock, and `gs`/`type` are always null/unused — so the
    raw list is ~5x larger than what the viewer renders. Keeping the last sample
    of each clock mirrors the client's own reduceTrack(). The result is a stable,
    append-only series the uplink can split into immutable chunks.
    """
    by_clock = {}
    for p in track_list or []:
        if not p or p.get("latitude") is None or p.get("longitude") is None:
            continue
        pt = {
            "latitude": p["latitude"], "longitude": p["longitude"],
            "clock": p.get("clock"), "heading": p.get("heading"),
            "altitude": p.get("altitude"),
        }
        for k in ENV_FIELDS:
            if p.get(k) is not None:
                pt[k] = p[k]
        by_clock[p.get("clock")] = pt
    return [by_clock[c] for c in sorted(by_clock, key=lambda c: c or 0)]


def _fetch_united_state():
    flifo = json.loads(upstream(FLIFO))
    track = json.loads(upstream(GRAPHQL, json.dumps({"query": TRACK_QUERY})))
    flight = (track.get("data") or {}).get("flight0") or {}
    flifo.setdefault("source", "united")
    flifo.setdefault("sourceLabel", "United Wi-Fi · FlightAware")
    return flifo, flight


def _fetch_panasonic_state():
    data = json.loads(upstream(PANA_FLIGHTDATA))
    now = time.time()

    dep_icao = (data.get("departure_icao") or "").strip().upper()
    dest_icao = (data.get("destination_icao") or "").strip().upper()
    dep_iata = (data.get("departure_iata") or dep_icao).strip().upper()
    dest_iata = (data.get("destination_iata") or dest_icao).strip().upper()
    dep_ap, dest_ap = _fetch_airports(dep_icao, dest_icao)

    airline, fnum = _split_flight_num(data.get("flight_number"))
    flight_id = data.get("flight_id") or f"{airline}{fnum}-{dep_icao}-{dest_icao}"

    cur = data.get("current_coordinates") or {}
    lat, lon = _num(cur.get("latitude")), _num(cur.get("longitude"))

    dep_c = data.get("departure_coordinates") or {}
    dest_c = data.get("destination_coordinates") or {}
    dep_lat = _num(dep_c.get("latitude")) if dep_c.get("latitude") is not None else dep_ap.get("lat")
    dep_lon = _num(dep_c.get("longitude")) if dep_c.get("longitude") is not None else dep_ap.get("lon")
    dest_lat = _num(dest_c.get("latitude")) if dest_c.get("latitude") is not None else dest_ap.get("lat")
    dest_lon = _num(dest_c.get("longitude")) if dest_c.get("longitude") is not None else dest_ap.get("lon")

    alt_ft = _num(data.get("altitude_feet"))
    gs_kt = _num(data.get("ground_speed_knots"))
    hdg = _num(data.get("true_heading_degree"))
    oat_c = _num(data.get("outside_air_temp_celsius"))
    mach = _num(data.get("flight_speed_mach"))
    wind_kt = _num(data.get("wind_speed_knots"))
    wind_dir = _deg_to_compass16(data.get("wind_direction_degree"))

    # Derive TAS if Mach + OAT are available on this airframe
    as_kt = None
    if mach is not None and 0.1 < mach < 1.2 and oat_c is not None:
        as_kt = round(mach * 38.967 * math.sqrt(oat_c + 273.15), 1)

    wow = data.get("weight_on_wheels")
    airborne = (wow is False) or (data.get("weight_on_wheels_state") == "air") or (
        wow is None and (alt_ft or 0) > 500
    )
    phase = (data.get("flight_phase") or "").strip().replace("_", " ")
    if airborne:
        status = f"In Flight - {phase.title()}" if phase and "unknown" not in phase.lower() else "In Flight"
    else:
        status = "On Ground"

    # Great-circle route + distance / ETA fallback when the IFE lacks airport coords
    plan_list = []
    if None not in (dep_lat, dep_lon, dest_lat, dest_lon):
        plan_list = _great_circle_plan(dep_lat, dep_lon, dest_lat, dest_lon)

    rem_nm = None
    flown_nm = None
    if None not in (lat, lon, dest_lat, dest_lon):
        rem_nm = _haversine_nm(lat, lon, dest_lat, dest_lon)
    if None not in (lat, lon, dep_lat, dep_lon):
        flown_nm = _haversine_nm(dep_lat, dep_lon, lat, lon)

    takeoff_ts = _parse_utc_iso(data.get("takeoff_time_utc"))
    eta_ts = _parse_utc_iso(data.get("estimated_arrival_time_utc"))

    remain_min = _num(data.get("time_to_destination_minutes"))
    if remain_min is not None and remain_min > 0:
        remain_min = int(round(remain_min))
    elif eta_ts and eta_ts > now:
        remain_min = int(round((eta_ts - now) / 60.0))
    elif airborne and rem_nm is not None and gs_kt and gs_kt > 100:
        remain_min = int(round((rem_nm / gs_kt) * 60.0))
    else:
        remain_min = None

    if eta_ts is None and remain_min is not None:
        eta_ts = now + remain_min * 60

    duration_min = None
    if takeoff_ts and remain_min is not None and now >= takeoff_ts:
        duration_min = int(round((now - takeoff_ts) / 60.0)) + remain_min
    elif flown_nm is not None and rem_nm is not None and gs_kt and gs_kt > 100:
        duration_min = int(round(((flown_nm + rem_nm) / gs_kt) * 60.0))

    # Accumulate minute-quantized track point (with live env baked in)
    pt = None
    if lat is not None and lon is not None:
        pt = {
            "latitude": round(lat, 6),
            "longitude": round(lon, 6),
            "clock": (int(now) // 60) * 60,
            "heading": int(round(hdg)) if hdg is not None else None,
            "altitude": int(round(alt_ft)) if alt_ft is not None else None,
        }
        if oat_c is not None:
            pt["oatC"] = round(oat_c, 1)
        if wind_kt is not None and wind_kt < 350:
            pt["windKt"] = round(wind_kt, 1)
        if wind_dir:
            pt["windDir"] = wind_dir
        if gs_kt is not None and 30 < gs_kt < 800:
            pt["gsKt"] = round(gs_kt, 1)
        if as_kt is not None and 30 < as_kt < 800:
            pt["asKt"] = as_kt
    track_pts = _record_panasonic_point(flight_id, pt)

    source_lbl = f"Panasonic InFlight · {airline}" if airline else "Panasonic InFlight"
    flifo = {
        "source": "panasonic",
        "sourceLabel": source_lbl,
        "airlineCode": airline,
        "flightNumber": fnum,
        "originAirportCode": dep_iata,
        "destinationAirportCode": dest_iata,
        "originCity": dep_ap.get("city") or dep_icao,
        "destinationCity": dest_ap.get("city") or dest_icao,
        "aircraftModel": data.get("aircraft_type") or "",
        "tailNumber": data.get("tail_number") or "",
        "flightStatus": status,
        "altitudeFt": str(int(round(alt_ft))) if alt_ft is not None else None,
        "groundSpeedKPH": round(gs_kt / KKT, 1) if gs_kt is not None else None,
        "airSpeedKPH": round(as_kt / KKT, 1) if as_kt is not None else None,
        "airTemperatureC": round(oat_c, 1) if oat_c is not None else None,
        "airTemperatureF": round(oat_c * 9 / 5 + 32) if oat_c is not None else None,
        "windSpeedKPH": round(wind_kt / KKT, 1) if wind_kt is not None else None,
        "windDirection": wind_dir,
        "actualDepartureTimeOnly": _fmt_utc_hm(takeoff_ts) if takeoff_ts else None,
        "estimatedArrivalTimeOnly": _fmt_utc_hm(eta_ts) if eta_ts else None,
        "timeRemainingToDestination": remain_min,
        "flightDurationMinutes": duration_min,
        "distanceFlownNm": int(round(flown_nm)) if flown_nm is not None else None,
    }
    flight = {
        "id": flight_id,
        "planList": plan_list,
        "trackList": track_pts,
    }
    if takeoff_ts and takeoff_ts <= now:
        flight["takeoffClock"] = int(takeoff_ts)
    return flifo, flight


def fetch_state():
    """Fetch (flifo, flight) from the active onboard provider."""
    if detect_provider() == "panasonic":
        return _fetch_panasonic_state()
    return _fetch_united_state()


def build_snapshot():
    """One self-contained snapshot of the flight: status (FLIFO) + planned/flown
    track. Used by the local /state route; the uplink splits this across KV keys."""
    flifo, flight = fetch_state()
    flight["trackList"] = reduce_points(flight.get("trackList"))
    return {"ts": int(time.time()), "flifo": flifo, "flight": flight}


def _panasonic_sampler_loop():
    """Keep accumulating Panasonic track points even when no browser tab is open."""
    while True:
        time.sleep(SAMPLE_PERIOD)
        try:
            if _active_provider == "panasonic" or PROVIDER in ("panasonic", "ana"):
                _fetch_panasonic_state()
        except Exception:
            pass


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body if isinstance(body, bytes) else body.encode())

    def _proxy(self, url, payload=None):
        try:
            self._send(200, upstream(url, payload))
        except Exception as e:  # surface upstream failures to the UI
            self._send(502, json.dumps({"error": str(e)}))

    # Dev server serves the unbuilt, split source directly (index.html + styles.css
    # + js/*.js). The minified single-file build is only for the public Worker.
    _STATIC = {".html": "text/html; charset=utf-8", ".css": "text/css",
               ".js": "application/javascript", ".svg": "image/svg+xml"}

    def _serve_static(self, rel):
        rel = "index.html" if rel in ("", "index.html") else rel
        path = os.path.normpath(os.path.join(HERE, rel))
        ext = os.path.splitext(path)[1]
        if not path.startswith(HERE + os.sep) or ext not in self._STATIC:
            return self._send(404, b"not found", "text/plain")
        try:
            with open(path, "rb") as f:
                self._send(200, f.read(), self._STATIC[ext])
        except FileNotFoundError:
            self._send(404, f"{rel} not found".encode(), "text/plain")

    def do_GET(self):
        if self.path == "/state":
            try:
                self._send(200, json.dumps(build_snapshot()))
            except Exception as e:
                self._send(502, json.dumps({"error": str(e)}))
        elif self.path == "/api/flifo":
            try:
                if detect_provider() == "panasonic":
                    flifo, _ = _fetch_panasonic_state()
                    self._send(200, json.dumps(flifo))
                else:
                    self._proxy(FLIFO)
            except Exception as e:
                self._send(502, json.dumps({"error": str(e)}))
        elif self.path == "/api/track":
            try:
                if detect_provider() == "panasonic":
                    _, flight = _fetch_panasonic_state()
                    self._send(200, json.dumps({"data": {"flight0": flight}}))
                else:
                    self._proxy(GRAPHQL, json.dumps({"query": TRACK_QUERY}))
            except Exception as e:
                self._send(502, json.dumps({"error": str(e)}))
        elif self.path == "/api/panasonic":
            self._proxy(PANA_FLIGHTDATA)
        else:
            self._serve_static(self.path.lstrip("/").split("?", 1)[0])

    def log_message(self, *a):  # quiet
        pass


if __name__ == "__main__":
    try:
        prov = detect_provider()
        flifo, _ = fetch_state()
        tag = f"{flifo.get('airlineCode', '')}{flifo.get('flightNumber', '')} " \
              f"{flifo.get('originAirportCode', '?')}→{flifo.get('destinationAirportCode', '?')}"
        print(f"Detected provider: {prov} ({tag.strip()})")
    except Exception as e:
        print(f"Provider detection deferred ({e})")
    threading.Thread(target=_panasonic_sampler_loop, daemon=True).start()
    print(f"Flight tracker → http://localhost:{PORT}/  (Ctrl-C to stop)")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
