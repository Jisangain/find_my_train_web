import gzip
import json
import os
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from urllib.parse import quote

from flask import (Flask, Response, abort, jsonify, make_response, redirect,
                   render_template, request, url_for)
from werkzeug.middleware.proxy_fix import ProxyFix

from railway import DAY_FULL, DAY_ORDER, bn_digits, fmt12, fmt_duration, join_list, railway

app = Flask(__name__)
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
app.json.sort_keys = False
app.url_map.strict_slashes = False
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 3600

SITE_NAME = "Find My Train Bangladesh"
SITE_TAGLINE = "Live train tracker for Bangladesh Railway"
APP_URL = "https://play.google.com/store/apps/details?id=com.mytraintrackerbd.app"
OFFICIAL_ETICKET = "https://eticket.railway.gov.bd"
OFFICIAL_SITE = "https://railway.gov.bd"
UPSTREAM = "https://findmytrain.freeddns.org"
CACHE_TTL = 10
TITLE_MAX = 80  # Bangla text in a title is wider than Latin, but Google only truncates, never penalises, length

# Set SITE_URL (e.g. https://findmytrain.example) so canonical URLs, the sitemap
# and structured data never depend on the host header of a preview deployment.
SITE_URL = os.environ.get("SITE_URL", "").rstrip("/")


def site_root():
    return SITE_URL or request.url_root.rstrip("/")


def absolute(path):
    return site_root() + path


# --------------------------------------------------------------------- helpers
def route_blurb(a, b, rows):
    """Two or three short sentences for a route page: how many trains, the fastest, the first and last."""
    n = len(rows)
    fastest = min(rows, key=lambda r: r["duration"])
    first, last = rows[0], rows[-1]
    head = f'{a["short"]} to {b["short"]} has {n} direct train{"" if n == 1 else "s"}.'
    if n == 1:
        r = rows[0]
        return (f'{head} {r["train"]["label"]} leaves at {r["from"]["clock"]} and arrives at '
                f'{r["to"]["clock"]}, a {fmt_duration(r["duration"])} journey.')
    fast = f'{fastest["train"]["label"]} is the fastest, taking {fmt_duration(fastest["duration"])}.'
    if fastest is first:
        early = f'It also leaves first, at {first["from"]["clock"]}.'
    else:
        early = f'{first["train"]["label"]} leaves first, at {first["from"]["clock"]}.'
    end = f'The last one is {last["train"]["label"]} at {last["from"]["clock"]}.' if last is not first else ""
    return " ".join(x for x in (head, fast, early, end) if x)


def train_route_note(t, rows):
    """One sentence placing a train among the others that run between the same two stations."""
    if len(rows) < 2:
        return ""
    o, d = t["origin"]["short"], t["dest"]["short"]
    fastest = min(rows, key=lambda r: r["duration"])
    note = f'It is one of {len(rows)} trains from {o} to {d}.'
    if fastest["train"] is t:
        note += " It is the fastest of them."
    else:
        note += f' {fastest["train"]["label"]} is the fastest ({fmt_duration(fastest["duration"])}).'
    if rows[0]["train"] is t:
        note += " It leaves first."
    return note

def off_text(train):
    if not train["off"]:
        return "No weekly off day is listed"
    return "Off day: " + join_list(DAY_FULL[d] for d in train["off"])


def run_text(train):
    if not train["off"]:
        return "Runs every day"
    return "Runs every day except " + join_list(DAY_FULL[d] for d in train["off"])


def clip(text, n=158):
    text = re.sub(r"\s+", " ", text).strip()
    return text if len(text) <= n else text[: n - 1].rsplit(" ", 1)[0].rstrip(",;:") + "…"


