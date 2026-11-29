// The guidance session: gets a position, asks for a route, then follows the
// traveller along it until arrival.
//
// Status flow:
//
//   idle -> locating -> routing -> navigating -> arrived
//                \           \          \
//                 +-----------+----------+--> error
//
// While navigating, leaving the route requests a new one from the current
// position ("rerouting") without leaving the `navigating` status.
//
// Positions come from one of three sources: `gps`, the device's real
// position; or, in developer mode, a simulated trip that either drives itself
// along the route (`auto`) or jumps to wherever the developer taps on the map
// (`manual`).

import { config, routingLanguage } from './config.js';
import { ANNOUNCE_DISTANCE_METERS, computeProgress, createOffRouteDetector, prepareRoute } from './guidance.js';
import { LocationError, getDevicePosition, simulateAlongPath, watchDevicePosition } from './position.js';
import { RoutingError, fetchRoute } from './routing.js';
import { speak } from './voice.js';

export const POSITION_SOURCES = ['gps', 'auto', 'manual'];

/**
 * The state the screen draws:
 * - `status`: see the flow above.
 * - `missionId`: mission being travelled to, or null when idle.
 * - `route`, `progress`: the route and where the traveller is on it.
 * - `fix`: latest position.
 * - `rerouting`: a replacement route is being fetched after leaving the route.
 * - `error`: a location or routing error code.
 */
const IDLE = { status: 'idle', missionId: null, route: null, progress: null, fix: null, rerouting: false, error: null };

/** Accuracy reported for simulated positions. */
const SIMULATED_ACCURACY_METERS = 5;

/** Do not ask for a new route more often than this, however erratic the GPS. */
const MIN_REROUTE_INTERVAL_MS = 8_000;

function toErrorCode(error) {
  if (error instanceof LocationError || error instanceof RoutingError) return error.code;
  return 'network';
}

