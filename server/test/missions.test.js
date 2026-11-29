// Tests of the shared mission lists against a real MongoDB (started by
// mongodb-memory-server). The clock is fake.

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { HttpError } from '../lib/lobby.js';
import { CLOSED_KEEP_MS, MAX_MEMBERS, setupMissions, syncMissions } from '../lib/missions.js';

let mongo;
let client;
let db;
let clock;

before(async () => {
  mongo = await MongoMemoryServer.create();
  client = await MongoClient.connect(mongo.getUri());
  db = client.db('prueba');
  await setupMissions(db);
});

after(async () => {
  await client?.close();
  await mongo?.stop();
});

beforeEach(async () => {
  await db.collection('mission_boards').deleteMany({});
  await db.collection('mission_items').deleteMany({});
  clock = Date.parse('2026-11-28T12:00:00Z');
});

const now = () => new Date(clock);
const id = (c) => c.repeat(32);
const BOARD = id('b');
const AUTH = 'a'.repeat(64);

const as = (member, auth = AUTH) => (body = {}) =>
  syncMissions(db, { board: BOARD, auth, member: { id: id(member), blob: `name-${member}` }, ...body }, { now });
const ana = as('1');
const beto = as('2');
const open = (c, v = 1, blob = `mission-${c}-${v}`) => ({ id: id(c), v, blob, state: 'open' });
const done = (c, v) => ({ id: id(c), v, blob: `done-${c}`, state: 'done' });
const stored = () => db.collection('mission_items').find({}).toArray();

async function rejects(promise, status) {
  await assert.rejects(promise, (err) => err instanceof HttpError && err.status === status);
}

test('the first request creates the board and lists its member', async () => {
  const res = await ana();
  assert.equal(res.v, 1);
  assert.deepEqual(res.members, [{ id: id('1'), blob: 'name-1' }]);
  assert.deepEqual(res.missions, []);
  assert.equal(res.meta, null);
});

test('another key cannot read or write the board', async () => {
  await ana({ changes: [open('c')] });
  await rejects(as('2', 'f'.repeat(64))(), 403);
  assert.equal((await stored()).length, 1);
});

test('a mission one member adds reaches the other', async () => {
  await ana({ changes: [open('c')] });
  const res = await beto();
  assert.deepEqual(res.missions, [{ id: id('c'), v: 1, blob: 'mission-c-1', state: 'open' }]);
  assert.equal(res.members.length, 2);
});

test('with nothing new the answer is only the version', async () => {
  const first = await ana({ changes: [open('c')] });
  assert.deepEqual(await ana({ v: first.v }), { v: first.v });
  // Until someone else changes something.
  await beto({ changes: [open('d')] });
  const next = await ana({ v: first.v });
  assert.equal(next.missions.length, 2);
});

test('the higher version of a mission wins and the loser is told', async () => {
  await ana({ changes: [open('c')] });
  const mine = await beto({ changes: [open('c', 2, 'from-beto')] });
  // Ana edited the same version meanwhile: hers is refused and she gets Beto's.
  const res = await ana({ v: mine.v, changes: [open('c', 2, 'from-ana')] });
  assert.equal(res.missions[0].blob, 'from-beto');
  // Sending again what is already there is not a conflict.
  assert.deepEqual(await beto({ v: res.v, changes: [open('c', 2, 'from-beto')] }), { v: res.v });
});

test('a completed mission is removed once every member has it', async () => {
  await ana({ changes: [open('c')] });
  await beto();
  await ana({ changes: [done('c', 2)] });
  // Beto has not seen it yet: it is still there for him.
  const res = await beto();
  assert.deepEqual(res.missions.map((m) => m.state), ['done']);
  assert.equal((await stored()).length, 1);
  // He confirms it: nothing is left on the server.
  await beto({ seen: [id('c')] });
  assert.deepEqual(await stored(), []);
  assert.deepEqual((await ana()).missions, []);
});

test('a board of one removes a completed mission at once', async () => {
  await ana({ changes: [open('c')] });
  await ana({ changes: [done('c', 2)] });
  assert.deepEqual(await stored(), []);
});