def page(template, *, title, description, path, robots="index,follow", jsonld=None,
         crumbs=None, faqs=None, og_type="website", **ctx):
    """Render a page with the shared SEO context."""
    ld = list(jsonld or [])
    if crumbs:
        ld.append({
            "@context": "https://schema.org", "@type": "BreadcrumbList",
            "itemListElement": [
                {"@type": "ListItem", "position": i + 1, "name": name, "item": absolute(p)}
                for i, (name, p) in enumerate(crumbs)
            ],
        })
    if faqs:
        ld.append({
            "@context": "https://schema.org", "@type": "FAQPage",
            "mainEntity": [
                {"@type": "Question", "name": q,
                 "acceptedAnswer": {"@type": "Answer", "text": a}} for q, a in faqs
            ],
        })
    resp = make_response(render_template(
        template, title=title, description=clip(description), canonical=absolute(path),
        robots=robots, jsonld=ld, crumbs=crumbs, faqs=faqs, og_type=og_type,
        og_image=absolute("/static/og-default.png"), **ctx))
    resp.headers["Cache-Control"] = "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
    return resp


def train_path(t):
    return f"/train/{t['slug']}"


def station_path(s):
    return f"/station/{s['slug']}"


def route_path(a, b):
    return f"/route/{railway.route_slug(a, b)}"


@app.context_processor
def helpers():
    return {
        "R": railway, "SITE_NAME": SITE_NAME, "SITE_TAGLINE": SITE_TAGLINE,
        "APP_URL": APP_URL, "OFFICIAL_ETICKET": OFFICIAL_ETICKET,
        "OFFICIAL_SITE": OFFICIAL_SITE, "train_path": train_path,
        "station_path": station_path, "route_path": route_path,
        "off_text": off_text, "run_text": run_text, "fmt12": fmt12, "R_bn": bn_digits,
        "fmt_duration": fmt_duration, "DAY_ORDER": DAY_ORDER, "DAY_FULL": DAY_FULL,
        "network_url": f"/api/network.json?v={railway.data_hash}",
        "year": datetime.now(timezone.utc).year,
    }


def station_from_text(text):
    text = (text or "").strip().lower()
    if not text:
        return None
    for st in railway.stations.values():
        if not st["train_count"]:
            continue  # stations trains only run through have no page
        names = [st["name"].lower(), st["short"].lower(), st["slug"], st["sid"].lower(), st["bn"], st["bn_short"]]
        names += [a.lower() for a in st["aka"]]
        if text in names:
            return st
    return None


def ld_provider():
    return {"@type": "Organization", "name": "Bangladesh Railway", "url": OFFICIAL_SITE}


def ld_station(st):
    node = {
        "@type": "TrainStation", "name": st["name"], "url": absolute(station_path(st)),
        "geo": {"@type": "GeoCoordinates", "latitude": st["lat"], "longitude": st["lon"]},
        "address": {"@type": "PostalAddress", "addressCountry": "BD"},
    }
    node["alternateName"] = [st["bn"], *st["aka"]]
    return node


def ld_trip(t, frm=None, to=None, standalone=True):
    frm = frm or t["depart"]
    to = to or t["arrive"]
    node = {
        "@type": "TrainTrip", "name": f'{t["label"]} {frm["station"]["short"]} to {to["station"]["short"]}',
        "trainName": t["name"], "alternateName": t["bn_label"], "trainNumber": t["number"], "provider": ld_provider(),
        "departureStation": ld_station(frm["station"]),
        "arrivalStation": ld_station(to["station"]),
        "departureTime": f'{frm["time"]}:00+06:00', "arrivalTime": f'{to["time"]}:00+06:00',
        "url": absolute(train_path(t)),
    }
    if standalone:
        node["@context"] = "https://schema.org"
    return node


