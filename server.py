#!/usr/bin/env python3
"""Local proxy + static server for the United Wi-Fi flight tracker.

Onboard, the unitedwifi.com endpoints only allow CORS from unitedwifi.com itself,
so a file:// page can't fetch them. This server fetches them server-side (no CORS)
and serves the visualization same-origin at http://localhost:8777/.

Run:  python3 server.py     (or: uv run python server.py)
Then open http://localhost:8777/
"""
import json
import os
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = "https://www.unitedwifi.com"
GRAPHQL = f"{BASE}/flightaware/v1//graphql"
FLIFO = f"{BASE}/api/flight/portal/v1/flifo"
HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("PORT", "8777"))

TRACK_QUERY = (
    "query GetFlightTracks {\n flight0: flightById(id: \"\") {\n id\n"
    "  planList\n"
    "  trackList { latitude longitude clock gs heading altitude type }\n }\n}"
)


def upstream(url, data=None, retries=4, extra_headers=None):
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
            with urllib.request.urlopen(req, timeout=20) as r:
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
        by_clock[p.get("clock")] = {
            "latitude": p["latitude"], "longitude": p["longitude"],
            "clock": p.get("clock"), "heading": p.get("heading"),
            "altitude": p.get("altitude"),
        }
    return [by_clock[c] for c in sorted(by_clock, key=lambda c: c or 0)]


def fetch_state():
    """Fetch the two upstream endpoints: FLIFO status and the flight track.
    Returns (flifo, flight) where flight has id, planList, and the raw trackList."""
    flifo = json.loads(upstream(FLIFO))
    track = json.loads(upstream(GRAPHQL, json.dumps({"query": TRACK_QUERY})))
    flight = (track.get("data") or {}).get("flight0") or {}
    return flifo, flight


def build_snapshot():
    """One self-contained snapshot of the flight: status (FLIFO) + planned/flown
    track. Used by the local /state route; the uplink splits this across KV keys."""
    flifo, flight = fetch_state()
    flight["trackList"] = reduce_points(flight.get("trackList"))
    return {"ts": int(time.time()), "flifo": flifo, "flight": flight}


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
            self._proxy(FLIFO)
        elif self.path == "/api/track":
            self._proxy(GRAPHQL, json.dumps({"query": TRACK_QUERY}))
        else:
            self._serve_static(self.path.lstrip("/").split("?", 1)[0])

    def log_message(self, *a):  # quiet
        pass


if __name__ == "__main__":
    print(f"Flight tracker → http://localhost:{PORT}/  (Ctrl-C to stop)")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
