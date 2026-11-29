// Places of interest on the map (police, health, shops…), drawn as large
// 3D-style markers that stand upright and grow as the user zooms in.
//
// The places themselves are already in the map's tiles (the `poi` layer of the
// OpenMapTiles schema, i.e. OpenStreetMap data). This module only adds a layer
// that picks the wanted kinds and draws them with its own markers.

/**
 * The kinds of place the user can show or hide. Add an entry (and its name
 * `missions.places.<id>` in i18n/) to offer another.
 * - `icon`: inner markup of a 24x24 stroked SVG (shapes from Lucide, ISC licence).
 * - `classes` / `subclasses`: values of the tile's `class` and `subclass`
 *   fields that belong to the category.
 */
export const PLACE_CATEGORIES = [
  {
    id: 'police',
    color: '#2563eb',
    icon: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    classes: ['police'],
    subclasses: [],
  },
  {
    id: 'health',
    color: '#dc2626',
    icon: '<path d="M12 4v16"/><path d="M4 12h16"/>',
    classes: ['hospital', 'pharmacy'],
    subclasses: ['clinic', 'doctors', 'dentist'],
  },
  {
    id: 'shops',
    color: '#d97706',
    icon:
      '<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/>' +
      '<path d="M16 10a4 4 0 0 1-8 0"/>',
    classes: ['shop', 'grocery', 'clothing_store', 'bakery', 'butcher'],
    subclasses: [],
  },
  {
    id: 'food',
    color: '#db2777',
    icon:
      '<path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/>' +
      '<path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/>',
    classes: ['restaurant', 'fast_food', 'cafe', 'bar'],
    subclasses: [],
  },
  {
    id: 'fuel',
    color: '#475569',
    icon:
      '<path d="M3 22h12"/><path d="M4 9h10"/><path d="M14 22V4a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v18"/>' +
      '<path d="M14 13h2a2 2 0 0 1 2 2v2a2 2 0 0 0 4 0V9.83a2 2 0 0 0-.59-1.42L18 5"/>',
    classes: ['fuel'],
    subclasses: [],
  },
  {
    id: 'bank',
    color: '#059669',
    icon:
      '<path d="M3 22h18"/><path d="M6 18v-7"/><path d="M10 18v-7"/><path d="M14 18v-7"/><path d="M18 18v-7"/>' +
      '<path d="m12 2 8 5H4Z"/>',
    classes: ['bank'],
    subclasses: ['atm'],
  },
];

export const PLACE_CATEGORY_IDS = PLACE_CATEGORIES.map((category) => category.id);

const STORAGE_KEY = 'missions.placeCategories';
/**
 * Shown until the user chooses otherwise. Food and drink starts off: in a city
 * centre there are so many that they bury everything else.
 */
const DEFAULT_VISIBLE = PLACE_CATEGORY_IDS.filter((id) => id !== 'food');

/** Which kinds of place are shown on the map, remembered between visits. */
export function loadVisibleCategories() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (Array.isArray(stored)) return PLACE_CATEGORY_IDS.filter((id) => stored.includes(id));
  } catch {
    // Unreadable value: fall through to the default.
  }
  return DEFAULT_VISIBLE;
}

export function saveVisibleCategories(visible) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(visible));
}

const LAYER_ID = 'places';
const POI_SOURCE_LAYER = 'poi';
/** Markers appear from this zoom, small, and grow from there. */
const MIN_ZOOM = 15;
/** Place names appear from this zoom. */
const NAMES_FROM_ZOOM = 17;

const imageName = (id) => `place-${id}`;

/**
 * The marker for a category, as an SVG document: a coloured block with visible
 * thickness (a darker side under a lit top face), standing on a short pole
 * over a soft ground shadow, with the category's glyph on its face.
 */