# ----------------------------------------------------------------------- pages
@app.route("/")
def home():
    featured = railway.featured[:12]
    # Intercity hops make better headlines than short suburban ones.
    routes = [(railway.stations[a], railway.stations[b], n)
              for a, b, n in railway.strong_routes
              if min(r["duration"] for r in railway.pairs[(a, b)]) >= 120][:18]
    faqs = [
        ("How can I track a train in Bangladesh live?",
         "Search for the train name or number, or tap a train on the live map. Positions come "
         "from passengers on the train who share their location, so a train shows up once someone "
         "on board is using the tracker."),
        ("Is this the official Bangladesh Railway website?",
         "No. Find My Train Bangladesh is an independent project. Use the official e-ticket site "
         f"({OFFICIAL_ETICKET}) to buy tickets and railway.gov.bd for official notices."),
        ("Why does a train show no live position?",
         "A train appears on the map only while a passenger on board shares its location. Trains "
         "with no recent update still show their scheduled stops and times."),
        ("How do I find trains between two stations?",
         "Use the Plan a trip tab on the map or open the routes page. Pick a start and an end station "
         "to see every train that runs between them, with departure and arrival times."),
        ("Are the timetables accurate?",
         "Times follow the schedule in our data and can change. Check the official Bangladesh Railway "
         "site before you travel, especially around holidays."),
    ]
    jsonld = [
        {"@context": "https://schema.org", "@type": "WebSite", "name": SITE_NAME,
         "url": absolute("/"), "inLanguage": "en",
         "potentialAction": {"@type": "SearchAction",
                             "target": {"@type": "EntryPoint", "urlTemplate": absolute("/search?q={search_term_string}")},
                             "query-input": "required name=search_term_string"}},
        {"@context": "https://schema.org", "@type": "Organization", "name": SITE_NAME,
         "url": absolute("/"), "logo": absolute("/static/favicon.svg"), "sameAs": [APP_URL]},
    ]
    return page(
        "home.html",
        title="Bangladesh Train Live Location, Schedule & Time Table | Find My Train",
        description=(f"Track {len(railway.trains)} Bangladesh Railway trains live on a 3D map. Search by name or "
                     "number, see schedules, off days, delays and trains between any two stations."),
        path="/", jsonld=jsonld, faqs=faqs, featured=featured, routes=routes,
        hubs=railway.hubs[:18], active_nav="live")


@app.route("/trains")
def trains_index():
    trains = sorted(railway.trains.values(), key=lambda t: (t["name"], t["number"]))
    return page(
        "trains.html",
        title=f"All {len(trains)} Bangladesh Railway Trains: Schedule & Live Location",
        description=("Every Bangladesh Railway train in one list: intercity, express, mail and commuter. "
                     "Open a train for its live location, stop-by-stop timetable and off day."),
        path="/trains", trains=trains, active_nav="trains",
        crumbs=[("Home", "/"), ("Trains", "/trains")])


@app.route("/train/<slug>")
def train_page(slug):
    t = railway.train_by_slug.get(slug)
    if not t:
        match = re.search(r"(\d+)$", slug)
        t = railway.trains.get(match.group(1)) if match else None
        if not t:
            abort(404)
        return redirect(train_path(t), 301)

    o, d = t["origin"], t["dest"]
    others = [r["train"] for r in railway.route_trains(o["sid"], d["sid"]) if r["train"] is not t][:6]
    stops_n = len(t["stops"])
    summary = (f'{t["label"]} runs from {o["short"]} to {d["short"]}. It leaves {o["short"]} at '
               f'{t["depart"]["clock"]}, calls at {stops_n - 2} intermediate station'
               f'{"" if stops_n - 2 == 1 else "s"} and reaches {d["short"]} at {t["arrive"]["clock"]}, '
               f'a {fmt_duration(t["duration"])} journey. {run_text(t)}.')
    faqs = [
        (f'What time does {t["label"]} leave {o["short"]}?',
         f'{t["label"]} departs {o["short"]} at {t["depart"]["clock"]} and arrives at {d["short"]} '
         f'at {t["arrive"]["clock"]}.'),
        (f'Which day is {t["label"]} off?',
         (f'{t["label"]} does not run on {join_list(DAY_FULL[x] for x in t["off"])}.'
          if t["off"] else f'No weekly off day is listed for {t["label"]}, so it runs every day.')
         + " Dates can change on public holidays, so confirm on the official site."),
        (f'How long does {t["label"]} take from {o["short"]} to {d["short"]}?',
         f'The scheduled journey time is {fmt_duration(t["duration"])} with {stops_n} stops in total.'),
        (f'How do I track {t["label"]} live?',
         f'Open the live map on this page. The train appears when a passenger on board shares its '
         f'location; otherwise the timetable below shows the scheduled stops.'),
        (f'Where can I buy a ticket for {t["label"]}?',
         f'Tickets are sold on the official Bangladesh Railway e-ticket site, {OFFICIAL_ETICKET}. '
         f'This website is independent and does not sell tickets.'),
    ]
    ret = t["return"]
    route_note = train_route_note(t, railway.route_trains(o["sid"], d["sid"]))
    desc = (f'Track {t["label"]} live from {o["short"]} to {d["short"]}, departs {t["depart"]["clock"]}, '
            f'arrives {t["arrive"]["clock"]}. {t["bn_label"]} ট্রেনের লাইভ লোকেশন ও সময়সূচী. {off_text(t)}.')
    title = next(c for c in (
        f'{t["label"]} Live Location & Schedule | {t["bn_label"]}',
        f'{t["label"]} Live Location & Schedule | {o["short"]} to {d["short"]}',
        f'{t["label"]} Live Location & Schedule',
        f'{t["label"]} Live Location') if len(c) <= TITLE_MAX or c.endswith("Live Location"))
    return page(
        "train.html",
        title=title,
        description=desc, path=train_path(t), faqs=faqs, t=t, summary=summary, others=others,
        od_route=railway.is_strong_route(o["sid"], d["sid"]),
        ret=ret, route_note=route_note, line_routes=railway.line_routes(t), active_nav="trains", og_type="article",
        jsonld=[ld_trip(t)],
        crumbs=[("Home", "/"), ("Trains", "/trains"), (t["label"], train_path(t))])


