// El "backend" de Pasalo en el navegador: los mismos comandos y eventos que
// la app de Tauri (`app/src-tauri/src/`), para que la interfaz (`app/ui/`)
// funcione igual. Lo que en las apps hace Rust nativo aquí lo hace este
// código con iroh compilado a WASM.
//
// Diferencias con las apps:
// - No hay red local (el navegador no tiene UDP ni TCP): todo va por los
//   relays de iroh, y solo con equipos de otras redes conectados a internet.
// - Lo recibido no va a una carpeta: se guarda en el navegador y se ofrece
//   para guardarlo o compartirlo (ver web-ui.js).

import init, { Node, parse_code as parseCode } from '../pkg/pasalo_web.js';
import { VERSION } from '../version.js';
import { Lobby } from './lobby.js';
import { ALPN, Receiver, forgetReceived, manifest, probe, receivedFile, sendEntries, sendText } from './files.js';
import * as store from './store.js';
import { ONCE_PREFIX, TALK_ALPN, Talk } from './talk.js';
import { notifyCommands } from './notify.js';
import { PasaloError, SHORT, asError, cmdError, cmdFrom, mimeFor, sleep, stripHostDots, timed, uuid } from './util.js';
import { VoiceCall, voiceDevices } from './voice.js';

const DEFAULT_SERVER = 'https://pasalo-server.vercel.app';
/** Dominio de los enlaces (el mismo que abren las apps). */
const LINK_HOST = 'pasalo-server.vercel.app';
const RELAY_WAIT = 20_000;
const FIRST_CONTACT = 60_000;
const RECONNECT = 20_000;
const NAME_MAX = 64;

// ---------- eventos ----------

const listeners = new Map(); // nombre → Set(fn)

export function listen(name, fn) {
  if (!listeners.has(name)) listeners.set(name, new Set());
  listeners.get(name).add(fn);
  return () => listeners.get(name)?.delete(fn);
}

export function emitRaw(name, payload) {
  for (const fn of listeners.get(name) || []) {
    try {
      fn({ event: name, payload });
    } catch (err) {
      console.error(err);
    }
  }
}

/** Un evento del núcleo: primero cambia el estado (como `net::on_event`) y luego va a la interfaz. */
function emit(event) {
  onEvent(event);
  emitRaw('pasalo', event);
}

// ---------- estado ----------

const s = {
  node: null,
  net: null,
  talk: null,
  receiver: null,
  deviceId: '',
  settings: { name: '', server: DEFAULT_SERVER },
  platform: '',
  mobile: false,
  lobby: null,
  joining: null,
  partner: null,
  partners: [], // with the "several people" setting: everyone accepted, still on the server
  busy: null, // la sesión del server mientras hay pareja: solo avisa de que se está ocupado
  voice: null,
  video: null, // { peer, sender, queue: [imagen], wake: () => void }
  joinGen: 0, // sube al desconectar: un `join` en marcha ya no cuenta
  outgoing: new Map(), // id → { code, entries, job }
  picks: new Map(), // ruta inventada → lo elegido
  nextId: 1,
  link: null,
  images: new Map(), // ruta → URL
  wakeLock: null,
};

let receivedHandler = () => {};
let saveHandler = () => {};
/** Lo que se recibe completo se le pasa a `fn` (para ofrecer guardarlo). */
export function onReceived(fn) {
  receivedHandler = fn;
}
/** `fn(id)` guarda un archivo recibido (el botón de la tarjeta, en escritorio). */
export function onSave(fn) {
  saveHandler = fn;
}

function detectPlatform() {
  const ua = navigator.userAgent;
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  if (/iPhone|iPad|iPod/.test(ua) || touchMac) return { platform: 'ios', mobile: true, name: /iPad/.test(ua) || touchMac ? 'iPad' : 'iPhone' };
  if (/Android/.test(ua)) return { platform: 'android', mobile: true, name: 'Android' };
  if (/Mac/.test(ua)) return { platform: 'macos', mobile: false, name: 'Mac' };
  if (/Win/.test(ua)) return { platform: 'windows', mobile: false, name: 'Windows' };
  return { platform: 'linux', mobile: false, name: 'Linux' };
}

