// The map of the missions screen: a thin wrapper around MapLibre. The library
// (about 1.7 MB) is only loaded the first time the missions are opened.

import { config } from './config.js';
import { typeIconSvg, typeStyle } from './model.js';
import { installPlaces, showPlaceCategories } from './places.js';

const VENDOR = new URL('../../../vendor/maplibre/', import.meta.url);

let library = null;

function loadLibrary() {
  library ||= (async () => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('maplibre-gl.css', VENDOR).href;
    document.head.append(link);
    const maplibregl = await import(new URL('maplibre-gl.mjs', VENDOR).href);
    // MapLibre parses map tiles in a web worker shipped as a separate file.
    maplibregl.setWorkerUrl(new URL('maplibre-gl-worker.mjs', VENDOR).href);
    return maplibregl;
  })();
  library.catch(() => {
    library = null; // Let the next opening try again.
  });
  return library;
}

const VIEW_STORAGE_KEY = 'missions.mapView';

/** Where the map was left (`{ lat, lng, zoom }`), so the next visit starts there. */
function loadSavedView() {
  try {
    const view = JSON.parse(localStorage.getItem(VIEW_STORAGE_KEY) ?? 'null');
    const valid = view && [view.lat, view.lng, view.zoom].every((value) => typeof value === 'number');
    return valid ? view : null;
  } catch {
    return null; // Unreadable value: behave as a first visit.
  }
}

const ROUTE_SOURCE = 'route';
/**
 * How much ground the map shows around the user when it opens on their
 * position: this many metres from the user to the nearest edge of the map.
 * A close, street-level view, like the radar of an open-world game.
 */
const LOCATE_RADIUS_METERS = 200;
/** A remembered zoom is reused on opening only if it is still street level. */
const MIN_REMEMBERED_LOCATE_ZOOM = 14;
const EARTH_CIRCUMFERENCE_METERS = 40_075_017;
/** Width in pixels of the whole world at zoom 0. */
const WORLD_SIZE_AT_ZOOM_0 = 512;

/** Zoom at which `radiusMeters` around a point at `latitude` just fits in a map of the given size. */
function zoomForRadius(radiusMeters, latitude, mapSizePixels) {
  const metersPerPixel = (radiusMeters * 2) / Math.max(1, mapSizePixels);
  const metersPerPixelAtZoom0 = (EARTH_CIRCUMFERENCE_METERS * Math.cos((latitude * Math.PI) / 180)) / WORLD_SIZE_AT_ZOOM_0;
  return Math.log2(metersPerPixelAtZoom0 / metersPerPixel);
}

/**
 * Tag attached to camera moves made by the app itself (as opposed to the user
 * dragging or zooming), so they are not remembered as the user's preferred view.
 */
const BY_APP = { byApp: true };
const FOLLOW_PITCH = 50;
/**
 * How far below the centre of the screen the traveller is placed, to show
 * more road ahead: this many pixels, or this share of the map's height where
 * the map is small (the floating window).
 */
const FOLLOW_OFFSET_PIXELS = 120;
const FOLLOW_OFFSET_SHARE = 0.1;
const NO_PADDING = { top: 0, bottom: 0, left: 0, right: 0 };
/** Guidance starts at least this close, whatever the map was showing. */
const MIN_FOLLOW_ZOOM = 16.5;

// Drawing the map is by far the most expensive thing the missions do, so it
// is drawn as seldom as it can be:
// - Nothing on top of the map animates on its own. An endless CSS animation
//   there makes the whole map be composited again on every frame.
// - While following the traveller the camera moves in a few steps per
//   position instead of gliding at the screen's full rate.
// - Positions that barely differ from the one already shown are not drawn.
/** Camera steps per position while following, and the pause between them. */
const FOLLOW_STEPS = 5;
const FOLLOW_STEP_MS = 90;
/** A traveller or user dot is moved only by more than this (GPS wobbles while standing still). */
const MIN_MOVE_METERS = 2;
const MIN_TURN_DEGREES = 4;
/** The picture of the map for the home-screen widget, and how wide a piece of the map it shows. */
const PICTURE_WIDTH = 480;
const PICTURE_HEIGHT = 360;
const PICTURE_SOURCE_WIDTH = 360;
/** Drawing more pixels than this per CSS pixel costs a lot and shows little. */
const MAX_PIXEL_RATIO = 2;