@app.route("/stations")
def stations_index():
    stations = sorted((s for s in railway.stations.values() if s["train_count"]), key=lambda s: s["name"])
    groups = {}
    for s in stations:
        groups.setdefault(s["name"][0].upper(), []).append(s)
    return page(
        "stations.html",
        title=f"{len(stations)} Bangladesh Railway Stations: Train Timetables by Station",
        description=("Browse every Bangladesh Railway station. Open a station to see which trains stop there, "
                     "arrival times, and where each train is going."),
        path="/stations", groups=groups, count=len(stations), active_nav="stations",
        crumbs=[("Home", "/"), ("Stations", "/stations")])


@app.route("/station/<slug>")
def station_page(slug):
    st = railway.station_by_slug.get(slug)
    if not st or not st["stops"]:
        abort(404)
    rows = st["stops"]
    first, last = rows[0][1], rows[-1][1]
    aka = f' Also searched as {join_list(st["aka"][:3])}.' if st["aka"] else ""
    n = st["train_count"]
    from_here = railway.routes_from(st)
    faqs = [
        (f'How many trains stop at {st["short"]}?',
         f'{n} Bangladesh Railway train{"" if n == 1 else "s"} call at {st["name"]}, including trains that start or end there.'),
        (f'What is the first and last train at {st["short"]}?',
         f'The earliest scheduled train is at {first["clock"]} ({rows[0][0]["label"]}) and the latest is at '
         f'{last["clock"]} ({rows[-1][0]["label"]}).'),
        (f'Where can I buy tickets for trains from {st["short"]}?',
         f'Use the official Bangladesh Railway e-ticket site, {OFFICIAL_ETICKET}.'),
    ]
    jsonld = [dict(ld_station(st), **{"@context": "https://schema.org"})]
    return page(
        "station.html",
        title=next(c for c in (
            f'{st["name"]} Railway Station: Train Schedule | {st["bn_short"]} স্টেশন',
            f'{st["name"]} Railway Station: Train Schedule & Live Trains',
            f'{st["name"]} Station: Train Schedule') if len(c) <= TITLE_MAX or c.startswith(st["name"] + " Station")),
        description=(f'{n} trains stop at {st["name"]}.{aka} {st["bn_short"]} স্টেশনের ট্রেনের সময়সূচী. '
                     f'Departure and arrival times, off days and live train locations.'),
        path=station_path(st), st=st, rows=rows, from_here=from_here, faqs=faqs, jsonld=jsonld,
        robots="index,follow" if railway.station_indexable(st) else "noindex,follow",
        active_nav="stations",
        crumbs=[("Home", "/"), ("Stations", "/stations"), (st["name"], station_path(st))])