const local = () => ({ id: s.deviceId, name: s.settings.name, platform: s.platform });

/** Envoltorio del `Node` de iroh con lo que usan talk.js y files.js. */
class Net {
  constructor(node) {
    this.node = node;
    this.only = null;
  }

  parse(code) {
    return parseCode(String(code || '')) || null;
  }

  async connect(code, alpn) {
    try {
      return await this.node.connect(code, alpn, SHORT);
    } catch (err) {
      throw asError(err);
    }
  }

  allows(code) {
    return !this.only || this.only === code;
  }
}

async function acceptLoop() {
  for (;;) {
    const conn = await s.node.accept().catch(() => null);
    if (!conn) return;
    if (!s.net.allows(conn.remote)) {
      conn.close(1, 'ocupado');
      continue;
    }
    if (conn.alpn === TALK_ALPN) s.talk.accept(conn);
    else if (conn.alpn === ALPN) s.receiver.serve(conn);
    else conn.close(0, 'protocolo desconocido');
  }
}

/** Arranca todo. La interfaz espera a esto antes de cargar. */
export async function start() {
  stripHostDots();
  await init();
  store.persist();
  const detected = detectPlatform();
  s.platform = detected.platform;
  s.mobile = detected.mobile;
  s.deviceId = (await store.kvGet('device_id')) || uuid();
  await store.kvSet('device_id', s.deviceId);
  s.settings = { name: detected.name, server: DEFAULT_SERVER, ...((await store.kvGet('settings')) || {}) };

  const secret = await store.kvGet('secret');
  s.node = await Node.start(secret || undefined);
  if (s.node.secret !== secret) await store.kvSet('secret', s.node.secret);
  s.net = new Net(s.node);
  s.talk = new Talk(s.net, emit);
  s.talk.setName(s.settings.name);
  await s.talk.init();
  s.receiver = new Receiver(emit, local, (files) => receivedHandler(files));
  acceptLoop();
  s.link = linkFromUrl(location.href);
  if (s.link) history.replaceState(null, '', location.pathname);
}

function saveSettings() {
  return store.kvSet('settings', s.settings);
}

// ---------- conexión (net.rs) ----------

const step = (name) => emitRaw('net_step', name);

async function reachInternet() {
  step('internet');
  await s.node.setInternet(true);
  step('relay');
  if (!(await s.node.online(RELAY_WAIT))) {
    if (!chatting()) await s.node.setInternet(false).catch(() => {});
    throw cmdError('no_relay');
  }
}

/** Whether someone is still connected over iroh: the partner, or any of `s.partners`. */
function chatting() {
  return !!s.partner || s.partners.length > 0;
}

/** Back to local network only, unless the server or a chat still needs the internet. */
async function goLocalIfIdle() {
  if (chatting() || s.lobby || s.joining) return;
  await s.node.setInternet(false).catch(() => {});
}

async function join() {
  if (s.lobby) return;
  if (s.joining) return s.joining;
  const gen = s.joinGen;
  s.joining = (async () => {
    if (!s.settings.server) throw cmdError('no_server');
    await reachInternet();
    step('server');
    // Un id nuevo por sesión: el server lo enseña a todos, y el `device_id`
    // es permanente.
    const me = { ...local(), id: uuid() };
    let lobby;
    try {
      lobby = await Lobby.join(s.settings.server, me, s.node.code, emit, s.settings.multi_chat === true);
    } catch (err) {
      if (!chatting()) await s.node.setInternet(false).catch(() => {});
      throw cmdError('server', err.detail || String(err));
    }
    // Se canceló mientras entraba: se sale.
    if (gen !== s.joinGen) {
      await lobby.leave();
      return;
    }
    s.lobby = lobby;
  })().finally(() => (s.joining = null));
  return s.joining;
}

