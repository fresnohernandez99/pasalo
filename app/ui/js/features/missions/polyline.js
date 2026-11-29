/**
 * Decodes an "encoded polyline" string into `{ lat, lng }` points.
 *
 * Each coordinate is stored as the difference from the previous one, scaled by
 * 10^precision, zig-zag encoded, and split into 5-bit chunks offset by 63 so
 * they are printable. Valhalla uses precision 6 (Google's original uses 5).
 */
export function decodePolyline(encoded, precision = 6) {
  const factor = 10 ** precision;
  const points = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  const readDelta = () => {
    let result = 0;
    let shift = 0;
    let chunk;
    do {
      chunk = encoded.charCodeAt(index++) - 63;
      result |= (chunk & 0x1f) << shift;
      shift += 5;
    } while (chunk >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };

  while (index < encoded.length) {
    lat += readDelta();
    lng += readDelta();
    points.push({ lat: lat / factor, lng: lng / factor });
  }
  return points;
}
