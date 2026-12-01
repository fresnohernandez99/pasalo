// What missions and games are worth and what their points buy. The numbers are set in
// one file of the connection server (server/lib/missions-config.js) and are
// the same for everyone: no device can change them. The last answer is kept,
// and until there is one (or with a server older than this) the values the
// app was built with are used.

import { emit } from '../../lib/bus.js';
import { AVATAR_COUNT } from '../../lib/avatars.js';
import { app } from '../../state.js';
import { DEFAULT_TYPE_REWARDS, MAX_REWARD } from './model.js';

const STORAGE_KEY = 'missions.rules';
/** Asked again at most this often. */
const REFRESH_MS = 10 * 60 * 1000;

const DEFAULT_AVATAR_PRICES = [0, 0, 0, 40, 50, 60, 70, 80, 100, 120, 140, 160, 180, 200, 250, 300, 350, 400, 500, 600];

/** For games, until the server says otherwise: points for a win, rewarded wins a day, and the highest bet. */
const DEFAULT_GAMES = { gameWin: 5, gameWinsPerDay: 5, maxBet: 100 };

const points = (value) => Number.isInteger(value) && value >= 0 && value <= MAX_REWARD;

/** Brings an answer of the server down to what the app can use, or null if it is not one. */
function clean(raw) {
  if (!raw || typeof raw !== 'object' || !raw.typeRewards || typeof raw.typeRewards !== 'object') return null;
  const typeRewards = {};
  for (const [type, reward] of Object.entries(raw.typeRewards)) {
    if (type.length <= 24 && points(reward)) typeRewards[type] = reward;
  }
  const prices = Array.isArray(raw.avatarPrices) && raw.avatarPrices.length === AVATAR_COUNT && raw.avatarPrices.every((price) => Number.isInteger(price) && price >= 0);
  const games = {};
  for (const field of Object.keys(DEFAULT_GAMES)) games[field] = points(raw[field]) ? raw[field] : DEFAULT_GAMES[field];
  return { typeRewards, avatarPrices: prices ? raw.avatarPrices : DEFAULT_AVATAR_PRICES, ...games };
}

function load() {
  try {
    return clean(JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'));
  } catch {
    return null;
  }
}

let rules = load() || { typeRewards: { ...DEFAULT_TYPE_REWARDS }, avatarPrices: DEFAULT_AVATAR_PRICES, ...DEFAULT_GAMES };
let askedAt = 0;

/** Points for completing a mission of `type` (one this version does not know counts as "other"). */
export const typeReward = (type) => rules.typeRewards[type] ?? rules.typeRewards.other ?? DEFAULT_TYPE_REWARDS[type] ?? DEFAULT_TYPE_REWARDS.other;

/** Points a mission is worth when it is completed: its type's. */
export const rewardFor = (mission) => typeReward(mission.type);

/** The price in points of profile picture `n`. */
export const avatarPrice = (n) => rules.avatarPrices[n] ?? 0;

/** Points for winning a game, and how many wins a day earn them. */
export const gameWinReward = () => rules.gameWin;
export const gameWinsPerDay = () => rules.gameWinsPerDay;
/** The most points that can be bet on a game. */
export const maxBet = () => rules.maxBet;

/** Asks the server for the values again, if it has been a while. Never throws. */
export async function refreshRules() {
  const server = (app.settings?.server || '').trim().replace(/\/+$/, '');
  if (!server || Date.now() - askedAt < REFRESH_MS) return;
  askedAt = Date.now();
  try {
    const response = await fetch(`${server}/api/v1/missions-config`);
    const fresh = response.ok ? clean(await response.json()) : null;
    if (!fresh || JSON.stringify(fresh) === JSON.stringify(rules)) return;
    rules = fresh;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(rules));
    emit('missions-rules');
  } catch {
    // No connection, or a server that does not have them: what there is stays.
  }
}