function dropPartner() {
  // Sin pareja ya no se está ocupado: fuera del server.
  s.busy?.leave();
  s.busy = null;
  const partner = s.partner;
  if (!partner) return null;
  s.partner = null;
  stopWith(partner.code);
  s.talk.release(partner.code);
  // Chat privado: al desconectarse, su historial se borra.
  s.talk.wipePrivate(partner.code);
  s.receiver.only = null;
  s.net.only = null;
  return partner;
}

/** Drops one of `s.partners` (multi mode); the app stays on the server. */
function dropOne(code) {
  const before = s.partners.length;
  s.partners = s.partners.filter((p) => p.code !== code);
  if (s.partners.length === before) return false;
  stopWith(code);
  s.talk.release(code);
  s.talk.wipePrivate(code);
  return true;
}

async function watchPartner(partner) {
  const released = await s.talk.hold(partner.code, FIRST_CONTACT, RECONNECT);
  if (released) return;
  // One of several: only that one goes; the app stays on the server if it
  // was there (and online as long as someone else is still chatting).
  if (dropOne(partner.code)) {
    await goLocalIfIdle();
    emit({ kind: 'partner_lost', code: partner.code, name: partner.name, online: !!s.lobby });
    return;
  }
  if (s.partner?.code !== partner.code) return;
  console.warn(`la pareja ${partner.name} dejó de responder`);
  dropPartner();
  const online = await join().then(() => true, () => false);
  emit({ kind: 'partner_lost', code: partner.code, name: partner.name, online });
}

function onEvent(e) {
  if (e.kind === 'lobby_paired' && s.lobby?.multi) {
    const partner = { ...e.partner, code: s.net.parse(e.partner.code) || e.partner.code };
    e.partner = partner;
    if (!s.partners.some((p) => p.code === partner.code)) {
      s.partners.push(partner);
      watchPartner(partner);
    }
  } else if (e.kind === 'lobby_paired') {
    s.busy = s.lobby;
    s.lobby = null;
    s.partner = { ...e.partner, code: s.net.parse(e.partner.code) || e.partner.code };
    e.partner = s.partner;
    s.receiver.only = s.partner.id;
    s.net.only = s.partner.code;
    watchPartner(s.partner);
  } else if (e.kind === 'signal' && e.signal?.kind === 'unpair') {
    // They ended the chat: one of several goes (the rest go on), or the
    // partner goes. Without the server or anyone else, back to local only.
    const ours = s.partner?.code === e.peer;
    if (dropOne(e.peer) || ours) {
      if (ours) dropPartner();
      goLocalIfIdle();
    }
  } else if (e.kind === 'signal' && e.signal?.kind === 'private') {
    s.talk.setPrivate(e.peer, e.signal.data?.on === true).catch(() => {});
  } else if (e.kind === 'signal' && e.signal?.kind === 'wipe') {
    s.talk.wipePrivate(e.peer);
  } else if (e.kind === 'talk_lost') {
    stopWith(e.peer);
  }
}

// ---------- llamadas (call.rs) ----------

function stopVoice() {
  const voice = s.voice;
  s.voice = null;
  voice?.stop(s.talk);
}

function stopVideo() {
  const video = s.video;
  s.video = null;
  if (!video) return;
  s.talk.endVideo(video.peer);
  video.wake?.();
}

/** Imágenes en cola como mucho: si no se recogen, sobran. */
const VIDEO_QUEUE = 64;

function stopWith(peer) {
  const same = (other) => s.net.parse(other) === s.net.parse(peer);
  if (s.voice && same(s.voice.peer)) stopVoice();
  if (s.video && same(s.video.peer)) stopVideo();
}

