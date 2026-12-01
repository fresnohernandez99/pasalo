// What a mission is, shared by every part of the feature.
//
// A mission: `{ id, title, note, type, lat, lng, address, dueAt, assigneeId,
// status, reward, awardedPoints, completedBy, createdBy, createdAt,
// updatedAt, completedAt, checks }`.
// - `status`: `pending` (on the calendar, nobody is on it), `active` (a
//   member started it and is on the way) or `done`.
// - `reward`: unused. Older versions let a mission set its own points; what
//   a mission is worth is now its type's, fixed by the server (rules.js).
// - `awardedPoints` and `completedBy`: what was granted and to whom; null
//   while not done.
// - `checks`: the mission's checklist, `[{ id, text, done }]`.
// - `repeatDays`: for a mission that comes back, how many days after it is
//   completed the next one is due; null for one that is done once.
// - `repeatMonth`: for one that comes back every month instead, `start` (its
//   first day) or `end` (its last day); null otherwise.
// - `turns`: a mission that comes back goes to the next member each time.
// A mission with an assignee can only be completed by that member.
// Dates are ISO 8601 UTC timestamps.

/**
 * The kinds of mission, with the points each is worth until the connection
 * server says otherwise (rules.js). Adding a type here (plus its look in TYPE_STYLES and its name
 * `missions.type.<id>` in i18n/) is all it takes to offer a new one. Ids
 * travel between devices: never rename one.
 */
export const MISSION_TYPES = [
  { id: 'groceries', defaultReward: 20 },
  { id: 'pharmacy', defaultReward: 15 },
  { id: 'parcel', defaultReward: 15 },
  { id: 'delivery', defaultReward: 20 },
  { id: 'food', defaultReward: 10 },
  { id: 'bank', defaultReward: 15 },
  { id: 'fuel', defaultReward: 10 },
  { id: 'paperwork', defaultReward: 30 },
  { id: 'repair', defaultReward: 25 },
  { id: 'person', defaultReward: 20 },
  { id: 'bills', defaultReward: 25 },
  { id: 'other', defaultReward: 10 },
];

export const MISSION_TYPE_IDS = MISSION_TYPES.map((type) => type.id);
export const DEFAULT_TYPE_REWARDS = Object.fromEntries(MISSION_TYPES.map((type) => [type.id, type.defaultReward]));

export const MAX_REWARD = 1000;
export const MAX_TITLE = 120;
export const MAX_NOTE = 1000;
export const MAX_CHECKS = 50;
export const MAX_CHECK_TEXT = 120;
export const MAX_REPEAT_DAYS = 365;

/** Whether a mission comes back after it is completed. */
export const repeats = (mission) => !!(mission?.repeatDays || mission?.repeatMonth);

/** The first or the last day of a month (`mode`: `start` or `end`), on or after `from`, at `from`'s time of day. */
export function monthDay(mode, from) {
  const day = (monthsAhead) => new Date(from.getFullYear(), from.getMonth() + monthsAhead + (mode === 'end' ? 1 : 0), mode === 'end' ? 0 : 1);
  const today = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  let due = day(0);
  if (due < today) due = day(1);
  due.setHours(from.getHours(), from.getMinutes(), 0, 0);
  return due;
}

/**
 * When the next round of a completed repeating mission is due, at its usual
 * time of day: so many days after it was completed, or the next first (or
 * last) day of a month after the one it was for.
 */
export function nextDue(mission) {
  const usual = new Date(mission.dueAt);
  const completed = new Date(mission.completedAt);
  let due;
  if (mission.repeatMonth) {
    // Paid late or early, the next one is still the month after the one it was due in.
    const from = completed > usual ? completed : usual;
    const after = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
    due = monthDay(mission.repeatMonth, after);
  } else {
    due = new Date(completed);
    due.setDate(due.getDate() + mission.repeatDays);
  }
  due.setHours(usual.getHours(), usual.getMinutes(), 0, 0);
  return due;
}

/** Points each member has earned: the sum over the missions they completed. Returns a Map by member id. */
export function pointsByMember(missions) {
  const totals = new Map();
  for (const mission of missions) {
    if (mission.completedBy == null || mission.awardedPoints == null) continue;
    totals.set(mission.completedBy, (totals.get(mission.completedBy) ?? 0) + mission.awardedPoints);
  }
  return totals;
}

/** `{ done, total }` of a mission's checklist. */
export function checkProgress(mission) {
  const checks = mission.checks || [];
  return { done: checks.filter((check) => check.done).length, total: checks.length };
}

/**
 * How each mission type looks: its colour and its icon. Icons are the inner
 * markup of a 24x24 stroked SVG (shapes from the Lucide icon set, ISC licence).
 */
export const TYPE_STYLES = {
  groceries: {
    color: '#f5a524',
    icon:
      '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/>' +
      '<path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
  },
  pharmacy: {
    color: '#f87171',
    icon: '<path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z"/><path d="m8.5 8.5 7 7"/>',
  },
  parcel: {
    color: '#4da3ff',
    icon:
      '<path d="m7.5 4.27 9 5.15"/>' +
      '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>' +
      '<path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
  },
  delivery: {
    color: '#22d3ee',
    icon: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  },
  food: {
    color: '#facc15',
    icon:
      '<path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/>' +
      '<path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/>',
  },
  bank: {
    color: '#3ecf8e',
    icon:
      '<path d="M3 22h18"/><path d="M6 18v-7"/><path d="M10 18v-7"/><path d="M14 18v-7"/><path d="M18 18v-7"/>' +
      '<path d="m12 2 8 5H4Z"/>',
  },
  fuel: {
    color: '#fb923c',
    icon:
      '<path d="M3 22h12"/><path d="M4 9h10"/><path d="M14 22V4a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v18"/>' +
      '<path d="M14 13h2a2 2 0 0 1 2 2v2a2 2 0 0 0 4 0V9.83a2 2 0 0 0-.59-1.42L18 5"/>',
  },
  paperwork: {
    color: '#a78bfa',
    icon:
      '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/>' +
      '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>' +
      '<path d="m9 14 2 2 4-4"/>',
  },
  repair: {
    color: '#94a3b8',
    icon:
      '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  },
  person: {
    color: '#f472b6',
    icon: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  },
  bills: {
    color: '#60a5fa',
    icon:
      '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/>' +
      '<path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 17.5v-11"/>',
  },
  other: {
    color: '#cbd5e1',
    icon: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
  },
};

/** The style of a type, or the one of `other` for a type this version does not know. */
export const typeStyle = (type) => TYPE_STYLES[type] || TYPE_STYLES.other;

/** Full SVG element for a type's icon, as an HTML string. */
export function typeIconSvg(type) {
  return (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${typeStyle(type).icon}</svg>`
  );
}

/** Round coloured badge with the type's icon, as an HTML string. Same look as a map pin. */
export function typeBadge(type) {
  return `<span class="ms-badge" style="background:${typeStyle(type).color}">${typeIconSvg(type)}</span>`;
}
