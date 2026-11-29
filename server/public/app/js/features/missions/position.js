// Where position fixes come from: the device's GPS, or a simulated trip along
// a route (used to try guidance without leaving the desk). A fix is
// `{ lat, lng, accuracy }`, with `accuracy` the radius in metres within which
// the true position lies.

import { distanceMeters } from './geo.js';

/** `code`: `permission_denied` or `location_unavailable`. */
export class LocationError extends Error {
  constructor(code) {
    super(code);
    this.name = 'LocationError';
    this.code = code;
  }
}

const GEOLOCATION_OPTIONS = { enableHighAccuracy: true, maximumAge: 1_000, timeout: 15_000 };

function toFix(position) {
  const { latitude, longitude, accuracy } = position.coords;
  return { lat: latitude, lng: longitude, accuracy };
}

function toLocationError(error) {
  return new LocationError(error.code === error.PERMISSION_DENIED ? 'permission_denied' : 'location_unavailable');
}

/** One-off position, used as the origin of a route. */
export function getDevicePosition() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new LocationError('location_unavailable'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve(toFix(position)),
      (error) => reject(toLocationError(error)),
      GEOLOCATION_OPTIONS,
    );
  });
}

/** Continuous position updates while travelling. Returns the function that stops them. */
export function watchDevicePosition(onFix, onError) {
  const watchId = navigator.geolocation.watchPosition(
    (position) => onFix(toFix(position)),
    (error) => onError(toLocationError(error)),
    GEOLOCATION_OPTIONS,
  );
  return () => navigator.geolocation.clearWatch(watchId);
}

const SIMULATION_TICK_MS = 500;
const SIMULATION_METERS_PER_TICK = 12;

/** Emits fixes that travel along `path` at a steady pace until its end. Returns the function that stops them. */
export function simulateAlongPath(path, onFix) {
  let segment = 0;
  let metersIntoSegment = 0;

  const timer = setInterval(() => {
    let step = SIMULATION_METERS_PER_TICK;
    while (segment < path.length - 1) {
      const length = distanceMeters(path[segment], path[segment + 1]);
      if (metersIntoSegment + step < length) {
        metersIntoSegment += step;
        break;
      }
      step -= length - metersIntoSegment;
      segment += 1;
      metersIntoSegment = 0;
    }

    const start = path[segment];
    const end = path[segment + 1];
    if (!end) {
      onFix({ ...start, accuracy: 5 });
      clearInterval(timer);
      return;
    }
    const fraction = metersIntoSegment / distanceMeters(start, end);
    onFix({
      lat: start.lat + (end.lat - start.lat) * fraction,
      lng: start.lng + (end.lng - start.lng) * fraction,
      accuracy: 5,
    });
  }, SIMULATION_TICK_MS);

  return () => clearInterval(timer);
}