async function wakeLock(on) {
  try {
    if (on && !s.wakeLock && navigator.wakeLock) {
      s.wakeLock = await navigator.wakeLock.request('screen');
      s.wakeLock.addEventListener('release', () => (s.wakeLock = null));
    } else if (!on && s.wakeLock) {
      await s.wakeLock.release();
      s.wakeLock = null;
    }
  } catch {}
}

// iOS suelta el bloqueo al pasar a segundo plano: al volver, se pide de nuevo.
let wantAwake = false;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wantAwake) wakeLock(true);
});

// ---------- enlaces (links.rs) ----------

function linkFromUrl(text) {
  let url;
  try {
    url = new URL(String(text).trim());
  } catch {
    return null;
  }
  const ours =
    url.protocol === 'pasalo:' ||
    ((url.protocol === 'https:' || url.protocol === 'http:') && (url.hostname === LINK_HOST || url.origin === location.origin));
  if (!ours) return null;
  const code = (url.searchParams.get('c') || '').trim();
  if (!code || !s.net.parse(code)) return null;
  const name = (url.searchParams.get('n') || '').trim().slice(0, NAME_MAX);
  return { code, name };
}

// ---------- elegir archivos ----------

function pick({ multiple = true, directory = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    if (directory) input.webkitdirectory = true;
    input.style.display = 'none';
    document.body.append(input);
    const finish = (files) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish([...input.files]), { once: true });
    input.addEventListener('cancel', () => finish([]), { once: true });
    input.click();
  });
}

/** Archivos soltados encima de la ventana, como rutas para la interfaz. */
export function rememberFiles(files) {
  return files.map((file) => remember({ kind: 'file', file }, file.name));
}

/** Lo elegido se guarda con una ruta inventada, que es lo que maneja la interfaz. */
function remember(item, name) {
  const path = `pick:${s.picks.size + 1}/${name}`;
  s.picks.set(path, item);
  return path;
}

// ---------- envíos ----------

function spawnSend(id) {
  const job = s.outgoing.get(id);
  if (!job || job.running) return;
  const run = { cancelled: false, conn: null };
  job.run = run;
  job.running = sendEntries(s.net, id, job.code, job.entries, local(), emit, run).finally(() => {
    if (job.run === run) job.running = null;
  });
}

function stopSend(job) {
  if (!job?.run) return;
  job.run.cancelled = true;
  job.run.conn?.close(0, 'pausado');
  job.running = null;
}

function targetCode(target) {
  const code = s.net.parse(target);
  if (!code) throw cmdError('invalid_target', target);
  return code;
}

// ---------- comandos ----------

