// Shared mission lists (v1). A list ("board") is shared between the devices
// that hold its key, handed over inside a chat. The server keeps the open
// missions so every member sees them, and nothing else:
//
// - Everything it stores is encrypted on the devices with the board's key,
//   which never reaches the server. It only sees ids, version numbers and
//   whether a mission is open or closed.
// - A mission stays here while it is open. Once it is completed (or deleted)
//   and every member has received that, it is removed: from then on it only
//   lives on the members' devices.
//
// There is a single action, `missions`: a device sends what it changed and
// gets the board back (or just its version when nothing is new).
//
// Collections:
//   mission_boards  { _id, auth, v, meta: { v, blob } | null,
//                     members: [{ id, blob }], ip, created, seen }
//   mission_items   { _id: "<board>:<id>", board, id, v, blob, state, seenBy, expires }
// `state` of an item: open, done (completed) or gone (deleted).

import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError } from './lobby.js';

/** Members a board can have. */
export const MAX_MEMBERS = 20;
/** Open missions a board can hold. */
export const MAX_OPEN = 300;
/** Missions one request can change. */
export const MAX_CHANGES = 60;
/** Size of one encrypted mission. */
const MAX_BLOB = 64_000;
/** Size of the encrypted name of a member, and of the board's settings. */
const MAX_SMALL_BLOB = 4_000;
/** New boards per IP and minute. */
const MAX_BOARDS_PER_IP = 10;

const DAY_MS = 24 * 3600 * 1000;
/** A board nobody syncs for this long is removed. */
const BOARD_KEEP_SECONDS = 180 * 24 * 3600;
/** An open mission nobody touches for this long is removed. */
const OPEN_KEEP_MS = 365 * DAY_MS;
/** A closed mission waits this long for the members who have not seen it yet. */
export const CLOSED_KEEP_MS = 30 * DAY_MS;

const STATES = ['open', 'done', 'gone'];

/** Creates the indexes (idempotent). The TTL ones clean up what is abandoned. */
export async function setupMissions(db) {
  await Promise.all([
    db.collection('mission_boards').createIndex({ seen: 1 }, { expireAfterSeconds: BOARD_KEEP_SECONDS }),
    db.collection('mission_items').createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    db.collection('mission_items').createIndex({ board: 1 }),
  ]);
}

function hex(value, length, field) {
  if (typeof value !== 'string' || value.length !== length || !/^[0-9a-f]+$/.test(value)) {
    throw new HttpError(400, `${field} no válido`);
  }
  return value;
}

function blob(value, max, field) {
  if (typeof value !== 'string' || !value || value.length > max || !/^[A-Za-z0-9+/=_-]+$/.test(value)) {
    throw new HttpError(400, `${field} no válido`);
  }
  return value;
}

function version(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) throw new HttpError(400, `${field} no válido`);
  return value;
}

const hashAuth = (auth) => createHash('sha256').update(`pasalo-missions:${auth}`).digest();

/**
 * Applies what a device changed on a board and answers with the board.
 *
 * `body`: `{ board, auth, member: { id, blob }, v?, meta?, changes?, seen?, leave? }`
 * - `v`: the board version the device already has; when it still is the
 *   current one and nothing was refused, the answer is just `{ v }`.
 * - `meta`: `{ v, blob }`, the board's name and settings (the newest wins).
 * - `changes`: `[{ id, v, blob, state }]`; a change is kept when its `v` is
 *   higher than the stored one.
 * - `seen`: ids of closed missions this device already holds.
 * - `leave`: the member leaves; the last one out removes the board.
 *
 * The first request for a board id creates it and fixes its `auth`.
 */