/** Rough distance in metres between two nearby points. */
function metersBetween(a, b) {
  const metersPerDegree = 111_320;
  const dLat = (a.lat - b.lat) * metersPerDegree;
  const dLng = (a.lng - b.lng) * metersPerDegree * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

/** Smallest turn, in degrees, that takes bearing `from` to bearing `to` (-180..180). */
const turnBetween = (from, to) => ((to - from + 540) % 360) - 180;

const toLngLat = (point) => [point.lng, point.lat];

function createElement(className) {
  const element = document.createElement('div');
  element.className = className;
  return element;
}

/**
 * Creates the map inside `container`. `onMapClick(point)` runs on a tap on
 * the map itself, `onSelectMission(id)` on a tap on a mission's pin and
 * `onLocate()` on a tap on the "where am I" button while no position is known.
 * Rejects when the map cannot be drawn on this device (no WebGL).
 */
export async function createMissionMap(container, { onMapClick, onSelectMission, onLocate }) {
  const maplibregl = await loadLibrary();
  const savedView = loadSavedView();

  // Start where the map was left last time. On a first visit the missions are
  // framed instead (see `setPins`), until the user's position arrives.
  const map = new maplibregl.Map({
    container,
    style: config.mapStyleUrl,
    center: savedView ? toLngLat(savedView) : [0, 20],
    zoom: savedView?.zoom ?? 1.5,
    attributionControl: { compact: true },
    // Labels appear at once instead of fading in, which would redraw the map
    // for a third of a second after every move.
    fadeDuration: 0,
    pixelRatio: Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO),
    // Keep fewer tiles of other zoom levels in memory.
    maxTileCacheZoomLevels: 2,
    refreshExpiredTiles: false,
  });

  const pins = new Map();
  let draftMarker = null;
  let travellerMarker = null;
  /** The traveller as last drawn, and the options it was drawn with. */
  let shownTraveller = null;
  let followTimer = null;
  let compact = false;
  let pinsKey = null;
  let userMarker = null;
  let userPosition = null;
  let hasFramedUser = false;
  let hasFramedMissions = false;
  let following = false;
  let placesReady = false;
  let visiblePlaces = [];
  let routePath = null;
  let loaded = false;

  /** Centres the map on the user at street level. */
  const frameUser = () => {
    if (!userPosition) return;
    const remembered = savedView && savedView.zoom >= MIN_REMEMBERED_LOCATE_ZOOM ? savedView.zoom : null;
    const street = zoomForRadius(LOCATE_RADIUS_METERS, userPosition.lat, Math.min(container.clientWidth, container.clientHeight));
    map.easeTo({ center: toLngLat(userPosition), zoom: Math.max(map.getZoom(), remembered ?? street) }, BY_APP);
  };

  // The "where am I" button. The position itself comes from outside (see
  // `setUserPosition`), so the map never keeps the GPS on by itself.
  const locateButton = document.createElement('button');
  locateButton.type = 'button';
  locateButton.className = 'ms-locate';
  locateButton.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>';
  locateButton.addEventListener('click', () => {
    if (userPosition) frameUser();
    else onLocate?.();
  });
  map.addControl(
    {
      onAdd() {
        const box = createElement('maplibregl-ctrl maplibregl-ctrl-group');
        box.append(locateButton);
        return box;
      },
      onRemove() {},
    },
    'top-right',
  );

  // Remember the view the user chose, ignoring moves made by the app or by position tracking.
  map.on('moveend', (event) => {
    if (event.byApp || following) return;
    const center = map.getCenter();
    localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify({ lat: center.lat, lng: center.lng, zoom: map.getZoom() }));
  });
  map.on('click', (event) => onMapClick({ lat: event.lngLat.lat, lng: event.lngLat.lng }));

  const drawRoute = () => {
    if (!loaded) return;
    map.getSource(ROUTE_SOURCE).setData({
      type: 'FeatureCollection',
      features: routePath
        ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: routePath.map(toLngLat) } }]
        : [],
    });
  };

  map.on('load', () => {
    map.addSource(ROUTE_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    const layout = { 'line-cap': 'round', 'line-join': 'round' };
    map.addLayer({ id: 'route-casing', type: 'line', source: ROUTE_SOURCE, layout, paint: { 'line-color': '#0b1f3a', 'line-width': 10 } });
    map.addLayer({ id: 'route-line', type: 'line', source: ROUTE_SOURCE, layout, paint: { 'line-color': '#4da3ff', 'line-width': 6 } });
    loaded = true;
    drawRoute();
    installPlaces(map)
      .then((ready) => {
        placesReady = ready;
        if (ready) showPlaceCategories(map, visiblePlaces);
      })
      .catch(() => {});
  });

  // Pins and the traveller are page elements over the map, so they are not
  // in its canvas: the picture gets them painted on.
  const takePicture = () => {
    const source = map.getCanvas();
    const scale = source.width / Math.max(1, container.clientWidth);
    const width = Math.min(container.clientWidth, PICTURE_SOURCE_WIDTH);
    const height = Math.min(container.clientHeight, width * (PICTURE_HEIGHT / PICTURE_WIDTH));
    const centre = shownTraveller ? map.project(toLngLat(shownTraveller)) : { x: container.clientWidth / 2, y: container.clientHeight / 2 };
    // A bit more of what is ahead (up the screen) than of what was left behind.
    const left = Math.max(0, Math.min(container.clientWidth - width, centre.x - width / 2));
    const top = Math.max(0, Math.min(container.clientHeight - height, centre.y - height * 0.62));
    const picture = document.createElement('canvas');
    picture.width = PICTURE_WIDTH;
    picture.height = PICTURE_HEIGHT;
    const pen = picture.getContext('2d');
    pen.drawImage(source, left * scale, top * scale, width * scale, height * scale, 0, 0, PICTURE_WIDTH, PICTURE_HEIGHT);
    const zoom = PICTURE_WIDTH / width;
    const dot = (lngLat, radius, color) => {
      const at = map.project(lngLat);
      pen.beginPath();
      pen.arc((at.x - left) * zoom, (at.y - top) * zoom, radius, 0, Math.PI * 2);
      pen.fillStyle = color;
      pen.fill();
      pen.lineWidth = 3;
      pen.strokeStyle = '#fff';
      pen.stroke();
    };
    pins.forEach((marker) => dot(marker.getLngLat(), 11, marker.getElement().style.getPropertyValue('--pin-color') || '#f59e0b'));
    if (shownTraveller) {
      dot(toLngLat(shownTraveller), 12, '#2f6bff');
      // Arrowhead in the direction of travel, as on the map.
      const at = map.project(toLngLat(shownTraveller));
      pen.save();
      pen.translate((at.x - left) * zoom, (at.y - top) * zoom);
      pen.rotate(((shownTraveller.bearing - map.getBearing()) * Math.PI) / 180);
      pen.beginPath();
      pen.moveTo(0, -27);
      pen.lineTo(8, -16);
      pen.lineTo(-8, -16);
      pen.closePath();
      pen.fillStyle = '#2f6bff';
      pen.fill();
      pen.lineWidth = 2;
      pen.strokeStyle = '#fff';
      pen.stroke();
      pen.restore();
    }
    return picture.toDataURL('image/jpeg', 0.72);
  };

  return {
    getCenter() {
      const center = map.getCenter();
      return { lat: center.lat, lng: center.lng };
    },

    /** The user's real position as last reported by the device, or null if not known (yet). */
    getUserPosition: () => userPosition,

    /** Moves the camera to a point, keeping the user's zoom. */
    focus(point) {
      map.easeTo({ center: toLngLat(point) }, BY_APP);
    },

    /** The container changed size (the screen was shown again, the panel moved). */
    resize() {
      map.resize();
    },

    /**
     * Mission pins: rebuilt when missions or the selection change (and only
     * then: this is called on every redraw). Pins are few (tens), so
     * recreating them is simpler than patching and fast enough.
     */
    setPins(missions, selectedId) {
      const key = `${selectedId}|${missions.map((m) => `${m.id}:${m.status}:${m.type}:${m.lat}:${m.lng}:${m.title}`).join('|')}`;
      if (key === pinsKey) return;
      pinsKey = key;
      pins.forEach((marker) => marker.remove());
      pins.clear();
      for (const mission of missions) {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = ['ms-pin', `ms-pin--${mission.status}`, mission.id === selectedId && 'ms-pin--selected'].filter(Boolean).join(' ');
        element.style.setProperty('--pin-color', typeStyle(mission.type).color);
        element.setAttribute('aria-label', mission.title);
        element.innerHTML = typeIconSvg(mission.type);
        element.addEventListener('click', (event) => {
          event.stopPropagation(); // Not a click on the map itself.
          onSelectMission(mission.id);
        });
        pins.set(mission.id, new maplibregl.Marker({ element }).setLngLat(toLngLat(mission)).addTo(map));
      }

      // First visit: nothing remembered, and the user's position may take a
      // while (or be refused), so frame the open missions meanwhile. Done once.
      const open = missions.filter((mission) => mission.status !== 'done');
      if (savedView || hasFramedMissions || open.length === 0) return;
      hasFramedMissions = true;
      const bounds = new maplibregl.LngLatBounds();
      open.forEach((mission) => bounds.extend(toLngLat(mission)));
      map.fitBounds(bounds, { padding: 80, maxZoom: 14, animate: false }, BY_APP);
    },

    /** The pin of a place being chosen, or null for none. */
    setDraft(point) {
      if (!point) {
        draftMarker?.remove();
        draftMarker = null;
        return;
      }
      draftMarker ??= new maplibregl.Marker({ element: createElement('ms-draft-pin') }).setLngLat(toLngLat(point)).addTo(map);
      draftMarker.setLngLat(toLngLat(point));
    },

    /** The route line to draw (`[{ lat, lng }]`), or null for none. */
    setRoute(path) {
      if (path === routePath) return;
      routePath = path;
      drawRoute();
    },

    /**
     * The traveller during guidance: `{ lat, lng, bearing }` or null. With
     * `follow` the camera stays on them, and with `rotate` the map also turns
     * so the direction of travel points up.
     */
    setTraveller(traveller, { follow = false, rotate = false } = {}) {
      if (following && !follow) {
        // Back to a flat, north-up view when guidance ends.
        clearInterval(followTimer);
        map.easeTo({ pitch: 0, bearing: 0, padding: NO_PADDING }, BY_APP);
      }
      const startsFollowing = follow && !following;
      following = follow;
      userMarker?.getElement().classList.toggle('ms-me--hidden', !!traveller);
      if (!traveller) {
        travellerMarker?.remove();
        travellerMarker = null;
        shownTraveller = null;
        return;
      }

      const from = shownTraveller;
      const unchanged =
        from &&
        !startsFollowing &&
        from.follow === follow &&
        from.rotate === rotate &&
        metersBetween(from, traveller) < MIN_MOVE_METERS &&
        Math.abs(turnBetween(from.bearing, traveller.bearing)) < MIN_TURN_DEGREES;
      if (unchanged) return;
      shownTraveller = { ...traveller, follow, rotate };

      travellerMarker ??= new maplibregl.Marker({ element: createElement('ms-traveller'), rotationAlignment: 'map' })
        .setLngLat(toLngLat(traveller))
        .addTo(map);

      const place = (at) => {
        travellerMarker.setLngLat(toLngLat(at)).setRotation(at.bearing);
        if (!follow) return;
        map.jumpTo(
          {
            center: toLngLat(at),
            bearing: rotate ? at.bearing : 0,
            pitch: FOLLOW_PITCH,
            // Padding above pushes the centre, and so the traveller, down the screen.
            padding: { ...NO_PADDING, top: Math.min(FOLLOW_OFFSET_PIXELS, container.clientHeight * FOLLOW_OFFSET_SHARE) * 2 },
            // Close enough to read the streets when guidance begins; after
            // that the zoom is the user's to change.
            ...(startsFollowing && map.getZoom() < MIN_FOLLOW_ZOOM ? { zoom: MIN_FOLLOW_ZOOM } : {}),
          },
          BY_APP,
        );
      };

      clearInterval(followTimer);
      // A first position, a jump (a new route, a tapped position) or the small
      // window: go there at once. Otherwise move there in a few steps.
      const steps = !from || !follow || startsFollowing || compact || document.hidden || metersBetween(from, traveller) > 150 ? 1 : FOLLOW_STEPS;
      if (steps === 1) {
        place(traveller);
        return;
      }
      const turn = turnBetween(from.bearing, traveller.bearing);
      let step = 0;
      const advance = () => {
        step += 1;
        const share = step / steps;
        place({
          lat: from.lat + (traveller.lat - from.lat) * share,
          lng: from.lng + (traveller.lng - from.lng) * share,
          bearing: from.bearing + turn * share,
        });
        if (step >= steps) clearInterval(followTimer);
      };
      advance();
      followTimer = setInterval(advance, FOLLOW_STEP_MS);
    },

    /**
     * The user's own position (`{ lat, lng }`), drawn as a dot, or null when
     * it is not known. The first one also brings the map there.
     */
    setUserPosition(position) {
      if (!position) {
        userMarker?.remove();
        userMarker = null;
        userPosition = null;
        return;
      }
      if (userPosition && userMarker && metersBetween(userPosition, position) < MIN_MOVE_METERS) return;
      userPosition = { lat: position.lat, lng: position.lng };
      if (!userMarker) {
        userMarker = new maplibregl.Marker({ element: createElement('ms-me') }).setLngLat(toLngLat(userPosition)).addTo(map);
        userMarker.getElement().classList.toggle('ms-me--hidden', !!travellerMarker);
      }
      userMarker.setLngLat(toLngLat(userPosition));
      if (!hasFramedUser && !following) {
        hasFramedUser = true;
        frameUser();
      }
    },

    /**
     * The small floating window: the traveller sits nearer the centre and the
     * camera moves once per position.
     */
    setCompact(on) {
      compact = on;
      // The credits start unfolded and would cover a third of the small
      // window: fold them into their button (a tap unfolds them again).
      if (on) {
        const credits = container.querySelector('.maplibregl-ctrl-attrib');
        credits?.classList.remove('maplibregl-compact-show');
        credits?.removeAttribute('open');
      }
      map.resize();
      // Draw the traveller again for the new size.
      const shown = shownTraveller;
      shownTraveller = null;
      if (shown) this.setTraveller(shown, shown);
    },

    /**
     * A picture of the map around the traveller, for the home-screen widget:
     * a JPEG as a data URL, or null if it cannot be made. It works with the
     * app out of sight too, where the map is not being drawn: it is drawn
     * once for the picture.
     */
    snapshot() {
      return new Promise((resolve) => {
        const fail = setTimeout(() => resolve(null), 2_000);
        // The canvas only holds the map right after it was drawn.
        map.once('render', () => {
          clearTimeout(fail);
          try {
            resolve(takePicture());
          } catch {
            resolve(null);
          }
        });
        map.redraw();
      });
    },

    /** Frees the map and everything it holds. It cannot be used afterwards. */
    destroy() {
      clearInterval(followTimer);
      map.remove();
    },

    /** Which kinds of place of interest (police, shops…) are marked on the map. */
    setPlaces(visible) {
      visiblePlaces = visible;
      if (placesReady) showPlaceCategories(map, visible);
    },
  };
}