const commands = {
  ...notifyCommands,
  snapshot: () => ({
    name: s.settings.name,
    dir: '',
    port: 0,
    ips: [],
    code: s.node.code,
    mobile: s.mobile,
    peers: [],
    server: s.settings.server,
    online: !!s.lobby,
    direct: s.node.internet && !s.lobby && !s.partner,
    partner: s.partner,
    partners: s.partners,
    multi_chat: s.settings.multi_chat === true,
    version: VERSION,
    web: true,
  }),
  refresh: () => {},
  local_addresses: () => [],
  local_network: () => null,
  keep_alive: ({ media }) => {
    wantAwake = media > 0;
    wakeLock(wantAwake);
  },
  set_name: async ({ name }) => {
    name = String(name || '').trim();
    if (!name) throw cmdError('empty_name');
    s.settings.name = name;
    await saveSettings();
    s.talk.setName(name);
  },
  choose_dir: () => null,
  open_dir: () => {},
  reveal: ({ path }) => saveHandler(path),
  set_server: async ({ server }) => {
    server = String(server || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(server)) throw cmdError('invalid_server', server);
    s.settings.server = server;
    await saveSettings();
  },
  set_multi_chat: async ({ on }) => {
    s.settings.multi_chat = on === true;
    await saveSettings();
  },
  check_update: () => ({ version: VERSION, newer: false, url: '', download: null }),
  open_release: ({ url }) => {
    window.open(url, '_blank', 'noopener');
  },
  // The floating map and the home-screen widget are Android's: nothing to do in a browser.
  guidance: () => {},
  missions_widget: () => 0,
  missions_widget_pin: () => false,
  open_photo_page: ({ url }) => {
    if (String(url).startsWith('https://commons.wikimedia.org/')) window.open(url, '_blank', 'noopener');
  },

  pick_files: async () => {
    const files = await pick();
    return files.map((file) => remember({ kind: 'file', file }, file.name));
  },
  pick_folder: async () => {
    if (s.mobile) throw cmdError('mobile_files_only');
    const files = await pick({ directory: true });
    if (!files.length) return null;
    const name = (files[0].webkitRelativePath || '').split('/')[0] || 'carpeta';
    return remember({ kind: 'dir', name, files }, name);
  },
  // Lo recibido también se puede reenviar (por su id) mientras no se guarde.
  send: async ({ target, paths }) => {
    const picks = [];
    for (const p of paths || []) {
      const file = s.picks.has(p) ? null : await receivedAsFile(p).catch(() => null);
      const pick = file ? { kind: 'file', file } : s.picks.get(p);
      if (pick) picks.push(pick);
    }
    if (!picks.length) throw cmdError('nothing_to_send');
    const code = targetCode(target);
    const id = s.nextId++;
    s.outgoing.set(id, { code, entries: manifest(picks), running: null, run: null });
    spawnSend(id);
    return id;
  },
  send_text: ({ target, text }) => sendText(s.net, targetCode(target), local(), text),
  probe: async ({ target }) => {
    try {
      return await probe(s.net, targetCode(target), local());
    } catch (err) {
      throw cmdError('connect_failed', asError(err).detail);
    }
  },
  transfer_decide: ({ id, accept }) => s.receiver.decide(id, accept),
  pause: ({ id }) => stopSend(s.outgoing.get(id)),
  resume: ({ id }) => spawnSend(id),
  forget: ({ id }) => {
    stopSend(s.outgoing.get(id));
    s.outgoing.delete(id);
  },
  cancel_incoming: ({ id }) => s.receiver.cancel(id),

  net_connect: async () => {
    if (s.partner) return;
    await join();
  },
  net_direct: () => reachInternet(),
  // Leaves the server only: the chats already connected go on, and the app
  // goes back to local network only once there is none left.
  net_disconnect: async () => {
    s.joinGen++;
    // A join still in progress ends first (and leaves, as it was cancelled).
    await s.joining?.catch(() => {});
    const lobby = s.lobby;
    s.lobby = null;
    await lobby?.leave();
    await goLocalIfIdle();
  },
  // Ends the chat with `code` (telling them): the partner, or one of
  // `s.partners`. The app stays on the server if it was there.
  partner_leave: async ({ code }) => {
    const known = s.partners.some((p) => p.code === code) || s.partner?.code === code;
    if (!known) return;
    const bye = { call: '', kind: 'unpair', data: null };
    await timed(5000, s.talk.signal(code, bye)).catch(() => {});
    if (!dropOne(code)) dropPartner();
    await goLocalIfIdle();
  },
  lobby_request: ({ to, friend }) => lobbyOr().request(to, friend === true),
  lobby_friends: ({ codes }) => lobbyOr().friends(codes || []),
  lobby_users: ({ q, platforms, offset, limit }) => lobbyOr().users(q || '', platforms || [], offset || 0, limit || 20),
  lobby_cancel: ({ request }) => lobbyOr().cancel(request),
  lobby_answer: ({ request, accept }) => lobbyOr().answer(request, accept),

  link_take: () => {
    const link = s.link;
    s.link = null;
    return link;
  },
  link_parse: ({ text }) => linkFromUrl(text),
  link_mine: () => {
    const url = new URL(`https://${LINK_HOST}/`);
    url.searchParams.set('c', s.node.code);
    url.searchParams.set('n', s.settings.name);
    return url.toString();
  },

  chat_history: ({ peer }) => s.talk.history(peer),
  chat_private: ({ peer }) => s.talk.isPrivate(peer),
  chat_set_private: ({ peer, on }) => s.talk.setPrivate(peer, on),
  chat_wipe: ({ peer }) => s.talk.wipePrivate(peer),
  chat_delete: ({ peer }) => s.talk.deleteChat(peer),
  chat_list: () => s.talk.conversations(),
  chat_send: ({ peer, text }) => {
    if (!String(text || '').trim()) throw cmdError('nothing_to_send');
    return s.talk.sendText(peer, text);
  },
  chat_send_image: ({ peer, data, ext }) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return s.talk.sendImage(peer, bytes, ext);
  },
  chat_send_audio: ({ peer, data, ext, durationMs }) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return s.talk.sendAudio(peer, bytes, ext, durationMs);
  },
  chat_send_once: ({ peer, data, ext }) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return s.talk.sendOnce(peer, bytes, ext);
  },
  // Como data URL y no como blob: URL, que se quedaría abierta para quien la copie.
  chat_once_open: async ({ peer, id }) => {
    const blob = await s.talk.openOnce(peer, id);
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  },
  // El navegador no deja impedir las capturas (ver once.js en la interfaz).
  secure_view: () => {},
  chat_image: async ({ path }) => {
    if (s.images.has(path)) return s.images.get(path);
    if (String(path).startsWith(`media:${ONCE_PREFIX}`)) throw cmdError('other', 'not available');
    const blob = String(path).startsWith('media:') ? await store.getMedia(path.slice(6)) : null;
    if (!blob) throw cmdError('other', 'imagen no encontrada');
    const url = URL.createObjectURL(blob);
    s.images.set(path, url);
    return url;
  },

  call_signal: ({ peer, call, kind, data }) => s.talk.signal(peer, { call, kind, data: data ?? null }),
  voice_start: async ({ peer, mode, input, output }) => {
    stopVoice();
    const voice = await VoiceCall.start(s.talk, peer, mode, { input, output });
    s.voice = voice;
  },
  voice_devices: () => voiceDevices(),
  voice_device: ({ input, output }) => s.voice?.setDevices({ input, output }),
  voice_mode: ({ mode }) => s.voice?.setMode(mode),
  voice_mute: ({ muted }) => s.voice?.setMuted(muted),
  // El navegador no deja elegir entre altavoz y auricular.
  voice_speaker: () => {},
  voice_stop: () => stopVoice(),
  voice_stats: () => s.voice?.stats() ?? null,
  video_start: async ({ peer }) => {
    stopVideo();
    const video = { peer, sender: null, queue: [], wake: null };
    video.sender = await s.talk.openVideo(peer, (frame) => {
      if (video.queue.length >= VIDEO_QUEUE) video.queue.shift();
      video.queue.push(frame);
      video.wake?.();
    });
    s.video = video;
  },
  // Como en la app: las imágenes que hayan llegado, cada una con su longitud
  // delante. Espera hasta 1 s a la primera.
  video_recv: async () => {
    const video = s.video;
    if (!video) throw cmdError('video_stopped');
    if (!video.queue.length) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        video.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      video.wake = null;
    }
    if (s.video !== video) throw cmdError('video_stopped');
    const frames = video.queue.splice(0);
    const out = new Uint8Array(frames.reduce((n, f) => n + 4 + f.length, 0));
    const view = new DataView(out.buffer);
    let at = 0;
    for (const f of frames) {
      view.setUint32(at, f.length);
      out.set(f, at + 4);
      at += 4 + f.length;
    }
    return out.buffer;
  },
  video_send: (bytes) => s.video?.sender.send(bytes) ?? false,

  // Registro local en el chat: una partida o unos archivos (ver `log_event` en talk.rs).
  chat_log: async ({ peer, record }) => {
    const code = targetCode(peer);
    const kind = String(record?.type || 'log').replace(/[^\w-]/g, '').slice(0, 16) || 'log';
    const key = String(record?.id || '').replace(/[^\w-]/g, '').slice(0, 80) || uuid();
    const outgoing = !!record?.outgoing;
    const message = {
      id: `${kind}-${key}`, peer: code, outgoing, ts: Date.now(), text: null, image: null,
      status: outgoing ? 'delivered' : 'received', log: record,
    };
    await store.saveMessage(message);
    return message;
  },

  // Registro de cada llamada: en su chat y en las estadísticas por subir.
  call_record: async ({ peer, record }) => {
    const code = targetCode(peer);
    const callId = String(record?.id || '').replace(/[^\w-]/g, '').slice(0, 80) || uuid();
    const outgoing = record?.role === 'caller';
    const message = {
      id: `call-${callId}`, peer: code, outgoing, ts: Number(record?.started) || Date.now(), text: null, image: null,
      status: outgoing ? 'delivered' : 'received', call: record,
    };
    await store.saveMessage(message);
    const pending = (await store.kvGet('call_stats')) || [];
    pending.push(statsFields(record));
    await store.kvSet('call_stats', pending.slice(-1000));
    return message;
  },
  stats_pending: async () => ((await store.kvGet('call_stats')) || []).length,
  stats_upload: async () => {
    const pending = (await store.kvGet('call_stats')) || [];
    if (!pending.length) return 0;
    if (!s.settings.server) throw cmdError('no_server');
    let uploaded = 0;
    for (let i = 0; i < pending.length; i += 100) {
      const calls = pending.slice(i, i + 100);
      let response;
      try {
        response = await fetch(`${s.settings.server}/api/v1/stats`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ device: s.deviceId, platform: s.platform, version: VERSION, calls }),
        });
      } catch (err) {
        throw cmdError('server', String(err?.message || err));
      }
      if (!response.ok) throw cmdError('server', `${response.status} ${await response.text().catch(() => '')}`.trim());
      uploaded += calls.length;
      // Se quitan las subidas, dejando las que se apuntaron mientras tanto.
      const sent = new Set(calls.map((c) => c.id));
      const left = ((await store.kvGet('call_stats')) || []).filter((c) => !sent.has(c.id));
      await store.kvSet('call_stats', left);
    }
    return uploaded;
  },
  video_stop: () => stopVideo(),
};

