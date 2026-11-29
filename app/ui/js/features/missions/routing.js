// Route planning through a Valhalla server (https://valhalla.github.io/valhalla/).
//
// The rest of the app only sees a route:
//   { path: [{ lat, lng }], steps, distanceMeters, durationSeconds }
// where each step is `{ kind, instruction, spokenInstruction, pathIndex }`:
// the turn's shape (see KIND_BY_VALHALLA_TYPE), what to show, what to say
// aloud before it, and the point of `path` where it happens. The first step
// is the departure and the last one the arrival. Switching to another routing
// engine means rewriting this file and nothing else.

import { decodePolyline } from './polyline.js';

export const TRAVEL_MODES = ['car', 'walk', 'bike'];

/** `code`: `no_route` or `network`. */
export class RoutingError extends Error {
  constructor(code) {
    super(code);
    this.name = 'RoutingError';
    this.code = code;
  }
}

const COSTING_BY_MODE = { car: 'auto', walk: 'pedestrian', bike: 'bicycle' };

/** Valhalla's numeric manoeuvre types, grouped into the shapes we draw. */
const KIND_BY_VALHALLA_TYPE = {
  1: 'depart',
  2: 'depart',
  3: 'depart',
  4: 'arrive',
  5: 'arrive',
  6: 'arrive',
  9: 'slight-right',
  10: 'right',
  11: 'sharp-right',
  12: 'uturn',
  13: 'uturn',
  14: 'sharp-left',
  15: 'left',
  16: 'slight-left',
  18: 'slight-right', // ramp right
  19: 'slight-left', // ramp left
  20: 'slight-right', // exit right
  21: 'slight-left', // exit left
  23: 'slight-right', // stay right
  24: 'slight-left', // stay left
  26: 'roundabout',
  27: 'roundabout',
  37: 'slight-right', // merge right
  38: 'slight-left', // merge left
};

/**
 * Asks for a route. `request`: `{ origin, destination, mode, language,
 * serverUrl, signal }`, with `language` a tag such as "es-ES".
 */
export async function fetchRoute(request) {
  const body = {
    locations: [
      { lat: request.origin.lat, lon: request.origin.lng },
      { lat: request.destination.lat, lon: request.destination.lng },
    ],
    costing: COSTING_BY_MODE[request.mode],
    units: 'kilometers',
    directions_options: { language: request.language },
  };

  let response;
  try {
    response = await fetch(`${request.serverUrl}/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: request.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new RoutingError('network');
  }

  // Valhalla answers 400 when the two points cannot be connected.
  if (response.status === 400) throw new RoutingError('no_route');
  if (!response.ok) throw new RoutingError('network');
  return parseValhallaRoute(await response.json());
}

/** Converts Valhalla's response (one leg: origin to destination) into a route. */
export function parseValhallaRoute(response) {
  const leg = response?.trip?.legs?.[0];
  if (!leg) throw new RoutingError('no_route');

  const path = decodePolyline(leg.shape);
  if (path.length < 2) throw new RoutingError('no_route');

  return {
    path,
    steps: leg.maneuvers.map((maneuver) => ({
      kind: KIND_BY_VALHALLA_TYPE[maneuver.type] ?? 'straight',
      instruction: maneuver.instruction,
      spokenInstruction: maneuver.verbal_pre_transition_instruction ?? maneuver.instruction,
      pathIndex: maneuver.begin_shape_index,
    })),
    distanceMeters: response.trip.summary.length * 1000,
    durationSeconds: response.trip.summary.time,
  };
}
