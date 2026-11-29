// Small geodesy helpers. Distances are in metres, angles in degrees. A point
// is `{ lat, lng }`.

const EARTH_RADIUS_METERS = 6_371_000;
const toRadians = (degrees) => (degrees * Math.PI) / 180;
const toDegrees = (radians) => (radians * 180) / Math.PI;

/** Great-circle distance between two points. */
export function distanceMeters(a, b) {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h));
}

/** Compass bearing from `a` to `b`: 0 = north, 90 = east. */
export function bearingDegrees(a, b) {
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const dLng = toRadians(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDegrees(Math.atan2(y, x)) + 360) % 360;
}

/**
 * Closest point to `p` on the segment `start`-`end`: `{ point, fraction,
 * distanceMeters }`, where `fraction` is 0 at `start` and 1 at `end`.
 *
 * Works on a flat projection centred on the segment, which is accurate to well
 * under a metre for the short segments (tens of metres) a road route is made of.
 */
export function projectOnSegment(p, start, end) {
  const metersPerDegreeLat = toRadians(1) * EARTH_RADIUS_METERS;
  const metersPerDegreeLng = metersPerDegreeLat * Math.cos(toRadians(start.lat));

  const segmentX = (end.lng - start.lng) * metersPerDegreeLng;
  const segmentY = (end.lat - start.lat) * metersPerDegreeLat;
  const pointX = (p.lng - start.lng) * metersPerDegreeLng;
  const pointY = (p.lat - start.lat) * metersPerDegreeLat;

  const lengthSquared = segmentX ** 2 + segmentY ** 2;
  const rawFraction = lengthSquared === 0 ? 0 : (pointX * segmentX + pointY * segmentY) / lengthSquared;
  const fraction = Math.min(1, Math.max(0, rawFraction));

  return {
    point: {
      lat: start.lat + (end.lat - start.lat) * fraction,
      lng: start.lng + (end.lng - start.lng) * fraction,
    },
    fraction,
    distanceMeters: Math.hypot(pointX - segmentX * fraction, pointY - segmentY * fraction),
  };
}
