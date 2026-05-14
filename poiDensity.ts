import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * POI density biasing — 6th scoring metric.
 *
 * Reproduces the Komoot "highlights" approach without crowdsourced data,
 * using only public OSM tags. Computes the fraction of a loop's points
 * that fall within 100 m of a "runner-friendly" OSM feature (parks,
 * pedestrian footways, canals, paths). Calibrated on 11 zones in
 * `mockups/route-tester.html` on 2026-05-10 — winning weight in scoreLoop
 * is 80 (cf. `orsDirect.ts:scoreLoop`).
 *
 *   1.0  → entire trace runs through parks / waterfront / pedestrian paths
 *   0.5  → neutral (no POI data available — Overpass failed, sparse area)
 *   0.2  → trace stays mostly on regular streets
 *   0.0  → trace runs through deserted zones (industrial, suburbs vide)
 *
 * Architecture rationale:
 *   - **Client-side fetch** : RN has no CORS, unlike the HTML mockup. We
 *     hit Overpass mirrors directly from the device. No proxy needed.
 *   - **AsyncStorage cache** : keyed by ~2.2 km geographic bucket
 *     (0.02° rounding), TTL 30 days. A returning user in Paris will hit
 *     the cache after the first generation in that bucket.
 *   - **No upload to Worker** : POIs are fetched device-side and never
 *     leave the phone. Compatible with the "Your data stays yours"
 *     positioning. The Worker has its own POI cache (KV `POIS_CACHE`)
 *     but it's currently unused — moving the scoring client-side was
 *     decided 2026-05-11 to escape the Cloudflare Free CPU limit.
 *   - **Fallback to neutral 0.5** : if Overpass fails, the loop is still
 *     scored on the other 5 metrics. POI density just becomes inert.
 *
 * Cost: 1 Overpass request per ~2.2 km bucket every 30 days. Typical
 * travel runner hits 1-3 buckets per trip → 1-3 Overpass calls per trip.
 * Overpass has no hard rate-limit but is community-funded — we keep
 * the radius modest (1.5 km) and timeout short (25 s).
 */

export interface OverpassElement {
  type?: string;
  id?: number;
  tags?: Record<string, string>;
  geometry?: { lat: number; lon: number }[];
  /** Members for relation-type elements (hiking/foot/running route relations) */
  members?: { type?: string; ref?: number }[];
}

interface CachedPOIs {
  elements: OverpassElement[];
  fetchedAt: number;
}

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.openstreetmap.fr/api/interpreter',
];

const POI_CACHE_BUCKET_DEG = 0.02;             // ~2.2 km grid
const POI_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const POI_FETCH_RADIUS_M = 1500;
const POI_PROXIMITY_THRESHOLD_M = 100;
const POI_FETCH_TIMEOUT_MS = 25_000;

function poisCacheKey(lat: number, lng: number): string {
  const latBucket = Math.round(lat / POI_CACHE_BUCKET_DEG);
  const lngBucket = Math.round(lng / POI_CACHE_BUCKET_DEG);
  return `rundr:pois:${latBucket}:${lngBucket}`;
}

/**
 * Returns the OSM POIs around the given coords, from AsyncStorage cache
 * if available and fresh, otherwise fetched live from Overpass and cached.
 * Never throws — falls back to [] on network failure (caller treats as
 * "no data", score neutralised to 0.5).
 */
export async function getOrFetchPOIs(lat: number, lng: number): Promise<OverpassElement[]> {
  const key = poisCacheKey(lat, lng);

  try {
    const cachedJson = await AsyncStorage.getItem(key);
    if (cachedJson) {
      const cached = JSON.parse(cachedJson) as CachedPOIs;
      if (Date.now() - cached.fetchedAt < POI_CACHE_TTL_MS && Array.isArray(cached.elements)) {
        return cached.elements;
      }
    }
  } catch {
    // AsyncStorage read failure → fall through to live fetch
  }

  const elements = await fetchOverpassPOIs(lat, lng, POI_FETCH_RADIUS_M);

  if (elements.length > 0) {
    try {
      const cached: CachedPOIs = { elements, fetchedAt: Date.now() };
      await AsyncStorage.setItem(key, JSON.stringify(cached));
    } catch {
      // Quota exceeded or other write failure → continue without caching
    }
  }

  return elements;
}

