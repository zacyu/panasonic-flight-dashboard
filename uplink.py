#!/usr/bin/env python3
"""Onboard uplink agent: poll the aircraft Wi-Fi endpoints (United Wi-Fi or
generic Panasonic InFlight) and broadcast the flight to the public Cloudflare
Worker so friends can watch the flight over the internet.

This is the only process that touches both networks (aircraft Wi-Fi + public
internet). It PUSHES; the Worker holds the data, so the public page stays up even
when the in-flight link blips. Fetch + push both retry.

To avoid re-uploading the whole (ever-growing) track every cycle over the flaky
link, the per-minute track is split into immutable CHUNK-sized blocks. Once a
chunk is full it never changes, so we upload it once; each cycle we send only the
chunks the Worker doesn't have yet, plus the live tail (the still-growing last
partial chunk) and FLIFO. The Worker reassembles the full track on /state.

Run (after deploying the Worker — see README):
    INGEST_URL=https://flight-tracker.<acct>.workers.dev/ingest \
    INGEST_TOKEN=<your-secret> \
    uv run python uplink.py
"""
import json
import os
import re
import time

from server import (
    detect_provider,
    fetch_state,
    reduce_points,
    seed_panasonic_track,
    upstream,
)

INGEST_URL = os.environ["INGEST_URL"]
STATE_URL = INGEST_URL.rsplit("/ingest", 1)[0] + "/state"
INGEST_TOKEN = os.environ["INGEST_TOKEN"]
PERIOD = int(os.environ.get("PERIOD", "30"))  # seconds between broadcasts
CHUNK = int(os.environ.get("CHUNK", "30"))    # per-minute points per immutable chunk
KT = 0.868976  # mph -> kt
KKT = 0.539957  # kph -> kt

# FLIFO reports only a current reading, so we accumulate one env sample per minute
# (keyed by the track's `clock`) as the flight progresses, then bake it into that
# minute's track point. Past minutes freeze; the viewer charts them over time.
ENV_FIELDS = ("oatC", "windKt", "windDir", "asKt", "gsKt")
_env_by_clock = {}
_seeded_flight_id = None


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _kt(kph, mph):
    """Speed in knots, preferring FLIFO's self-consistent KPH field over its noisier
    MPH field (airSpeedMPH is inflated and disagrees with airSpeedKPH)."""
    if (v := _num(kph)) is not None:
        return round(abs(v) * KKT, 1)
    if (v := _num(mph)) is not None:
        return round(abs(v) * KT, 1)
    return None


def extract_env(flifo):
    """Pull OAT / wind / airspeed from a FLIFO snapshot into compact numeric fields."""
    env = {}
    if (oat := _num(flifo.get("airTemperatureC"))) is not None:
        env["oatC"] = round(oat, 1)
    if (wind := _kt(flifo.get("windSpeedKPH"), flifo.get("windSpeedMPH"))) is not None and wind < 350:
        env["windKt"] = wind
    if wd := (flifo.get("windDirection") or "").strip():
        env["windDir"] = wd
    if (asp := _kt(flifo.get("airSpeedKPH"), flifo.get("airSpeedMPH"))) is not None and 30 < asp < 800:
        env["asKt"] = asp
    # FLIFO reports ground speed directly, and unlike airspeed its KPH and MPH
    # fields agree with each other. Recording it per minute gives the viewer a real
    # series instead of one differentiated from position. Same >30 kt guard as
    # airspeed: FLIFO uses "0" as a no-data sentinel, and taxi speeds are better
    # left to the computed fallback.
    if (gsp := _kt(flifo.get("groundSpeedKPH"), flifo.get("groundSpeedMPH"))) is not None and 30 < gsp < 800:
        env["gsKt"] = gsp
    return env


def seed_from_worker(flight_id):
    """On startup (or flight change), recover prior per-minute env history — and
    for Panasonic, the accumulated track — already stored on the Worker for this
    exact flight_id so a restart doesn't lose past minutes."""
    global _seeded_flight_id
    if not flight_id or _seeded_flight_id == flight_id:
        return
    _seeded_flight_id = flight_id
    _env_by_clock.clear()
    try:
        state = json.loads(upstream(STATE_URL))
    except Exception:
        return
    remote_flight = state.get("flight") or {}
    if remote_flight.get("id") != flight_id:
        return  # different flight on the Worker — start clean
    track = remote_flight.get("trackList") or []
    for p in track:
        env = {k: p[k] for k in ENV_FIELDS if p.get(k) is not None}
        if env and p.get("clock") is not None:
            _env_by_clock[p["clock"]] = env
    if detect_provider() == "panasonic":
        seed_panasonic_track(flight_id, track)


