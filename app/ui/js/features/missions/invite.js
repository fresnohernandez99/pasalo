// Sharing a mission list with someone, from the chat with them.
//
// The invitation carries the list's id and its key, and travels over the
// chat's own signals (`call_signal`), which go straight from one device to
// the other, encrypted: the server never sees the key. Kinds, with the list's
// id in `call`:
//   mission_invite   { id, key, name }   "join this list"
//   mission_accept                       the other one joined
//   mission_decline                      the other one said no
// A device that does not know them (an older version, a console) ignores them.

import { t } from '../../i18n/index.js';
import { on } from '../../lib/bus.js';
import { $, esc } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { invoke } from '../../lib/tauri.js';
import { toast } from '../../lib/toast.js';
import { activePeer, logToChat } from '../chat.js';
import { notifyText } from '../notify.js';
import { avatar, ensureRemotePeer, findPeerByCode, peerCode, peers } from '../peers.js';
import { openMissions } from './screen.js';
import { boards, createBoard, findBoard, joinBoard, shareBoard } from './store.js';
import { requestSync } from './sync.js';

/** Devices that cannot hold missions: there is no point in inviting them. */
const UNSUPPORTED = ['ps4'];

const signal = (peer, board, kind, data = null) => invoke('call_signal', { peer, call: board, kind, data });

/** Leaves a line in the chat with `code` about a list: `invited`, `joined` or `accepted`. */
function log(code, board, event, outgoing) {
  logToChat(code, { type: 'missions', id: `${board.id}-${event}`, board: board.id, name: board.name, event, outgoing });
}

async function invite(peer, board) {
  try {
    await signal(peer.code, board.id, 'mission_invite', { id: board.id, key: board.key, name: board.name });
  } catch {
    toast(t('missions.invite.unreachable', { name: peer.name }), true);
    return;
  }
  // From now on the list is kept in step through the server.
  shareBoard(board);
  requestSync(board.id, 0);
  toast(t('missions.invite.sent', { name: peer.name }));
  log(peer.code, board, 'invited', true);
}

// ---------- choosing what to share, or with whom ----------

const dialog = $('#ms-share');
/** What the open dialog is choosing: `{ peer }` (which list) or `{ board }` (which person). */
let choosing = null;

/** From a chat: which list to share with `peer` (`{ code, name }`), or a new one. */
export function inviteFromChat(peer) {
  choosing = { peer };
  $('#ms-share-title').textContent = t('missions.invite.pick_list', { name: peer.name });
  $('#ms-share-hint').textContent = t('missions.invite.hint');
  $('#ms-share-list').innerHTML = boards()
    .map(
      (board) => `
      <button type="button" class="ms-share-row" data-board="${board.id}">
        <span class="ms-board-icon">${icon(board.shared ? 'globe' : 'lock')}</span>
        <span class="grow"><strong>${esc(board.name)}</strong></span>
      </button>`,
    )
    .join('');
  $('#ms-share-new').hidden = false;
  $('#ms-share-name').value = t('missions.invite.new_name', { name: peer.name });
  dialog.showModal();
}

/** From the missions: who to share `board` with, among the people there is a chat with. */
export function inviteFromBoard(board) {
  choosing = { board };
  const people = new Map();
  for (const peer of peers.values()) {
    const code = peerCode(peer);
    if (code && !UNSUPPORTED.includes(peer.os || peer.platform)) people.set(code, findPeerByCode(code) || peer);
  }
  $('#ms-share-title').textContent = t('missions.invite.pick_person', { list: board.name });
  $('#ms-share-hint').textContent = t(people.size ? 'missions.invite.hint' : 'missions.invite.nobody');
  $('#ms-share-list').innerHTML = [...people]
    .map(
      ([code, peer]) => `
      <button type="button" class="ms-share-row" data-peer="${esc(code)}">
        ${avatar(peer.name, peer.os || peer.platform, 'small')}
        <span class="grow"><strong>${esc(peer.name)}</strong></span>
      </button>`,
    )
    .join('');
  $('#ms-share-new').hidden = true;
  dialog.showModal();
}

