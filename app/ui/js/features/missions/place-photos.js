// Photos of a place, from Wikimedia Commons: freely licensed pictures that
// their authors tagged with coordinates. No key needed.
//
// These are photos taken near the point, not photos of a specific business,
// and quiet areas may have none. A photo is `{ thumbnailUrl, pageUrl, title }`;
// `pageUrl` is its page on Commons, which carries its author and licence.

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
const SEARCH_RADIUS_METERS = 150;
const MAX_PHOTOS = 8;
const THUMBNAIL_WIDTH = 320;
const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
/** Where Wikimedia serves thumbnails from: the only images the app's content policy lets in. */
const THUMBNAIL_HOSTS = ['https://upload.wikimedia.org/', 'https://thumb.wikimedia.org/'];

/** One lookup per place per visit: results are kept, keyed by rounded coordinates (~10 m). */
const cache = new Map();

export function fetchPlacePhotos(point) {
  const key = `${point.lat.toFixed(4)},${point.lng.toFixed(4)}`;
  let photos = cache.get(key);
  if (!photos) {
    photos = requestPhotos(point).catch(() => {
      cache.delete(key); // Let a later visit try again.
      return [];
    });
    cache.set(key, photos);
  }
  return photos;
}

async function requestPhotos(point) {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    origin: '*', // Lets a page on another site read the answer.
    generator: 'geosearch',
    ggscoord: `${point.lat}|${point.lng}`,
    ggsradius: String(SEARCH_RADIUS_METERS),
    ggslimit: String(MAX_PHOTOS * 2), // Extra, because non-photo files are dropped below.
    ggsnamespace: '6', // The "File" namespace.
    prop: 'imageinfo',
    iiprop: 'url|mime',
    iiurlwidth: String(THUMBNAIL_WIDTH),
  });
  const response = await fetch(`${COMMONS_API}?${params}`);
  if (!response.ok) throw new Error(`Commons answered ${response.status}`);
  const body = await response.json();

  return Object.values(body.query?.pages ?? {})
    .sort((a, b) => a.index - b.index) // Closest first.
    .flatMap((page) => {
      const info = page.imageinfo?.[0];
      if (!info || !PHOTO_MIME_TYPES.includes(info.mime)) return [];
      if (!THUMBNAIL_HOSTS.some((host) => info.thumburl?.startsWith(host))) return [];
      if (!info.descriptionurl?.startsWith('https://commons.wikimedia.org/')) return [];
      const title = page.title.replace(/^File:/, '').replace(/\.\w+$/, '');
      return [{ thumbnailUrl: info.thumburl, pageUrl: info.descriptionurl, title }];
    })
    .slice(0, MAX_PHOTOS);
}
