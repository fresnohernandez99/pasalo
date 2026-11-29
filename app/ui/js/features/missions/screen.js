// The missions screen: a map with the missions of a list as pins, and a panel
// beside it (below it on a phone) with the agenda, a mission, its form, the
// rewards or the lists. During guidance the map fills the screen.
//
// The panel is drawn from scratch on every change (it is small); what is
// being typed and the focus are carried over.

import { t } from '../../i18n/index.js';
import { on } from '../../lib/bus.js';
import { $, $$, esc } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { invoke } from '../../lib/tauri.js';
import { toast } from '../../lib/toast.js';
import { app } from '../../state.js';
import { onBack, updateLayers } from '../nav.js';
import { onNotification } from '../notify.js';
import { devMode } from './config.js';
import {
  combine,
  dateInputValue,
  formatDay,
  formatDistance,
  formatDuration,
  formatShortDate,
  formatTime,
  formatWeekday,
  nextFullHour,
  startOfDay,
  timeOf,
} from './format.js';
import { describePoint, searchPlaces } from './geocoding.js';
import { inviteFromBoard } from './invite.js';
import { createMissionMap } from './map.js';
import {
  MAX_CHECK_TEXT,
  MAX_NOTE,
  MAX_REPEAT_DAYS,
  MAX_REWARD,
  MAX_TITLE,
  MISSION_TYPE_IDS,
  checkProgress,
  effectiveReward,
  pointsByMember,
  typeBadge,
} from './model.js';
import { POSITION_SOURCES, createNavigation } from './navigation.js';
import { watchDevicePosition } from './position.js';
import { fetchPlacePhotos } from './place-photos.js';
import { PLACE_CATEGORIES, PLACE_CATEGORY_IDS, loadVisibleCategories, saveVisibleCategories } from './places.js';
import { TRAVEL_MODES } from './routing.js';
import { completionTiming, playCheck, playMissionComplete, primeSounds } from './sounds.js';
import {
  addCheck,
  boards,
  createBoard,
  createMission,
  currentBoard,
  deleteMission,
  dueCount,
  findBoard,
  findMission,
  followingOf,
  memberHue,
  memberOf,
  myId,
  removeCheck,
  renameBoard,
  selectBoard,
  setTypeReward,
  toggleCheck,
  updateMission,
} from './store.js';
import { leaveBoard, startPolling, stopPolling, syncAll, syncProblem } from './sync.js';
import { isVoiceMuted, setVoiceMuted } from './voice.js';

const TRAVEL_MODE_STORAGE_KEY = 'missions.travelMode';
const ROTATE_STORAGE_KEY = 'missions.rotateWithTraveller';
/** Beyond this distance from the route, show the real position instead of the snapped one. */
const SNAP_TO_ROUTE_METERS = 30;
/** Completed missions pile up; only the most recent ones are listed. */
const MAX_COMPLETED_SHOWN = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

const screen = $('#missions');
const panelEl = $('#ms-panel');

/**
 * What the panel is showing:
 *   { kind: 'agenda' }
 *   { kind: 'detail', id }
 *   { kind: 'edit', id }          editing a mission (see `form`): on a phone this
 *                                 takes the whole screen, and the map only comes
 *                                 back to choose the place (see `pickingPlace`)
 *   { kind: 'new-type' }          adding a mission, step 1: its type
 *   { kind: 'new-place', type }   step 2: its place
 *   { kind: 'new-here', place }   adding one at a point tapped on the map: only the type is left
 *   { kind: 'rewards' }
 *   { kind: 'boards' }            the lists, and the settings of the current one
 */
let panel = { kind: 'agenda' };
/** The mission being edited: its fields as the form has them, and its place. */
let form = null;
/** While editing: the form stepped aside and the map is shown to choose the place on it. */
let pickingPlace = false;
/** Results of the place search box. */
let results = [];
let searchTimer = null;
let searchAbort = null;
/** Photos near the mission on screen: `{ key, list }`. */
let photos = { key: '', list: [] };

let map = null;
let mapStarted = false;
let mapFailed = false;
/** Counts the maps asked for, so one that arrives after it was given up is dropped. */
let mapRequest = 0;
/**
 * The map (and the memory it takes) is freed this long after the missions
 * are closed: going back in right away finds it as it was.
 */
const MAP_LINGER_MS = 20_000;
let mapReleaseTimer = null;
/** Stops the position updates that move the user's dot, while the missions are open. */
let stopUserWatch = null;
/** The user's latest position, kept for a map that is not ready yet. */
let userFix = null;
/** Whether the system was told it may show the floating map, and whether it is showing it. */
let floatingOffered = false;
let floating = false;

let travelMode = TRAVEL_MODES.includes(localStorage.getItem(TRAVEL_MODE_STORAGE_KEY)) ? localStorage.getItem(TRAVEL_MODE_STORAGE_KEY) : 'car';
let positionSource = 'gps';
/** During guidance, turn the map so the direction of travel points up. On unless switched off. */
let rotate = localStorage.getItem(ROTATE_STORAGE_KEY) !== '0';
let visiblePlaces = loadVisibleCategories();

const navigation = createNavigation(onNavigation);
let nav = navigation.getState();
const isNavigating = () => nav.status !== 'idle';

const isOpen = () => !screen.hidden;
const board = () => currentBoard();
const panelMission = () => (panel.kind === 'detail' || panel.kind === 'edit' ? findMission(board(), panel.id) : null);

// ---------- opening and closing ----------

/** Opens the missions, on the list `boardId` if given. */
export function openMissions(boardId) {
  if (!boards().length) createBoard(t('missions.default_list'));
  // Guidance belongs to the list on screen: leave it before changing list.
  if (boardId && isNavigating() && boardId !== board()?.id) endNavigation();
  if (boardId && findBoard(boardId)) selectBoard(boardId);
  if (!isOpen()) {
    positionSource = devMode() ? 'auto' : 'gps';
    show({ kind: 'agenda' });
    screen.hidden = false;
    updateLayers($('#ms-close'));
    startPolling();
    watchUser();
    startMap();
  } else if (boardId) {
    show({ kind: 'agenda' });
  }
  render();
  map?.resize();
}

function closeMissions() {
  if (!isOpen()) return false;
  cancelAutoComplete();
  if (isNavigating()) endNavigation();
  stopPolling();
  // Nothing of the missions is on screen any more: let go of the GPS now and
  // of the map in a moment.
  stopUserWatch?.();
  stopUserWatch = null;
  mapReleaseTimer = setTimeout(releaseMap, MAP_LINGER_MS);
  screen.hidden = true;
  updateLayers();
  return true;
}

/**
 * Follows the user's position to draw it on the map. With `announce`, a
 * failure is told to the user (they asked where they are).
 */
function watchUser(announce = false) {
  stopUserWatch?.();
  let told = !announce;
  stopUserWatch = watchDevicePosition(
    (fix) => {
      userFix = fix;
      map?.setUserPosition(fix);
    },
    (error) => {
      if (told) return;
      told = true;
      toast(t(`missions.nav.error.${error.code}`), true);
    },
  );
}

function startMap() {
  clearTimeout(mapReleaseTimer);
  if (mapStarted) return;
  mapStarted = true;
  const request = ++mapRequest;
  createMissionMap($('#ms-map'), {
    onMapClick,
    onSelectMission: (id) => {
      const mission = findMission(board(), id);
      if (mission && !isNavigating()) showMission(mission);
    },
    onLocate: () => watchUser(true),
  }).then(
    (created) => {
      if (request !== mapRequest) {
        created.destroy(); // Closed and released while it was loading.
        return;
      }
      map = created;
      mapFailed = false;
      drawNotice();
      map.setPlaces(visiblePlaces);
      if (userFix) map.setUserPosition(userFix);
      if (floating) map.setCompact(true);
      drawMap();
    },
    (err) => {
      console.error(err);
      if (request !== mapRequest) return;
      mapStarted = false;
      mapFailed = true;
      drawNotice();
    },
  );
}

function releaseMap() {
  if (isOpen()) return;
  mapRequest += 1;
  map?.destroy();
  map = null;
  mapStarted = false;
}