@app.route("/routes")
def routes_index():
    popular = [(railway.stations[a], railway.stations[b], n) for a, b, n in railway.strong_routes[:120]]
    hubs = [(hub, dests[:10]) for hub in railway.hubs[:8] if (dests := railway.routes_from(hub))]
    return page(
        "routes.html",
        title="Train Routes in Bangladesh: Trains Between Any Two Stations",
        description=("Find every train between two Bangladesh Railway stations. Popular routes such as Dhaka to "
                     "Chattogram, Dhaka to Sylhet and Dhaka to Rajshahi, with departure times and journey length."),
        path="/routes", popular=popular, hubs=hubs, active_nav="routes",
        crumbs=[("Home", "/"), ("Routes", "/routes")])


@app.route("/route")
def route_lookup():
    """Form target for the trip planner; redirects to the canonical route URL."""
    a, b = station_from_text(request.args.get("from")), station_from_text(request.args.get("to"))
    if a and b and a is not b and railway.route_trains(a["sid"], b["sid"]):
        return redirect(route_path(a, b), 302)
    msg = None
    if not a or not b:
        msg = "Choose a station from the suggestions for both From and To."
    elif a is b:
        msg = "Pick two different stations."
    else:
        msg = f'No direct train runs from {a["name"]} to {b["name"]}. Try the reverse direction or a nearby station.'
    popular = [(railway.stations[x], railway.stations[y], n) for x, y, n in railway.popular_routes[:60]]
    resp = page("routes.html", title="Plan a trip | Find My Train Bangladesh", description="Plan a trip",
                path="/routes", robots="noindex,follow", popular=popular, hubs=[], message=msg,
                active_nav="routes", crumbs=None)
    resp.status_code = 200
    return resp


@app.route("/route/<slug>")
def route_page(slug):
    resolved = railway.resolve_route_slug(slug)
    if not resolved:
        abort(404)
    a, b = resolved
    rows = railway.route_trains(a["sid"], b["sid"])
    if not rows:
        abort(404)
    canonical = railway.route_slug(a, b)
    if slug != canonical:
        return redirect(f"/route/{canonical}", 301)

    n = len(rows)
    fastest = min(rows, key=lambda r: r["duration"])
    earliest = rows[0]
    latest = rows[-1]
    reverse = railway.route_trains(b["sid"], a["sid"])
    faqs = [
        (f'How many trains run from {a["short"]} to {b["short"]}?',
         f'{n} Bangladesh Railway train{"" if n == 1 else "s"} run from {a["name"]} to {b["name"]}: '
         + join_list(r["train"]["label"] for r in rows[:6]) + ("." if n <= 6 else " and more.")),
        (f'What is the fastest train from {a["short"]} to {b["short"]}?',
         f'{fastest["train"]["label"]} is the quickest, taking {fmt_duration(fastest["duration"])} '
         f'({fastest["from"]["clock"]} to {fastest["to"]["clock"]}).'),
        (f'What time is the first and last train from {a["short"]} to {b["short"]}?',
         f'The first train is {earliest["train"]["label"]} at {earliest["from"]["clock"]} and the last is '
         f'{latest["train"]["label"]} at {latest["from"]["clock"]}.'),
        (f'How do I book a ticket from {a["short"]} to {b["short"]}?',
         f'Book on the official Bangladesh Railway e-ticket site, {OFFICIAL_ETICKET}. '
         f'This website is independent and does not sell tickets.'),
    ]
    items = [{"@type": "ListItem", "position": i + 1, "url": absolute(train_path(r["train"])),
              "name": r["train"]["label"]} for i, r in enumerate(rows)]
    jsonld = [{
        "@context": "https://schema.org", "@type": "CollectionPage",
        "name": f'Trains from {a["name"]} to {b["name"]}', "url": absolute(route_path(a, b)),
        "mainEntity": {"@type": "ItemList", "numberOfItems": n, "itemListElement": items},
    }]
    # Only the routes between major stations are indexed (see Railway.strong_routes); the rest stay
    # reachable for the planner but are kept out of the index, the sitemap and the page links.
    robots = "index,follow" if railway.is_strong_route(a["sid"], b["sid"]) else "noindex,follow"
    title = next(c for c in (
        f'{a["short"]} to {b["short"]} Train Schedule | {a["bn_short"]} থেকে {b["bn_short"]} ট্রেন',
        f'{a["short"]} to {b["short"]} Train: {n} Trains, Schedule & Time Table',
        f'{a["short"]} to {b["short"]} Train Schedule & Time Table',
        f'{a["short"]} to {b["short"]} Trains') if len(c) <= TITLE_MAX or c.endswith("Trains"))
    return page(
        "route.html",
        title=title,
        description=(f'{a["bn_short"]} থেকে {b["bn_short"]} ট্রেনের সময়সূচী: {n} train{"" if n == 1 else "s"} from '
                     f'{a["name"]} to {b["name"]}. First departs {earliest["from"]["clock"]}, fastest '
                     f'{fmt_duration(fastest["duration"])} on {fastest["train"]["label"]}. Off days and live locations.'),
        path=route_path(a, b), robots=robots, a=a, b=b, rows=rows, fastest=fastest,
        earliest=earliest, latest=latest, faqs=faqs, jsonld=jsonld,
        reverse=reverse if railway.is_strong_route(b["sid"], a["sid"]) else None,
        blurb=route_blurb(a, b, rows),
        active_nav="routes",
        crumbs=[("Home", "/"), ("Routes", "/routes"), (f'{a["short"]} to {b["short"]}', route_path(a, b))])