$('#ms-share-list').addEventListener('click', (ev) => {
  const row = ev.target.closest('.ms-share-row');
  if (!row || !choosing) return;
  const { peer, board } = choosing;
  dialog.close();
  if (peer) {
    const chosen = findBoard(row.dataset.board);
    if (chosen) invite(peer, chosen);
  } else {
    const found = findPeerByCode(row.dataset.peer);
    if (found) invite({ code: row.dataset.peer, name: found.name }, board);
  }
});

$('#ms-share-new').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const name = $('#ms-share-name').value.trim();
  if (!name || !choosing?.peer) return;
  const { peer } = choosing;
  dialog.close();
  invite(peer, createBoard(name));
});

$('#ms-share-cancel').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => {
  choosing = null;
});

// A console cannot take part: its chat does not offer it.
on('chat:open', () => {
  const peer = activePeer();
  $('#attach-missions').hidden = UNSUPPORTED.includes(peer?.os || peer?.platform);
});

// ---------- an invitation arrives ----------

/** Invitations waiting for an answer, one dialog at a time: `{ peer, id, key, name }`. */
const waiting = [];
let asking = null;
/** The dialog is being closed by an answer, not by Back or Esc. */
let closingByAnswer = false;

function askNext() {
  if (asking || !waiting.length) return;
  asking = waiting.shift();
  $('#ms-invite-text').textContent = t('missions.invite.received', { name: asking.peer.name, list: asking.name });
  $('#ms-invite').showModal();
}

function answer(accept) {
  const inv = asking;
  asking = null;
  if ($('#ms-invite').open) {
    // Its `close` event arrives later, when the next invitation may already be on screen.
    closingByAnswer = true;
    $('#ms-invite').close();
  }
  if (inv) {
    if (accept) {
      const board = joinBoard(inv);
      signal(inv.peer.code, inv.id, 'mission_accept').catch(() => {});
      log(inv.peer.code, board, 'accepted', true);
      requestSync(board.id, 0);
      openMissions(board.id);
    } else {
      signal(inv.peer.code, inv.id, 'mission_decline').catch(() => {});
    }
  }
  askNext();
}

$('#ms-invite-accept').addEventListener('click', () => answer(true));
$('#ms-invite-decline').addEventListener('click', () => answer(false));
// Closing the dialog (Back, Esc) is saying no.
$('#ms-invite').addEventListener('close', () => {
  if (closingByAnswer) closingByAnswer = false;
  else if (asking) answer(false);
});

/** The `mission_*` signals (see main.js). */
export function onMissionSignal({ peer: code, name, signal: s }) {
  const peer = { code, name: name || findPeerByCode(code)?.name || t('missions.invite.someone') };
  const board = findBoard(s.call);
  if (s.kind === 'mission_invite') {
    const { id, key } = s.data || {};
    const valid = typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) && id === s.call && typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
    if (!valid) return;
    ensureRemotePeer(code, name);
    // Already a member (invited twice, or by someone else): nothing to ask.
    if (board) {
      signal(code, id, 'mission_accept').catch(() => {});
      return;
    }
    if (asking?.id === id || waiting.some((inv) => inv.id === id)) return;
    const list = String(s.data.name || '').trim().slice(0, 60) || t('missions.title');
    waiting.push({ peer, id, key, name: list });
    notifyText(peer, t('missions.invite.notify', { list }));
    askNext();
  } else if (s.kind === 'mission_accept' && board) {
    toast(t('missions.invite.accepted', { name: peer.name, list: board.name }));
    log(code, board, 'joined', false);
    requestSync(board.id, 0);
  } else if (s.kind === 'mission_decline' && board) {
    toast(t('missions.invite.declined', { name: peer.name }));
  }
}

/** A tap on a list's line in a chat opens it. */
export function openBoardFromChat(id) {
  if (findBoard(id)) openMissions(id);
  else toast(t('missions.invite.gone'));
}
