// The app's side of the shared mission lists (app/ui/js/features/missions/)
// against the real server logic and a real MongoDB: one device runs the
// app's own store and sync code, and a second member is played by hand.

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { HttpError } from '../lib/lobby.js';
import { setupMissions, syncMissions } from '../lib/missions.js';

// What the app's modules expect from a browser.
const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
};
globalThis.document = { visibilityState: 'visible', addEventListener() {} };

let mongo;
let client;
let db;
/** Requests the app made (and for which lists), and what to do with the next ones. */
let requests = 0;
const requested = [];
let network = async () => {};

globalThis.fetch = async (url, { body }) => {
  requests++;
  requested.push(JSON.parse(body).board);
  await network();
  try {
    const answer = await syncMissions(db, JSON.parse(body));
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(answer)) };
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return { ok: false, status: err.status, json: async () => ({ error: err.message }) };
  }
};

const UI = '../../app/ui/js';
const { app } = await import(`${UI}/state.js`);
const store = await import(`${UI}/features/missions/store.js`);
const { syncBoard } = await import(`${UI}/features/missions/sync.js`);
const { authOf, open, seal } = await import(`${UI}/features/missions/crypto.js`);

app.settings = { name: 'Ana', server: 'http://server.test' };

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

let board;

beforeEach(async () => {
  await db.collection('mission_boards').deleteMany({});
  await db.collection('mission_items').deleteMany({});
  network = async () => {};
  for (const old of [...store.boards()]) store.removeBoard(old.id);
  board = store.createBoard('Home');
  store.shareBoard(board);
  await settle();
});

/** Syncs until the app has nothing left to send or confirm. */
async function settle() {
  for (let round = 0; round < 10; round++) {
    await syncBoard(board);
    const pending = board.meta.dirty || board.gone.length || board.acks.length || board.missions.some((mission) => mission.dirty);
    if (!pending) return;
  }
  assert.fail('the app never finished syncing');
}

const BETO = 'b'.repeat(32);

/** A request from the other member of the list. */
async function beto(extra = {}) {
  return syncMissions(db, { board: board.id, auth: await authOf(board.key), member: { id: BETO, blob: await seal(board.key, { name: 'Beto' }) }, ...extra });
}

const onServer = () => db.collection('mission_items').find({}).toArray();
const groceries = { title: 'Groceries', type: 'groceries', lat: 9.9, lng: -84.2, address: 'Market', dueAt: '2026-11-29T15:00:00.000Z' };

test('a mission added in the app reaches the other member, readable only with the key', async () => {
  const mission = store.createMission(board, groceries);
  store.addCheck(board, mission.id, 'Milk');
  await settle();

  const [item] = (await beto()).missions;
  assert.equal(item.state, 'open');
  assert.ok(!item.blob.includes('Groceries'));
  const content = await open(board.key, item.blob);
  assert.equal(content.title, 'Groceries');
  assert.deepEqual(content.checks.map((check) => check.text), ['Milk']);
  assert.equal(await open('f'.repeat(64), item.blob), null);
});

test('the members and the name of the list arrive', async () => {
  await beto();
  await settle();
  assert.deepEqual(board.members.map((member) => member.name).sort(), ['Ana', 'Beto']);
  const meta = (await beto()).meta;
  assert.equal((await open(board.key, meta.blob)).name, 'Home');
});

test('a mission completed by the other member stays in the app and leaves the server', async () => {
  await beto();
  const mission = store.createMission(board, groceries);
  await settle();

  const done = { ...mission, status: 'done', awardedPoints: 20, completedBy: BETO, completedAt: '2026-11-29T16:00:00.000Z' };
  delete done.v;
  delete done.dirty;
  delete done.synced;
  await beto({ changes: [{ id: mission.id, v: mission.v + 1, state: 'done', blob: await seal(board.key, done) }] });
  assert.equal((await onServer()).length, 1);

  await settle();
  const kept = store.findMission(board, mission.id);
  assert.equal(kept.status, 'done');
  assert.equal(kept.completedBy, BETO);
  assert.deepEqual(await onServer(), []);
  // Later looks do not take it away.
  await settle();
  assert.equal(store.findMission(board, mission.id).status, 'done');
});

test('a mission completed in the app is removed from the server once the other member has it', async () => {
  await beto();
  const mission = store.createMission(board, groceries);
  await settle();
  store.updateMission(board, mission.id, { status: 'done' });
  await settle();
  assert.deepEqual((await onServer()).map((item) => item.state), ['done']);
  await beto({ seen: [mission.id] });
  assert.deepEqual(await onServer(), []);
  assert.equal(store.findMission(board, mission.id).awardedPoints, 20);
});

test('a mission the other member deletes goes away in the app', async () => {
  await beto();
  const mission = store.createMission(board, groceries);
  await settle();
  await beto({ changes: [{ id: mission.id, v: mission.v + 1, state: 'gone' }] });
  await settle();
  assert.equal(store.findMission(board, mission.id), null);
  assert.deepEqual(await onServer(), []);
});