async function fetchOverpassPOIs(
  lat: number,
  lng: number,
  radiusM: number,
): Promise<OverpassElement[]> {
  const query = `[out:json][timeout:25];
(
  way(around:${radiusM},${lat},${lng})["leisure"~"^(park|garden|nature_reserve|recreation_ground|track)$"];
  way(around:${radiusM},${lat},${lng})["highway"~"^(pedestrian|footway|path|cycleway)$"];
  way(around:${radiusM},${lat},${lng})["waterway"~"^(canal|river)$"];
);
out tags geom;`;

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), POI_FETCH_TIMEOUT_MS);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(query),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (!res.ok) continue;
      const json = (await res.json()) as { elements?: OverpassElement[] };
      if (json.elements) return json.elements;
    } catch {
      // Try next endpoint
    }
  }
  return [];
}

/**
 * Fraction of trace coords that have at least one runner-friendly OSM
 * element within 100 m. Returns 0.5 (neutral) if no POI data — score is
 * then driven by the other 5 metrics.
 *
 * Cost: O(N × candidates_per_cell). With ~200 trace coords and a 100 m
 * grid pre-bucketing, typical 3-5 ms on iPhone — well below the
 * scoring budget.
 */
export function computePoiDensity(
  coords: [number, number, number?][],
  elements: OverpassElement[],
): number {
  if (!elements || elements.length === 0) return 0.5;

  const poiPoints: [number, number][] = [];
  for (const el of elements) {
    if (el.type !== 'way' || !el.geometry) continue;
    const tags = el.tags || {};
    const isWaterway = ['canal', 'river'].includes(tags.waterway ?? '');
    const isLeisure = /^(park|garden|nature_reserve|recreation_ground|track)$/.test(
      tags.leisure ?? '',
    );
    const isFootway = /^(pedestrian|footway|path|cycleway)$/.test(tags.highway ?? '');
    if (!isWaterway && !isLeisure && !isFootway) continue;
    for (const p of el.geometry) {
      poiPoints.push([p.lat, p.lon]);
    }
  }

  if (poiPoints.length === 0) return 0.5;

  const GRID_M = 100;
  const buckets = new Map<string, [number, number][]>();
  for (const [lat, lng] of poiPoints) {
    const mLng = 111_000 * Math.cos((lat * Math.PI) / 180);
    const cy = Math.floor((lat * 111_000) / GRID_M);
    const cx = Math.floor((lng * mLng) / GRID_M);
    // Expand to 3x3 neighbouring cells so a trace point at the cell edge
    // still finds POIs in adjacent cells without a full scan.
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const k = `${cx + dx},${cy + dy}`;
        const list = buckets.get(k);
        if (list) list.push([lat, lng]);
        else buckets.set(k, [[lat, lng]]);
      }
    }
  }

  let near = 0;
  for (const [lng, lat] of coords) {
    const mLng = 111_000 * Math.cos((lat * Math.PI) / 180);
    const cy = Math.floor((lat * 111_000) / GRID_M);
    const cx = Math.floor((lng * mLng) / GRID_M);
    const candidates = buckets.get(`${cx},${cy}`) ?? [];
    for (const [pLat, pLng] of candidates) {
      if (haversineMeters(lat, lng, pLat, pLng) < POI_PROXIMITY_THRESHOLD_M) {
        near++;
        break;
      }
    }
  }

  return near / coords.length;
}

/**
 * Detects sparse OSM zones (rural areas, badly-mapped regions). When true,
 * the caller should switch to a more tolerant scoring profile : in sparse
 * zones ORS round_trip is much less predictable, distance often drifts
 * 15-25 % from target, and POI density is irrelevant.
 *
 * 3 signals combined :
 *   1. `< 30` total OSM elements in the 1.5 km radius → very low mapping
 *   2. `< 10` runner-friendly elements after tag filtering → no scenic anchor
 *   3. `< 3` waterways/parks (the "real anchor" features)
 *
 * Calibrated 2026-05-14 from Pascal Neis OSM data quality heuristics
 * (Universität Heidelberg). Pattern aligned with Komoot's "graph
 * completeness scoring" (cf. interview Markus Hallermann 2022).
 */
export function isSparseZone(elements: OverpassElement[]): boolean {
  if (!elements) return true;
  if (elements.length < 30) return true;

  let runnerFriendly = 0;
  let realAnchors = 0;
  for (const el of elements) {
    if (el.type !== 'way' || !el.geometry) continue;
    const tags = el.tags ?? {};
    const isWaterway = ['canal', 'river'].includes(tags.waterway ?? '');
    const isPark = /^(park|garden|nature_reserve|recreation_ground)$/.test(tags.leisure ?? '');
    const isFootway = /^(pedestrian|footway|path|cycleway)$/.test(tags.highway ?? '');
    if (isWaterway || isPark || isFootway) runnerFriendly++;
    if (isWaterway || isPark) realAnchors++;
  }

  if (runnerFriendly < 10) return true;
  if (realAnchors < 3) return true;

  return false;
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
