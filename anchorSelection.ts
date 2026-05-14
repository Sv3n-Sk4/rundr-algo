/**
 * Axe 2 — Anchor selection intelligente (POI-biased multi-point routing).
 *
 * Where Axe 1 only SCORES random round_trip candidates against a POI
 * density metric, Axe 2 actively STEERS the loop towards POI hotspots by
 * pre-selecting the route's anchors itself. The phone fetches Overpass
 * POIs (parks, footways, canals, paths) and runs the sectorisation
 * algorithm calibrated in `mockups/route-tester.html` Mode B on 2026-05-10
 * (validated visually on Bassin Villette, Paris Marais, Paris Tuileries,
 * Lyon centre, NYC Times Sq, Tokyo Shibuya).
 *
 * Pipeline:
 *   1. Identify long waterways (canal/river) ≥ 400 m near the user
 *      (within 200 m). If found, place 2 "dumbbell" anchors at the
 *      most-opposite endpoints — ORS is forced to long the berge at the
 *      start and end of the loop instead of skirting it.
 *   2. Score every POI candidate (park 100, pedestrian zone 70, footway
 *      30, etc.) with bonuses for proximity to waterway (+60) and
 *      hiking/foot/running route relations (+50).
 *   3. Add "linear traversal" anchors along long waterways (max 2 per
 *      waterway, spaced along its length) — boosts berge running even
 *      when the user starts further than 200 m from water.
 *   4. Sectorise the remaining N - dumbbells anchor slots into N angular
 *      sectors of 360/N degrees. For each sector, pick the best-scored
 *      candidate within the anchor radius ring (baseRadius × [0.4, 1.5]),
 *      respecting MIN_SPACING_M between anchors.
 *   5. If a sector has no POI candidate → geometric fallback (point on
 *      circle of baseRadius at sector midpoint) so ORS still gets a
 *      complete N-point loop.
 *   6. Sort sector anchors by bearing for ORS multi-coord path.
 *
 * If POI list is too sparse (< 30 elements or < 3 sectors with viable
 * candidates), returns null — caller falls back to round_trip mode.
 *
 * The result is sent to the Worker's /generate endpoint with the
 * optional `anchors` field; the Worker calls ORS in `coordinates` mode
 * (multi-point) instead of `round_trip` (random).
 */

import type { OverpassElement } from './poiDensity';

export interface SmartAnchor {
  lat: number;
  lng: number;
  fromOSM: boolean;
  score: number;
  kind: string;
}

interface POICandidate {
  centroid: { lat: number; lng: number };
  distFromCenter: number;
  score: number;
  kind: string;
}

const ROUTE_INFLATION = 1.3;
const MIN_SPACING_M = 400;

/**
 * Builds N intelligent anchors around the user. Returns null when POIs are
 * too sparse to produce a meaningful POI-biased loop — caller should fall
 * back to round_trip mode (no POI bias) in that case.
 */