// Back: out of guidance, then back to the agenda, then out of the screen.
onBack(() => {
  if (!isOpen()) return false;
  if (isNavigating()) endNavigation();
  else if (!$('#ms-places-menu').hidden) $('#ms-places-menu').hidden = true;
  else if (panel.kind === 'edit' && pickingPlace) setPickingPlace(false);
  else if (panel.kind === 'edit') showMission(panelMission());
  else if (panel.kind !== 'agenda') show({ kind: 'agenda' });
  else closeMissions();
  return true;
});

$('#ms-close').addEventListener('click', closeMissions);
$('#ms-board').addEventListener('click', () => show(panel.kind === 'boards' ? { kind: 'agenda' } : { kind: 'boards' }));
$('#ms-points').addEventListener('click', () => show(panel.kind === 'rewards' ? { kind: 'agenda' } : { kind: 'rewards' }));

// ---------- panels ----------

function show(next) {
  panel = next;
  form = null;
  pickingPlace = false;
  results = [];
  clearTimeout(searchTimer);
  searchAbort?.abort();
  render();
}

function showMission(mission) {
  if (!mission) {
    show({ kind: 'agenda' });
    return;
  }
  show({ kind: 'detail', id: mission.id });
  map?.focus(mission);
}

function editMission(mission) {
  panel = { kind: 'edit', id: mission.id };
  pickingPlace = false;
  results = [];
  form = {
    title: mission.title,
    type: mission.type,
    dueAt: mission.dueAt,
    assigneeId: mission.assigneeId ?? '',
    // Text of the reward box; empty means "automatic".
    reward: mission.reward == null ? '' : String(mission.reward),
    note: mission.note,
    // Text of the repeat box; empty means it is done once.
    repeat: mission.repeatDays == null ? '' : String(mission.repeatDays),
    place: { lat: mission.lat, lng: mission.lng, label: mission.address },
  };
  render();
  map?.focus(mission);
}

/** While editing, swaps the form for the map (to choose the place on it) and back. */
function setPickingPlace(on) {
  pickingPlace = on;
  results = [];
  render();
  if (on && form) map?.focus(form.place);
}

/** Creates a mission of `type` at `place` with default values, and opens it. */
function addMission(type, place) {
  const mission = createMission(board(), {
    title: t(`missions.type.${type}`),
    type,
    lat: place.lat,
    lng: place.lng,
    address: place.label,
    dueAt: nextFullHour(),
  });
  showMission(mission);
  // A tapped point has no address yet: look it up and fill it in afterwards.
  if (!place.label) fillAddress(mission.id, place);
}

async function fillAddress(id, point) {
  const owner = board();
  const address = await describePoint(point);
  const mission = findMission(owner, id);
  if (address && mission && !mission.address && mission.lat === point.lat && mission.lng === point.lng) {
    updateMission(owner, id, { address });
  }
}

/** Offers to add a mission at `point`: marks it on the map and asks for the type. */
function offerMissionAt(point) {
  show({ kind: 'new-here', place: { ...point, label: '' } });
  // Show the address once the lookup answers (unless another point was tapped meanwhile).
  describePoint(point).then((label) => {
    if (panel.kind !== 'new-here' || panel.place.lat !== point.lat || panel.place.lng !== point.lng) return;
    panel = { kind: 'new-here', place: { ...point, label } };
    render();
  });
}

function onMapClick(point) {
  if (isNavigating()) {
    navigation.setManualPosition(point);
  } else if (panel.kind === 'new-place') {
    addMission(panel.type, { ...point, label: '' });
  } else if (panel.kind === 'edit' && form) {
    // Move the pin at once, then fill in its address when the lookup answers
    // (unless the pin has been moved again in the meantime).
    form.place = { ...point, label: '' };
    render();
    describePoint(point).then((label) => {
      if (form && form.place.lat === point.lat && form.place.lng === point.lng) {
        form.place = { ...point, label };
        render();
      }
    });
  } else {
    offerMissionAt(point);
  }
}

/** Marks a mission as done and celebrates it. Called straight from a click, so sound is allowed. */
function completeMission(mission) {
  primeSounds();
  const owner = board();
  const done = updateMission(owner, mission.id, { status: 'done' });
  if (!done) return;
  celebrate(owner, done);
  playMissionComplete(done.awardedPoints ?? 0);
  const following = followingOf(owner, done);
  if (following) toast(t('missions.repeat.next', { day: formatDay(following.dueAt) }));
}

// ---------- guidance ----------

function startMission(mission) {
  navigation.start({
    missionId: mission.id,
    destination: { lat: mission.lat, lng: mission.lng },
    mode: travelMode,
    source: positionSource,
    // A simulated trip sets off from where the user really is. The centre of
    // the map is only a fallback: opening a mission centres the map on it, so
    // from there the trip would be over before it began.
    simulatedOrigin: positionSource === 'gps' ? undefined : (map?.getUserPosition() ?? map?.getCenter() ?? { lat: mission.lat, lng: mission.lng }),
  });
  // Tell the others who is on it.
  updateMission(board(), mission.id, { status: 'active', assigneeId: myId() });
}

/** Leaves guidance; an unfinished mission goes back to pending. */
function endNavigation() {
  const mission = findMission(board(), nav.missionId);
  navigation.stop();
  if (mission?.status === 'active') updateMission(board(), mission.id, { status: 'pending' });
}

function completeNavigation() {
  const mission = findMission(board(), nav.missionId);
  navigation.stop();
  if (mission) completeMission(mission);
  show({ kind: 'agenda' });
}

function onNavigation(state) {
  const was = isNavigating();
  nav = state;
  screen.classList.toggle('navigating', isNavigating());
  tellGuidance(nav.status === 'navigating');
  drawHud();
  drawMap();
  drawWidget();
  if (was !== isNavigating()) {
    render();
    map?.resize();
  }
}

// ---------- the floating map ----------
//
// On Android, leaving the app during guidance shrinks it to a small window
// that floats over whatever is opened next (picture-in-picture), showing the
// map and the next turn. The system does the shrinking: the app only says
// when a mission is being travelled to (`guidance`) and is told when it
// happened (`pasaloPip`). The same call lets guidance go on with the app out
// of sight, which is what keeps the home-screen widget up to date.

function tellGuidance(on) {
  if (on === floatingOffered) return;
  floatingOffered = on;
  invoke('guidance', { on }).catch(() => {});
}

window.pasaloPip = (on) => {
  floating = !!on;
  document.documentElement.classList.toggle('pip', floating);
  screen.classList.toggle('pip', floating);
  map?.setCompact(floating);
  drawWidget(true);
};

// ---------- the home-screen widget (Android) ----------
//
// It shows what the page tells it (`missions_widget`): during guidance the
// next turn over a picture of the map, otherwise the next mission. Nothing is
// sent while there is no widget, and the picture is only made while the app
// itself is not what is being looked at (floating, or out of sight).

/** Arrow drawn for each turn shape. */
const WIDGET_ARROW = {
  depart: '↑',
  straight: '↑',
  'slight-right': '↗',
  right: '→',
  'sharp-right': '↘',
  uturn: '↓',
  'sharp-left': '↙',
  left: '←',
  'slight-left': '↖',
  roundabout: '↻',
  arrive: '⚑',
};
/** During guidance the widget is brought up to date at most this often. */
const WIDGET_INTERVAL_MS = 3_000;
const WIDGET_TIMEOUT_MS = 5_000;
/** How many widgets there are; null when not known (it is asked again whenever the app comes or goes). */
let widgetCount = null;
let widgetKey = '';
let widgetSentAt = 0;
let widgetBusy = false;

/** The open mission that is due first, in any list. */
function nextMission() {
  let next = null;
  for (const owner of boards()) {
    for (const mission of owner.missions) {
      if (mission.status !== 'done' && (!next || mission.dueAt < next.dueAt)) next = mission;
    }
  }
  return next;
}

function widgetState() {
  const guided = isNavigating() ? findMission(board(), nav.missionId) : null;
  const { status, route, progress } = nav;
  if (guided && status === 'navigating' && route && progress) {
    const step = route.steps[progress.nextStepIndex];
    return {
      mode: 'guide',
      arrow: WIDGET_ARROW[step?.kind] ?? '↑',
      title: formatDistance(progress.distanceToNextStepMeters),
      text: step?.instruction ?? '',
      sub: `${formatDuration(progress.remainingSeconds)} · ${formatDistance(progress.remainingMeters)} · ${guided.title}`,
    };
  }
  if (guided && status === 'arrived') {
    return { mode: 'next', arrow: '', title: t('missions.nav.arrived'), text: guided.title, sub: '' };
  }
  const next = nextMission();
  if (!next) return { mode: 'next', arrow: '', title: t('missions.widget.empty'), text: '', sub: '' };
  return { mode: 'next', arrow: '', title: next.title, text: `${formatWeekday(new Date(next.dueAt))} · ${formatTime(next.dueAt)}`, sub: next.address ?? '' };
}

