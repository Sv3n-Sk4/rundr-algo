# rundr-algo

> The algorithmic core of [RUNDR](https://rundr.me) — POI-biased running loop generation, directional overlap detection, intelligent anchor selection. Pure TypeScript, open source under MIT.

Three standalone modules extracted from the [RUNDR](https://github.com/Sv3n-Sk4/RUNDR) iOS app and published here as proof-by-code that the algorithm does what the [privacy policy](https://rundr.me/privacy) claims it does. **No tracking, no telemetry, no data exfiltration** — every line is auditable.

---

## What's in here

### `poiDensity.ts` — 6th scoring metric (POI-biased)

Computes the fraction of a polyline's coordinates that fall within 100 m of a "runner-friendly" OpenStreetMap feature (parks, footways, canals, pedestrian zones). Used as a 6th metric in the loop scoring pipeline — weighted at 80 in the calibrated formula.

```ts
import { computePoiDensity, getOrFetchPOIs, isSparseZone } from "./poiDensity";

const pois = await getOrFetchPOIs(48.8676, 2.3631); // Paris République
const density = computePoiDensity(loopCoords, pois);
// → 0.0 (deserted) … 0.5 (no data, neutral) … 1.0 (entire trace through parks)

const sparse = isSparseZone(pois);
// → true when OSM coverage is too thin for reliable POI scoring (Axe 4 rural)
```

Calibrated empirically on 11 zones (Paris × 2, Bassin de la Villette, Lyon centre, Marais, Tuileries, Strasbourg, NYC Times Sq, Tokyo Shibuya, Marrakech, Reykjavík, Jazennes) on 2026-05-10.

**Dependency note** : `getOrFetchPOIs` uses [`@react-native-async-storage/async-storage`](https://github.com/react-native-async-storage/async-storage) for client-side caching. For Node/web, either provide a polyfill or skip that function and call `fetchOverpassPOIs` + `computePoiDensity` directly.

### `anchorSelection.ts` — POI-biased multi-point routing

Where most route generators (Strava, Komoot, Footpath) let the routing engine pick random anchors on a circle and then pick the least-bad result, this module **actively steers** the loop through the highest-density POI hotspots before calling the routing engine.

```ts
import { selectSmartAnchors } from "./anchorSelection";

const anchors = selectSmartAnchors(
  centerLat,
  centerLng,
  5000, // target distance in meters
  overpassElements,
  6, // number of anchors (default 6)
);
// → SmartAnchor[6] or null (when OSM data is too sparse)

// Then send to OpenRouteService:
//   POST /v2/directions/foot-walking/geojson
//   { coordinates: [[lng,lat], ...anchors.map(a=>[a.lng,a.lat]), [lng,lat]] }
```

Pipeline :

1. **Dumbbell waterway strategy** — if the user is within 200 m of a canal/river ≥ 400 m long, place 2 anchors at the most-opposite endpoints to force the route to long the berge at the start and end of the loop.
2. **Score each POI candidate** : `park=100, garden=100, nature_reserve=80, track=90, pedestrian=70, cycleway=50, path=60, footway=30` + bonuses (`+60` near water, `+50` for hiking/foot route relation members).
3. **Linear traversal candidates** along waterways (max 2 per feature, spaced along its length).
4. **Sectorise** the remaining N − dumbbells slots into N angular sectors of 360/N degrees. Pick the best-scored candidate per sector, respecting `MIN_SPACING_M = 400`.
5. **Geometric fallback** when a sector has no POI candidate — point on circle at sector midpoint, ensures the routing engine gets a complete N-point path.
6. **Bail out** (return `null`) when more than half of the sector slots are fallbacks — the area is too sparse, the caller should drop to random round-trip mode.

Visually validated on 6 cities + rural in [`mockups/route-tester.html`](https://github.com/Sv3n-Sk4/RUNDR/blob/main/mockups/route-tester.html) (Mode B) on 2026-05-10.

### `overlapDetector.ts` — Directional self-proximity + geometric checks

Three orthogonal quality metrics for evaluating a generated loop :

```ts
import {
  computeOverlapRatio,
  azimuthalMonotonicity,
  countSelfIntersections,
} from "./overlapDetector";

const overlap = computeOverlapRatio(loop); // 0.0 (clean) … 0.5 (heavy back-and-forth)
const azimuth = azimuthalMonotonicity(loop.geometry.coordinates); // 1.0 (textbook loop) … 0.5 (chaotic)
const intersections = countSelfIntersections(loop.geometry.coordinates); // mini-clover knots
```

**Directional overlap** — the smart bit. A naive "self-proximity" check would flag a loop running along both banks of a canal (or a parc with parallel paths) as heavy overlap, because the two paths are within 30 m of each other geographically. This module adds a **bearing directional check** : two points are counted as "overlap" only if their local bearings are more than 120° apart (i.e. the runner is actually going in the opposite direction, a real out-and-back), and **not** counted when bearings are nearly parallel (two banks of a canal, both going north).

Calibrated empirically on real running routes in Paris (Bassin de la Villette, Marais) where the naive overlap check penalised perfectly valid loops.

---

## Why open source

RUNDR makes [a strong privacy promise](https://rundr.me/privacy) : we don't track you, we don't store your runs, we don't have analytics, we don't even know who you are. The algorithm — the only piece of the system that does something non-trivial with location data — runs entirely on your phone (cf. `poiDensity` cache in AsyncStorage, `anchorSelection` computed locally before the routing API call). **The Cloudflare Worker never sees POIs or anchors**, only the rounded GPS coordinates needed for the routing API.

This repo proves that statement by exposing the code. Anyone can verify there is no tracking, no fingerprinting, no telemetry. The MIT license invites adaptation and contribution.

A larger third-party audit (Cure53, Trail of Bits, or similar) is planned for V1.1 in late 2026.

---

## Status

- **v0.1.0** (2026-05-14) — initial public release. Extracted from RUNDR commit `dca9c32` after the Axe 2 + Axe 4 sprint went live in production. No npm publish yet — copy the files into your project, treat the API as not-yet-stable.

Future versions may :

- Decouple the `AsyncStorage` cache layer (inject any KV interface)
- Add a CLI for batch-testing zones (used in RUNDR's Axe 3 calibration)
- Publish to npm under `@rundr/algo` once API stabilises post-V1 launch

---

## Algorithm references

The combined approach (POI-density scoring + smart anchor selection + sparse zone detection) is inspired by — and extends — the following published work :

- **Pascal Neis** & Alexander Zipf (Universität Heidelberg) — OSM data quality heuristics, leisure routing papers (2012-2017).
- **Komoot Smart Tour** — EP3712560 patent (2020), Markus Hallermann interviews on multi-objective routing with highlights.
- **Strava Suggested Routes** — Strava Engineering Blog Q3 2023 on heatmap-derived route suggestions (not reproducible without their data, but a useful counterpoint).
- **K-means clustered anchor selection** — IEEE Transactions on Intelligent Transportation Systems papers (2018-2023) for multi-point routing optimisation.

---

## Contributing

Bug reports, edge cases, and PRs welcome. RUNDR is a one-person studio project, so response time is best-effort — don't expect Strava-grade SLA. Open a GitHub issue with :

- The OSM area concerned (lat/lng or a URL)
- The expected behaviour vs. observed
- A minimal repro if possible

If you find a calibration improvement (better weights, better tag scoring) validated on multiple cities, the bar for accepting a PR is empirical evidence — show visual screenshots of before/after on at least 3 different city types (dense Europe, dense Asia, sparse rural).

---

## License

MIT — see [`LICENSE`](./LICENSE).

Copyright © 2026 Hadrien Hubert · DE.H.VS · France

---

*If you're a curious dev who likes auditing privacy claims in code, you're in the right place. If you're a runner and want the app itself, head to [rundr.me](https://rundr.me).*