export async function syncMissions(db, body, { now = () => new Date() } = {}) {
  const boards = db.collection('mission_boards');
  const items = db.collection('mission_items');

  const boardId = hex(body.board, 32, 'board');
  const auth = hashAuth(hex(body.auth, 64, 'auth'));
  if (!body.member || typeof body.member !== 'object') throw new HttpError(400, 'member no válido');
  const memberId = hex(body.member.id, 32, 'member');
  const changes = body.changes ?? [];
  const seen = body.seen ?? [];
  if (!Array.isArray(changes) || changes.length > MAX_CHANGES) throw new HttpError(400, 'changes no válido');
  if (!Array.isArray(seen) || seen.length > MAX_OPEN) throw new HttpError(400, 'seen no válido');

  let board = await boards.findOne({ _id: boardId });
  if (!board) {
    if (body.leave === true) return { left: true };
    if (body.ipHash) {
      const recent = await boards.countDocuments({ ip: body.ipHash, created: { $gte: new Date(now().getTime() - 60_000) } });
      if (recent >= MAX_BOARDS_PER_IP) throw new HttpError(429, 'demasiados tableros');
    }
    board = { _id: boardId, auth, v: 0, meta: null, members: [], created: now(), seen: now(), ...(body.ipHash ? { ip: body.ipHash } : {}) };
    try {
      await boards.insertOne(board);
    } catch (err) {
      // Two members creating it at once: the other one got there first.
      if (err?.code !== 11000) throw err;
      board = await boards.findOne({ _id: boardId });
    }
  }
  const stored = Buffer.from(board.auth.buffer ?? board.auth);
  if (stored.length !== auth.length || !timingSafeEqual(stored, auth)) throw new HttpError(403, 'clave no válida');

  if (body.leave === true) {
    const after = await boards.findOneAndUpdate(
      { _id: boardId },
      { $pull: { members: { id: memberId } }, $set: { seen: now() }, $inc: { v: 1 } },
      { returnDocument: 'after' },
    );
    const members = after?.members ?? [];
    if (members.length) {
      await purge(items, boardId, members);
    } else {
      await items.deleteMany({ board: boardId });
      await boards.deleteOne({ _id: boardId });
    }
    return { left: true };
  }

  let changed = false;
  let refused = false;
  const set = { seen: now() };

  // Everything is checked before anything is written: a request is taken whole or not at all.
  const memberBlob = blob(body.member.blob, MAX_SMALL_BLOB, 'member');
  const seenIds = seen.map((id) => `${boardId}:${hex(id, 32, 'seen')}`);
  const nextMeta = body.meta == null ? null : cleanMeta(body.meta);
  // Sent twice in one request: the highest version counts.
  const clean = new Map();
  for (const raw of changes) {
    const change = cleanChange(raw);
    if (!clean.has(change.id) || clean.get(change.id).v < change.v) clean.set(change.id, change);
  }
  const existing = new Map(
    clean.size ? (await items.find({ _id: { $in: [...clean.keys()].map((id) => `${boardId}:${id}`) } }).toArray()).map((item) => [item.id, item]) : [],
  );
  const accepted = [];
  let open = clean.size ? await items.countDocuments({ board: boardId, state: 'open' }) : 0;
  for (const change of clean.values()) {
    const before = existing.get(change.id);
    if (before && change.v <= before.v) {
      if (change.v < before.v || change.blob !== before.blob || change.state !== before.state) refused = true;
      continue;
    }
    if (change.state === 'open' && before?.state !== 'open') open++;
    else if (change.state !== 'open' && before?.state === 'open') open--;
    accepted.push(change);
  }
  if (open > MAX_OPEN && accepted.some((change) => change.state === 'open')) throw new HttpError(409, 'demasiadas misiones');

  // The member, with its (encrypted) name up to date. One at a time in the
  // database, so two members joining at once both get in.
  const known = board.members.find((m) => m.id === memberId);
  if (!known) {
    if (board.members.length >= MAX_MEMBERS) throw new HttpError(409, 'tablero lleno');
    await boards.updateOne({ _id: boardId, 'members.id': { $ne: memberId } }, { $push: { members: { id: memberId, blob: memberBlob } } });
    changed = true;
  } else if (known.blob !== memberBlob) {
    await boards.updateOne({ _id: boardId, 'members.id': memberId }, { $set: { 'members.$.blob': memberBlob } });
    changed = true;
  }

  let meta = board.meta;
  if (nextMeta) {
    const next = nextMeta;
    if (next.v > (meta?.v ?? 0)) {
      meta = next;
      set.meta = next;
      changed = true;
    } else if (next.v < meta.v || next.blob !== meta.blob) {
      refused = true;
    }
  }

  for (const change of accepted) {
    const closed = change.state !== 'open';
    await items.updateOne(
      { _id: `${boardId}:${change.id}` },
      {
        $set: {
          board: boardId,
          id: change.id,
          v: change.v,
          blob: change.blob,
          state: change.state,
          // Whoever closes it already has it.
          seenBy: closed ? [memberId] : [],
          expires: new Date(now().getTime() + (closed ? CLOSED_KEEP_MS : OPEN_KEEP_MS)),
        },
      },
      { upsert: true },
    );
    changed = true;
  }

  if (seenIds.length) {
    await items.updateMany({ _id: { $in: seenIds }, state: { $ne: 'open' } }, { $addToSet: { seenBy: memberId } });
  }
  // The members as they are now (someone else may have just joined).
  const members = (await boards.findOne({ _id: boardId }, { projection: { members: 1 } }))?.members ?? board.members;
  await purge(items, boardId, members);

  // The data first and the version after: a device that reads in between
  // gets the old version with the new data, and asks again.
  const update = { $set: set, ...(changed ? { $inc: { v: 1 } } : {}) };
  const after = await boards.findOneAndUpdate({ _id: boardId }, update, { returnDocument: 'after' });
  const v = after?.v ?? board.v + (changed ? 1 : 0);

  if (!changed && !refused && body.v === v) return { v };
  const list = await items.find({ board: boardId }).toArray();
  return {
    v,
    meta: after?.meta ?? meta,
    members: (after?.members ?? members).map((m) => ({ id: m.id, blob: m.blob })),
    missions: list.map((item) => ({ id: item.id, v: item.v, blob: item.blob, state: item.state })),
  };
}

function cleanMeta(raw) {
  if (typeof raw !== 'object') throw new HttpError(400, 'meta no válido');
  return { v: version(raw.v, 'meta.v'), blob: blob(raw.blob, MAX_SMALL_BLOB, 'meta') };
}

function cleanChange(raw) {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'cambio no válido');
  if (!STATES.includes(raw.state)) throw new HttpError(400, 'state no válido');
  return {
    id: hex(raw.id, 32, 'id'),
    v: version(raw.v, 'v'),
    state: raw.state,
    // A deleted mission keeps nothing but the fact that it is gone.
    blob: raw.state === 'gone' ? null : blob(raw.blob, MAX_BLOB, 'blob'),
  };
}

/** Removes the closed missions every member already holds. */
async function purge(items, boardId, members) {
  const ids = members.map((m) => m.id);
  if (!ids.length) return;
  await items.deleteMany({ board: boardId, state: { $ne: 'open' }, seenBy: { $all: ids } });
}
