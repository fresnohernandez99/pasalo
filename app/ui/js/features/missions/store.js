// The mission lists this device holds, kept in localStorage. This is the
// only place where completed missions live: a shared list keeps its open
// missions on the server too (see sync.js), but once a mission is completed
// and every member has it, the server forgets it.
//
// A list ("board"):
//   { id, key, name, shared, v, meta: { v, dirty }, typeRewards,
//     members: [{ id, name }], missions, gone: [{ id, v }], acks, acked, with }
// - `key`: what its contents are sealed with on the server (see crypto.js).
// - `shared`: someone was invited or this device was invited: it syncs.
//   A list that was never shared stays on this device only.
// - `v`: the version of the list the server last answered with.
// - `meta`: version of the name; `dirty` = not sent yet. (`typeRewards`
//   travels with it for versions that let each list set its own: this one
//   takes them from the server, see rules.js.)
// - `gone`: missions deleted here that the server has not been told about.
// - `with`: the Pasalo codes of the people this is "the list we do missions
//   on together" with. Kept on this device only: members have ids of their
//   own, unrelated to their codes.
// - `acks` / `acked`: closed missions to confirm to the server, and the ones
//   already confirmed.
//
// A mission is what model.js describes plus `v` (its version: each change
// adds one, and the higher one wins between devices), `dirty` (changed here
// and not sent yet) and `synced` (the server has held it).
//
// Every change emits `missions` on the bus: `{ board, local }`, with `local`
// true when it was made on this device (so it has to be sent).

import { emit } from '../../lib/bus.js';
import { app } from '../../state.js';
import { randomHex } from './crypto.js';
import {
  DEFAULT_TYPE_REWARDS,
  MAX_CHECKS,
  MAX_CHECK_TEXT,
  MAX_NOTE,
  MAX_REPEAT_DAYS,
  MAX_REWARD,
  MAX_TITLE,
  nextDue,
  repeats,
} from './model.js';
import { rewardFor } from './rules.js';

const STORAGE_KEY = 'missions';
/** Completed missions kept per list; beyond that the oldest are dropped. */
const MAX_COMPLETED_KEPT = 1000;

function load() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (stored && typeof stored.me === 'string' && Array.isArray(stored.boards)) return stored;
  } catch {
    // Unreadable: start empty rather than break the app.
  }
  return { me: randomHex(16), current: null, boards: [] };
}

const state = load();

/** Saves and tells the rest. `local`: the change was made on this device. */
export function commit(board, local = true) {
  if (board) trimCompleted(board);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.error(err);
  }
  emit('missions', { board: board?.id ?? null, local });
}

function trimCompleted(board) {
  const done = board.missions.filter((mission) => mission.status === 'done' && !mission.dirty);
  if (done.length <= MAX_COMPLETED_KEPT) return;
  done.sort((a, b) => (a.completedAt ?? '').localeCompare(b.completedAt ?? ''));
  const drop = new Set(done.slice(0, done.length - MAX_COMPLETED_KEPT).map((mission) => mission.id));
  board.missions = board.missions.filter((mission) => !drop.has(mission.id));
}

// ---------- this device ----------

/** This device as a member of its lists: a random id, unrelated to its Pasalo code. */
export const myId = () => state.me;
export const myName = () => (app.settings?.name || '').trim() || '?';

// ---------- lists ----------

export const boards = () => state.boards;
export const findBoard = (id) => state.boards.find((board) => board.id === id) || null;

/** The list being looked at: the chosen one, or the first. */
export function currentBoard() {
  return findBoard(state.current) || state.boards[0] || null;
}

export function selectBoard(id) {
  if (!findBoard(id) || state.current === id) return;
  state.current = id;
  commit(null, false);
}

function cleanName(name) {
  return String(name ?? '').trim().slice(0, 60);
}

function newBoard(fields) {
  return {
    v: 0,
    typeRewards: { ...DEFAULT_TYPE_REWARDS },
    members: [{ id: state.me, name: myName() }],
    missions: [],
    gone: [],
    acks: [],
    acked: [],
    ...fields,
  };
}

/**
 * A new list that only this device has, until someone is invited to it. With
 * `identity` (`{ id, key }`) it is the list an invitation already named.
 */
export function createBoard(name, identity = null) {
  const board = newBoard({ id: identity?.id ?? randomHex(16), key: identity?.key ?? randomHex(32), name: cleanName(name), shared: false, meta: { v: 1, dirty: true } });
  state.boards.push(board);
  state.current = board.id;
  commit(board);
  return board;
}

/** The list this device does missions on with the person whose Pasalo code is `code`, if any. */
export const boardWith = (code) => (code && state.boards.find((board) => board.with?.includes(code))) || null;