@app.route("/about")
def about():
    return page(
        "about.html", title="About Find My Train Bangladesh: How Live Tracking Works",
        description=("How this independent Bangladesh train tracker works, where the data comes from, and "
                     "links to the official Bangladesh Railway website and e-ticket service."),
        path="/about", active_nav="about", crumbs=[("Home", "/"), ("About", "/about")])


@app.route("/search")
def search():
    q = (request.args.get("q") or "").strip()
    ql = q.lower()
    trains, stations = [], []
    if ql:
        for t in railway.trains.values():
            if ql == t["number"]:
                return redirect(train_path(t), 302)
            if ql in t["label"].lower() or ql in t["bn_label"] or ql == bn_digits(t["number"]):
                trains.append(t)
        for s in railway.stations.values():
            hay = " ".join([s["name"], s["bn"], *s["aka"]]).lower()
            if s["train_count"] and ql in hay:
                stations.append(s)
        trains.sort(key=lambda t: (not t["label"].lower().startswith(ql), t["name"], t["number"]))
        stations.sort(key=lambda s: (not s["name"].lower().startswith(ql), -s["train_count"]))
    return page(
        "search.html", title=f"Search results for {q}" if q else "Search trains and stations",
        description="Search Bangladesh Railway trains and stations.", path="/search",
        robots="noindex,follow", q=q, trains=trains[:30], stations=stations[:30], active_nav="")


@app.errorhandler(404)
def not_found(_):
    resp = make_response(render_template(
        "404.html", title="Page not found | Find My Train Bangladesh",
        description="This page does not exist.", canonical=absolute(request.path),
        robots="noindex,follow", jsonld=[], crumbs=None, faqs=None, og_type="website",
        og_image=absolute("/static/og-default.png"), active_nav="",
        hubs=railway.hubs[:8], **helpers()), 404)
    return resp


# --------------------------------------------------------------------- SEO files
@app.route("/robots.txt")
def robots():
    body = "\n".join([
        "User-agent: *", "Allow: /", "Disallow: /api/", "Disallow: /search", "Disallow: /route?", "",
        f"Sitemap: {absolute('/sitemap.xml')}", ""])
    return Response(body, mimetype="text/plain", headers={"Cache-Control": "public, max-age=86400"})


@app.route("/sitemap.xml")
def sitemap():
    urls = [("/", "1.0", "daily"), ("/trains", "0.9", "weekly"), ("/stations", "0.8", "weekly"),
            ("/routes", "0.8", "weekly"), ("/about", "0.3", "monthly")]
    urls += [(train_path(t), "0.9", "weekly") for t in railway.trains.values()]
    urls += [(station_path(s), "0.7", "weekly") for s in railway.stations.values() if railway.station_indexable(s)]
    urls += [(route_path(railway.stations[a], railway.stations[b]), "0.6", "weekly")
             for a, b, _n in railway.strong_routes]
    xml = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for path, prio, freq in urls:
        xml.append(f"<url><loc>{absolute(path)}</loc>"
                   f"<changefreq>{freq}</changefreq><priority>{prio}</priority></url>")
    xml.append("</urlset>")
    return Response("\n".join(xml), mimetype="application/xml",
                    headers={"Cache-Control": "public, max-age=3600"})