/** Brings the widget up to date if what it shows changed. With `now`, without waiting for its turn. */
async function drawWidget(now = false) {
  if (widgetCount === 0 || widgetBusy) return;
  const state = widgetState();
  const guiding = state.mode === 'guide' && nav.status === 'navigating';
  const key = JSON.stringify(state);
  const moving = guiding && key !== widgetKey;
  if (!now && key === widgetKey) return;
  if (!now && moving && widgetCount !== null && Date.now() - widgetSentAt < WIDGET_INTERVAL_MS) return;
  widgetBusy = true;
  try {
    // The first time only asks whether there is a widget at all.
    const picture = guiding && widgetCount && map && (floating || document.hidden) ? await map.snapshot() : null;
    const image = picture ? picture.slice(picture.indexOf(',') + 1) : '';
    // An answer that never comes (the app is still starting) must not leave the widget waiting for ever.
    const late = new Promise((_, reject) => setTimeout(reject, WIDGET_TIMEOUT_MS));
    widgetCount = await Promise.race([invoke('missions_widget', { state: { ...state, image } }), late]);
    widgetKey = key;
    widgetSentAt = Date.now();
  } catch {
    // It did not get through: the next change tries again.
  } finally {
    widgetBusy = false;
  }
}

// A widget may have been added, or removed, while the app was not in front.
document.addEventListener('visibilitychange', () => {
  if (widgetCount === 0) widgetCount = null;
  drawWidget(true);
});
// A tap on the widget.
onNotification('missions', () => openMissions());

/** Where the traveller is drawn: on the route line while close to it, on the raw position otherwise. */
function traveller() {
  const { fix, progress } = nav;
  if (!fix) return null;
  if (!progress) return { ...fix, bearing: 0 };
  // A tapped position is exact: in manual mode the traveller stands right where the tap was.
  const onRoute = positionSource !== 'manual' && progress.distanceFromRouteMeters <= SNAP_TO_ROUTE_METERS;
  return { ...(onRoute ? progress.snapped : fix), bearing: progress.bearing };
}

/** Clockwise rotation of the "straight ahead" arrow for each turn shape. */
const ARROW_ROTATION = {
  depart: 0,
  straight: 0,
  'slight-right': 45,
  right: 90,
  'sharp-right': 135,
  uturn: 180,
  'sharp-left': -135,
  left: -90,
  'slight-left': -45,
};

function maneuverIcon(kind) {
  const rotation = ARROW_ROTATION[kind];
  let shape = '<path d="M12 21V4"/><path d="m5 11 7-7 7 7"/>';
  if (kind === 'arrive') shape = '<path d="M4 22V4"/><path d="M4 4h13l-2.5 4.5L17 13H4"/>';
  if (kind === 'roundabout') shape = '<circle cx="12" cy="12" r="6"/><path d="M12 2v4"/><path d="m9 4 3-3 3 3"/>';
  const style = rotation === undefined ? '' : ` style="transform:rotate(${rotation}deg)"`;
  return `<svg class="ms-hud-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${style}>${shape}</svg>`;
}

/** What the guidance overlay is built for: it is only rebuilt when this changes, so its buttons stay put. */
let hudKey = '';

/** The overlay shown during guidance: next manoeuvre on top, trip summary below. */
function drawHud() {
  const hud = $('#ms-hud');
  hud.hidden = !isNavigating();
  if (!isNavigating()) {
    hudKey = '';
    return;
  }
  const title = esc(findMission(board(), nav.missionId)?.title ?? '');
  const { status, route, progress } = nav;
  const guiding = status === 'navigating' && route && progress;
  const key = `${status}:${nav.error}:${!!guiding}:${positionSource}`;
  if (key !== hudKey) {
    hudKey = key;
    if (status === 'error') {
      hud.innerHTML = `
        <div class="ms-hud-banner"><p class="ms-error">${esc(t(`missions.nav.error.${nav.error ?? 'network'}`))}</p></div>
        <div class="ms-hud-footer">
          <button type="button" class="ghost" data-nav="end">${esc(t('missions.nav.close'))}</button>
          <button type="button" class="primary" data-nav="retry">${esc(t('missions.nav.retry'))}</button>
        </div>`;
    } else if (status === 'arrived') {
      hud.innerHTML = `
        <div class="ms-hud-banner">${maneuverIcon('arrive')}<div><p class="ms-hud-distance">${esc(t('missions.nav.arrived'))}</p><p>${title}</p></div></div>
        <div class="ms-hud-footer">
          <button type="button" class="ghost" data-nav="end">${esc(t('missions.nav.close'))}</button>
          <button type="button" class="primary" data-nav="complete">${esc(t('missions.mark_done'))}</button>
        </div>`;
    } else if (!guiding) {
      hud.innerHTML = `
        <div class="ms-hud-banner"><span class="ms-spinner"></span><p>${esc(t(status === 'locating' ? 'missions.nav.locating' : 'missions.nav.routing'))}</p></div>
        <div class="ms-hud-footer"><strong class="grow">${title}</strong><button type="button" class="danger" data-nav="end">${esc(t('missions.nav.end'))}</button></div>`;
    } else {
      hud.innerHTML = `
        <div class="ms-hud-banner"><span id="ms-hud-icon"></span><div><p class="ms-hud-distance" id="ms-hud-distance"></p><p id="ms-hud-instruction"></p></div></div>
        ${positionSource === 'manual' ? `<p class="ms-hud-hint">${esc(t('missions.dev.manual_hint'))}</p>` : ''}
        <div class="ms-hud-footer">
          <div class="grow"><strong id="ms-hud-summary"></strong><p class="sub" id="ms-hud-sub"></p></div>
          <button type="button" class="icon-btn" data-nav="rotate" id="ms-hud-rotate" aria-pressed="${rotate}" title="${esc(t('missions.nav.rotate'))}" aria-label="${esc(t('missions.nav.rotate'))}">
            <svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36Z"/></svg>
          </button>
          <button type="button" class="icon-btn" data-nav="mute" id="ms-hud-mute"></button>
          <button type="button" class="danger" data-nav="end">${esc(t('missions.nav.end'))}</button>
        </div>`;
      drawMute();
    }
  }
  if (!guiding) return;
  const step = route.steps[progress.nextStepIndex];
  const iconBox = $('#ms-hud-icon');
  if (iconBox.dataset.kind !== (step?.kind ?? '')) {
    iconBox.dataset.kind = step?.kind ?? '';
    iconBox.innerHTML = step ? maneuverIcon(step.kind) : '';
  }
  // This runs on every position: only what changed is written, as writing a
  // text over the map makes it be drawn again.
  setText('#ms-hud-distance', formatDistance(progress.distanceToNextStepMeters));
  setText('#ms-hud-instruction', nav.rerouting ? t('missions.nav.rerouting') : (step?.instruction ?? ''));
  setText('#ms-hud-summary', `${formatDuration(progress.remainingSeconds)} · ${formatDistance(progress.remainingMeters)}`);
  const arrival = formatTime(new Date(Date.now() + progress.remainingSeconds * 1000));
  setText('#ms-hud-sub', `${findMission(board(), nav.missionId)?.title ?? ''} · ${t('missions.nav.arrival')} ${arrival}`);
}

function setText(selector, text) {
  const element = $(selector);
  if (element.textContent !== text) element.textContent = text;
}

