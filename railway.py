"""Railway data model.

Loads data.json once and derives everything the site needs: clean names,
URL slugs, per-train stop lists with running times, station pages, route pairs
(trains that call at A and later at B) and the compact payloads the browser uses.
"""
import hashlib
import itertools
import json
import os
import re
from collections import defaultdict

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_PATH = os.path.join(BASE_DIR, "data.json")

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
    if hhmm == -1 or hhmm is None:
        return 24 * 60  # treat as end of day / terminal
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def fmt12(hhmm):
    if hhmm == -1 or hhmm is None:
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
        self.updated_ts = int(os.path.getmtime(path))
        self.data_hash = hashlib.sha1(
            json.dumps(
                [raw["sid_to_sloc"], raw["tid_to_stations"], raw["train_names"]],
                sort_keys=True,
            ).encode()
        ).hexdigest()[:10]

        self._build_stations(raw)
        self._build_trains(raw)
        self._build_indexes()

    # ---- stations -----------------------------------------------------
    def _build_stations(self, raw):
        self.stations = {}
        self.station_by_slug = {}
        for sid, loc in raw["sid_to_sloc"].items():
            label = _station_label(sid, raw["sid_to_sname"].get(sid, sid))
            slug = slugify(sid)
            st = {
                "sid": sid,
                "name": label,
                "short": label.split(" (")[0],
                "slug": slug,
                "lat": loc[0],
                "lon": loc[1],
                "aka": STATION_ALIASES.get(sid, []),
                "stops": [],       # (train, stop) pairs, filled by _build_indexes
                "neighbors": set(),
            }
            self.stations[sid] = st
            self.station_by_slug[slug] = st

    # ---- trains -------------------------------------------------------
    def _build_trains(self, raw):
        self.trains = {}
        self.train_by_slug = {}
        for tid, label in raw["train_names"].items():
            route = raw["tid_to_stations"].get(tid)
            if not route:
                continue
            name, number = _train_title(label)
            number = number or tid
            stops, offset, prev = [], 0, None
            for sid, _day, hhmm in route:
                if sid not in self.stations:
                    continue
                mins = to_minutes(hhmm)
                if prev is not None and mins < prev:
                    offset += 1440  # passed midnight
                prev = mins
                st = self.stations[sid]
                stops.append({
                    "sid": sid, "station": st, "time": hhmm, "clock": fmt12(hhmm),
                    "mod": mins, "abs": mins + offset,
                })
            if len(stops) < 2:
                continue
            for i, s in enumerate(stops):
                s["i"] = i
            off = raw.get("offday", {}).get(tid, [])
            slug = f"{slugify(name)}-{number}"
            train = {
                "id": tid, "number": number, "name": name,
                "label": f"{name} ({number})", "slug": slug,
                "stops": stops, "origin": stops[0]["station"], "dest": stops[-1]["station"],
                "depart": stops[0], "arrive": stops[-1],
                "duration": stops[-1]["abs"] - stops[0]["abs"],
                "off": off, "run_days": [d for d in DAY_ORDER if d not in off],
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
            [t["label"], t["slug"], f'{t["origin"]["short"]} to {t["dest"]["short"]}', t["number"]]
            for t in sorted(self.trains.values(), key=lambda t: (t["name"], t["number"]))
        ]
        stations = [
            [s["name"], s["slug"], " ".join(s["aka"]), s["train_count"]]
            for s in sorted(self.stations.values(), key=lambda s: s["name"]) if s["train_count"]
        ]
        return {"trains": trains, "stations": stations}

    def network(self):
        """Compact graph for the live map: stations by index, routes as [stationIdx, minuteOfDay]."""
        order = list(self.stations)
        idx = {sid: i for i, sid in enumerate(order)}
        return {
            "v": self.data_hash,
            "stations": [
                [round(self.stations[s]["lat"], 5), round(self.stations[s]["lon"], 5),
                 self.stations[s]["name"], self.stations[s]["slug"]]
                for s in order
            ],
            "trains": {
                t["id"]: {
                    "n": t["label"], "s": t["slug"], "o": t["off"],
                    "r": [[idx[s["sid"]], s["mod"]] for s in t["stops"]],
                }
                for t in self.trains.values()
            },
        }


railway = Railway()
