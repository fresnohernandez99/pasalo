// Doing missions together with someone: asking is like asking to be friends.
//
// It is not a message: it turns something on between two people. One asks
// (from the chat's menu, or from a list's settings) and the other sees it at
// the top of the chat, with Accept and Decline. Once accepted, both have the
// same list, and a button next to that person in the device list goes
// straight to it.
//
// The request carries the list's id and its key, and travels over the chat's
// own signals (`call_signal`), which go straight from one device to the
// other, encrypted: the server never sees the key. Kinds, with the list's id
// in `call`:
//   mission_invite   { id, key, name }   "let's share this list"
//   mission_accept                       the other one joined
//   mission_decline                      the other one said no
// A device that does not know them (an older version, a console) ignores them.

import { LANGS, t } from '../../i18n/index.js';
import { on } from '../../lib/bus.js';
import { $, esc, setHtml } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { peerAvatar } from '../../lib/profile-store.js';
import { invoke } from '../../lib/tauri.js';
import { toast } from '../../lib/toast.js';
import { activePeer } from '../chat.js';
import { notifyText } from '../notify.js';
import { avatar, ensureRemotePeer, findPeerByCode, peerCode, peers } from '../peers.js';
import { randomHex } from './crypto.js';
import { openMissions } from './screen.js';
import { boardWith, boards, createBoard, findBoard, joinBoard, linkPeer, myId, shareBoard } from './store.js';
import { requestSync } from './sync.js';

/** Devices that cannot hold missions: there is no point in asking them. */
const UNSUPPORTED = ['ps4'];
const supported = (peer) => !!peer && !UNSUPPORTED.includes(peer.os || peer.platform);

const signal = (peer, board, kind, data = null) => invoke('call_signal', { peer, call: board, kind, data });

/** code -> { id, key, name } of the list offered to that person, until they answer. */
const asked = new Map();
/** code -> { id, key, name } of the list that person offered, until it is answered here. */
const asks = new Map();

/**
 * Asks `peer` (`{ code, name }`) to do missions together, on `board` or, with
 * none, on a list of their own that only comes to exist if they accept.
 */
async function ask(peer, board = null) {
  const name = t('missions.invite.new_name', { name: peer.name });
  // A list made for this person before (by an older version) is the one to offer again.
  const known = board || boards().find((other) => other.shared && other.name === name);
  const offer = known ? { id: known.id, key: known.key, name: known.name } : { id: randomHex(16), key: randomHex(32), name };
  try {
    await signal(peer.code, offer.id, 'mission_invite', offer);
  } catch {
    toast(t('missions.invite.unreachable', { name: peer.name }), true);
    return;
  }
  asked.set(peer.code, offer);
  toast(t('missions.invite.sent', { name: peer.name }));
  render();
}

// ---------- in the chat: its menu and the request on top ----------

function render() {
  const peer = activePeer();
  const button = $('#chat-missions');
  const bar = $('#chat-missions-bar');
  const linked = peer ? boardWith(peer.code) : null;
  // Someone who is not here can only be gone to the list there already is.
  const here = !!peer && !!findPeerByCode(peer.code);
  button.hidden = !supported(peer) || (!linked && !here);
  const request = peer && !linked ? asks.get(peer.code) : null;
  bar.hidden = !request;
  if (button.hidden) return;
  const title = linked ? linked.name : t(asked.has(peer.code) ? 'missions.together.asked' : 'missions.together.ask');
  button.classList.toggle('on', !!linked);
  button.title = title;
  button.setAttribute('aria-label', title);
  if (request) {
    setHtml(
      bar,
      `<span class="strip-icon">${icon('checklist')}</span>
      <span class="grow">${esc(t('missions.together.wants', { name: peer.name }))}</span>
      <button class="ghost small" data-act="no">${esc(t('btn.decline'))}</button>
      <button class="primary small" data-act="yes">${esc(t('btn.accept'))}</button>`,
    );
  }
}

$('#chat-missions').innerHTML = icon('checklist');
$('#chat-missions').addEventListener('click', () => {
  const peer = activePeer();
  if (!supported(peer)) return;
  const linked = boardWith(peer.code);
  if (linked) openMissions(linked.id);
  // They asked first: pressing the button is saying yes.
  else if (asks.has(peer.code)) answer(peer, true);
  else ask({ code: peer.code, name: peer.name });
});

$('#chat-missions-bar').addEventListener('click', (ev) => {
  const act = ev.target.closest('button[data-act]')?.dataset.act;
  const peer = activePeer();
  if (act && peer) answer(peer, act === 'yes');
});

function answer(peer, yes) {
  const offer = asks.get(peer.code);
  asks.delete(peer.code);
  if (offer && yes) {
    const board = joinBoard(offer);
    linkPeer(board, peer.code);
    signal(peer.code, offer.id, 'mission_accept').catch(() => {});
    requestSync(board.id, 0);
    openMissions(board.id);
  } else if (offer) {
    signal(peer.code, offer.id, 'mission_decline').catch(() => {});
  }
  render();
}