function drawMute() {
  const button = $('#ms-hud-mute');
  if (!button) return;
  const muted = isVoiceMuted();
  const label = t(muted ? 'missions.nav.unmute' : 'missions.nav.mute');
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5Z"/>${
    muted ? '<path d="m22 9-6 6m0-6 6 6"/>' : '<path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>'
  }</svg>`;
}

$('#ms-hud').addEventListener('click', (ev) => {
  const act = ev.target.closest('[data-nav]')?.dataset.nav;
  if (act === 'end') endNavigation();
  else if (act === 'complete') completeNavigation();
  else if (act === 'retry') {
    const mission = findMission(board(), nav.missionId);
    if (mission) startMission(mission);
    else endNavigation();
  } else if (act === 'mute') {
    setVoiceMuted(!isVoiceMuted());
    drawMute();
  } else if (act === 'rotate') {
    rotate = !rotate;
    localStorage.setItem(ROTATE_STORAGE_KEY, rotate ? '1' : '0');
    $('#ms-hud-rotate').setAttribute('aria-pressed', String(rotate));
    drawMap();
  }
});

// ---------- the map ----------

function drawMap() {
  if (!map) return;
  const owner = board();
  const shown = panelMission();
  const guided = findMission(owner, nav.missionId);
  // Completed missions leave the map, except the one being looked at.
  const visible = (owner?.missions ?? []).filter((mission) => mission.status !== 'done' || mission.id === shown?.id);
  map.setPins(visible, guided?.id ?? shown?.id ?? null);
  map.setDraft(panel.kind === 'new-here' ? panel.place : panel.kind === 'edit' && form ? form.place : null);
  map.setRoute(nav.route?.path ?? null);
  map.setTraveller(traveller(), { follow: nav.status === 'navigating', rotate });
}

/** A line over the map when something is wrong: no map, or the shared list cannot sync. */
function drawNotice() {
  const owner = board();
  const problem = owner?.shared ? syncProblem() : null;
  let text = '';
  if (mapFailed) text = t('missions.map_failed');
  else if (owner?.denied) text = t('missions.sync.denied');
  else if (problem) text = t(`missions.sync.${problem}`);
  $('#ms-notice').textContent = text;
  $('#ms-notice').hidden = !text || isNavigating();
}

// Places of interest: the button on the map and its list of switches.
function drawPlaces() {
  const allOn = visiblePlaces.length === PLACE_CATEGORY_IDS.length;
  $('#ms-places-menu').innerHTML =
    `<label class="ms-places-row ms-places-all"><input type="checkbox" data-place="all"${allOn ? ' checked' : ''}><strong>${esc(t('missions.places.all'))}</strong></label>` +
    PLACE_CATEGORIES.map(
      (category) =>
        `<label class="ms-places-row"><input type="checkbox" data-place="${category.id}"${visiblePlaces.includes(category.id) ? ' checked' : ''}>` +
        `<span class="ms-places-swatch" style="background:${category.color}"></span>${esc(t(`missions.places.${category.id}`))}</label>`,
    ).join('');
}

$('#ms-places-btn').addEventListener('click', () => {
  const menu = $('#ms-places-menu');
  menu.hidden = !menu.hidden;
  $('#ms-places-btn').setAttribute('aria-expanded', String(!menu.hidden));
  if (!menu.hidden) drawPlaces();
});

$('#ms-places-menu').addEventListener('change', (ev) => {
  const id = ev.target.dataset.place;
  if (!id) return;
  if (id === 'all') visiblePlaces = ev.target.checked ? [...PLACE_CATEGORY_IDS] : [];
  else visiblePlaces = ev.target.checked ? [...visiblePlaces, id] : visiblePlaces.filter((other) => other !== id);
  saveVisibleCategories(visiblePlaces);
  map?.setPlaces(visiblePlaces);
  drawPlaces();
});

// ---------- drawing the panel ----------

const memberAvatar = (member) =>
  `<span class="avatar small ms-avatar" style="--hue:${memberHue(member.id)}" title="${esc(member.name)}">${esc(member.name.charAt(0).toUpperCase())}</span>`;

const rewardOf = (mission, owner) => mission.awardedPoints ?? effectiveReward(mission, owner.typeRewards);

/** "Every day" or "Every 7 days". */
const repeatText = (days) => (days === 1 ? t('missions.repeat.daily') : t('missions.repeat.every', { n: days }));

const typeName = (type) => (MISSION_TYPE_IDS.includes(type) ? t(`missions.type.${type}`) : t('missions.type.other'));

/**
 * Splits missions into calendar sections: overdue, today, tomorrow, one per
 * later day, and finally the completed ones.
 */
function groupMissions(missions, now = new Date()) {
  const today = startOfDay(now).getTime();
  const open = missions.filter((mission) => mission.status !== 'done').sort((a, b) => a.dueAt.localeCompare(b.dueAt));

  const groups = new Map();
  for (const mission of open) {
    const day = startOfDay(new Date(mission.dueAt)).getTime();
    let label;
    if (day < today) label = t('missions.agenda.overdue');
    else if (day === today) label = t('missions.agenda.today');
    else if (day === today + DAY_MS) label = t('missions.agenda.tomorrow');
    else label = formatDay(mission.dueAt);
    if (groups.has(label)) groups.get(label).push(mission);
    else groups.set(label, [mission]);
  }

  const completed = missions
    .filter((mission) => mission.status === 'done')
    .sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''))
    .slice(0, MAX_COMPLETED_SHOWN);
  if (completed.length > 0) groups.set(t('missions.agenda.completed'), completed);

  return [...groups].map(([label, grouped]) => ({ label, missions: grouped }));
}

function agendaHtml(owner) {
  const groups = groupMissions(owner.missions);
  const rows = (missions) =>
    missions
      .map((mission) => {
        const assignee = mission.assigneeId ? memberOf(owner, mission.assigneeId) : null;
        const checks = checkProgress(mission);
        const repeats = mission.repeatDays && mission.status !== 'done' ? `↻ ${repeatText(mission.repeatDays)}` : '';
        const details = [formatTime(mission.dueAt), repeats, checks.total ? `${checks.done}/${checks.total}` : '', mission.address].filter(Boolean).join(' · ');
        return `
          <li><button type="button" class="ms-row ms-row--${mission.status}" data-act="open" data-id="${esc(mission.id)}">
            ${typeBadge(mission.type)}
            <span class="ms-row-text"><span class="ms-row-title">${esc(mission.title)}</span><span class="sub">${esc(details)}</span></span>
            ${mission.status === 'active' ? `<span class="ms-tag">${esc(t('missions.status.active'))}</span>` : ''}
            <span class="ms-points">+${rewardOf(mission, owner)}</span>
            ${assignee ? memberAvatar(assignee) : ''}
          </button></li>`;
      })
      .join('');
  return `
    <header class="ms-panel-head">
      <h2>${esc(t('missions.agenda.title'))}</h2>
      <button type="button" class="primary small" data-act="new">${icon('plus')}${esc(t('missions.agenda.add'))}</button>
    </header>
    ${groups.length === 0 ? `<p class="sub ms-empty">${esc(t('missions.agenda.empty'))}</p>` : ''}
    ${groups.map((group) => `<div><h3 class="ms-group">${esc(group.label)}</h3><ul class="ms-list">${rows(group.missions)}</ul></div>`).join('')}`;
}

function typeGridHtml(owner, act, selected) {
  return `<div class="ms-type-grid">${MISSION_TYPE_IDS.map(
    (type) => `
      <button type="button" class="ms-type" data-act="${act}" data-type="${type}" aria-pressed="${type === selected}">
        ${typeBadge(type)}<span>${esc(t(`missions.type.${type}`))}</span><span class="ms-points">+${owner.typeRewards[type] ?? 0}</span>
      </button>`,
  ).join('')}</div>`;
}

function searchHtml() {
  return `
    <input type="search" data-keep="search" data-search autocomplete="off" placeholder="${esc(t('missions.form.search'))}" aria-label="${esc(t('missions.form.search'))}">
    ${
      results.length
        ? `<ul class="ms-results">${results.map((place, index) => `<li><button type="button" data-act="pick-place" data-index="${index}">${esc(place.label)}</button></li>`).join('')}</ul>`
        : ''
    }`;
}

const backButton = (act = 'back') => `<button type="button" class="ghost small" data-act="${act}">${icon('back')}${esc(t('missions.back'))}</button>`;

function checksHtml(mission) {
  const checks = mission.checks || [];
  const done = mission.status === 'done';
  if (done && !checks.length) return '';
  const { done: ticked, total } = checkProgress(mission);
  return `
    <section class="ms-checks">
      <h3>${esc(t('missions.checks.title'))}${total ? ` <span class="sub">${ticked}/${total}</span>` : ''}</h3>
      ${
        checks.length
          ? `<ul>${checks
              .map(
                (check) => `
                <li class="${check.done ? 'ms-check-done' : ''}">
                  <label><input type="checkbox" data-act="check-toggle" data-check="${esc(check.id)}"${check.done ? ' checked' : ''}${done ? ' disabled' : ''}><span>${esc(check.text)}</span></label>
                  ${done ? '' : `<button type="button" class="icon-btn small subtle" data-act="check-remove" data-check="${esc(check.id)}" title="${esc(t('missions.checks.remove'))}" aria-label="${esc(t('missions.checks.remove'))}">${icon('close')}</button>`}
                </li>`,
              )
              .join('')}</ul>`
          : `<p class="sub">${esc(t('missions.checks.empty'))}</p>`
      }
      ${
        done
          ? ''
          : `<form data-form="check" class="ms-check-add">
              <input data-keep="check" maxlength="${MAX_CHECK_TEXT}" autocomplete="off" placeholder="${esc(t('missions.checks.add'))}" aria-label="${esc(t('missions.checks.add'))}">
              <button type="submit" class="ghost small">${icon('plus')}</button>
            </form>`
      }
    </section>`;
}

function segmented(values, selected, act, attr, label) {
  return `<div class="ms-segmented" role="radiogroup">${values
    .map((value) => `<button type="button" role="radio" aria-checked="${value === selected}" data-act="${act}" data-${attr}="${value}">${esc(label(value))}</button>`)
    .join('')}</div>`;
}

function photosHtml() {
  if (!photos.list.length) return '';
  // Each photo links to its Commons page, which credits the author and states the licence.
  return `
    <figure class="ms-photos">
      <div class="ms-photos-strip">${photos.list
        .map((photo, index) => `<button type="button" data-act="photo" data-index="${index}" title="${esc(photo.title)}"><img src="${esc(photo.thumbnailUrl)}" alt="${esc(photo.title)}" loading="lazy"></button>`)
        .join('')}</div>
      <figcaption class="sub">${esc(t('missions.photos'))}</figcaption>
    </figure>`;
}

function detailHtml(owner, mission) {
  const isDone = mission.status === 'done';
  const name = (id) => memberOf(owner, id)?.name;
  return `
    <header class="ms-panel-head">
      ${backButton()}
      ${mission.status !== 'pending' ? `<span class="ms-tag">${esc(t(`missions.status.${mission.status}`))}</span>` : ''}
    </header>
    <div class="ms-title">${typeBadge(mission.type)}<h2>${esc(mission.title)}</h2><span class="ms-points large">+${rewardOf(mission, owner)}</span></div>
    <div id="ms-photos">${photosHtml()}</div>
    <dl class="ms-facts">
      <dt>${esc(t('missions.form.when'))}</dt><dd>${esc(formatDay(mission.dueAt))}, ${esc(formatTime(mission.dueAt))}</dd>
      ${mission.repeatDays ? `<dt>${esc(t('missions.repeat.label'))}</dt><dd>${esc(repeatText(mission.repeatDays))}</dd>` : ''}
      ${mission.address ? `<dt>${esc(t('missions.form.where'))}</dt><dd>${esc(mission.address)}</dd>` : ''}
      <dt>${esc(t('missions.form.assignee'))}</dt><dd>${esc((mission.assigneeId && name(mission.assigneeId)) || t('missions.anyone'))}</dd>
      ${isDone ? `<dt>${esc(t('missions.earned_by'))}</dt><dd>${esc((mission.completedBy && name(mission.completedBy)) || '—')}</dd>` : ''}
      ${mission.note ? `<dt>${esc(t('missions.form.note'))}</dt><dd class="ms-note">${esc(mission.note)}</dd>` : ''}
    </dl>
    ${checksHtml(mission)}
    ${
      isDone
        ? ''
        : `
      ${segmented(TRAVEL_MODES, travelMode, 'mode', 'mode', (mode) => t(`missions.mode.${mode}`))}
      ${
        devMode()
          ? `<div class="ms-dev"><span class="sub">${esc(t('missions.dev.position'))}</span>
               ${segmented(POSITION_SOURCES, positionSource, 'source', 'source', (source) => t(`missions.dev.source.${source}`))}
               ${positionSource !== 'gps' ? `<p class="sub">${esc(t('missions.dev.origin_hint'))}</p>` : ''}</div>`
          : ''
      }
      <button type="button" class="primary ms-start" data-act="start">${esc(t('missions.start'))}</button>`
    }
    <div class="ms-actions">
      <button type="button" class="ghost" data-act="${isDone ? 'reopen' : 'done'}">${esc(t(isDone ? 'missions.reopen' : 'missions.mark_done'))}</button>
      <button type="button" class="ghost" data-act="edit">${esc(t('missions.edit'))}</button>
      <button type="button" class="danger" data-act="delete">${esc(t('missions.delete'))}</button>
    </div>`;
}

const DAYS_OFFERED = 7;
const TIMES_OFFERED = ['09:00', '12:00', '15:00', '18:00', '21:00'];

/**
 * Date and time as two rows of one-tap choices: the next seven days and a few
 * common times, each with a small input at the end for anything else.
 */
function whenHtml(value) {
  const current = new Date(value);
  const selectedDay = startOfDay(current);
  const selectedTime = timeOf(current);
  const today = startOfDay(new Date());
  const days = Array.from({ length: DAYS_OFFERED }, (_, offset) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset));
  const isOffered = days.some((day) => day.getTime() === selectedDay.getTime());
  const dayLabel = (day, offset) => (offset === 0 ? t('missions.agenda.today') : offset === 1 ? t('missions.agenda.tomorrow') : formatWeekday(day));
  return `
    <div class="ms-when">
      <div class="ms-chips">
        ${/* A date outside the offered week (overdue, or far ahead) gets its own chip. */ ''}
        ${isOffered ? '' : `<button type="button" class="ms-chip" aria-pressed="true">${esc(formatShortDate(selectedDay))}</button>`}
        ${days
          .map(
            (day, offset) =>
              `<button type="button" class="ms-chip" data-act="when-day" data-day="${dateInputValue(day)}" aria-pressed="${day.getTime() === selectedDay.getTime()}">${esc(dayLabel(day, offset))}</button>`,
          )
          .join('')}
        <input type="date" class="ms-chip" data-when="date" aria-label="${esc(t('missions.when.other_date'))}" value="${dateInputValue(selectedDay)}">
      </div>
      <div class="ms-chips">
        ${TIMES_OFFERED.map((time) => `<button type="button" class="ms-chip" data-act="when-time" data-time="${time}" aria-pressed="${time === selectedTime}">${time}</button>`).join('')}
        <input type="time" class="ms-chip" data-when="time" aria-label="${esc(t('missions.when.other_time'))}" value="${selectedTime}">
      </div>
    </div>`;
}

/** The step of the form that chooses the place: the map is in view, to tap on it. */
function pickPlaceHtml() {
  return `
    <header class="ms-panel-head"><h2>${esc(t('missions.form.where'))}</h2>
      <button type="button" class="primary small" data-act="pick-done">${esc(t('missions.form.place_done'))}</button></header>
    <div class="field">${searchHtml()}</div>
    <p class="ms-location">${esc(form.place.label || t('missions.form.location_set'))}</p>`;
}

function formHtml(owner) {
  return `
    <form data-form="mission" class="ms-form">
      <header class="ms-panel-head ms-form-head">
        <button type="button" class="icon-btn" data-act="cancel-edit" title="${esc(t('missions.back'))}" aria-label="${esc(t('missions.back'))}">${icon('back')}</button>
        <h2 class="grow">${esc(t('missions.form.edit_title'))}</h2>
      </header>
      <label class="field"><span>${esc(t('missions.form.title'))}</span>
        <input data-keep="title" data-field="title" maxlength="${MAX_TITLE}" required value="${esc(form.title)}"></label>
      <div class="field"><span>${esc(t('missions.form.type'))}</span>${typeGridHtml(owner, 'form-type', form.type)}</div>
      <div class="field"><span>${esc(t('missions.form.when'))}</span>${whenHtml(form.dueAt)}</div>
      <div class="field"><span>${esc(t('missions.form.where'))}</span>
        ${searchHtml()}
        <p class="ms-location">${esc(form.place.label || t('missions.form.location_set'))}</p>
        <button type="button" class="ghost small ms-pick-map" data-act="pick-map">${icon('pin')}${esc(t('missions.form.pick_on_map'))}</button></div>
      <div class="ms-field-row">
        <label class="field"><span>${esc(t('missions.form.assignee'))}</span>
          <select data-keep="assignee" data-field="assigneeId">
            <option value="">${esc(t('missions.anyone'))}</option>
            ${owner.members.map((member) => `<option value="${esc(member.id)}"${member.id === form.assigneeId ? ' selected' : ''}>${esc(member.name)}</option>`).join('')}
          </select></label>
        <label class="field"><span>${esc(t('missions.form.reward'))}</span>
          <input data-keep="reward" data-field="reward" type="number" inputmode="numeric" min="0" max="${MAX_REWARD}" step="1" value="${esc(form.reward)}"
            placeholder="${esc(t('missions.form.reward_auto', { points: owner.typeRewards[form.type] ?? 0 }))}"></label>
      </div>
      <label class="field"><span>${esc(t('missions.form.repeat'))}</span>
        <input data-keep="repeat" data-field="repeat" type="number" inputmode="numeric" min="1" max="${MAX_REPEAT_DAYS}" step="1" value="${esc(form.repeat)}"
          placeholder="${esc(t('missions.form.repeat_never'))}">
        <small class="sub">${esc(t('missions.form.repeat_hint'))}</small></label>
      <label class="field"><span>${esc(t('missions.form.note'))}</span>
        <textarea data-keep="note" data-field="note" maxlength="${MAX_NOTE}" rows="2">${esc(form.note)}</textarea></label>
      <div class="ms-actions">
        <button type="button" class="ghost" data-act="cancel-edit">${esc(t('btn.cancel'))}</button>
        <button type="submit" class="primary">${esc(t('missions.form.save'))}</button>
      </div>
    </form>`;
}

function rewardsHtml(owner) {
  const points = pointsByMember(owner.missions);
  const ranking = [...owner.members].sort((a, b) => (points.get(b.id) ?? 0) - (points.get(a.id) ?? 0));
  return `
    <header class="ms-panel-head">${backButton()}</header>
    <h2>${esc(t('missions.rewards.scoreboard'))}</h2>
    <ol class="ms-scoreboard">${ranking
      .map((member) => `<li>${memberAvatar(member)}<span class="grow">${esc(member.name)}</span><strong class="ms-points large">${points.get(member.id) ?? 0}</strong></li>`)
      .join('')}</ol>
    ${owner.shared ? `<p class="sub">${esc(t('missions.rewards.local_hint'))}</p>` : ''}
    <h2>${esc(t('missions.rewards.per_type'))}</h2>
    <p class="sub">${esc(t('missions.rewards.per_type_hint'))}</p>
    <ul class="ms-reward-list">${MISSION_TYPE_IDS.map(
      (type) => `
        <li>${typeBadge(type)}<label class="grow" for="ms-reward-${type}">${esc(t(`missions.type.${type}`))}</label>
          <input id="ms-reward-${type}" data-keep="reward-${type}" data-reward="${type}" type="number" inputmode="numeric" min="0" max="${MAX_REWARD}" step="1" value="${owner.typeRewards[type] ?? 0}"></li>`,
    ).join('')}</ul>`;
}

function boardsHtml(owner) {
  const openCount = (b) => b.missions.filter((mission) => mission.status !== 'done').length;
  return `
    <header class="ms-panel-head">${backButton()}</header>
    <h2>${esc(t('missions.boards.title'))}</h2>
    <ul class="ms-list">${boards()
      .map(
        (b) => `
        <li><button type="button" class="ms-row" data-act="select-board" data-id="${esc(b.id)}" aria-current="${b.id === owner.id}">
          <span class="ms-board-icon">${icon(b.shared ? 'globe' : 'lock')}</span>
          <span class="ms-row-text"><span class="ms-row-title">${esc(b.name)}</span>
            <span class="sub">${esc(t('missions.boards.open_count', { n: openCount(b) }))} · ${esc(t(b.shared ? 'missions.boards.shared' : 'missions.boards.local'))}</span></span>
          ${b.id === owner.id ? icon('check') : ''}
        </button></li>`,
      )
      .join('')}</ul>
    <form data-form="new-board" class="ms-inline-form">
      <input data-keep="new-board" maxlength="60" autocomplete="off" placeholder="${esc(t('missions.boards.new'))}" aria-label="${esc(t('missions.boards.new'))}">
      <button type="submit" class="ghost small">${icon('plus')}</button>
    </form>

    <h2>${esc(t('missions.boards.this'))}</h2>
    <form data-form="rename" class="ms-inline-form">
      <input data-keep="rename" maxlength="60" autocomplete="off" value="${esc(owner.name)}" aria-label="${esc(t('missions.boards.name'))}">
      <button type="submit" class="ghost small">${esc(t('missions.form.save'))}</button>
    </form>
    <ul class="ms-members">${owner.members
      .map((member) => `<li>${memberAvatar(member)}<span>${esc(member.name)}${member.id === myId() ? ` <span class="sub">${esc(t('missions.boards.you'))}</span>` : ''}</span></li>`)
      .join('')}</ul>
    <div class="ms-actions">
      <button type="button" class="primary" data-act="invite">${esc(t('missions.boards.invite'))}</button>
      <button type="button" class="danger" data-act="leave">${esc(t(owner.shared ? 'missions.boards.leave' : 'missions.boards.delete'))}</button>
    </div>
    <p class="sub">${esc(t(owner.shared ? 'missions.boards.shared_hint' : 'missions.boards.local_hint'))}</p>
    ${
      // The Android app only: nowhere else is there a home screen to put it on.
      app.settings?.mobile && !app.settings?.web
        ? `<h2>${esc(t('missions.widget.title'))}</h2>
           <p class="sub">${esc(t('missions.widget.hint'))}</p>
           <div class="ms-actions"><button type="button" class="ghost" data-act="widget">${esc(t('missions.widget.add'))}</button></div>`
        : ''
    }`;
}

function panelHtml(owner) {
  const mission = panelMission();
  switch (panel.kind) {
    case 'new-type':
      return `
        <header class="ms-panel-head"><h2>${esc(t('missions.new.pick_type'))}</h2>
          <button type="button" class="ghost small" data-act="back">${esc(t('btn.cancel'))}</button></header>
        ${typeGridHtml(owner, 'pick-type')}`;
    case 'new-place':
      return `
        <header class="ms-panel-head">${backButton('back-type')}</header>
        <div class="ms-title">${typeBadge(panel.type)}<h2>${esc(t(`missions.type.${panel.type}`))}</h2></div>
        <p class="ms-callout">${esc(t('missions.new.tap_map'))}</p>
        <div class="field">${searchHtml()}</div>`;
    case 'new-here':
      return `
        <header class="ms-panel-head"><h2>${esc(t('missions.new.here'))}</h2>
          <button type="button" class="ghost small" data-act="back">${esc(t('btn.cancel'))}</button></header>
        ${panel.place.label ? `<p class="sub">${esc(panel.place.label)}</p>` : ''}
        ${typeGridHtml(owner, 'pick-type-here')}`;
    case 'rewards':
      return rewardsHtml(owner);
    case 'boards':
      return boardsHtml(owner);
    case 'edit':
      if (mission && form) return pickingPlace ? pickPlaceHtml() : formHtml(owner);
      break;
    case 'detail':
      if (mission) return detailHtml(owner, mission);
      break;
  }
  return agendaHtml(owner);
}

let lastHtml = '';
let lastPanelKey = '';

function render() {
  reviewAutoComplete();
  if (!isOpen()) {
    drawBadge();
    return;
  }
  const owner = board();
  if (!owner) return;
  // The mission on screen was deleted by someone else: back to the agenda.
  if ((panel.kind === 'detail' || panel.kind === 'edit') && !panelMission()) {
    panel = { kind: 'agenda' };
    form = null;
  }

  // Header: the list (tap to change it) and this member's points.
  $('#ms-board-name').textContent = owner.name;
  const others = owner.members.filter((member) => member.id !== myId()).map((member) => member.name);
  $('#ms-board-sub').textContent = !owner.shared
    ? t('missions.boards.local')
    : others.length
      ? t('missions.boards.with', { names: others.join(', ') })
      : t('missions.boards.waiting');
  $('#ms-points-count').textContent = pointsByMember(owner.missions).get(myId()) ?? 0;

  // The form is a screen of its own on a phone (see missions.css).
  const editing = panel.kind === 'edit' && !pickingPlace;
  if (editing !== screen.classList.contains('editing')) {
    screen.classList.toggle('editing', editing);
    map?.resize();
  }

  const html = panelHtml(owner);
  if (html !== lastHtml) {
    lastHtml = html;
    // Carry over what is being typed, the focus and (on the same panel) the scroll.
    const kept = new Map($$('[data-keep]', panelEl).map((el) => [el.dataset.keep, el.value]));
    const active = document.activeElement;
    const focused = panelEl.contains(active) ? { key: active.dataset.keep, start: active.selectionStart, end: active.selectionEnd } : null;
    const panelKey = `${owner.id}:${panel.kind}:${panel.id ?? ''}:${pickingPlace}`;
    const scroll = panelKey === lastPanelKey ? panelEl.scrollTop : 0;
    panelEl.innerHTML = html;
    if (panelKey === lastPanelKey) {
      for (const el of $$('[data-keep]', panelEl)) {
        // Fields of the mission form are drawn from `form`; the rest keep what they had.
        if (!el.dataset.field && !el.dataset.reward && kept.has(el.dataset.keep)) el.value = kept.get(el.dataset.keep);
      }
      if (focused?.key) {
        const el = $(`[data-keep="${focused.key}"]`, panelEl);
        if (el) {
          el.focus({ preventScroll: true });
          try {
            if (focused.start != null) el.setSelectionRange(focused.start, focused.end);
          } catch {
            // Not a text field (a number box, a select): nothing to restore.
          }
        }
      }
    }
    panelEl.scrollTop = scroll;
    lastPanelKey = panelKey;
  }

  loadPhotos();
  drawMap();
  drawNotice();
  drawBadge();
}

/** Looks for photos near the mission on screen and shows them when they arrive. */
function loadPhotos() {
  const mission = panel.kind === 'detail' ? panelMission() : null;
  const key = mission ? `${mission.lat},${mission.lng}` : '';
  if (key === photos.key) return;
  photos = { key, list: [] };
  if (!mission) return;
  fetchPlacePhotos(mission).then((list) => {
    if (photos.key !== key || !list.length) return;
    photos = { key, list };
    render();
  });
}

/** The count on the home button: open missions due today or overdue. */
function drawBadge() {
  const count = dueCount();
  $('#missions-badge').textContent = count;
  $('#missions-badge').hidden = count === 0;
}

// ---------- what the panel does ----------

function confirm(text, okLabel) {
  return new Promise((resolve) => {
    const dialog = $('#ms-confirm');
    $('#ms-confirm-text').textContent = text;
    $('#ms-confirm-ok').textContent = okLabel;
    dialog.returnValue = '';
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
    dialog.showModal();
  });
}
$('#ms-confirm-ok').addEventListener('click', () => $('#ms-confirm').close('ok'));
$('#ms-confirm-cancel').addEventListener('click', () => $('#ms-confirm').close());

panelEl.addEventListener('click', async (ev) => {
  const target = ev.target.closest('[data-act]');
  if (!target || !panelEl.contains(target)) return;
  const owner = board();
  const mission = panelMission();
  const { act } = target.dataset;
  switch (act) {
    case 'back':
      show({ kind: 'agenda' });
      break;
    case 'new':
      show({ kind: 'new-type' });
      break;
    case 'open':
      showMission(findMission(owner, target.dataset.id));
      break;
    case 'pick-type':
      show({ kind: 'new-place', type: target.dataset.type });
      break;
    case 'back-type':
      show({ kind: 'new-type' });
      break;
    case 'pick-type-here':
      addMission(target.dataset.type, panel.place);
      break;
    case 'pick-place': {
      const place = results[Number(target.dataset.index)];
      if (!place) break;
      if (panel.kind === 'new-place') {
        addMission(panel.type, place);
      } else if (form) {
        form.place = place;
        results = [];
        const box = $('[data-search]', panelEl);
        if (box) box.value = '';
        render();
        map?.focus(place);
      }
      break;
    }
    case 'photo': {
      const photo = photos.list[Number(target.dataset.index)];
      if (photo) invoke('open_photo_page', { url: photo.pageUrl }).catch(() => {});
      break;
    }
    case 'mode':
      travelMode = target.dataset.mode;
      localStorage.setItem(TRAVEL_MODE_STORAGE_KEY, travelMode);
      render();
      break;
    case 'source':
      positionSource = target.dataset.source;
      render();
      break;
    case 'start':
      if (mission) startMission(mission);
      break;
    case 'done':
      if (mission) completeMission(mission);
      break;
    case 'reopen':
      if (mission) updateMission(owner, mission.id, { status: 'pending' });
      break;
    case 'edit':
      if (mission) editMission(mission);
      break;
    case 'delete':
      if (mission && (await confirm(t('missions.delete_confirm', { title: mission.title }), t('missions.delete')))) {
        deleteMission(owner, mission.id);
        show({ kind: 'agenda' });
      }
      break;
    case 'check-toggle':
      if (mission) tickCheck(owner, mission, target.dataset.check);
      break;
    case 'check-remove':
      if (mission) removeCheck(owner, mission.id, target.dataset.check);
      break;
    case 'cancel-edit':
      showMission(mission);
      break;
    case 'pick-map':
      setPickingPlace(true);
      break;
    case 'pick-done':
      setPickingPlace(false);
      break;
    case 'form-type':
      form.type = target.dataset.type;
      render();
      break;
    case 'when-day':
      form.dueAt = combine(new Date(`${target.dataset.day}T00:00`), timeOf(new Date(form.dueAt)));
      render();
      break;
    case 'when-time':
      form.dueAt = combine(startOfDay(new Date(form.dueAt)), target.dataset.time);
      render();
      break;
    case 'select-board':
      selectBoard(target.dataset.id);
      show({ kind: 'agenda' });
      syncAll();
      break;
    case 'invite':
      inviteFromBoard(owner);
      break;
    case 'widget':
      // The launcher shows its own dialog; if it has none, say how to do it by hand.
      if (!(await invoke('missions_widget_pin').catch(() => false))) toast(t('missions.widget.manual'));
      break;
    case 'leave':
      if (await confirm(t(owner.shared ? 'missions.boards.leave_confirm' : 'missions.boards.delete_confirm', { name: owner.name }), t(owner.shared ? 'missions.boards.leave' : 'missions.boards.delete'))) {
        // The list is gone from here at once; telling the server can take a while.
        const leaving = leaveBoard(owner);
        if (!boards().length) createBoard(t('missions.default_list'));
        show({ kind: 'agenda' });
        await leaving;
      }
      break;
  }
});

panelEl.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const owner = board();
  const kind = ev.target.dataset.form;
  if (kind === 'check') {
    const input = $('[data-keep="check"]', ev.target);
    const mission = panelMission();
    if (mission && addCheck(owner, mission.id, input.value)) {
      // The panel was redrawn with what was typed: clear it for the next item.
      const fresh = $('[data-keep="check"]', panelEl);
      if (fresh) {
        fresh.value = '';
        fresh.focus({ preventScroll: true });
      }
    }
  } else if (kind === 'mission') {
    const mission = panelMission();
    if (!mission || !form) return;
    const reward = form.reward === '' ? null : Number(form.reward);
    const repeat = form.repeat === '' ? null : Number(form.repeat);
    const saved = updateMission(owner, mission.id, {
      title: form.title.trim() || mission.title,
      type: form.type,
      dueAt: form.dueAt,
      assigneeId: form.assigneeId || null,
      reward: Number.isInteger(reward) && reward >= 0 && reward <= MAX_REWARD ? reward : null,
      note: form.note,
      repeatDays: Number.isInteger(repeat) && repeat >= 1 && repeat <= MAX_REPEAT_DAYS ? repeat : null,
      lat: form.place.lat,
      lng: form.place.lng,
      // The place was not moved: keep its address, which may have been looked up since the form opened.
      address: form.place.label || (form.place.lat === mission.lat && form.place.lng === mission.lng ? mission.address : ''),
    });
    showMission(saved);
  } else if (kind === 'new-board') {
    const name = $('[data-keep="new-board"]', ev.target).value.trim();
    if (!name) return;
    createBoard(name);
    show({ kind: 'agenda' });
  } else if (kind === 'rename') {
    renameBoard(owner, $('[data-keep="rename"]', ev.target).value);
    toast(t('missions.boards.renamed'));
    render();
  }
});

// Enter in the place search picks nothing: it must not save the form around it.
panelEl.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && ev.target.dataset.search !== undefined) ev.preventDefault();
});

const SEARCH_DEBOUNCE_MS = 350;
const MIN_SEARCH_LENGTH = 3;

panelEl.addEventListener('input', (ev) => {
  const el = ev.target;
  if (el.dataset.field && form) {
    form[el.dataset.field] = el.value;
    return;
  }
  // Place search: results appear as the user types, after a short pause.
  if (el.dataset.search !== undefined) {
    clearTimeout(searchTimer);
    searchAbort?.abort();
    const text = el.value.trim();
    if (text.length < MIN_SEARCH_LENGTH) {
      if (results.length) {
        results = [];
        render();
      }
      return;
    }
    searchAbort = new AbortController();
    const { signal } = searchAbort;
    searchTimer = setTimeout(() => {
      // Results close to what the map shows come first.
      const near = map?.getCenter() ?? { lat: 0, lng: 0 };
      searchPlaces(text, near, signal)
        .then((found) => {
          results = found;
          render();
        })
        .catch(() => {});
    }, SEARCH_DEBOUNCE_MS);
  }
});

panelEl.addEventListener('change', (ev) => {
  const el = ev.target;
  if (el.dataset.field && form) {
    form[el.dataset.field] = el.value;
    // The assignee is part of what the form draws: keep it in step.
    if (el.dataset.field === 'assigneeId') render();
  } else if (el.dataset.when && form && el.value) {
    const current = new Date(form.dueAt);
    form.dueAt = el.dataset.when === 'date' ? combine(new Date(`${el.value}T00:00`), timeOf(current)) : combine(startOfDay(current), el.value);
    render();
  } else if (el.dataset.reward) {
    // Saves a type's reward when its box holds a valid number.
    const reward = Number(el.value);
    if (el.value !== '' && Number.isInteger(reward) && reward >= 0 && reward <= MAX_REWARD) setTypeReward(board(), el.dataset.reward, reward);
    else el.value = board().typeRewards[el.dataset.reward] ?? 0;
  }
});

// ---------- checklist ----------

/**
 * Ticks or unticks an item of the checklist. Called straight from a click, so
 * sound is allowed. A tick is heard and seen; the one that fills the list
 * offers to complete the mission.
 */
function tickCheck(owner, mission, checkId) {
  primeSounds();
  const updated = toggleCheck(owner, mission.id, checkId);
  if (!updated?.checks.find((check) => check.id === checkId)?.done) return;
  const { done, total } = checkProgress(updated);
  playCheck(done);
  // The panel was drawn again with the item ticked: animate that row.
  render();
  const row = $$('[data-act="check-toggle"]', panelEl).find((el) => el.dataset.check === checkId)?.closest('li');
  row?.classList.add('ms-check-ticked');
  if (done === total && updated.status !== 'done') startAutoComplete(updated);
}

/** How long a mission with everything ticked waits before completing itself. */
const AUTO_COMPLETE_MS = 3000;
/** The mission about to complete itself, if any: `{ missionId, timers }`. */
let autoComplete = null;

/** The mission, while it is open with a checklist that is all ticked. */
function readyToComplete(missionId) {
  const mission = findMission(board(), missionId);
  if (!mission || mission.status === 'done') return null;
  const { done, total } = checkProgress(mission);
  return total > 0 && done === total ? mission : null;
}

/**
 * Everything on the list is ticked: a ring fills for a few seconds and then the
 * mission is completed. "Cancel" leaves it open, to be closed by hand.
 */
function startAutoComplete(mission) {
  cancelAutoComplete();
  const box = $('#ms-autodone');
  const seconds = Math.round(AUTO_COMPLETE_MS / 1000);
  box.style.setProperty('--ms-autodone-time', `${AUTO_COMPLETE_MS}ms`);
  box.innerHTML = `
    <div class="ms-autodone-card">
      <div class="ms-autodone-ring">
        <svg viewBox="0 0 64 64" aria-hidden="true"><circle class="track" cx="32" cy="32" r="28"/><circle class="fill" cx="32" cy="32" r="28" pathLength="100"/></svg>
        <span id="ms-autodone-count">${seconds}</span>
      </div>
      <p class="ms-autodone-title">${esc(t('missions.autodone.title'))}</p>
      <p class="sub">${esc(t('missions.autodone.sub', { title: mission.title }))}</p>
      <button type="button" class="ghost" id="ms-autodone-cancel">${esc(t('btn.cancel'))}</button>
    </div>`;
  box.hidden = false;
  const timers = [];
  for (let left = seconds - 1; left >= 1; left--) {
    timers.push(setTimeout(() => ($('#ms-autodone-count').textContent = left), AUTO_COMPLETE_MS - left * 1000));
  }
  timers.push(setTimeout(finishAutoComplete, AUTO_COMPLETE_MS));
  autoComplete = { missionId: mission.id, timers };
}

function cancelAutoComplete() {
  if (!autoComplete) return;
  autoComplete.timers.forEach(clearTimeout);
  autoComplete = null;
  $('#ms-autodone').hidden = true;
}

/** Something changed: the countdown only goes on while its mission is still open and all ticked. */
function reviewAutoComplete() {
  if (autoComplete && !(isOpen() && readyToComplete(autoComplete.missionId))) cancelAutoComplete();
}

function finishAutoComplete() {
  const mission = autoComplete && readyToComplete(autoComplete.missionId);
  cancelAutoComplete();
  if (!mission) return;
  if (isNavigating() && nav.missionId === mission.id) completeNavigation();
  else completeMission(mission);
}

$('#ms-autodone').addEventListener('click', (ev) => {
  if (ev.target.closest('#ms-autodone-cancel')) cancelAutoComplete();
});

// ---------- mission complete ----------

/** How long the celebration stays before leaving by itself. A tap dismisses it sooner. */
const CELEBRATION_MS = 4200;
let celebrationTimers = [];

/**
 * Full-screen celebration shown when a mission is completed. The points count
 * up one step per coin, in time with the coin sounds (see sounds.js).
 */
function celebrate(owner, mission) {
  const box = $('#ms-complete');
  const points = mission.awardedPoints ?? 0;
  const earner = memberOf(owner, mission.completedBy)?.name ?? '';
  const total = pointsByMember(owner.missions).get(mission.completedBy) ?? 0;
  const { coins, coinsStartMs, coinIntervalMs } = completionTiming(points);
  box.innerHTML = `
    <div class="ms-complete-banner">
      <p class="ms-complete-heading">${esc(t('missions.complete.title'))}</p>
      <p class="ms-complete-mission">${esc(mission.title)}</p>
      <p class="ms-complete-points"><span class="ms-complete-coin"></span><span id="ms-complete-count">+0</span></p>
      <p class="ms-complete-total">${esc(t('missions.complete.total', { name: earner, points: total }))}</p>
    </div>`;
  box.hidden = false;
  dismissCelebration(false);
  for (let coin = 0; coin < coins; coin++) {
    celebrationTimers.push(
      setTimeout(() => {
        const count = $('#ms-complete-count');
        count.textContent = `+${Math.round((points * (coin + 1)) / coins)}`;
        // Restart the bump animation every time a coin lands.
        count.parentElement.classList.remove('bump');
        void count.parentElement.offsetWidth;
        count.parentElement.classList.add('bump');
      }, coinsStartMs + coin * coinIntervalMs),
    );
  }
  celebrationTimers.push(setTimeout(dismissCelebration, CELEBRATION_MS));
}

function dismissCelebration(hide = true) {
  celebrationTimers.forEach(clearTimeout);
  celebrationTimers = [];
  if (hide) $('#ms-complete').hidden = true;
}
$('#ms-complete').addEventListener('click', () => dismissCelebration());

// ---------- the rest of the app ----------

$('#open-missions').addEventListener('click', () => openMissions());

on('missions', () => {
  if (isOpen()) render();
  else drawBadge();
  drawWidget();
});
on('missions-sync', () => isOpen() && drawNotice());
// Every text of the panel is drawn here: draw it again in the new language.
on('lang', () => {
  hudKey = '';
  if (isOpen()) {
    render();
    drawHud();
  }
  drawWidget();
});

drawBadge();
// Lists shared with others: one look at start, so the home button counts what
// is due. The widget is brought up to date then too, once the app is ready.
setTimeout(() => {
  if (boards().some((b) => b.shared)) syncAll();
  drawWidget(true);
}, 4000);
