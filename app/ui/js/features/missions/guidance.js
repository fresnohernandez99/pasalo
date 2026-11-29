// Guidance maths: given a route and a position, where are we on the route,
// what is the next manoeuvre, and how far is it?
//
// Everything here is pure (no browser APIs, no state), which keeps it easy to
// test. The stateful part lives in `navigation.js`.

import { bearingDegrees, distanceMeters, projectOnSegment } from './geo.js';

/** Close enough to the destination to call the mission reached. */
const ARRIVAL_RADIUS_METERS = 25;

/**
 * Between two fixes a traveller moves a few segments forward at most, so the
 * search starts in a small window around the previous segment. That is faster
 * than scanning the whole route and, more importantly, it stops the position
 * from jumping to a later stretch that passes close by (a road walked both
 * ways, a loop). If the window has nothing near, the whole route is searched.
 */
const SEARCH_WINDOW_BEHIND = 3;
const SEARCH_WINDOW_AHEAD = 30;
const SEARCH_WINDOW_TRUST_METERS = 50;

/** A route plus `cumulativeMeters`: the distance along the path from its start to each point. */
export function prepareRoute(route) {
  const cumulativeMeters = [0];
  for (let i = 1; i < route.path.length; i++) {
    cumulativeMeters.push(cumulativeMeters[i - 1] + distanceMeters(route.path[i - 1], route.path[i]));
  }
  return { route, cumulativeMeters };
}

/** Closest point on the path, looking only at segments `from`..`to` (inclusive). */
function closestOnPath(path, position, from, to) {
  let best = null;
  for (let i = from; i <= to; i++) {
    const projection = projectOnSegment(position, path[i], path[i + 1]);
    if (!best || projection.distanceMeters < best.distanceMeters) best = { segmentIndex: i, ...projection };
  }
  return best;
}

/**
 * Locates `position` on the route. `previousSegmentIndex` is the
 * `segmentIndex` of the last result for this route (undefined for the first
 * fix).
 *
 * Returns `{ snapped, segmentIndex, bearing, distanceFromRouteMeters,
 * remainingMeters, remainingSeconds, nextStepIndex, distanceToNextStepMeters,
 * arrived }`: the position moved onto the route line, the segment it is on
 * (segment i joins points i and i+1) and its direction of travel, how far the
 * real position is from the line, what is left, and the upcoming manoeuvre.
 */
export function computeProgress(prepared, position, previousSegmentIndex) {
  const { route, cumulativeMeters } = prepared;
  const { path, steps } = route;
  const lastSegment = path.length - 2;

  let match = null;
  if (previousSegmentIndex !== undefined) {
    const from = Math.max(0, previousSegmentIndex - SEARCH_WINDOW_BEHIND);
    const to = Math.min(lastSegment, previousSegmentIndex + SEARCH_WINDOW_AHEAD);
    match = closestOnPath(path, position, from, to);
  }
  if (!match || match.distanceMeters > SEARCH_WINDOW_TRUST_METERS) {
    match = closestOnPath(path, position, 0, lastSegment);
  }

  const segmentStart = cumulativeMeters[match.segmentIndex];
  const segmentEnd = cumulativeMeters[match.segmentIndex + 1];
  const travelledMeters = segmentStart + (segmentEnd - segmentStart) * match.fraction;
  const totalMeters = cumulativeMeters[cumulativeMeters.length - 1];
  const remainingMeters = Math.max(0, totalMeters - travelledMeters);

  // The upcoming manoeuvre is the first one located past the current segment.
  // The arrival step sits on the last path point, so there is always one.
  let nextStepIndex = steps.findIndex((step) => step.pathIndex > match.segmentIndex);
  if (nextStepIndex === -1) nextStepIndex = steps.length - 1;
  const nextStepMeters = cumulativeMeters[steps[nextStepIndex].pathIndex] ?? totalMeters;

  const destination = path[path.length - 1];
  const arrived =
    distanceMeters(position, destination) <= ARRIVAL_RADIUS_METERS ||
    (remainingMeters <= ARRIVAL_RADIUS_METERS && match.distanceMeters <= ARRIVAL_RADIUS_METERS);

  return {
    snapped: match.point,
    segmentIndex: match.segmentIndex,
    bearing: bearingDegrees(path[match.segmentIndex], path[match.segmentIndex + 1]),
    distanceFromRouteMeters: match.distanceMeters,
    remainingMeters,
    // The routing engine's estimate, scaled by the share of the route still ahead.
    remainingSeconds: totalMeters === 0 ? 0 : route.durationSeconds * (remainingMeters / totalMeters),
    nextStepIndex,
    distanceToNextStepMeters: Math.max(0, nextStepMeters - travelledMeters),
    arrived,
  };
}

/** How far from the route counts as having left it. */
const OFF_ROUTE_THRESHOLD_METERS = 40;
/** GPS error is tolerated on top of the threshold, up to this much. */
const MAX_ACCURACY_ALLOWANCE_METERS = 50;
/** A single stray fix is ignored; this many in a row trigger a new route. */
const OFF_ROUTE_CONSECUTIVE_FIXES = 3;

/**
 * Decides when the traveller has left the route. Call the returned function
 * with every fix (`distanceFromRouteMeters`, `accuracyMeters`); it returns
 * true when a new route should be requested. `consecutiveFixes` is how many
 * far fixes in a row it takes.
 */
export function createOffRouteDetector(consecutiveFixes = OFF_ROUTE_CONSECUTIVE_FIXES) {
  let strikes = 0;
  return (distanceFromRouteMeters, accuracyMeters) => {
    const allowance = Math.min(accuracyMeters, MAX_ACCURACY_ALLOWANCE_METERS);
    strikes = distanceFromRouteMeters > OFF_ROUTE_THRESHOLD_METERS + allowance ? strikes + 1 : 0;
    if (strikes < consecutiveFixes) return false;
    strikes = 0;
    return true;
  };
}

/** Distance before a manoeuvre at which its instruction is spoken, by travel mode. */
export const ANNOUNCE_DISTANCE_METERS = { car: 200, bike: 80, walk: 35 };