@app.route("/site.webmanifest")
def manifest():
    return jsonify({
        "name": SITE_NAME, "short_name": "Find My Train", "start_url": "/", "display": "standalone",
        "background_color": "#EEF2EC", "theme_color": "#15201B",
        "icons": [{"src": "/static/favicon.svg", "sizes": "any", "type": "image/svg+xml", "purpose": "any"}],
    })


# --------------------------------------------------------------------------- API
def _json_cached(payload, max_age, immutable=False):
    body = json.dumps(payload, separators=(",", ":"))
    if "gzip" in request.headers.get("Accept-Encoding", "").lower():
        data = gzip.compress(body.encode("utf-8"))
        resp = make_response(data)
        resp.headers["Content-Encoding"] = "gzip"
    else:
        resp = make_response(body)
    resp.headers["Content-Type"] = "application/json"
    resp.headers["Vary"] = "Accept-Encoding"
    resp.headers["Cache-Control"] = f"public, max-age={max_age}" + (", immutable" if immutable else "")
    return resp


@app.route("/api/network.json")
def api_network():
    return _json_cached(railway.network(), 31536000 if request.args.get("v") else 3600,
                        immutable=bool(request.args.get("v")))


@app.route("/api/search-index.json")
def api_search_index():
    return _json_cached(railway.search_index(), 86400)


def _fetch_upstream(path):
    req = urllib.request.Request(UPSTREAM + path, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=8) as response:
        return json.loads(response.read().decode())


active_cache = {"time": 0, "data": None}
train_cache = {}


def clean_status(status, with_plan=False):
    """The fields the site uses. The tracker's 'unconfirmed' block is going away, so it is not passed on.

    speed_kmh/moving come with live trains; plan (where the train should be over the next ~10 minutes,
    as [position, seconds after the timestamp] pairs) only comes from the single-train endpoint.
    """
    if not isinstance(status, dict) or "position" not in status or "timestamp" not in status:
        return {}
    out = {"position": status["position"], "timestamp": status["timestamp"]}
    for key in ("active_user", "is_live", "speed_kmh", "moving"):
        if status.get(key) is not None:
            out[key] = status[key]
    plan = status.get("plan")
    if with_plan and isinstance(plan, list) and len(plan) >= 2:
        out["plan"] = plan
    return out


@app.route("/api/activetrains")
def api_active_trains():
    now = time.time()
    if active_cache["data"] is not None and now - active_cache["time"] <= CACHE_TTL:
        data, stale = active_cache["data"], False
    else:
        try:
            raw = _fetch_upstream("/activetrains")
            data = {tid: clean_status(v) for tid, v in raw.items()}
            data = {tid: v for tid, v in data.items() if v}
            active_cache.update(time=now, data=data)
            stale = False
        except Exception as exc:  # network, JSON or upstream failure
            if active_cache["data"] is None:
                return jsonify({"error": str(exc)}), 502
            data, stale = active_cache["data"], True  # serve the last good snapshot
    resp = jsonify(data)
    resp.headers["Cache-Control"] = "public, max-age=5, s-maxage=5"
    if stale:
        resp.headers["X-Stale"] = "1"
    return resp


@app.route("/api/train/<train_id>")
def api_train(train_id):
    if not re.fullmatch(r"\d{1,5}", train_id) or train_id not in railway.trains:
        return jsonify({"error": "Unknown train"}), 404
    now = time.time()
    hit = train_cache.get(train_id)
    if hit and now - hit["time"] <= CACHE_TTL:
        status = hit["status"]
    else:
        try:
            status = clean_status(_fetch_upstream(f"/current/{quote(train_id)}").get(train_id, {}), with_plan=True)
            train_cache[train_id] = {"time": now, "status": status}
        except Exception as exc:
            if not hit:
                return jsonify({"error": str(exc)}), 502
            status = hit["status"]
    resp = jsonify({"id": train_id, "status": status, "server_time": now})
    resp.headers["Cache-Control"] = "public, max-age=5, s-maxage=5"
    return resp


if __name__ == "__main__":
    app.run(debug=True, host="0.0.0.0", port=5000)
