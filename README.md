# Find My Train Bangladesh

Live tracker and timetable site for Bangladesh Railway. Flask backend, server-rendered pages, MapLibre map with a 3D train view.

## Pages

| URL | What it is |
|---|---|
| `/` | Live map, search, trip planner, popular trains and routes, FAQ |
| `/trains`, `/train/<name>-<number>` | Train directory and one page per train (live status, timetable, off days, FAQ) |
| `/stations`, `/station/<slug>` | Station directory and one page per station |
| `/routes`, `/route/<from>-to-<to>` | Trip planner and one page per station pair that has a direct train |
| `/about` | Data sources, limits and links to the official Bangladesh Railway sites |
| `/sitemap.xml`, `/robots.txt` | Generated from `data.json` |

What is indexed is deliberately small. Route pages are indexed only between two of the major stations in `MAJOR_STATIONS` (`railway.py`) with two or more trains, and station pages only with three or more trains. Every other route and station page still works but is `noindex,follow`, is left out of the sitemap, and route pages are not linked from other pages (they stay reachable through the trip planner and search). Pairs along one line are served by the same trains, so thousands of them read as duplicates to Google. The sitemap has no `lastmod`, because there is no honest per-page date to give.

## SEO

Every page has a unique title and description, a canonical URL, Open Graph and Twitter tags, and JSON-LD (`TrainTrip`, `TrainStation`, `CollectionPage`, `BreadcrumbList`, `FAQPage`, `WebSite` with `SearchAction`). The page body is rendered on the server, so it works without JavaScript. The map library loads only when a map is about to appear.

Set `SITE_URL` (for example `https://your-domain.example`) in the deployment environment. Canonical URLs, the sitemap and structured data are built from it. Without it they use the host of the request, which is wrong on preview deployments.

## Data

`data.json` holds the stations, coordinates, trains, timetables and off days. `railway.py` turns it into pages and a compact `/api/network.json` for the browser. Live positions come from the upstream tracker through `/api/activetrains` and `/api/train/<id>`, cached for 10 seconds.

In `tid_to_stations` the second field is the kind of entry: `1` is a stoppage (timetable row, counted in live positions), `0` is a station the train runs through without stopping, and `-1` is a lane/bend marker that is not a station (coordinates in `xsid_to_sloc`). A live `position` is a fractional stoppage index, so 0.5 is halfway between the first two stops. The delay maths copies the Android app (`computeDelay` in `static/js/core.js`). For the selected train, `static/js/motion.js` follows the Android app's motion model: it uses the tracker's `speed_kmh` and, from `/api/train/<id>`, the 10-minute `plan` (where the train should be, in 30 s steps), and a new fix repositions the train. The status card, the map's speed readout and the live list say what the app says (`liveStatus()` in `static/js/core.js`, from `LiveTrainSnapshot.compute`): *Moving* from 3 km/h (or, with no speed at all, when the tracker says `moving`), *Stopped* below that, *Estimated* when the plan is carrying a report more than 3 minutes old, and *Last seen* once the report is older than the plan (10 minutes) or, with no plan, 5 minutes. The speed shown for the selected train is `Motion.displayKmh()`, the average over the ~20 s of predicted motion around now, so it agrees with the map (0 while the plan holds the train at a station); rows in the list have no plan and show the reported `speed_kmh`. The train page keeps its own `Motion`, so the card works before the map has loaded. In the 3D view every car is placed on the path the head has travelled (`static/js/train3d.js`), so the train bends round curves; the corners of any straight-line stretch of the route are rounded in `smoothed()` in `static/js/core.js`.

**Track geometry.** Routes follow the real rail, the same way the Android app draws them. `track.db` is a copy of the app's `assets/track/track.db` (built from OpenStreetMap by the tracker's `tools/build_track.py`): the rail polyline between each pair of neighbouring stations, plus each station snapped onto the rails. `railway.py` loads it (an absent or unreadable file just means straight lines) and `network()` sends it to the browser as `track`; its build id is part of the data hash, so browsers fetch the new network after you replace the file. `geoOf()` in `static/js/core.js` joins the pieces into a train's route like `RouteGeometry` in the app's `track_service.dart`, and within each hop the stop-index position runs evenly along the track. That is how a phone turns where it is on the track into the position the tracker reports, so the train lands where the phone saw it. A pair that is not in `track.db` is a straight line, and so is every hop through a `-1` bend marker until `track.db` is rebuilt from the current `data.json`. To update, rebuild in the tracker repo and copy `track/track.db` here.

`data.json` also carries Bangla station and train names (`sid_to_sname[1]`, `train_names[1]`). They appear on train, station and route pages, in titles and descriptions, in JSON-LD `alternateName`, and in search. The sitemap lists every train, the stations with three or more trains and the `strong_routes` (see above).

## Map

OpenFreeMap vector tiles (no API key) rendered with MapLibre GL. The 3D train is a three.js custom layer (`static/js/train3d.js`). When a train is selected, its estimated position is snapped to the nearest OpenStreetMap railway line in view.

## Run locally

```
pip install -r requirements.txt
python app.py
```
