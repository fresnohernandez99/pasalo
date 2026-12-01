// Profile pictures: the gallery where they are bought with mission points
// and chosen, and telling the people one talks to which one is in use.
//
// A picture is one of twenty, drawn from its number (lib/avatars.js); what
// this device owns and shows is in lib/profile-store.js, and the prices come
// from the connection server (missions/rules.js). The gallery opens from
// Settings (the device's picture) and from the rewards of the missions.
//
// Only the number travels: in the signal `profile` (`{ avatar }`, a number
// or null) to whoever a chat is opened with, and inside each shared mission
// list for its members (see missions/sync.js). A device that does not know
// the signal ignores it.

import { t } from '../i18n/index.js';
import { on } from '../lib/bus.js';
import { AVATAR_COUNT, avatarSvg } from '../lib/avatars.js';
import { $, esc, setHtml } from '../lib/dom.js';
import { initials } from '../lib/format.js';
import { icon } from '../lib/icons.js';
import { addAvatar, gamePoints, myAvatar, ownsAvatar, setPeerAvatar, spentPoints, useAvatar } from '../lib/profile-store.js';
import { invoke } from '../lib/tauri.js';
import { toast } from '../lib/toast.js';
import { app } from '../state.js';
import { activePeer } from './chat.js';
import { pointsByMember } from './missions/model.js';
import { avatarPrice, refreshRules } from './missions/rules.js';
import { boards, myId } from './missions/store.js';
import { onBack, updateLayers } from './nav.js';
import { findPeerByCode } from './peers.js';

// ---------- points ----------

/** Points this device's member earned, over every list it holds. */
export function earnedPoints() {
  let total = 0;
  for (const board of boards()) total += pointsByMember(board.missions).get(myId()) ?? 0;
  return total;
}

/**
 * Points left to spend: what missions gave, plus or minus what games did,
 * less what was spent. Never below zero: leaving a list takes its points with it.
 */
export const balance = () => Math.max(0, earnedPoints() + gamePoints() - spentPoints());

// ---------- this device's picture, wherever it is shown ----------

/** Draws this device's picture (or its initials) in the avatar `el`. */
export function paintMine(el) {
  const picture = myAvatar();
  el.classList.toggle('pic', picture !== null);
  if (picture === null) el.textContent = initials(app.settings?.name);
  else el.innerHTML = avatarSvg(picture);
}

// ---------- the gallery ----------

const screen = $('#avatars');
/** What had the focus when the gallery opened: it gets it back. */
let opener = null;

export function openAvatars() {
  opener = document.activeElement;
  refreshRules();
  render();
  screen.hidden = false;
  updateLayers($('#avatars-close'));
}

function closeAvatars() {
  if (screen.hidden) return false;
  screen.hidden = true;
  updateLayers(opener?.isConnected ? opener : undefined);
  return true;
}

/** What picture `n` is called. */
const avatarName = (n) => t(`profile.name.${n}`);

function card(n, left) {
  const using = myAvatar() === n;
  const price = avatarPrice(n);
  // A free one is everybody's: there is nothing to buy.
  const owned = ownsAvatar(n) || price === 0;
  let action;
  if (using) action = `<span class="avatar-state on">${icon('check')}${esc(t('profile.in_use'))}</span>`;
  else if (owned) action = `<button type="button" class="ghost small" data-use="${n}">${esc(t('profile.use'))}</button>`;
  else action = `<button type="button" class="primary small" data-buy="${n}"${price > left ? ' disabled' : ''}>${icon('star')}${price}</button>`;
  return `
    <li class="avatar-card${using ? ' on' : ''}${owned ? '' : ' locked'}">
      <span class="avatar huge pic">${avatarSvg(n)}</span>
      <span class="avatar-name">${esc(avatarName(n))}</span>
      ${action}
    </li>`;
}

function render() {
  const left = balance();
  $('#avatars-points').textContent = left;
  const plain = myAvatar() === null;
  const cards = Array.from({ length: AVATAR_COUNT }, (_, n) => card(n, left)).join('');
  setHtml(
    $('#avatars-list'),
    `<li class="avatar-card${plain ? ' on' : ''}">
       <span class="avatar huge">${esc(initials(app.settings?.name))}</span>
       <span class="avatar-name">${esc(t('profile.name.none'))}</span>
       ${plain ? `<span class="avatar-state on">${icon('check')}${esc(t('profile.in_use'))}</span>` : `<button type="button" class="ghost small" data-use="none">${esc(t('profile.use'))}</button>`}
     </li>${cards}`,
  );
}

/** The picture the buying dialog is asking about. */
let buying = null;

$('#avatars-list').addEventListener('click', (ev) => {
  const use = ev.target.closest('[data-use]');
  const buy = ev.target.closest('[data-buy]');
  if (use) {
    const n = use.dataset.use === 'none' ? null : Number(use.dataset.use);
    if (n !== null && avatarPrice(n) === 0) addAvatar(n, 0);
    useAvatar(n);
  } else if (buy) {
    buying = Number(buy.dataset.buy);
    setHtml($('#avatar-buy-pic'), avatarSvg(buying));
    $('#avatar-buy-text').textContent = t('profile.buy_ask', { name: avatarName(buying), price: avatarPrice(buying), left: balance() - avatarPrice(buying) });
    $('#avatar-buy').showModal();
  }
});

$('#avatar-buy-cancel').addEventListener('click', () => $('#avatar-buy').close());
$('#avatar-buy-ok').addEventListener('click', () => {
  const n = buying;
  $('#avatar-buy').close();
  if (n === null || ownsAvatar(n)) return;
  const price = avatarPrice(n);
  // The price can have changed, or the points gone, while the dialog was open.
  if (price > balance()) {
    toast(t('profile.short'), true);
    return;
  }
  addAvatar(n, price);
  useAvatar(n);
  toast(t('profile.bought'));
});
$('#avatar-buy').addEventListener('close', () => {
  buying = null;
});

onBack(closeAvatars);
$('#avatars-close').addEventListener('click', closeAvatars);
$('#set-avatar-edit').addEventListener('click', openAvatars);
on('avatars:open', openAvatars);

// ---------- telling the others ----------

/** Pasalo code -> the picture last told to that person (null included). */
const told = new Map();

/** Tells the person with `code` this device's picture, unless they already have it right. */
function tell(code) {
  const picture = myAvatar();
  if (!code || (told.has(code) ? told.get(code) === picture : false)) return;
  told.set(code, picture);
  invoke('call_signal', { peer: code, call: '', kind: 'profile', data: { avatar: picture } }).catch(() => told.delete(code));
}

/** The chat on screen, if the person is here to be told. */
function tellActive() {
  const peer = activePeer();
  if (peer && peer.os !== 'ps4' && findPeerByCode(peer.code)) tell(peer.code);
}

/** The `profile` signal (see main.js): the other one's picture. They get this device's back. */
export function onProfileSignal({ peer: code, signal }) {
  setPeerAvatar(code, signal.data?.avatar);
  tell(code);
}

on('chat:open', tellActive);
on('profile', () => {
  if (!screen.hidden) render();
  tellActive();
});
on('missions', () => !screen.hidden && render());
on('missions-rules', () => !screen.hidden && render());
on('settings', () => !screen.hidden && render());
on('lang', () => !screen.hidden && render());
