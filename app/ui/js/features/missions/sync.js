// Keeps the shared lists in step with the server (server/lib/missions.js).
//
// One request does everything: it carries what changed here (sealed with the
// list's key) and brings back the list as the server has it. The server keeps
// a mission only while it is open; a completed one stays there just until
// every member has confirmed having it, and then lives on the devices only.
//
// Lists that were never shared are not sent anywhere.

import { emit, on } from '../../lib/bus.js';
import { app } from '../../state.js';
import { authOf, open, seal } from './crypto.js';
import { isAvatar } from '../../lib/avatars.js';
import { myAvatar } from '../../lib/profile-store.js';
import { boards, cleanMission, commit, findBoard, myId, myName, removeBoard } from './store.js';

/** Changes sent per request (the server takes up to 60). */
const MAX_CHANGES = 50;
/** Closed missions confirmed per request. */
const MAX_SEEN = 200;
/** How often the lists are checked while the missions are on screen. */
const POLL_MS = 20_000;
/** After a change here, wait this long for more before sending. */
const SEND_DELAY_MS = 500;

/** Why the last sync failed, or null: `offline`, `denied`, `full` or `unsupported`. Shown on the screen. */
let problem = null;
export const syncProblem = () => problem;

function setProblem(next) {
  if (problem === next) return;
  problem = next;
  emit('missions-sync', problem);
}

const serverUrl = () => (app.settings?.server || '').trim().replace(/\/+$/, '');

