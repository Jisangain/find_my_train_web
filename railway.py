"""Railway data model.

Loads data.json once and derives everything the site needs: clean names,
URL slugs, per-train stop lists with running times, station pages, route pairs
(trains that call at A and later at B) and the compact payloads the browser uses.
"""
import hashlib
import itertools
import json
import math
import os
import re
import sqlite3
from collections import defaultdict

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_PATH = os.path.join(BASE_DIR, "data.json")
# Real rail-track geometry between neighbouring stations, the same file the Android app bundles
# (assets/track/track.db, built from OpenStreetMap by the tracker's tools/build_track.py).
TRACK_PATH = os.getenv("TRACK_DB_PATH", os.path.join(BASE_DIR, "track.db"))

# Stations people search for by name: the divisional and district cities and the main junctions
# (station slugs). Only routes between two of these are offered to search engines; see `strong_routes`.
MAJOR_STATIONS = (
    "dhaka", "biman-bandar", "chattogram", "sylhet", "rajshahi", "khulna", "mymensingh", "rangpur",
    "cumilla", "bogura", "dinajpur", "jashore", "ishwardi", "tangail", "narayanganj", "joydebpur",
    "bhairab-bazar", "akhaura", "laksam", "feni", "coxs-bazar", "brahmanbaria", "kulaura", "sreemangal",
    "lalmonirhat", "panchagarh", "saidpur", "parbatipur", "santahar", "natore", "joypurhat",
    "chapainawabganj", "kishorganj", "narsingdi", "chuadanga", "gaibandha",
)
# A station served by fewer trains has a one- or two-row timetable: too thin to be worth indexing.
MIN_INDEXABLE_STATION_TRAINS = 3

DAY_ORDER = ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"]
DAY_FULL = {
    "Sat": "Saturday", "Sun": "Sunday", "Mon": "Monday", "Tue": "Tuesday",
    "Wed": "Wednesday", "Thu": "Thursday", "Fri": "Friday",
}

# Names people actually search for, keyed by the station id used in data.json.
STATION_LABELS = {
    "Dhaka": "Dhaka (Kamalapur)",
    "Biman_Bandar": "Dhaka Airport (Biman Bandar)",
    "coxs_bazar": "Cox's Bazar",
    # data.json labels this id "ISLAMABAD" too, which collides with the real Islamabad id.
    "Dulahazara": "Dulahazara",
}
STATION_ALIASES = {
    "Dhaka": ["Kamalapur", "Komolapur", "Dhaka Railway Station"],
    "Biman_Bandar": ["Airport", "Dhaka Airport"],
    "Chattogram": ["Chittagong"],
    "Cumilla": ["Comilla"],
    "Jashore": ["Jessore"],
    "Barishal": ["Barisal"],
    "Bogura": ["Bogra"],
    "Chapainawabganj": ["Chapai Nawabganj"],
    "coxs_bazar": ["Coxs Bazar", "Cox Bazar"],
    "Rajshahi": ["Rajshahi City"],
}


def slugify(text):
    text = text.lower().replace("'", "")
    return re.sub(r"[^a-z0-9]+", "-", text).strip("-")


def to_minutes(hhmm):
    """Minutes after midnight, or None when the stop has no scheduled time (-1)."""
    if not isinstance(hhmm, str):
        return None
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


BN_DIGITS = str.maketrans("0123456789", "০১২৩৪৫৬৭৮৯")


def bn_digits(value):
    return str(value).translate(BN_DIGITS)


def _bn_station(text, en_name=""):
    """data.json writes 'ঢাকা/কমলাপুর' and 'দর্শনা_হল্ট'; turn those into 'ঢাকা (কমলাপুর)' and 'দর্শনা হল্ট'."""
    text = (text or "").replace("_", " ").strip()
    if "/" in text:
        head, tail = [p.strip() for p in text.split("/", 1)]
        text = f"{head} ({tail})"
    return text


def haversine(a, b):
    """Metres between two (lat, lon) pairs."""
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 6371000 * 2 * math.asin(math.sqrt(h))


def fmt12(hhmm):
    if not isinstance(hhmm, str):
        return "—"
    h, m = hhmm.split(":")
    h = int(h)
    suffix = "AM" if h < 12 else "PM"
    h = h % 12 or 12
    return f"{h}:{m} {suffix}"


