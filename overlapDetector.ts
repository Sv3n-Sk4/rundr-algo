import type { GeneratedLoop } from './types';

/**
 * Detects TRUE out-and-backs — the tracé runs along the same physical path
 * twice in OPPOSITE directions. Distinguishes these from PARALLEL passes
 * (e.g. running along both banks of a canal, going in the same direction)
 * which look "close" geographically but are legitimate loops, not overlap.
 *
 * Returns a ratio in [0, 1]:
 *   0    → no out-and-back
 *   0.07 → ~7 % of points have a twin point on the opposite-direction return
 *   0.5  → half the loop is retraced — clearly bad
 *
 * Approach: directional self-proximity check.
 *   For each point i in the polyline, find any other point j such that:
 *     - j is at least 200 m away from i along the route (chronological gap)
 *     - j is within 30 m geographically
 *     - AND the local bearing at i and j are MORE than 120° apart
 *       (i.e. the runner is going in the opposite direction)
 *
 * Why the directional check matters:
 *   The 2 banks of a canal are 50-70 m apart. A loop that goes north along
 *   the west bank and returns south along the east bank has many point pairs
 *   within 30 m of each other across the canal. WITHOUT the directional
 *   check, this perfectly valid loop would be scored as heavy overlap. WITH
 *   the directional check, only true demi-tours (same direction at i and j
 *   reversed → bearing ≈ 180° apart) are counted.
 *
 * Cost: O(N²) over the polyline points. Typical 5 km loop ≈ 200 points ≈ 20k
 * comparisons ≈ 30 ms on iPhone.
 */
const PROXIMITY_THRESHOLD_METERS = 30;
const MIN_TRACK_DISTANCE_BETWEEN_METERS = 200;
const DIRECTIONAL_BEARING_THRESHOLD_DEG = 120;

export function computeOverlapRatio(loop: GeneratedLoop): number {
  const coords = loop.geometry.coordinates;
  if (coords.length < 2) return 0;

  // Precompute cumulative distance along the polyline
  const cumulativeDist: number[] = [0];
  for (let i = 1; i < coords.length; i++) {
    const [lng1, lat1] = coords[i - 1];
    const [lng2, lat2] = coords[i];
    cumulativeDist.push(cumulativeDist[i - 1] + haversineMeters(lat1, lng1, lat2, lng2));
  }
  const totalTrackDistance = cumulativeDist[cumulativeDist.length - 1];

  // Precompute local bearing at each point (direction of motion segment-to-segment)
  const bearings = new Array<number>(coords.length);
  for (let i = 0; i < coords.length - 1; i++) {
    bearings[i] = bearingDegrees(
      coords[i][1],
      coords[i][0],
      coords[i + 1][1],
      coords[i + 1][0],
    );
  }
  bearings[coords.length - 1] = bearings[coords.length - 2] ?? 0;

  let proximityHits = 0;
  for (let i = 0; i < coords.length; i++) {
    const [lng_i, lat_i] = coords[i];
    for (let j = i + 1; j < coords.length; j++) {
      const trackForward = cumulativeDist[j] - cumulativeDist[i];
      const trackShort = Math.min(trackForward, totalTrackDistance - trackForward);
      if (trackShort < MIN_TRACK_DISTANCE_BETWEEN_METERS) continue;

      const [lng_j, lat_j] = coords[j];
      const distGeo = haversineMeters(lat_i, lng_i, lat_j, lng_j);
      if (distGeo >= PROXIMITY_THRESHOLD_METERS) continue;

      // Directional check : same direction → parallel pass (e.g. 2 banks of
      // a canal), NOT overlap. Opposite direction → real out-and-back.
      let bearingDelta = Math.abs(bearings[i] - bearings[j]);
      if (bearingDelta > 180) bearingDelta = 360 - bearingDelta;
      if (bearingDelta < DIRECTIONAL_BEARING_THRESHOLD_DEG) continue;

      proximityHits++;
      break;
    }
  }

  return proximityHits / coords.length;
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

/**
 * Azimuthal monotonicity ratio. From every coordinate of the polyline,
 * compute its azimuth seen from the loop's centroid. On a clean loop, that
 * azimuth progresses monotonically (always clockwise OR always counter-
 * clockwise). Each "regression" — where the runner is briefly going
 * backward angularly seen from the centre — drags the ratio down.
 *
 *   1.0  → perfectly monotone (textbook clean loop)
 *   0.95 → minor noise, perceptually fine
 *   0.85 → noticeable wandering, often correlates with spaghetti routing
 *   0.5  → chaotic, matches a back-and-forth or scribble
 *
 * Validated on 6 cities + Jazennes rural in `mockups/route-tester.html`.
 */
export function azimuthalMonotonicity(coords: [number, number, number?][]): number {
  if (coords.length < 4) return 1;
  let cx = 0;
  let cy = 0;
  for (const [lng, lat] of coords) {
    cx += lng;
    cy += lat;
  }
  cx /= coords.length;
  cy /= coords.length;
  const azimuths = coords.map(([lng, lat]) => Math.atan2(lat - cy, lng - cx));
  let progress = 0;
  let regress = 0;
  for (let i = 1; i < azimuths.length; i++) {
    let delta = azimuths[i] - azimuths[i - 1];
    while (delta > Math.PI) delta -= 2 * Math.PI;
    while (delta < -Math.PI) delta += 2 * Math.PI;
    if (delta > 0) progress += delta;
    else regress += -delta;
  }
  const sum = progress + regress;
  if (sum === 0) return 1;
  return Math.max(progress, regress) / sum;
}

/**
 * Counts geometric self-intersections of the polyline. Two non-adjacent,
 * chronologically-distant segments cross each other = mini-clover knot.
 * Catches figure-eight artefacts that pass overlap/azimuth/uturns filters
 * because their cells/angles are individually fine.
 *
 * Skips:
 *   - adjacent or near-adjacent segments (≤ 10 indices apart) to avoid OSM
 *     digitisation noise
 *   - the round-trip closure (last segments naturally meet the first ones)
 *
 * Cost: O(N²) over polyline points. ~50 ms on a 300-point loop on iPhone.
 */
export function countSelfIntersections(coords: [number, number, number?][]): number {
  const MIN_GAP = 10;
  let n = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    for (let j = i + MIN_GAP; j < coords.length - 1; j++) {
      // Round-trip closure handling: indices wrapping near the start/end
      if (i + (coords.length - 1 - j) < MIN_GAP) continue;
      if (segmentsIntersect(coords[i], coords[i + 1], coords[j], coords[j + 1])) {
        n++;
      }
    }
  }
  return n;
}

function segmentsIntersect(
  p1: [number, number, number?],
  p2: [number, number, number?],
  p3: [number, number, number?],
  p4: [number, number, number?],
): boolean {
  const d1 = ccw(p3, p4, p1);
  const d2 = ccw(p3, p4, p2);
  const d3 = ccw(p1, p2, p3);
  const d4 = ccw(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
         ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function ccw(
  a: [number, number, number?],
  b: [number, number, number?],
  c: [number, number, number?],
): number {
  return (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
}