def build_ingest(acked_chunks):
    """Build the ingest body, sending only chunks the Worker lacks plus the tail.

    Returns (body, complete_chunks, total_points). complete_chunks only grows, so
    a sealed chunk's contents never change and is never re-sent after it's acked.
    """
    # NB: the last point is always the minute currently in progress — reduce_points
    # keeps the newest sub-sample seen so far, which moves as the minute fills. It
    # must never end up inside a sealed chunk (see `complete` below).
    flifo, flight = fetch_state()
    fid = flight.get("id")
    if fid and _seeded_flight_id != fid:
        seed_from_worker(fid)
        if detect_provider() == "panasonic":
            flifo, flight = fetch_state()
    pts = reduce_points(flight.get("trackList"))
    if pts:  # stamp the current minute with the live FLIFO env, then bake history in
        _env_by_clock[pts[-1]["clock"]] = extract_env(flifo)
        for p in pts:
            if (env := _env_by_clock.get(p["clock"])):
                p.update(env)
    # -1: exclude the in-progress last point, so a chunk is only sealed once every
    # minute in it is final. Sealing at len(pts) // CHUNK froze the boundary minute
    # part-way through, permanently: viewers differentiate position for ground speed,
    # so that point read low and threw the next one high — a spike pair every CHUNK
    # minutes. Any point that isn't last has a complete set of sub-samples upstream,
    # which is what makes a sealed chunk genuinely reproducible.
    complete = max(0, len(pts) - 1) // CHUNK
    tail = pts[complete * CHUNK:]
    chunks = {str(i): pts[i * CHUNK:(i + 1) * CHUNK] for i in range(acked_chunks, complete)}
    flight_meta = {"id": fid, "planList": flight.get("planList")}
    if flight.get("takeoffClock"):
        flight_meta["takeoffClock"] = flight["takeoffClock"]
    body = {
        "ts": int(time.time()),
        "flifo": flifo,
        "flight": flight_meta,
        "tail": tail,
        "chunks": chunks,
        "chunkCount": complete,
    }
    return body, complete, len(pts)


def short_status(status):
    """Compress a verbose FLIFO flightStatus into a compact log tag, e.g.
    'In Flight - Estimated to Arrive 33 Minutes Early' -> 'inflight ·33m early'."""
    status = (status or "").strip()
    if not status:
        return "?"
    phase, _, detail = status.partition(" - ")
    phase = phase.lower().replace(" ", "")  # "In Flight" -> "inflight"
    if (m := re.search(r"(\d+)\s*Minutes?\s*(Early|Late)", detail, re.I)):
        tag = f"{m.group(1)}m {m.group(2).lower()}"
    elif re.search(r"on\s*time", detail, re.I):
        tag = "on time"
    else:
        tag = re.sub(r"estimated to arrive", "", detail, flags=re.I).strip().lower()
    return f"{phase} ·{tag}" if tag else phase


def push(body):
    return upstream(
        INGEST_URL, data=json.dumps(body),
        extra_headers={"Authorization": f"Bearer {INGEST_TOKEN}"},
    )


if __name__ == "__main__":
    print(f"Uplink → {INGEST_URL} every {PERIOD}s, {CHUNK}-pt chunks (Ctrl-C to stop)")
    try:
        print(f"Detected provider: {detect_provider()}")
    except Exception as e:
        print(f"Provider detection deferred ({e})")
    acked = 0  # chunks the Worker has confirmed; re-seeds from 0 on restart
    while True:
        try:
            body, complete, npts = build_ingest(acked)
            resp = json.loads(push(body))
            acked = resp.get("chunks", complete)
            flifo = body["flifo"]
            print(f"[{time.strftime('%H:%M:%S')}] pushed "
                  f"{flifo.get('airlineCode', '')}{flifo.get('flightNumber', '?')} · "
                  f"{npts} pts · +{len(body['chunks'])} chunk(s), tail {len(body['tail'])} · "
                  f"{short_status(flifo.get('flightStatus'))}")
        except KeyboardInterrupt:
            break
        except Exception as e:  # keep broadcasting; the Worker keeps the last good data
            print(f"[{time.strftime('%H:%M:%S')}] skip cycle: {e}")
        time.sleep(PERIOD)