function markerSvg({ color, icon }) {
  return `
<svg xmlns="http://www.w3.org/2000/svg" width="128" height="168" viewBox="0 0 64 84">
  <defs>
    <linearGradient id="face" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fff" stop-opacity="0.38"/>
      <stop offset="0.55" stop-color="#fff" stop-opacity="0"/>
      <stop offset="1" stop-color="#000" stop-opacity="0.18"/>
    </linearGradient>
    <radialGradient id="shadow">
      <stop offset="0" stop-color="#000" stop-opacity="0.45"/>
      <stop offset="1" stop-color="#000" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <ellipse cx="32" cy="78" rx="16" ry="5" fill="url(#shadow)"/>
  <rect x="29.5" y="54" width="5" height="24" rx="2.5" fill="#1f2937"/>
  <!-- Side of the block: the same shape, lower and darker. -->
  <rect x="6" y="12" width="52" height="50" rx="13" fill="${color}"/>
  <rect x="6" y="12" width="52" height="50" rx="13" fill="#000" fill-opacity="0.42"/>
  <!-- Top face. -->
  <rect x="6" y="4" width="52" height="50" rx="13" fill="${color}"/>
  <rect x="6" y="4" width="52" height="50" rx="13" fill="url(#face)"/>
  <rect x="7" y="5" width="50" height="48" rx="12" fill="none" stroke="#fff" stroke-opacity="0.55" stroke-width="1.5"/>
  <g transform="translate(17.6 14.6) scale(1.2)" fill="none" stroke="#fff" stroke-width="2.2"
     stroke-linecap="round" stroke-linejoin="round">${icon}</g>
</svg>`;
}

async function loadSvgImage(svg) {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  return image;
}

/** Map expression: true for a feature of the `poi` layer that belongs to `category`. */
function matches(category) {
  return [
    'any',
    ['in', ['get', 'class'], ['literal', category.classes]],
    ['in', ['get', 'subclass'], ['literal', category.subclasses]],
  ];
}

/**
 * Adds the places layer to a loaded map. Returns false when the map's style
 * has no places data to draw (a custom style without a `poi` layer).
 */
export async function installPlaces(map) {
  // Borrow the data source and the font from the style's own places layer.
  const styleLayer = map
    .getStyle()
    .layers.find((layer) => layer.type === 'symbol' && layer['source-layer'] === POI_SOURCE_LAYER);
  if (!styleLayer) return false;

  await Promise.all(
    PLACE_CATEGORIES.map(async (category) => {
      // Drawn at twice the size it is shown at, so it stays sharp on dense screens.
      map.addImage(imageName(category.id), await loadSvgImage(markerSvg(category)), { pixelRatio: 2 });
    }),
  );

  // "The image of the first category this place matches."
  const imageForPlace = ['case', ...PLACE_CATEGORIES.flatMap((category) => [matches(category), imageName(category.id)]), ''];

  map.addLayer({
    id: LAYER_ID,
    type: 'symbol',
    source: styleLayer.source,
    'source-layer': POI_SOURCE_LAYER,
    minzoom: MIN_ZOOM,
    layout: {
      visibility: 'none', // Until `showPlaceCategories` says which kinds to show.
      'icon-image': imageForPlace,
      'icon-size': ['interpolate', ['linear'], ['zoom'], MIN_ZOOM, 0.4, 17, 0.75, 19, 1.15],
      'icon-anchor': 'bottom',
      // Upright towards the viewer even when the map is tilted, like a signpost.
      'icon-pitch-alignment': 'viewport',
      // Where markers would overlap, the more important place (lower rank) wins.
      'symbol-sort-key': ['get', 'rank'],
      'text-field': ['step', ['zoom'], '', NAMES_FROM_ZOOM, ['coalesce', ['get', 'name'], '']],
      'text-font': styleLayer.layout?.['text-font'] ?? ['Noto Sans Regular'],
      'text-size': 12,
      'text-anchor': 'top',
      'text-offset': [0, 0.2],
      'text-optional': true,
    },
    paint: {
      'text-color': '#1f2937',
      'text-halo-color': '#fff',
      'text-halo-width': 1.5,
    },
  });
  return true;
}

/** Shows the given kinds of place and hides the rest. Requires `installPlaces`. */
export function showPlaceCategories(map, visible) {
  const categories = PLACE_CATEGORIES.filter((category) => visible.includes(category.id));
  if (categories.length === 0) {
    map.setLayoutProperty(LAYER_ID, 'visibility', 'none');
    return;
  }
  map.setFilter(LAYER_ID, ['any', ...categories.map(matches)]);
  map.setLayoutProperty(LAYER_ID, 'visibility', 'visible');
}
