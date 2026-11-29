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

// The GPS is the most battery-hungry part of the phone, so there is a single
// watch for everyone who wants positions (the dot on the map, guidance), and
// it only runs while someone is listening and the app is on screen.
const watchers = new Set();
let watchId = null;
/** Latest fix of the running watch and when it arrived. */
let latest = null;
let latestAt = 0;
/** A fix this recent answers `getDevicePosition` without asking the device again. */
const FRESH_FIX_MS = 5_000;

function syncWatch() {
  const wanted = watchers.size > 0 && !document.hidden && 'geolocation' in navigator;
  if (wanted && watchId === null) {
    watchId = navigator.geolocation.watchPosition(
      (position) => {
        latest = toFix(position);
        latestAt = Date.now();
        for (const watcher of [...watchers]) watcher.onFix(latest);
      },
      (error) => {
        const problem = toLocationError(error);
        for (const watcher of [...watchers]) watcher.onError?.(problem);
      },
      GEOLOCATION_OPTIONS,
    );
  } else if (!wanted && watchId !== null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
}

document.addEventListener('visibilitychange', syncWatch);

// Android, during guidance with the app out of sight: a page that is not
// shown gets no positions of its own, so the app passes in the system's.
window.pasaloFix = (lat, lng, accuracy) => {
  latest = { lat, lng, accuracy };
  latestAt = Date.now();
  for (const watcher of [...watchers]) watcher.onFix(latest);
};

/** One-off position, used as the origin of a route. */
export function getDevicePosition() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new LocationError('location_unavailable'));
      return;
    }
    if (watchId !== null && latest && Date.now() - latestAt < FRESH_FIX_MS) {
      resolve(latest);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve(toFix(position)),
      (error) => reject(toLocationError(error)),
      GEOLOCATION_OPTIONS,
    );
  });
}

/**
 * Continuous position updates. Returns the function that stops them. Updates
 * pause while the app is out of sight and resume when it is back.
 */
export function watchDevicePosition(onFix, onError) {
  const watcher = { onFix, onError };
  watchers.add(watcher);
  syncWatch();
  return () => {
    watchers.delete(watcher);
    syncWatch();
  };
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