def fmt_duration(minutes):
    h, m = divmod(int(minutes), 60)
    if h and m:
        return f"{h} hr {m} min"
    if h:
        return f"{h} hr"
    return f"{m} min"


def join_list(items):
    items = list(items)
    if len(items) <= 1:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


def _station_label(sid, sname):
    if sid in STATION_LABELS:
        return STATION_LABELS[sid]
    if isinstance(sname, list):
        sname = sname[0]
    label = sname.replace("_", " ")
    if "/" in label:
        a, b = label.split("/", 1)
        label = f"{a} ({b})"
    if label.islower() or label.isupper():
        label = label.title()
    return label


def _train_title(raw):
    """'UPAKUL EXPRESS (712)' -> ('Upakul Express', '712’).
    Handles both string and list values from data.json."""
    if isinstance(raw, list):
        raw = raw[0]
    m = re.match(r"^(.*?)\s*\((\d+)\)\s*$", raw)
    name, number = (m.group(1), m.group(2)) if m else (raw, "")
    if name.isupper() or name.islower():
        name = name.title()
    name = name.replace("Coxs", "Cox's")
    return name.strip(), number


class Railway:
    def __init__(self, path=DATA_PATH):
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        self.raw = raw
        self.revision = raw.get("Revision")
        self._load_track()
        self.data_hash = hashlib.sha1(
            json.dumps(
                [raw["sid_to_sloc"], raw.get("xsid_to_sloc", {}), raw["tid_to_stations"], raw["train_names"],
                 self.track_meta.get("build_id", "")],
                sort_keys=True,
            ).encode()
        ).hexdigest()[:10]

        self._build_stations(raw)
        self._build_trains(raw)
        self._build_indexes()

    # ---- track geometry -----------------------------------------------
    def _load_track(self, path=TRACK_PATH):
        """Track polylines per neighbouring station pair, and each station's position snapped onto the track.

        segments: {(from_sid, to_sid): encoded polyline running from_sid -> to_sid}
        snaps:    {sid: (lat, lon)}
        A missing or unreadable file only means routes are drawn as straight lines, as before it existed.
        """
        self.track_segments, self.track_snaps, self.track_meta = {}, {}, {}
        if not os.path.exists(path):
            return
        try:
            db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
            try:
                self.track_segments = {(a, b): poly for a, b, poly in
                                       db.execute("SELECT from_sid, to_sid, polyline FROM track_segment")}
                self.track_snaps = {sid: (lat, lon) for sid, lat, lon in
                                    db.execute("SELECT sid, lat, lng FROM station_snap")}
                self.track_meta = dict(db.execute("SELECT key, value FROM meta"))
            finally:
                db.close()
        except sqlite3.Error:
            self.track_segments, self.track_snaps, self.track_meta = {}, {}, {}

    # ---- stations -----------------------------------------------------
    def _build_stations(self, raw):
        self.stations = {}
        self.station_by_slug = {}
        for sid, loc in raw["sid_to_sloc"].items():
            names = raw["sid_to_sname"].get(sid, [sid])
            label = _station_label(sid, names)
            bn = _bn_station(names[1]) if len(names) > 1 else label
            slug = slugify(sid)
            st = {
                "sid": sid,
                "name": label,
                "short": label.split(" (")[0],
                "slug": slug,
                "lat": loc[0],
                "lon": loc[1],
                "bn": bn, "bn_short": bn.split(" (")[0],
                "aka": STATION_ALIASES.get(sid, []),
                "stops": [],       # (train, stop) pairs, filled by _build_indexes
                "neighbors": set(),
            }
            self.stations[sid] = st
            self.station_by_slug[slug] = st

    # ---- trains -------------------------------------------------------
    # data.json lists every place a train passes. The second field says what it is:
    #   1  a stoppage: the train stands here, it has a timetable time and gets a position index
    #   0  a station the train runs through without stopping (kept only to show the way)
    #  -1  a bend/lane marker that is not a station (coordinates in xsid_to_sloc)
    # Live positions are fractional stoppage indexes: 0.5 is halfway from the first stop to the second.
    def _coords(self, raw, sid):
        loc = raw["sid_to_sloc"].get(sid) or raw.get("xsid_to_sloc", {}).get(sid)
        return (loc[0], loc[1]) if loc else None

    def _build_trains(self, raw):
        self.trains = {}
        self.train_by_slug = {}
        for tid, label in raw["train_names"].items():
            route = raw["tid_to_stations"].get(tid)
            if not route:
                continue
            name, number = _train_title(label)
            number = number or tid
            bn_raw = label[1] if isinstance(label, list) and len(label) > 1 else ""
            m = re.match(r"^(.*?)\s*\(([^)]*)\)\s*$", bn_raw)
            bn_name = (m.group(1) if m else bn_raw).strip() or name
            bn_label = f"{bn_name} ({m.group(2)})" if m else f"{bn_name} ({bn_digits(number)})"

            # Walk the full list once, keeping stops and the in-between path points together.
            entries = []
            for sid, kind, hhmm in route:
                xy = self._coords(raw, sid)
                if xy is None or (kind == 1 and sid not in self.stations):
                    continue
                entries.append({"sid": sid, "kind": 1 if kind == 1 else (-1 if kind == -1 else 0),
                                "lat": xy[0], "lon": xy[1], "hhmm": hhmm})
            stop_at = [i for i, e in enumerate(entries) if e["kind"] == 1]
            if len(stop_at) < 2:
                continue

            # Position of every path point: stop index plus its share of the distance to the next stop.
            for n, a in enumerate(stop_at[:-1]):
                b = stop_at[n + 1]
                legs = [haversine((entries[i]["lat"], entries[i]["lon"]), (entries[i + 1]["lat"], entries[i + 1]["lon"]))
                        for i in range(a, b)]
                total, run = sum(legs), 0.0
                for k, i in enumerate(range(a, b)):
                    entries[i]["pos"] = n + (run / total if total else 0.0)
                    run += legs[k]
            entries[stop_at[-1]]["pos"] = float(len(stop_at) - 1)
            for i in range(0, stop_at[0]):
                entries[i]["pos"] = 0.0
            for i in range(stop_at[-1] + 1, len(entries)):
                entries[i]["pos"] = float(len(stop_at) - 1)

            # Timetable: stops only. A stop with no printed time borrows a time midway between its neighbours.
            offset, prev, absmins = 0, None, []
            for i in stop_at:
                mins = to_minutes(entries[i]["hhmm"])
                if mins is not None:
                    if prev is not None and mins < prev:
                        offset += 1440  # passed midnight
                    prev = mins
                    absmins.append(mins + offset)
                else:
                    absmins.append(None)
            timed = [k for k, v in enumerate(absmins) if v is not None]
            if len(timed) < 2:
                continue
            for k, v in enumerate(absmins):
                if v is None:
                    lo = max((t for t in timed if t < k), default=timed[0])
                    hi = min((t for t in timed if t > k), default=timed[-1])
                    if lo == hi:
                        absmins[k] = absmins[lo]
                    else:
                        absmins[k] = round(absmins[lo] + (absmins[hi] - absmins[lo]) * (k - lo) / (hi - lo))

            stops = []
            for k, i in enumerate(stop_at):
                e = entries[i]
                st = self.stations[e["sid"]]
                approx = to_minutes(e["hhmm"]) is None
                mod = absmins[k] % 1440
                hh = f"{mod // 60:02d}:{mod % 60:02d}"
                stops.append({
                    "sid": e["sid"], "station": st, "time": hh, "clock": "—" if approx else fmt12(hh),
                    "approx": approx, "mod": mod, "abs": absmins[k], "i": k,
                })

            off = raw.get("offday", {}).get(tid, [])
            slug = f"{slugify(name)}-{number}"
            train = {
                "id": tid, "number": number, "name": name,
                "label": f"{name} ({number})", "slug": slug,
                "bn": bn_name, "bn_label": bn_label,
                "stops": stops, "origin": stops[0]["station"], "dest": stops[-1]["station"],
                "depart": stops[0], "arrive": stops[-1],
                "duration": stops[-1]["abs"] - stops[0]["abs"],
                "off": off, "run_days": [d for d in DAY_ORDER if d not in off],
                "path": entries,
                "passes": sum(1 for e in entries if e["kind"] == 0),
            }
            self.trains[tid] = train
            self.train_by_slug[slug] = train

        for t in self.trains.values():
            t["return"] = self._find_return(t)
            t["kind"] = self._kind(t["name"])

    @staticmethod
    def _kind(name):
        n = name.lower()
        for word, kind in (("commuter", "commuter train"), ("shuttle", "shuttle train"),
                           ("mail", "mail train"), ("intercity", "intercity train")):
            if word in n:
                return kind
        return "express train"

    def _find_return(self, t):
        for o in self.trains.values():
            if o is t:
                continue
            if o["name"] == t["name"] and o["origin"] is t["dest"] and o["dest"] is t["origin"]:
                return o
        for o in self.trains.values():
            if o is not t and o["name"] == t["name"]:
                return o
        return None

    # ---- derived indexes ---------------------------------------------
    def _build_indexes(self):
        pairs = defaultdict(list)
        for t in self.trains.values():
            for a, b in itertools.combinations(t["stops"], 2):
                pairs[(a["sid"], b["sid"])].append({
                    "train": t, "from": a, "to": b,
                    "duration": b["abs"] - a["abs"],
                })
            for i, s in enumerate(t["stops"]):
                s["station"]["stops"].append((t, s))
                if i:
                    s["station"]["neighbors"].add(t["stops"][i - 1]["sid"])
                if i < len(t["stops"]) - 1:
                    s["station"]["neighbors"].add(t["stops"][i + 1]["sid"])
        for rows in pairs.values():
            rows.sort(key=lambda r: (r["from"]["mod"], r["train"]["number"]))
        self.pairs = dict(pairs)

        for st in self.stations.values():
            st["stops"].sort(key=lambda ts: (ts[1]["mod"], ts[0]["number"]))
            st["train_count"] = len({t["id"] for t, _ in st["stops"]})

        # Routes worth indexing: at least two trains serve the pair.
        ranked = sorted(
            self.pairs.items(),
            key=lambda kv: (-len(kv[1]),
                            -(self.stations[kv[0][0]]["train_count"] + self.stations[kv[0][1]]["train_count"])),
        )
        self.popular_routes = [(a, b, len(r)) for (a, b), r in ranked if len(r) >= 2]
        self.hubs = sorted(self.stations.values(), key=lambda s: -s["train_count"])

        # The routes worth asking Google to index: two or more trains between two major stations.
        # Pairs along one line are served by the very same trains (one set of trains appeared on
        # up to 84 route pages that differed only in station names and times), so thousands of
        # obscure pairs read as templated duplicates. Every other route page still works for the
        # planner and for search, but is `noindex`, left out of the sitemap and not linked.
        major = {self.station_by_slug[s]["sid"] for s in MAJOR_STATIONS if s in self.station_by_slug}
        self.strong_routes = [(a, b, n) for a, b, n in self.popular_routes if a in major and b in major]
        strong_from = defaultdict(list)
        for a, b, n in self.strong_routes:
            strong_from[a].append((self.stations[b], n))
        self.strong_from = dict(strong_from)
        self._strong_set = set(self.strong_routes)
        self._strong_pairs = {(a, b) for a, b, _n in self.strong_routes}

        seen, featured = set(), []
        for t in sorted(self.trains.values(), key=lambda t: (-len(t["stops"]), t["number"])):
            if t["name"] not in seen:
                seen.add(t["name"])
                featured.append(t)
        self.featured = featured

    # ---- lookups ------------------------------------------------------
    def route_trains(self, a_sid, b_sid):
        return self.pairs.get((a_sid, b_sid), [])

    def resolve_route_slug(self, slug):
        """'dhaka-to-chattogram' -> (station, station); tolerates '-to-' inside names."""
        parts = slug.split("-to-")
        for i in range(1, len(parts)):
            a = self.station_by_slug.get("-to-".join(parts[:i]))
            b = self.station_by_slug.get("-to-".join(parts[i:]))
            if a and b:
                return a, b
        return None

    @staticmethod
    def route_slug(a, b):
        return f"{a['slug']}-to-{b['slug']}"

    def is_strong_route(self, a_sid, b_sid):
        """True for the routes that are indexed, listed in the sitemap and linked from other pages."""
        return (a_sid, b_sid) in self._strong_pairs

    @staticmethod
    def station_indexable(st):
        return st["train_count"] >= MIN_INDEXABLE_STATION_TRAINS

    def routes_from(self, st):
        """Every strong route that starts at this station: [(station, trains)], busiest first."""
        return self.strong_from.get(st["sid"], [])

    def line_routes(self, train, limit=6):
        """Strong routes between this train's own stops, longest and busiest first."""
        seen, out = set(), []
        stops = train["stops"]
        for i, a in enumerate(stops):
            for b in stops[i + 1:]:
                key = (a["sid"], b["sid"])
                if key in seen:
                    continue
                seen.add(key)
                rows = self.pairs.get(key, [])
                if (a["sid"], b["sid"], len(rows)) in self._strong_set and b["abs"] - a["abs"] >= 60:
                    out.append((a["station"], b["station"], len(rows), b["abs"] - a["abs"]))
        out.sort(key=lambda r: (-r[2], -r[3]))
        return [(a, b, n) for a, b, n, _ in out[:limit]]

    def related_stations(self, st, limit=8):
        """Stations reachable from this one by the most trains."""
        counts = defaultdict(int)
        for (a, b), rows in self.pairs.items():
            if a == st["sid"]:
                counts[b] = len(rows)
        top = sorted(counts.items(), key=lambda kv: (-kv[1], self.stations[kv[0]]["name"]))
        return [(self.stations[sid], n) for sid, n in top[:limit]]

    # ---- payloads for the browser ------------------------------------
    def search_index(self):
        trains = [
            [t["label"], t["slug"], f'{t["origin"]["short"]} to {t["dest"]["short"]}', t["number"], t["bn_label"]]
            for t in sorted(self.trains.values(), key=lambda t: (t["name"], t["number"]))
        ]
        stations = [
            [s["name"], s["slug"], " ".join(s["aka"]), s["train_count"], s["bn"]]
            for s in sorted(self.stations.values(), key=lambda s: s["name"]) if s["train_count"]
        ]
        return {"trains": trains, "stations": stations}

    def network(self):
        """Compact graph for the live map.

        nodes: every place with coordinates, [lat, lon, name, slug|null]; stations first, bend markers last.
        trains[id].r: timetable stops as [node, minuteOfDay]
        trains[id].w: the whole way as [node, position, kind] where position is the stop index (fractional,
                      distance-weighted between stops) and kind is 1 stop, 0 passes without stopping, -1 bend.
        track.s: encoded rail polylines between neighbouring nodes, "i,j" -> polyline from i to j.
        track.p: where each node sits when snapped onto the rails, node -> [lat, lon].
        """
        order = list(self.stations)
        idx = {sid: i for i, sid in enumerate(order)}
        nodes = [
            [round(self.stations[s]["lat"], 5), round(self.stations[s]["lon"], 5),
             self.stations[s]["name"], self.stations[s]["slug"]]
            for s in order
        ]
        for sid, loc in self.raw.get("xsid_to_sloc", {}).items():
            idx[sid] = len(nodes)
            nodes.append([round(loc[0], 5), round(loc[1], 5), "", None])
        # Track pieces are keyed by node pair in the order they are stored (i,j runs i -> j); the browser
        # reverses one when a train goes the other way.
        track = {
            "s": {f"{idx[a]},{idx[b]}": poly for (a, b), poly in self.track_segments.items() if a in idx and b in idx},
            "p": {str(idx[sid]): [round(lat, 5), round(lon, 5)] for sid, (lat, lon) in self.track_snaps.items()
                  if sid in idx},
        }
        return {
            "v": self.data_hash,
            "track": track,
            "stations": nodes,
            "trains": {
                t["id"]: {
                    "n": t["label"], "s": t["slug"], "o": t["off"],
                    "r": [[idx[s["sid"]], s["mod"]] for s in t["stops"]],
                    "w": [[idx[e["sid"]], round(e["pos"], 4), e["kind"]] for e in t["path"]],
                }
                for t in self.trains.values()
            },
        }


railway = Railway()