test('a mission deleted while its first request is on its way does not come back', async () => {
  await beto();
  let release;
  network = () => new Promise((resolve) => (release = resolve));
  const mission = store.createMission(board, groceries);
  const first = syncBoard(board);
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  store.deleteMission(board, mission.id);
  network = async () => {};
  release();
  await first;
  await settle();

  assert.equal(store.findMission(board, mission.id), null);
  assert.deepEqual((await beto()).missions.filter((item) => item.state === 'open'), []);
});

test('a change made while a request is on its way is sent afterwards', async () => {
  await beto();
  const mission = store.createMission(board, groceries);
  let release;
  network = () => new Promise((resolve) => (release = resolve));
  const first = syncBoard(board);
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  store.updateMission(board, mission.id, { title: 'Groceries and bread' });
  network = async () => {};
  release();
  await first;
  await settle();

  const [item] = (await beto()).missions;
  assert.equal((await open(board.key, item.blob)).title, 'Groceries and bread');
  assert.equal(store.findMission(board, mission.id).title, 'Groceries and bread');
});

test('the newer change of the other member replaces the local one', async () => {
  await beto();
  const mission = store.createMission(board, groceries);
  await settle();
  const theirs = { ...groceries, title: 'Groceries (Beto)', status: 'pending' };
  await beto({ changes: [{ id: mission.id, v: 5, state: 'open', blob: await seal(board.key, theirs) }] });
  store.updateMission(board, mission.id, { title: 'Groceries (Ana)' });
  await settle();
  assert.equal(store.findMission(board, mission.id).title, 'Groceries (Beto)');
  assert.equal(store.findMission(board, mission.id).v, 5);
});

test('a mission that repeats comes back by itself, with its list cleared', async () => {
  await beto();
  const mission = store.createMission(board, { ...groceries, repeatDays: 7 });
  store.addCheck(board, mission.id, 'Milk');
  store.toggleCheck(board, mission.id, mission.checks[0].id);
  store.updateMission(board, mission.id, { status: 'done' });

  const next = store.followingOf(board, mission);
  assert.equal(next.status, 'pending');
  assert.equal(next.repeatDays, 7);
  assert.equal(next.title, 'Groceries');
  assert.deepEqual(next.checks.map((check) => [check.text, check.done]), [['Milk', false]]);
  assert.equal(next.awardedPoints, null);
  // Seven days after it was completed, at its usual time of day.
  const due = new Date(next.dueAt);
  const done = new Date(mission.completedAt);
  const usual = new Date(mission.dueAt);
  assert.equal(Math.round((new Date(due).setHours(0, 0, 0, 0) - new Date(done).setHours(0, 0, 0, 0)) / 86_400_000), 7);
  assert.deepEqual([due.getHours(), due.getMinutes()], [usual.getHours(), usual.getMinutes()]);
  // The completed one keeps what was ticked and its points.
  assert.equal(mission.checks[0].done, true);
  assert.equal(mission.awardedPoints, 20);

  // The other member gets the next one; completing it again gives the one after.
  await settle();
  assert.deepEqual((await beto()).missions.filter((item) => item.state === 'open').map((item) => item.id), [next.id]);
  store.updateMission(board, next.id, { status: 'done' });
  const third = store.followingOf(board, next);
  assert.ok(third && third.id !== next.id && third.id !== mission.id);
  // Completing the same one twice (reopened, or by two members) adds no duplicate.
  store.updateMission(board, next.id, { status: 'pending' });
  store.updateMission(board, next.id, { status: 'done' });
  assert.equal(board.missions.filter((m) => m.status !== 'done').length, 1);
});

test('a server that lost the list gets the open missions again', async () => {
  const mission = store.createMission(board, groceries);
  await settle();
  await db.collection('mission_boards').deleteMany({});
  await db.collection('mission_items').deleteMany({});
  await settle();
  await settle();
  assert.equal(store.findMission(board, mission.id).title, 'Groceries');
  assert.deepEqual((await onServer()).map((item) => item.id), [mission.id]);
});

test('without connection the app does not insist', async () => {
  store.createMission(board, groceries);
  network = async () => {
    throw new Error('down');
  };
  await syncBoard(board);
  const made = requests;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  // The change itself asked for one more try; nothing else did.
  assert.ok(requests - made <= 1, `${requests - made} more requests`);
  assert.equal(board.missions[0].dirty, true);
});

test('a list that was never shared sends nothing', async () => {
  const mine = store.createBoard('Private');
  store.createMission(mine, groceries);
  await syncBoard(mine);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.ok(!requested.includes(mine.id));
  assert.equal(await db.collection('mission_boards').countDocuments({ _id: mine.id }), 0);
});
