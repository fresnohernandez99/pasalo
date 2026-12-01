// Pantalla de Ajustes. Cada cambio se guarda al momento.

import { LANGS, currentLang, errorText, setLang, t } from '../i18n/index.js';
import { emit, on } from '../lib/bus.js';
import { $, esc } from '../lib/dom.js';
import { shortCode } from '../lib/format.js';
import { call, invoke } from '../lib/tauri.js';
import { toast } from '../lib/toast.js';
import { app } from '../state.js';
import { fillCallSettings } from './call.js';
import { copyMyLink } from './lobby.js';
import { onBack, updateLayers } from './nav.js';
import { paintMine } from './profile.js';
import { renderPermissions } from './permissions.js';

/** The connection server of a debug build's "local server" switch, and the one it goes back to. */
const LOCAL_SERVER = 'http://localhost:3100';
const OFFICIAL_SERVER = 'https://pasalo-server.vercel.app';
const OFFICIAL_SERVER_KEY = 'server.official';

export function openSettings() {
  fill();
  fillCallSettings();
  refreshStats();
  renderPermissions();
  $('#settings').hidden = false;
  updateLayers($('#settings-close'));
}

function closeSettings() {
  if ($('#settings').hidden) return false;
  $('#settings').hidden = true;
  updateLayers($('#open-settings'));
  return true;
}

onBack(closeSettings);
$('#open-settings').addEventListener('click', openSettings);
$('#me').addEventListener('click', openSettings);
$('#me-name').addEventListener('click', openSettings);
$('#settings-close').addEventListener('click', closeSettings);

function fill() {
  const s = app.settings;
  paintMine($('#set-avatar'));
  $('#set-name').value = s.name;
  $('#set-name').dataset.saved = s.name;
  $('#set-code-row').hidden = !s.code;
  if (s.code) $('#set-code').textContent = shortCode(s.code);
  const ips = s.ips.length ? s.ips.join(', ') : t('me.no_network');
  $('#set-address').textContent = t('me.sub', { ips, port: s.port });
  $('#dir-label').textContent = s.dir;
  $('#open-dir').title = t('dir.open_title', { dir: s.dir });
  $('#set-server').value = s.server || '';
  $('#set-local-server-row').hidden = !s.debug;
  $('#set-local-server').checked = s.server === LOCAL_SERVER;
  $('#set-multi').checked = !!s.multi_chat;
  $('#set-ps4-port').checked = !!s.ps4_port;
  $('#set-ps4-port').disabled = s.lan === false;
  $('#set-lan').checked = s.lan !== false;
  $('#set-version').textContent = s.version || '';
  $('#lang').innerHTML = Object.keys(LANGS)
    .map((code) => `<option value="${code}" ${code === currentLang() ? 'selected' : ''}>${esc(LANGS[code]['lang.name'])}</option>`)
    .join('');
  const theme = savedTheme();
  $('#set-theme').innerHTML = ['system', 'light', 'dark']
    .map((value) => `<option value="${value}" ${value === theme ? 'selected' : ''}>${esc(t(`theme.${value}`))}</option>`)
    .join('');
}

// El tema lo aplica js/theme.js (va en el <head> para no pintar en claro primero).
function savedTheme() {
  try {
    return localStorage.getItem('theme') || 'system';
  } catch {
    return 'system';
  }
}

/** Lo que cambió en los ajustes (nombre, carpeta…), para quien lo enseñe. */
export function updateSettings(patch) {
  Object.assign(app.settings, patch);
  emit('settings');
}

async function saveName() {
  const input = $('#set-name');
  const name = input.value.trim();
  if (!name || name === input.dataset.saved) {
    input.value = input.dataset.saved || '';
    return;
  }
  try {
    await call('set_name', { name });
  } catch {
    input.value = input.dataset.saved;
    return;
  }
  input.dataset.saved = name;
  updateSettings({ name });
  paintMine($('#set-avatar'));
  toast(t('toast.name_updated'));
}

$('#set-name').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') ev.target.blur();
  if (ev.key === 'Escape') {
    ev.target.value = ev.target.dataset.saved || '';
    ev.target.blur();
  }
});
$('#set-name').addEventListener('blur', saveName);

$('#set-copy-code').addEventListener('click', copyMyLink);

$('#open-dir').addEventListener('click', () => call('open_dir'));
$('#change-dir').addEventListener('click', async () => {
  const dir = await call('choose_dir');
  if (!dir) return;
  updateSettings({ dir });
  fill();
});

