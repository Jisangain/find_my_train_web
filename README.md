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

Route pages with a single train are served but marked `noindex` and left out of the sitemap, so only pages with real comparison content are indexed.

## SEO

Every page has a unique title and description, a canonical URL, Open Graph and Twitter tags, and JSON-LD (`TrainTrip`, `TrainStation`, `CollectionPage`, `BreadcrumbList`, `FAQPage`, `WebSite` with `SearchAction`). The page body is rendered on the server, so it works without JavaScript. The map library loads only when a map is about to appear.

Set `SITE_URL` (for example `https://your-domain.example`) in the deployment environment. Canonical URLs, the sitemap and structured data are built from it. Without it they use the host of the request, which is wrong on preview deployments.

## Data

`data.json` holds the stations, coordinates, trains, timetables and off days. `railway.py` turns it into pages and a compact `/api/network.json` for the browser. Live positions come from the upstream tracker through `/api/activetrains` and `/api/train/<id>`, cached for 10 seconds.

In `tid_to_stations` the second field is the kind of entry: `1` is a stoppage (timetable row, counted in live positions), `0` is a station the train runs through without stopping, and `-1` is a lane/bend marker that is not a station (coordinates in `xsid_to_sloc`). A live `position` is a fractional stoppage index, so 0.5 is halfway between the first two stops. The delay maths copies the Android app (`computeDelay` in `static/js/core.js`). For the selected train, `static/js/motion.js` keeps the last two sightings and moves the train at the measured speed until the next one.

## Map

OpenFreeMap vector tiles (no API key) rendered with MapLibre GL. The 3D train is a three.js custom layer (`static/js/train3d.js`). When a train is selected, its estimated position is snapped to the nearest OpenStreetMap railway line in view.

## Run locally

```
pip install -r requirements.txt
python app.py
```
