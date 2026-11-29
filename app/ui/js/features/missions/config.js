// What the missions need from outside Pasalo. All of it is OpenStreetMap
// data served by free public services, with no keys.

import { currentLang } from '../../i18n/index.js';

export const config = {
  /** MapLibre style: what the map looks like and where its tiles come from. */
  mapStyleUrl: 'https://tiles.openfreemap.org/styles/liberty',
  /** Valhalla server that plans routes. */
  valhallaUrl: 'https://valhalla1.openstreetmap.de',
  /** Photon server that turns text into places and coordinates into addresses. */
  photonUrl: 'https://photon.komoot.io',
};

/**
 * Developer mode adds the simulated position sources to the mission screen,
 * to try guidance without moving. Turn it on from the console with
 * `localStorage.setItem('missions.dev', '1')` and reload.
 */
export const devMode = () => localStorage.getItem('missions.dev') === '1';

const ROUTING_LANGUAGES = { en: 'en-US', es: 'es-ES', ru: 'ru-RU' };

/** Language tag for the written and spoken route instructions. */
export const routingLanguage = () => ROUTING_LANGUAGES[currentLang()] || 'en-US';