$('#lang').addEventListener('change', (ev) => {
  setLang(ev.target.value);
  fill();
  fillCallSettings();
  emit('lang');
});

$('#set-theme').addEventListener('change', (ev) => {
  try {
    if (ev.target.value === 'system') localStorage.removeItem('theme');
    else localStorage.setItem('theme', ev.target.value);
  } catch {}
  window.applyTheme?.();
});

$('#set-server').addEventListener('change', async (ev) => {
  const server = ev.target.value.trim();
  // Vacío no vale (sin server no hay a qué conectarse): vuelve el que había.
  if (!server) ev.target.value = app.settings.server || '';
  if (!server || server === app.settings.server) return;
  try {
    await call('set_server', { server });
    updateSettings({ server });
    $('#set-local-server').checked = server === LOCAL_SERVER;
    toast(t('toast.saved'));
  } catch {
    ev.target.value = app.settings.server || '';
  }
});

// Debug builds only: between the official server and one running on the
// developer's computer (`npm run dev` in server/; a phone reaches it with
// `adb reverse tcp:3100 tcp:3100`). The one in use before is kept to go back to.
$('#set-local-server').addEventListener('change', async (ev) => {
  const local = ev.target.checked;
  let server = LOCAL_SERVER;
  try {
    if (local) localStorage.setItem(OFFICIAL_SERVER_KEY, app.settings.server || '');
    else server = localStorage.getItem(OFFICIAL_SERVER_KEY) || OFFICIAL_SERVER;
  } catch {
    if (!local) server = OFFICIAL_SERVER;
  }
  try {
    await call('set_server', { server });
    updateSettings({ server });
    $('#set-server').value = server;
    toast(t('toast.saved'));
  } catch {
    ev.target.checked = !local;
  }
});

$('#set-multi').addEventListener('change', async (ev) => {
  const on = ev.target.checked;
  try {
    await call('set_multi_chat', { on });
    updateSettings({ multi_chat: on });
    toast(t('toast.saved'));
  } catch {
    ev.target.checked = !on;
  }
});

$('#set-lan').addEventListener('change', async (ev) => {
  const on = ev.target.checked;
  try {
    await call('set_lan', { on });
    updateSettings({ lan: on });
    $('#set-ps4-port').disabled = !on;
    toast(t('toast.saved'));
  } catch {
    ev.target.checked = !on;
  }
});

$('#set-ps4-port').addEventListener('change', async (ev) => {
  const on = ev.target.checked;
  try {
    await call('set_ps4_port', { on });
    updateSettings({ ps4_port: on });
    toast(t('toast.saved'));
  } catch {
    ev.target.checked = !on;
  }
});

// ---------- estadísticas de llamadas ----------

// Se suben solo al pulsar el botón: nada sale del equipo por su cuenta.
async function refreshStats() {
  const n = await invoke('stats_pending').catch(() => 0);
  $('#stats-pending').textContent = n ? t('stats.pending', { n }) : t('stats.none');
  $('#stats-upload').disabled = !n;
}

$('#stats-upload').addEventListener('click', async () => {
  const button = $('#stats-upload');
  button.disabled = true;
  try {
    const n = await call('stats_upload');
    toast(t('toast.stats_uploaded', { n }));
  } catch {
    // call() ya avisó.
  } finally {
    refreshStats();
  }
});

// ---------- versión nueva ----------

// Solo cuando el usuario lo pide: la app no consulta nada por su cuenta.
let release = null;

$('#check-update').addEventListener('click', async () => {
  const button = $('#check-update');
  button.disabled = true;
  button.textContent = t('update.checking');
  try {
    release = await invoke('check_update');
    showRelease();
  } catch (err) {
    release = null;
    $('#update-result').hidden = false;
    $('#update-text').textContent = errorText(err);
    $('#update-get').hidden = true;
  } finally {
    button.disabled = false;
    button.textContent = t('update.check');
  }
});

function showRelease() {
  if (!release) return;
  $('#update-result').hidden = false;
  $('#update-text').textContent = release.newer ? t('update.available', { version: release.version }) : t('update.latest');
  $('#update-get').hidden = !release.newer;
}

$('#update-get').addEventListener('click', () => {
  if (release) call('open_release', { url: release.download || release.url }).catch(() => {});
});

on('lang', () => {
  showRelease();
  if (!$('#settings').hidden) refreshStats();
});

on('settings', () => {
  if (!$('#settings').hidden) paintMine($('#set-avatar'));
});

on('profile', () => paintMine($('#set-avatar')));