// ---------- from a list: who to share it with ----------

const dialog = $('#ms-share');
/** The list the open dialog is choosing a person for. */
let sharing = null;

/** From the missions: who to share `board` with, among the people there is a chat with. */
export function inviteFromBoard(board) {
  sharing = board;
  const people = new Map();
  for (const peer of peers.values()) {
    const code = peerCode(peer);
    if (code && supported(peer)) people.set(code, findPeerByCode(code) || peer);
  }
  $('#ms-share-title').textContent = t('missions.invite.pick_person', { list: board.name });
  $('#ms-share-hint').textContent = t(people.size ? 'missions.invite.hint' : 'missions.invite.nobody');
  $('#ms-share-list').innerHTML = [...people]
    .map(
      ([code, peer]) => `
      <button type="button" class="ms-share-row" data-peer="${esc(code)}">
        ${avatar(peer.name, peer.os || peer.platform, 'small', peerAvatar(code))}
        <span class="grow"><strong>${esc(peer.name)}</strong></span>
      </button>`,
    )
    .join('');
  dialog.showModal();
}

$('#ms-share-list').addEventListener('click', (ev) => {
  const row = ev.target.closest('.ms-share-row');
  const board = sharing;
  if (!row || !board) return;
  dialog.close();
  const found = findPeerByCode(row.dataset.peer);
  if (found) ask({ code: row.dataset.peer, name: found.name }, board);
});

$('#ms-share-cancel').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => {
  sharing = null;
});

// ---------- the other one's signals ----------

/** The `mission_*` signals (see main.js). */
export function onMissionSignal({ peer: code, name, signal: s }) {
  const peer = { code, name: name || findPeerByCode(code)?.name || t('missions.invite.someone') };
  const board = findBoard(s.call);
  if (s.kind === 'mission_invite') {
    const { id, key } = s.data || {};
    const valid = typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) && id === s.call && typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
    if (!valid) return;
    ensureRemotePeer(code, name);
    // Already a member (asked twice, or brought in by someone else): nothing to ask.
    if (board) {
      linkPeer(board, code);
      signal(code, id, 'mission_accept').catch(() => {});
    } else if (asks.get(code)?.id !== id) {
      const list = String(s.data.name || '').trim().slice(0, 60) || t('missions.title');
      asks.set(code, { id, key, name: list });
      toast(t('missions.together.wants', { name: peer.name }));
      notifyText(peer, t('missions.together.notify'));
    }
  } else if (s.kind === 'mission_accept') {
    // Only what was offered to them counts: nobody puts a list on this device by themselves.
    const offer = asked.get(code);
    if (offer?.id === s.call) {
      asked.delete(code);
      const shared = board || createBoard(offer.name, offer);
      // From now on the list is kept in step through the server.
      shareBoard(shared);
      linkPeer(shared, code);
      requestSync(shared.id, 0);
      toast(t('missions.invite.accepted', { name: peer.name, list: shared.name }));
    } else if (board) {
      linkPeer(board, code);
      requestSync(board.id, 0);
    }
  } else if (s.kind === 'mission_decline') {
    if (asked.get(code)?.id === s.call) {
      asked.delete(code);
      toast(t('missions.invite.declined', { name: peer.name }));
    }
  }
  render();
}

/** Opens a list from outside the missions: its button in the device list, or an old line in a chat. */
export function openBoardFromChat(id) {
  if (findBoard(id)) openMissions(id);
  else toast(t('missions.invite.gone'));
}

// ---------- lists shared before there were requests ----------

/** Whether `board` looks like the list made to share with someone called `name`. */
function madeFor(board, name) {
  const others = board.members.filter((member) => member.id !== myId());
  if (others.length === 1 && others[0].name === name) return true;
  // Before anyone else has synced: the name every version gave such a list.
  return Object.values(LANGS).some((lang) => (lang['missions.invite.new_name'] || '').replace('{name}', name) === board.name);
}

/** Lists shared by an older version have no person attached: they get theirs when that person shows up. */
function adopt() {
  for (const peer of peers.values()) {
    const code = peerCode(peer);
    if (!code || boardWith(code)) continue;
    const board = boards().find((other) => other.shared && !other.with?.length && madeFor(other, peer.name));
    if (board) linkPeer(board, code);
  }
}

on('missions:open', ({ board }) => openBoardFromChat(board));
// The button of someone there is no list with yet (see peers.js).
on('missions:ask', (peer) => (asks.has(peer.code) ? answer(peer, true) : ask(peer)));
on('peers:changed', adopt);
on('missions', adopt);
on('chat:open', render);
on('peers:changed', render);
on('missions:links', render);
on('lang', render);