export function selectSmartAnchors(
  centerLat: number,
  centerLng: number,
  targetDistanceM: number,
  elements: OverpassElement[],
  N = 6,
): SmartAnchor[] | null {
  if (!elements || elements.length < 30) return null;
  const baseRadius = targetDistanceM / ((N + 1) * ROUTE_INFLATION);

  // ── Dumbbell waterway strategy ──
  const waterways = elements.filter(
    (e) =>
      e.type === 'way' && (e.tags?.waterway === 'canal' || e.tags?.waterway === 'river'),
  );

  let dumbbellStart: SmartAnchor | null = null;
  let dumbbellEnd: SmartAnchor | null = null;
  let primaryWaterway: OverpassElement | null = null;
  for (const w of waterways) {
    if (!w.geometry || w.geometry.length < 5) continue;
    const dToWay = nearestDistanceToWay({ lat: centerLat, lng: centerLng }, w.geometry);
    if (dToWay > 200) continue;
    let len = 0;
    for (let i = 1; i < w.geometry.length; i++) {
      len += haversineMeters(
        w.geometry[i - 1].lat,
        w.geometry[i - 1].lon,
        w.geometry[i].lat,
        w.geometry[i].lon,
      );
    }
    if (len < 400) continue;
    primaryWaterway = w;
    break;
  }
  if (primaryWaterway?.geometry) {
    let farthest: { lat: number; lon: number } | null = null;
    let farthestD = 0;
    for (const p of primaryWaterway.geometry) {
      const d = haversineMeters(centerLat, centerLng, p.lat, p.lon);
      if (d > farthestD && d < baseRadius * 1.6) {
        farthestD = d;
        farthest = p;
      }
    }
    if (farthest && farthestD > 100) {
      const bearingFar = bearingDegrees(centerLat, centerLng, farthest.lat, farthest.lon);
      let opposite: { lat: number; lon: number } | null = null;
      let bestDelta = 0;
      for (const p of primaryWaterway.geometry) {
        const d = haversineMeters(centerLat, centerLng, p.lat, p.lon);
        if (d < 100 || d > baseRadius * 1.6) continue;
        const b = bearingDegrees(centerLat, centerLng, p.lat, p.lon);
        let delta = Math.abs(b - bearingFar);
        if (delta > 180) delta = 360 - delta;
        if (delta > bestDelta) {
          bestDelta = delta;
          opposite = p;
        }
      }
      dumbbellStart = {
        lat: farthest.lat,
        lng: farthest.lon,
        fromOSM: true,
        score: 150,
        kind: 'linear-start',
      };
      if (opposite && bestDelta > 90) {
        dumbbellEnd = {
          lat: opposite.lat,
          lng: opposite.lon,
          fromOSM: true,
          score: 150,
          kind: 'linear-end',
        };
      }
    }
  }
  const dumbbells = [dumbbellStart, dumbbellEnd].filter((a): a is SmartAnchor => a !== null);
  const SECTOR_N = N - dumbbells.length;

  // ── Extract IDs of ways that are members of hiking/foot/running relations ──
  const routeWayIds = new Set<number>();
  for (const el of elements) {
    if (
      el.type === 'relation' &&
      el.tags?.route &&
      /^(hiking|foot|running)$/.test(el.tags.route) &&
      el.members
    ) {
      for (const m of el.members) {
        if (m.type === 'way' && m.ref) routeWayIds.add(m.ref);
      }
    }
  }

  // ── Score POI candidates (excluding waterways themselves) ──
  const scoredPOIs: POICandidate[] = [];
  for (const e of elements) {
    if (e.type !== 'way' || !e.geometry || e.geometry.length === 0) continue;
    if (['canal', 'river'].includes(e.tags?.waterway ?? '')) continue;
    const centroid = computeCentroid(e.geometry);
    if (!centroid) continue;
    const distFromCenter = haversineMeters(centerLat, centerLng, centroid.lat, centroid.lng);
    const t = e.tags ?? {};
    let score = 0;
    if (t.leisure === 'park' || t.leisure === 'garden') score = 100;
    else if (t.leisure === 'nature_reserve' || t.leisure === 'recreation_ground') score = 80;
    else if (t.leisure === 'track') score = 90;
    else if (t.highway === 'pedestrian') score = 70;
    else if (t.highway === 'cycleway') score = 50;
    else if (t.highway === 'path') score = 60;
    else if (t.highway === 'footway') score = 30;
    if (score === 0) continue;
    const nearWater = waterways.some(
      (w) => w.geometry && nearestDistanceToWay(centroid, w.geometry) < 30,
    );
    if (nearWater) score += 60;
    if (e.id !== undefined && routeWayIds.has(e.id)) score += 50;
    scoredPOIs.push({ centroid, distFromCenter, score, kind: 'poi' });
  }

  // ── Linear traversal candidates along waterways ──
  const linearCandidates: POICandidate[] = [];
  for (const w of waterways) {
    if (!w.geometry || w.geometry.length < 2) continue;
    const cumul: number[] = [0];
    let totalLen = 0;
    for (let i = 1; i < w.geometry.length; i++) {
      totalLen += haversineMeters(
        w.geometry[i - 1].lat,
        w.geometry[i - 1].lon,
        w.geometry[i].lat,
        w.geometry[i].lon,
      );
      cumul.push(totalLen);
    }
    if (totalLen < 300) continue;
    const numAnchors = Math.min(2, Math.max(1, Math.floor(totalLen / 400)));
    for (let k = 1; k <= numAnchors; k++) {
      const targetDist = (k / (numAnchors + 1)) * totalLen;
      for (let i = 1; i < cumul.length; i++) {
        if (cumul[i] < targetDist) continue;
        const t = (targetDist - cumul[i - 1]) / Math.max(1, cumul[i] - cumul[i - 1]);
        const lat = w.geometry[i - 1].lat + t * (w.geometry[i].lat - w.geometry[i - 1].lat);
        const lng = w.geometry[i - 1].lon + t * (w.geometry[i].lon - w.geometry[i - 1].lon);
        const distC = haversineMeters(centerLat, centerLng, lat, lng);
        if (distC > baseRadius * 0.4 && distC < baseRadius * 1.5) {
          linearCandidates.push({
            centroid: { lat, lng },
            distFromCenter: distC,
            score: 130,
            kind: 'linear-' + (w.tags?.waterway ?? 'water'),
          });
        }
        break;
      }
    }
  }

  // ── Filter POIs to anchor radius range ──
  const ringPOIs = scoredPOIs.filter(
    (s) => s.distFromCenter > baseRadius * 0.4 && s.distFromCenter < baseRadius * 1.5,
  );

  // Bail out early when there's basically nothing scenic to anchor on
  if (ringPOIs.length + linearCandidates.length < 3) return null;

  // ── Sectorised selection ──
  const allCandidates = [...linearCandidates, ...ringPOIs];
  const sectorAnchors: SmartAnchor[] = [];
  for (let i = 0; i < SECTOR_N; i++) {
    const angleMin = (i * 360) / SECTOR_N;
    const angleMax = ((i + 1) * 360) / SECTOR_N;
    const sectorCandidates = allCandidates.filter((c) => {
      const angle = bearingDegrees(centerLat, centerLng, c.centroid.lat, c.centroid.lng);
      return angle >= angleMin && angle < angleMax;
    });
    sectorCandidates.sort((a, b) => b.score - a.score);
    let placed = false;
    for (const c of sectorCandidates) {
      const tooCloseToOther = [...sectorAnchors, ...dumbbells].some(
        (a) => haversineMeters(a.lat, a.lng, c.centroid.lat, c.centroid.lng) < MIN_SPACING_M,
      );
      if (tooCloseToOther) continue;
      sectorAnchors.push({
        lat: c.centroid.lat,
        lng: c.centroid.lng,
        fromOSM: true,
        score: c.score,
        kind: c.kind,
      });
      placed = true;
      break;
    }
    if (!placed) {
      const angleRad = (((angleMin + angleMax) / 2) * Math.PI) / 180;
      const lngFactor = 111_000 * Math.cos((centerLat * Math.PI) / 180);
      sectorAnchors.push({
        lat: centerLat + (Math.cos(angleRad) * baseRadius) / 111_000,
        lng: centerLng + (Math.sin(angleRad) * baseRadius) / lngFactor,
        fromOSM: false,
        score: 0,
        kind: 'fallback',
      });
    }
  }

  // Sort sector anchors by bearing so the path doesn't zigzag
  sectorAnchors.sort(
    (a, b) =>
      bearingDegrees(centerLat, centerLng, a.lat, a.lng) -
      bearingDegrees(centerLat, centerLng, b.lat, b.lng),
  );

  // Final ordering: dumbbell-start first, sectors in bearing order, dumbbell-end last.
  // ORS uses the berge naturally to reach linear-start (near user) and to come back.
  if (dumbbellStart && dumbbellEnd) {
    return [dumbbellStart, ...sectorAnchors, dumbbellEnd];
  }
  if (dumbbellStart) {
    return [dumbbellStart, ...sectorAnchors];
  }

  // Sanity check: if more than half of the sector anchors are geometric
  // fallbacks (no OSM POI), the area is too sparse for smart mode to be
  // worth it — drop to round_trip.
  const osmAnchors = sectorAnchors.filter((a) => a.fromOSM).length;
  if (osmAnchors < SECTOR_N / 2) return null;

  return sectorAnchors;
}

function computeCentroid(geometry: { lat: number; lon: number }[]): { lat: number; lng: number } | null {
  if (!geometry || geometry.length === 0) return null;
  let lat = 0;
  let lng = 0;
  for (const p of geometry) {
    lat += p.lat;
    lng += p.lon;
  }
  return { lat: lat / geometry.length, lng: lng / geometry.length };
}

function nearestDistanceToWay(
  point: { lat: number; lng: number },
  wayGeom: { lat: number; lon: number }[],
): number {
  if (!wayGeom || wayGeom.length === 0) return Infinity;
  let min = Infinity;
  for (const p of wayGeom) {
    const d = haversineMeters(point.lat, point.lng, p.lat, p.lon);
    if (d < min) min = d;
  }
  return min;
}

function bearingDegrees(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dx = (lng2 - lng1) * Math.cos(((lat1 + lat2) / 2 * Math.PI) / 180);
  const dy = lat2 - lat1;
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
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