async function post(body) {
  let response;
  try {
    response = await fetch(`${serverUrl()}/api/v1/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error('offline'), { reason: 'offline' });
  }
  if (response.ok) return response.json();
  // 400 or 404: a connection server older than the missions (it takes them for something else).
  const reason = { 400: 'unsupported', 403: 'denied', 404: 'unsupported', 409: 'full' }[response.status] || 'offline';
  throw Object.assign(new Error(reason), { reason });
}

/** What travels of a mission: everything but this device's bookkeeping. */
function contentOf(mission) {
  const { v, dirty, synced, ...content } = mission;
  return content;
}

const running = new Set();
const again = new Set();

/** Sends what changed in `board` and takes in what the server has. Never throws. */
export async function syncBoard(board) {
  if (!board?.shared || board.denied || !serverUrl()) return;
  if (running.has(board.id)) {
    again.add(board.id);
    return;
  }
  running.add(board.id);
  let done = false;
  try {
    const { key } = board;
    // Sealing gives a different result each time: the name is sealed once,
    // so the server does not take every request for a change.
    const name = myName();
    const avatar = myAvatar();
    if (board.mine?.name !== name || (board.mine.avatar ?? null) !== avatar) board.mine = { name, avatar, blob: await seal(key, { name, avatar }) };

    // What goes out is fixed here, in one go: the list can change while
    // each piece is being sealed, and a version must travel with its content.
    const sent = { missions: new Map(), gone: [], meta: null, seen: [...(board.acks || [])].slice(0, MAX_SEEN) };
    const outgoing = board.missions
      .filter((mission) => mission.dirty)
      .slice(0, MAX_CHANGES)
      .map((mission) => ({ id: mission.id, v: mission.v, state: mission.status === 'done' ? 'done' : 'open', content: contentOf(mission) }));
    const goneNow = board.gone.slice(0, MAX_CHANGES - outgoing.length).map((gone) => ({ id: gone.id, v: gone.v, state: 'gone' }));
    const metaNow = board.meta.dirty && board.meta.v >= 1 ? { v: board.meta.v, content: { name: board.name, typeRewards: { ...board.typeRewards } } } : null;
    const boardV = board.v;

    const changes = [];
    for (const { content, ...change } of outgoing) {
      const blob = await seal(key, content);
      sent.missions.set(change.id, { v: change.v, blob });
      changes.push({ ...change, blob });
    }
    for (const gone of goneNow) {
      sent.gone.push(gone);
      changes.push(gone);
    }
    if (metaNow) sent.meta = { v: metaNow.v, blob: await seal(key, metaNow.content) };

    const answer = await post({
      board: board.id,
      auth: await authOf(key),
      member: { id: myId(), blob: board.mine.blob },
      v: boardV,
      changes,
      seen: sent.seen,
      ...(sent.meta ? { meta: sent.meta } : {}),
    });
    // The list may have been left while waiting.
    if (findBoard(board.id) !== board) return;
    const quiet = !answer.missions && !changes.length && !sent.meta && !sent.seen.length;
    await apply(board, answer, sent);
    setProblem(null);
    // Nothing sent and nothing new: no need to save or redraw.
    if (!quiet) commit(board, false);
    done = true;
  } catch (err) {
    if (err.reason === 'denied') board.denied = true;
    setProblem(err.reason || 'offline');
    if (!err.reason) console.error(err);
  } finally {
    running.delete(board.id);
    // Once more when something changed meanwhile, or (if this one went
    // through) when there is still something to send or to confirm. A failed
    // one waits for the next change or the next look.
    const more = again.delete(board.id) || (done && (board.acks?.length > 0 || hasPending(board)));
    if (more && findBoard(board.id) === board && !board.denied) requestSync(board.id);
  }
}

const hasPending = (board) => board.meta.dirty || board.gone.length > 0 || board.missions.some((mission) => mission.dirty);

/** Takes the server's answer into `board`. `sent` is what the request carried. */
async function apply(board, answer, sent) {
  // A tombstone is done with once the server has it at that version.
  board.gone = board.gone.filter((gone) => !sent.gone.some((s) => s.id === gone.id && s.v === gone.v));
  board.acked = [...new Set([...(board.acked || []), ...sent.seen])];
  board.acks = (board.acks || []).filter((id) => !sent.seen.includes(id));

  // Only the version: the server already had everything that was sent.
  if (!answer.missions) {
    for (const mission of board.missions) if (sent.missions.get(mission.id)?.v === mission.v) markSent(mission);
    if (sent.meta?.v === board.meta.v) board.meta.dirty = false;
    board.v = answer.v;
    return;
  }

  // First everything that has to be opened, and only then the list is
  // touched: it can change while waiting, and what is decided below must be
  // decided on the list as it is at that moment.
  const items = (answer.missions || []).filter((item) => item && typeof item.id === 'string' && /^[0-9a-f]{32}$/.test(item.id) && Number.isSafeInteger(item.v));
  const opened = new Map();
  for (const item of items) {
    if (item.state === 'gone' || typeof item.blob !== 'string') continue;
    const local = board.missions.find((mission) => mission.id === item.id);
    if (local && local.v >= item.v && (!local.dirty || local.v > item.v || sent.missions.get(item.id)?.blob === item.blob)) continue;
    const content = await open(board.key, item.blob);
    if (content) opened.set(item.id, content);
  }
  const metaOpened = answer.meta && sent.meta?.blob !== answer.meta.blob ? await open(board.key, answer.meta.blob) : null;
  const names = new Map();
  const avatars = new Map();
  for (const member of answer.members || []) {
    if (member.id === myId()) continue;
    const profile = await open(board.key, member.blob);
    names.set(member.id, profile?.name);
    avatars.set(member.id, isAvatar(profile?.avatar) ? profile.avatar : null);
  }

  // A version lower than the one known: the server lost the list (nobody
  // synced it for months) and it has just been created again, empty.
  // The same goes when this device is the only member: nobody else could
  // have closed a mission, so whatever the server lacks was lost there.
  const recreated = answer.v < board.v || (answer.members || []).length <= 1;
  const onServer = new Set();
  const closed = [];
  for (const item of items) {
    onServer.add(item.id);
    if (item.state !== 'open') closed.push(item.id);
    // Deleted here after what the server has: it is not taken back; the server is told next.
    if (board.gone.some((gone) => gone.id === item.id && gone.v > item.v)) continue;
    const index = board.missions.findIndex((mission) => mission.id === item.id);
    const local = index === -1 ? null : board.missions[index];
    // Changed here after what the server has: this one stays, to be sent.
    if (local?.dirty && local.v > item.v) continue;
    if (item.state === 'gone') {
      if (local) board.missions.splice(index, 1);
      continue;
    }
    if (local && local.v === item.v && (!local.dirty || sent.missions.get(item.id)?.blob === item.blob)) {
      markSent(local);
      continue;
    }
    const content = opened.get(item.id);
    if (!content) continue;
    const mission = { ...cleanMission(content), id: item.id, v: item.v, dirty: false, synced: true };
    if (local) board.missions[index] = mission;
    else board.missions.push(mission);
  }

  board.missions = board.missions.filter((mission) => {
    if (onServer.has(mission.id)) return true;
    // Completed and no longer on the server: it now lives here only.
    if (mission.status === 'done') {
      if (sent.missions.get(mission.id)?.v === mission.v) markSent(mission);
      return true;
    }
    if (mission.dirty) return true;
    if (!mission.synced || recreated) {
      mission.dirty = true;
      return true;
    }
    // Open here, but the server let go of it: it was closed while this
    // device was away for too long to be told how.
    return false;
  });

  board.acked = board.acked.filter((id) => closed.includes(id));
  board.acks = closed.filter((id) => !board.acked.includes(id));

  if (answer.meta && !(board.meta.dirty && board.meta.v > answer.meta.v)) {
    if (sent.meta?.blob !== answer.meta.blob) {
      const meta = metaOpened;
      if (meta && typeof meta.name === 'string' && meta.name.trim()) board.name = meta.name.trim().slice(0, 60);
      if (meta && meta.typeRewards && typeof meta.typeRewards === 'object') {
        for (const [type, reward] of Object.entries(meta.typeRewards)) {
          if (Number.isInteger(reward) && reward >= 0 && type.length <= 24) board.typeRewards[type] = reward;
        }
      }
    }
    board.meta = { v: answer.meta.v, dirty: false };
  } else if (!answer.meta && board.meta.v >= 1) {
    board.meta.dirty = true;
  }

  const members = [];
  for (const member of answer.members || []) {
    const known = board.members.find((m) => m.id === member.id);
    const name = member.id === myId() ? myName() : names.get(member.id);
    const avatar = member.id === myId() ? myAvatar() : avatars.has(member.id) ? avatars.get(member.id) : (known?.avatar ?? null);
    members.push({ id: member.id, name: String(name || known?.name || '?').slice(0, 64), avatar });
  }
  if (members.length) board.members = members;

  board.v = answer.v;
}

function markSent(mission) {
  mission.dirty = false;
  mission.synced = true;
}

// ---------- when ----------

const timers = new Map();

/** Syncs a list soon; several requests in a row become one. */
export function requestSync(boardId, delay = SEND_DELAY_MS) {
  clearTimeout(timers.get(boardId));
  timers.set(
    boardId,
    setTimeout(() => {
      timers.delete(boardId);
      syncBoard(findBoard(boardId));
    }, delay),
  );
}

export function syncAll() {
  return Promise.all(boards().map(syncBoard));
}

let poll = null;

/** While the missions are on screen, the shared lists are checked every so often. */
export function startPolling() {
  if (poll) return;
  syncAll();
  poll = setInterval(() => {
    if (document.visibilityState === 'visible') syncAll();
  }, POLL_MS);
}

export function stopPolling() {
  clearInterval(poll);
  poll = null;
}

document.addEventListener('visibilitychange', () => {
  if (poll && document.visibilityState === 'visible') syncAll();
});

// A new profile picture is told to the members of every shared list.
on('profile', syncAll);

// A change made on this device goes out right away.
on('missions', ({ board, local }) => {
  if (local && board) requestSync(board);
});

/** Leaves a list: the server is told (so it stops waiting for this device) and it is removed from here. */
export async function leaveBoard(board) {
  removeBoard(board.id);
  if (!board.shared || board.denied || !serverUrl()) return;
  await post({ board: board.id, auth: await authOf(board.key), member: { id: myId(), blob: board.mine?.blob || 'AA==' }, leave: true }).catch(() => {});
}
