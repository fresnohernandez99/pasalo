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
/** Places the traveller below the centre of the screen, to show more road ahead. */
const FOLLOW_OFFSET = [0, 120];

const toLngLat = (point) => [point.lng, point.lat];

function createElement(className) {
  const element = document.createElement('div');
  element.className = className;
  return element;
}

/**
 * Creates the map inside `container`. `onMapClick(point)` runs on a tap on
 * the map itself and `onSelectMission(id)` on a tap on a mission's pin.
 * Rejects when the map cannot be drawn on this device (no WebGL).
 */
export async function createMissionMap(container, { onMapClick, onSelectMission }) {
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
  });

  const pins = new Map();
  let draftMarker = null;
  let travellerMarker = null;
  let userPosition = null;
  let hasFramedMissions = false;
  let following = false;
  let placesReady = false;
  let visiblePlaces = [];
  let routePath = null;
  let loaded = false;

  // Shows the user's position as a live dot. The control would also zoom to
  // fit however imprecise the position is, which can be a whole city, so the
  // first position is framed here instead: centred on the user at street level.
  const geolocate = new maplibregl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    trackUserLocation: true,
  });
  map.addControl(geolocate, 'top-right');
  // MapLibre copies the system's position object onto the event, but its
  // fields are not copyable, so the event arrives without coordinates. The
  // control keeps the position itself, which is read here instead.
  const latestPosition = () => geolocate._lastKnownPosition?.coords;
  geolocate.on('geolocate', () => {
    const coords = latestPosition();
    if (coords) userPosition = { lat: coords.latitude, lng: coords.longitude };
  });
  geolocate.once('geolocate', () => {
    const coords = latestPosition();
    if (!coords || following) return;
    const remembered = savedView && savedView.zoom >= MIN_REMEMBERED_LOCATE_ZOOM ? savedView.zoom : null;
    const zoom =
      remembered ?? zoomForRadius(LOCATE_RADIUS_METERS, coords.latitude, Math.min(container.clientWidth, container.clientHeight));
    // Deferred so it runs after the control's own camera move and replaces it.
    // Being a move by the app, it also stops the control from steering the camera again.
    setTimeout(() => map.easeTo({ center: [coords.longitude, coords.latitude], zoom }, BY_APP));
  });

  // Remember the view the user chose, ignoring moves made by the app or by position tracking.
  map.on('moveend', (event) => {
    if (event.byApp || event.geolocateSource || following) return;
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
    geolocate.trigger(); // Go to the user's position straight away, without waiting for a tap.
  });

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
     * Mission pins: rebuilt whenever missions or the selection change. Pins
     * are few (tens), so recreating them is simpler than patching and fast enough.
     */
    setPins(missions, selectedId) {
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
        map.easeTo({ pitch: 0, bearing: 0 }, BY_APP);
      }
      following = follow;
      if (!traveller) {
        travellerMarker?.remove();
        travellerMarker = null;
        return;
      }
      travellerMarker ??= new maplibregl.Marker({ element: createElement('ms-traveller'), rotationAlignment: 'map' })
        .setLngLat(toLngLat(traveller))
        .addTo(map);
      travellerMarker.setLngLat(toLngLat(traveller)).setRotation(traveller.bearing);
      if (!follow) return;
      map.easeTo(
        {
          // The zoom is never touched: it stays wherever the user set it.
          center: toLngLat(traveller),
          bearing: rotate ? traveller.bearing : 0,
          pitch: FOLLOW_PITCH,
          offset: FOLLOW_OFFSET,
          duration: 600,
          easing: (progress) => progress,
        },
        BY_APP,
      );
    },

    /** Which kinds of place of interest (police, shops…) are marked on the map. */
    setPlaces(visible) {
      visiblePlaces = visible;
      if (placesReady) showPlaceCategories(map, visible);
    },
  };
}
