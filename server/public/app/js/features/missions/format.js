// Formatting and date helpers of the missions, in the app's language.

import { currentLang, t } from '../../i18n/index.js';

/** "350 m" below a kilometre (rounded to 10 m), "2.4 km" above. */
export function formatDistance(meters) {
  if (meters < 1000) return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
  return `${(meters / 1000).toLocaleString(currentLang(), { maximumFractionDigits: 1 })} km`;
}

/** "12 min" or "1 h 05 min". */
export function formatDuration(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} ${t('missions.unit.min')}`;
  const rest = String(minutes % 60).padStart(2, '0');
  return `${Math.floor(minutes / 60)} ${t('missions.unit.hour')} ${rest} ${t('missions.unit.min')}`;
}

export function formatTime(date) {
  return new Intl.DateTimeFormat(currentLang(), { hour: '2-digit', minute: '2-digit' }).format(new Date(date));
}

/** "Saturday, 28 November". */
export function formatDay(date) {
  return new Intl.DateTimeFormat(currentLang(), { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(date));
}

/** "Sat 28". */
export function formatWeekday(date) {
  return new Intl.DateTimeFormat(currentLang(), { weekday: 'short', day: 'numeric' }).format(new Date(date));
}

/** "28 Nov". */
export function formatShortDate(date) {
  return new Intl.DateTimeFormat(currentLang(), { day: 'numeric', month: 'short' }).format(new Date(date));
}

/** Midnight (local time) at the start of the given date's day. */
export function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

const pad = (value) => String(value).padStart(2, '0');

/** "HH:MM" of a date, in local time. */
export const timeOf = (date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;

/** "YYYY-MM-DD" of a date, in local time: the value format of a date input. */
export const dateInputValue = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** Joins a local day and an "HH:MM" time into an ISO timestamp. */
export function combine(day, time) {
  const [hours = 0, minutes = 0] = time.split(':').map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes).toISOString();
}

/** Default due time for a new mission: the next full hour. */
export function nextFullHour() {
  const date = new Date();
  date.setHours(date.getHours() + 1, 0, 0, 0);
  return date.toISOString();
}