/** Lo que se sube de cada llamada: nada de con quién fue. */
const STATS_FIELDS = [
  'id', 'media', 'role', 'outcome', 'started', 'duration_ms', 'audio', 'video', 'sent', 'received', 'video_sent',
  'video_received', 'lost', 'recovered', 'blur', 'enhance',
];

function statsFields(record) {
  return Object.fromEntries(STATS_FIELDS.filter((k) => record && k in record).map((k) => [k, record[k]]));
}

function lobbyOr() {
  if (!s.lobby) throw cmdError('not_online');
  return s.lobby;
}

/** Como `invoke` de Tauri. Los errores salen como `{ code, detail }`. */
export function invoke(command, args = {}) {
  const fn = commands[command];
  if (!fn) return Promise.reject(cmdError('other', `comando desconocido: ${command}`));
  try {
    // Sin esperar antes de llamar: elegir archivos necesita seguir dentro del toque del usuario.
    return Promise.resolve(fn(args)).catch((err) => {
      throw toCmd(err);
    });
  } catch (err) {
    return Promise.reject(toCmd(err));
  }
}

function toCmd(err) {
  if (err && typeof err === 'object' && 'code' in err && !(err instanceof Error)) return err;
  return cmdFrom(err);
}

/** Lo recibido como `File`, para guardarlo. */
export async function receivedAsFile(id) {
  const meta = await store.getFile(id);
  if (!meta) return null;
  return receivedFile(id, mimeFor(meta.name));
}

export const forgetFile = forgetReceived;
export const pendingFiles = () => store.allFiles();

export { PasaloError, sleep };