/** Makes `board` the list shared with `code`: a person has one, the first that was agreed on. */
export function linkPeer(board, code) {
  if (!code || boardWith(code)) return;
  board.with = [...(board.with || []), code];
  commit(board, false);
  emit('missions:links');
}

/** Adds the list of an invitation (or returns it if this device already has it). */
export function joinBoard({ id, key, name }) {
  let board = findBoard(id);
  if (!board) {
    // Its name and rewards arrive with the first sync.
    board = newBoard({ id, key, name: cleanName(name), shared: true, meta: { v: 0, dirty: false } });
    state.boards.push(board);
  }
  state.current = board.id;
  commit(board);
  return board;
}

export function removeBoard(id) {
  const index = state.boards.findIndex((board) => board.id === id);
  if (index === -1) return;
  state.boards.splice(index, 1);
  if (state.current === id) state.current = state.boards[0]?.id ?? null;
  commit(null, false);
  emit('missions:links');
}

/** From now on the list syncs through the server. */
export function shareBoard(board) {
  if (board.shared) return;
  board.shared = true;
  commit(board);
}

function touchMeta(board) {
  board.meta = { v: board.meta.v + 1, dirty: true };
}

export function renameBoard(board, name) {
  const clean = cleanName(name);
  if (!clean || clean === board.name) return;
  board.name = clean;
  touchMeta(board);
  commit(board);
}

export function memberOf(board, id) {
  return board.members.find((member) => member.id === id) || null;
}

/** Hue of a member's avatar, always the same for the same member. */
export function memberHue(id) {
  let hash = 0;
  for (const char of String(id)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 360;
}

// ---------- missions ----------

/** Brings what came from a form, or from another device, down to what a mission can hold. */
export function cleanMission(raw) {
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  const date = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);
  const idOrNull = (value) => (typeof value === 'string' && value ? value.slice(0, 64) : null);
  const points = (value) => (Number.isInteger(value) && value >= 0 && value <= MAX_REWARD ? value : null);
  const status = ['pending', 'active', 'done'].includes(raw.status) ? raw.status : 'pending';
  const checks = Array.isArray(raw.checks) ? raw.checks : [];
  const monthly = raw.repeatMonth === 'start' || raw.repeatMonth === 'end';
  return {
    title: text(raw.title, MAX_TITLE).trim(),
    note: text(raw.note, MAX_NOTE),
    // A type from a newer version is kept as it came: this one draws it as "other".
    type: text(raw.type, 24) || 'other',
    lat: Number.isFinite(raw.lat) ? Math.min(90, Math.max(-90, raw.lat)) : 0,
    lng: Number.isFinite(raw.lng) ? Math.min(180, Math.max(-180, raw.lng)) : 0,
    address: text(raw.address, 200),
    dueAt: date(raw.dueAt) ?? new Date().toISOString(),
    assigneeId: idOrNull(raw.assigneeId),
    status,
    reward: points(raw.reward),
    awardedPoints: status === 'done' ? (points(raw.awardedPoints) ?? 0) : null,
    completedBy: status === 'done' ? idOrNull(raw.completedBy) : null,
    createdBy: idOrNull(raw.createdBy),
    createdAt: date(raw.createdAt) ?? new Date().toISOString(),
    updatedAt: date(raw.updatedAt) ?? new Date().toISOString(),
    completedAt: status === 'done' ? (date(raw.completedAt) ?? new Date().toISOString()) : null,
    repeatDays: !monthly && Number.isInteger(raw.repeatDays) && raw.repeatDays >= 1 && raw.repeatDays <= MAX_REPEAT_DAYS ? raw.repeatDays : null,
    repeatMonth: monthly ? raw.repeatMonth : null,
    turns: raw.turns === true,
    checks: checks
      .filter((check) => check && typeof check === 'object' && typeof check.text === 'string' && check.text.trim())
      .slice(0, MAX_CHECKS)
      .map((check) => ({ id: text(check.id, 32) || randomHex(6), text: check.text.trim().slice(0, MAX_CHECK_TEXT), done: check.done === true })),
  };
}

export const findMission = (board, id) => board?.missions.find((mission) => mission.id === id) || null;

/** Adds a mission from `{ title, type, lat, lng, address, dueAt, ... }` and returns it. */
export function createMission(board, input) {
  const now = new Date().toISOString();
  const mission = {
    ...cleanMission({ ...input, status: 'pending', createdBy: state.me, createdAt: now, updatedAt: now }),
    id: randomHex(16),
    v: 1,
    dirty: true,
    synced: false,
  };
  board.missions.push(mission);
  commit(board);
  return mission;
}

