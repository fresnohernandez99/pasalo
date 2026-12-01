// The profile pictures this device knows about: its own (which one it shows,
// which ones it bought and what they cost it) and the ones other people
// show. Kept in localStorage. The screens are in features/profile.js.
//
// A picture is a number, 0 to 19 (see avatars.js), or null for none: the
// initials on a colour, which is what everyone starts with.

import { emit } from './bus.js';
import { isAvatar } from './avatars.js';

const MINE_KEY = 'profile';
const PEERS_KEY = 'peerAvatars';

function read(key, fallback) {
  try {
    const stored = JSON.parse(localStorage.getItem(key) || 'null');
    if (stored && typeof stored === 'object') return stored;
  } catch {
    // Unreadable: start over rather than break the app.
  }
  return fallback;
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.error(err);
  }
}

const stored = read(MINE_KEY, {});
/**
 * `{ avatar, owned, spent, games, wins }`: the picture in use, the ones
 * bought and the points they cost; the points games have given and taken
 * (rewards for winning and bets: it can be below zero), and how many wins
 * were rewarded on which day.
 */
const mine = {
  avatar: isAvatar(stored.avatar) ? stored.avatar : null,
  owned: Array.isArray(stored.owned) ? stored.owned.filter(isAvatar) : [],
  spent: Number.isInteger(stored.spent) && stored.spent > 0 ? stored.spent : 0,
  games: Number.isInteger(stored.games) ? stored.games : 0,
  wins: stored.wins && typeof stored.wins.day === 'string' && Number.isInteger(stored.wins.count) ? stored.wins : { day: '', count: 0 },
};
/** Pasalo code -> the picture that person shows. */
const others = new Map(Object.entries(read(PEERS_KEY, {})).filter(([, avatar]) => isAvatar(avatar)));

/** This device's picture, or null for its initials. */
export const myAvatar = () => mine.avatar;
export const ownsAvatar = (n) => mine.owned.includes(n);
/** Points spent on pictures so far. */
export const spentPoints = () => mine.spent;

/** Shows picture `n` (one this device bought) or, with null, the initials. */
export function useAvatar(n) {
  if (n !== null && !ownsAvatar(n)) return;
  if (mine.avatar === n) return;
  mine.avatar = n;
  write(MINE_KEY, mine);
  emit('profile');
}

/** Records that picture `n` was bought for `price` points. */
export function addAvatar(n, price) {
  if (!isAvatar(n) || ownsAvatar(n)) return;
  mine.owned.push(n);
  mine.spent += price;
  write(MINE_KEY, mine);
  emit('profile');
}

/** Points won and lost at games, all told. */
export const gamePoints = () => mine.games;

/** Adds (or, below zero, takes) points from a game. */
export function addGamePoints(delta) {
  if (!Number.isInteger(delta) || delta === 0) return;
  mine.games += delta;
  write(MINE_KEY, mine);
  emit('profile');
}

/** Counts a win of today and says whether it is still within the `perDay` that earn points. */
export function countGameWin(perDay) {
  const day = new Date().toLocaleDateString('en-CA');
  if (mine.wins.day !== day) mine.wins = { day, count: 0 };
  mine.wins.count += 1;
  write(MINE_KEY, mine);
  return mine.wins.count <= perDay;
}

/** The picture the person with that Pasalo code shows, or null. */
export const peerAvatar = (code) => (code && others.has(code) ? others.get(code) : null);

/** Keeps what the person with `code` said their picture is (anything else means none). */
export function setPeerAvatar(code, avatar) {
  const next = isAvatar(avatar) ? avatar : null;
  if (!code || peerAvatar(code) === next) return;
  if (next === null) others.delete(code);
  else others.set(code, next);
  write(PEERS_KEY, Object.fromEntries(others));
  emit('profile:peers');
}
