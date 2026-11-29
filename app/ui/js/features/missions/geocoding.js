// Place search and reverse lookup through a Photon server (OpenStreetMap
// data). A place is `{ lat, lng, label }`, with `label` a one-line
// description such as "Mercado Central, Calle Mayor 3, Madrid".

import { config } from './config.js';

function toPlace(feature) {
  const { name, street, housenumber, city, country } = feature.properties;
  const streetLine = street && [street, housenumber].filter(Boolean).join(' ');
  const parts = [name, streetLine, city ?? country].filter(Boolean);
  const [lng, lat] = feature.geometry.coordinates;
  return { lat, lng, label: [...new Set(parts)].join(', ') };
}

async function query(path, params, signal) {
  const search = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]));
  const response = await fetch(`${config.photonUrl}${path}?${search}`, { signal });
  if (!response.ok) return [];
  const body = await response.json();
  return (body.features || []).map(toPlace);
}

/** Places matching `text`, preferring those close to `near`. */
export function searchPlaces(text, near, signal) {
  return query('/api', { q: text, limit: 5, lat: near.lat, lon: near.lng }, signal);
}

/** Address label for a point on the map, or an empty string when unknown. */
export async function describePoint(point, signal) {
  const places = await query('/reverse', { lat: point.lat, lon: point.lng }, signal).catch(() => []);
  return places[0]?.label ?? '';
}