/**
 * Changes fields of a mission and returns it. Completing it (`status: 'done'`)
 * grants the points of its type to whoever it is assigned to, or to this device's member
 * when it is nobody's; reopening it takes them back. Completing a mission
 * that repeats also puts the next one on the calendar (see `addFollowing`).
 */
export function updateMission(board, id, patch) {
  const mission = findMission(board, id);
  if (!mission) return null;
  const next = { ...mission, ...patch, updatedAt: new Date().toISOString() };
  if (next.status === 'done' && mission.status !== 'done') {
    next.awardedPoints = rewardFor(next);
    next.completedBy = next.assigneeId ?? state.me;
    next.completedAt = next.updatedAt;
  }
  const completed = next.status === 'done' && mission.status !== 'done';
  Object.assign(mission, cleanMission(next), { v: mission.v + 1, dirty: true });
  if (completed && repeats(mission)) addFollowing(board, mission);
  commit(board);
  return mission;
}

/**
 * The id of the mission that follows a repeating one. It is worked out from
 * the completed one's id, so two members completing it at the same time put
 * one next mission on the calendar, not two.
 */
function followingId(id) {
  let out = '';
  for (let part = 0; part < 4; part++) {
    let hash = 0x811c9dc5 ^ part; // FNV-1a, four times with a different start
    for (const char of `${id}:next`) {
      hash ^= char.charCodeAt(0);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    out += hash.toString(16).padStart(8, '0');
  }
  return out;
}

/**
 * The member whose turn comes after `id`'s. The order is the same on every
 * device (by member id), so two of them completing a mission at once give
 * the next one to the same person.
 */
export function nextMember(board, id) {
  const ids = board.members.map((member) => member.id).sort();
  if (!ids.length) return id ?? null;
  return ids[(ids.indexOf(id) + 1) % ids.length];
}

/**
 * Puts the next round of a repeating mission on the calendar: the same
 * mission, due when `nextDue` says, with its checklist cleared and nobody on
 * the way. One that takes turns goes to the member after whoever did this one.
 */
function addFollowing(board, mission) {
  const id = followingId(mission.id);
  if (findMission(board, id)) return;
  const due = nextDue(mission);
  const now = new Date().toISOString();
  const { v, dirty, synced, ...content } = mission;
  board.missions.push({
    ...cleanMission({
      ...content,
      status: 'pending',
      dueAt: due.toISOString(),
      assigneeId: mission.turns ? nextMember(board, mission.completedBy ?? mission.assigneeId) : mission.assigneeId,
      checks: (mission.checks || []).map((check) => ({ ...check, done: false })),
      createdAt: now,
      updatedAt: now,
    }),
    id,
    v: 1,
    dirty: true,
    synced: false,
  });
}

/** The mission that followed a completed repeating one, if it is still there. */
export function followingOf(board, mission) {
  return repeats(mission) ? findMission(board, followingId(mission.id)) : null;
}

export function deleteMission(board, id) {
  const index = board.missions.findIndex((mission) => mission.id === id);
  if (index === -1) return;
  const [mission] = board.missions.splice(index, 1);
  // The others have to find out. Also when the server may not have it yet:
  // a request carrying it can be on its way, or its answer may have been lost.
  if (board.shared) board.gone.push({ id: mission.id, v: mission.v + 1 });
  commit(board);
}

// ---------- a mission's checklist ----------

function withChecks(board, id, change) {
  const mission = findMission(board, id);
  if (!mission) return null;
  return updateMission(board, id, { checks: change(mission.checks || []) });
}

export function addCheck(board, id, text) {
  const clean = String(text ?? '').trim().slice(0, MAX_CHECK_TEXT);
  if (!clean) return null;
  return withChecks(board, id, (checks) => (checks.length >= MAX_CHECKS ? checks : [...checks, { id: randomHex(6), text: clean, done: false }]));
}

export function toggleCheck(board, id, checkId) {
  return withChecks(board, id, (checks) => checks.map((check) => (check.id === checkId ? { ...check, done: !check.done } : check)));
}

export function removeCheck(board, id, checkId) {
  return withChecks(board, id, (checks) => checks.filter((check) => check.id !== checkId));
}

/** Open missions that are due today or overdue, over every list: what the home button counts. */
export function dueCount() {
  const tomorrow = new Date();
  tomorrow.setHours(24, 0, 0, 0);
  const limit = tomorrow.toISOString();
  let count = 0;
  for (const board of state.boards) {
    for (const mission of board.missions) if (mission.status !== 'done' && mission.dueAt < limit) count++;
  }
  return count;
}