test('a deleted mission keeps no content while the others find out', async () => {
  await ana({ changes: [open('c')] });
  await beto();
  await ana({ changes: [{ id: id('c'), v: 2, state: 'gone' }] });
  const [item] = await stored();
  assert.equal(item.blob, null);
  assert.equal(item.state, 'gone');
  await beto({ seen: [id('c')] });
  assert.deepEqual(await stored(), []);
});

test('a closed mission nobody collects expires on its own', async () => {
  await ana({ changes: [open('c')] });
  await beto();
  await ana({ changes: [done('c', 2)] });
  const [item] = await stored();
  assert.equal(item.expires.getTime(), clock + CLOSED_KEEP_MS);
});

test('confirming an open mission does not remove it', async () => {
  await ana({ changes: [open('c')] });
  await ana({ seen: [id('c')] });
  assert.equal((await stored()).length, 1);
});

test('reopening a completed mission puts it back', async () => {
  await ana({ changes: [open('c')] });
  await ana({ changes: [done('c', 2)] });
  await ana({ changes: [open('c', 3)] });
  assert.deepEqual((await beto()).missions.map((m) => [m.v, m.state]), [[3, 'open']]);
});

test('the board settings travel, newest first', async () => {
  await ana({ meta: { v: 1, blob: 'first' } });
  await beto({ meta: { v: 2, blob: 'second' } });
  const res = await ana({ meta: { v: 1, blob: 'first' } });
  assert.deepEqual(res.meta, { v: 2, blob: 'second' });
});

test('a member that leaves no longer holds up the cleanup', async () => {
  await ana({ changes: [open('c')] });
  await beto();
  await ana({ changes: [done('c', 2)] });
  assert.deepEqual(await beto({ leave: true }), { left: true });
  assert.deepEqual(await stored(), []);
  assert.equal((await ana()).members.length, 1);
});

test('the last member out removes the board', async () => {
  await ana({ changes: [open('c')] });
  await ana({ leave: true });
  assert.equal(await db.collection('mission_boards').countDocuments({}), 0);
  assert.deepEqual(await stored(), []);
});

test('a board has a limit of members', async () => {
  const join = (n) =>
    syncMissions(db, { board: BOARD, auth: AUTH, member: { id: n.toString(16).padStart(32, '0'), blob: 'n' } }, { now });
  for (let n = 0; n < MAX_MEMBERS; n++) await join(n);
  await rejects(join(MAX_MEMBERS), 409);
  // Someone already in is still welcome.
  assert.equal((await join(0)).members.length, MAX_MEMBERS);
});

test('badly formed requests are refused', async () => {
  await rejects(syncMissions(db, { board: 'x', auth: AUTH, member: { id: id('1'), blob: 'n' } }), 400);
  await rejects(syncMissions(db, { board: BOARD, auth: 'short', member: { id: id('1'), blob: 'n' } }), 400);
  await rejects(ana({ changes: [{ id: id('c'), v: 0, blob: 'x', state: 'open' }] }), 400);
  await rejects(ana({ changes: [{ id: id('c'), v: 1, blob: 'x', state: 'other' }] }), 400);
  await rejects(ana({ changes: [{ id: id('c'), v: 1, blob: 'not base64!', state: 'open' }] }), 400);
  await rejects(ana({ changes: 'nope' }), 400);
});

test('one address cannot create boards without limit', async () => {
  const create = (c) =>
    syncMissions(db, { board: id(c), auth: AUTH, member: { id: id('1'), blob: 'n' }, ipHash: 'same' }, { now });
  for (const c of '0123456789') await create(c);
  await rejects(create('a'), 429);
  clock += 61_000;
  await create('a');
});

test('a request is taken whole or not at all', async () => {
  await ana({ changes: [open('c')] });
  const before = (await ana()).v;
  // The second part is not valid: the first one must not be kept either.
  await rejects(ana({ changes: [open('d')], seen: ['nope'] }), 400);
  assert.equal((await stored()).length, 1);
  assert.equal((await ana()).v, before);
});

test('the same mission twice in one request keeps its highest version', async () => {
  await ana({ changes: [open('c', 1, 'first'), open('c', 3, 'third'), open('c', 2, 'second')] });
  assert.deepEqual((await stored()).map((item) => [item.v, item.blob]), [[3, 'third']]);
});

test('two members joining at once both get in', async () => {
  await ana();
  await Promise.all([beto(), as('3')()]);
  assert.equal((await ana()).members.length, 3);
});