/** Creates the guidance controller. `onChange(state)` runs on every change of state. */
export function createNavigation(onChange) {
  let state = IDLE;
  // The live session. Async work compares against it to drop stale results.
  let live = null;

  const setState = (patch) => {
    state = { ...state, ...patch };
    onChange(state);
  };

  function endSession() {
    const session = live;
    if (!session) return;
    live = null;
    session.abort.abort();
    session.stopWatching?.();
    session.wakeLock?.release().catch(() => {});
    window.speechSynthesis?.cancel();
  }

  function stop() {
    endSession();
    state = IDLE;
    onChange(state);
  }

  /**
   * Starts guidance to `target`: `{ missionId, destination, mode, source,
   * simulatedOrigin }`. `simulatedOrigin` is where a simulated trip starts;
   * required unless `source` is `gps`.
   */
  async function start(target) {
    endSession();
    const language = routingLanguage();
    // A tapped position is deliberate, so in manual mode a single fix away
    // from the route is enough to replan, and replanning is not rate-limited.
    const manual = target.source === 'manual';
    const newOffRouteDetector = () => createOffRouteDetector(manual ? 1 : undefined);
    // Mutable bookkeeping of this session. Never drawn.
    const session = {
      target,
      abort: new AbortController(),
      prepared: null,
      previousSegmentIndex: undefined,
      isOffRoute: newOffRouteDetector(),
      /** Step whose instruction was already spoken, so it is said only once. */
      announcedStepIndex: 0,
      lastRerouteAt: 0,
      rerouting: false,
      stopWatching: null,
      wakeLock: null,
      /** Processes a position. Set once the first route is in place. */
      handleFix: null,
      arrived: false,
    };
    live = session;
    const isCurrent = () => live === session;

    const requestRoute = (origin) =>
      fetchRoute({
        origin,
        destination: target.destination,
        mode: target.mode,
        language,
        serverUrl: config.valhallaUrl,
        signal: session.abort.signal,
      });

    const adoptRoute = (route) => {
      session.prepared = prepareRoute(route);
      session.previousSegmentIndex = undefined;
      session.announcedStepIndex = 0;
      session.isOffRoute = newOffRouteDetector();
      const departure = route.steps[0];
      if (departure) speak(departure.spokenInstruction, language);
    };

    const reroute = async (from) => {
      const now = Date.now();
      if (session.rerouting || (!manual && now - session.lastRerouteAt < MIN_REROUTE_INTERVAL_MS)) return;
      session.rerouting = true;
      session.lastRerouteAt = now;
      setState({ rerouting: true });
      try {
        const route = await requestRoute(from);
        if (!isCurrent()) return;
        adoptRoute(route);
        // Place the traveller on the new route right away instead of waiting
        // for the next fix (which, in manual mode, may never come).
        const progress = computeProgress(session.prepared, from);
        session.previousSegmentIndex = progress.segmentIndex;
        setState({ route, progress, rerouting: false });
      } catch {
        // Keep guiding on the old route; the next off-route fix retries.
        if (isCurrent()) setState({ rerouting: false });
      } finally {
        session.rerouting = false;
      }
    };

    const handleFix = (fix) => {
      if (!isCurrent() || !session.prepared || session.arrived) return;
      const progress = computeProgress(session.prepared, fix, session.previousSegmentIndex);
      session.previousSegmentIndex = progress.segmentIndex;

      if (progress.arrived) {
        session.arrived = true;
        const arrival = session.prepared.route.steps.at(-1);
        if (arrival) speak(arrival.spokenInstruction, language);
        session.stopWatching?.();
        session.wakeLock?.release().catch(() => {});
        setState({ status: 'arrived', fix, progress });
        return;
      }

      if (session.isOffRoute(progress.distanceFromRouteMeters, fix.accuracy)) reroute(fix);

      const nextStep = session.prepared.route.steps[progress.nextStepIndex];
      if (
        nextStep &&
        progress.nextStepIndex !== session.announcedStepIndex &&
        progress.distanceToNextStepMeters <= ANNOUNCE_DISTANCE_METERS[target.mode]
      ) {
        session.announcedStepIndex = progress.nextStepIndex;
        speak(nextStep.spokenInstruction, language);
      }

      setState({ fix, progress });
    };

    state = { ...IDLE, status: 'locating', missionId: target.missionId };
    onChange(state);
    try {
      const origin = target.simulatedOrigin
        ? { ...target.simulatedOrigin, accuracy: SIMULATED_ACCURACY_METERS }
        : await getDevicePosition();
      if (!isCurrent()) return;
      setState({ status: 'routing', fix: origin });

      const route = await requestRoute(origin);
      if (!isCurrent()) return;
      adoptRoute(route);
      setState({ status: 'navigating', route, progress: computeProgress(session.prepared, origin) });

      session.handleFix = handleFix;
      if (target.source === 'auto') {
        session.stopWatching = simulateAlongPath(route.path, handleFix);
      } else if (target.source === 'gps') {
        session.stopWatching = watchDevicePosition(handleFix, (error) => {
          // Losing the signal for a moment is normal; only a revoked permission ends the trip.
          if (error.code !== 'permission_denied' || !isCurrent()) return;
          endSession();
          setState({ status: 'error', error: error.code });
        });
      }
      // In manual mode positions arrive through `setManualPosition`.

      // Keep the screen on while guiding, where the system allows it. The
      // system drops the lock whenever the app leaves the screen, so it is
      // asked for again each time the app is back.
      const keepScreenOn = async () => {
        if (document.hidden || !isCurrent() || session.arrived) return;
        const lock = (await navigator.wakeLock?.request('screen').catch(() => null)) ?? null;
        if (isCurrent() && !session.arrived) session.wakeLock = lock;
        else lock?.release().catch(() => {});
      };
      document.addEventListener('visibilitychange', keepScreenOn, { signal: session.abort.signal });
      await keepScreenOn();
    } catch (error) {
      if (!isCurrent()) return;
      endSession();
      setState({ status: 'error', error: toErrorCode(error) });
    }
  }

  /** Manual simulation: moves the traveller to `point`. Ignored in other modes. */
  function setManualPosition(point) {
    if (live?.target.source !== 'manual') return;
    live.handleFix?.({ ...point, accuracy: SIMULATED_ACCURACY_METERS });
  }

  return { getState: () => state, start, stop, setManualPosition };
}
