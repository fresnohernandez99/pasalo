// Encryption of a shared mission list. Everything that goes to the server is
// sealed here with the list's key, which only its members hold (it travels
// inside the chat, never through the server).
//
// From the key (32 random bytes, in hex) come two unrelated values:
// - `auth`: what the server checks before letting a device read or write
//   the list. Knowing it does not help to read anything.
// - the AES-256-GCM key the contents are sealed with.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** `bytes` random bytes, in hex. */
export function randomHex(bytes) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

function toBase64(bytes) {
  let binary = '';
  // In pieces: a long list of arguments overflows the stack.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** What is derived from each key, computed once. */
const secrets = new Map();

function secretsOf(key) {
  let derived = secrets.get(key);
  if (!derived) {
    derived = (async () => ({
      auth: toHex(await sha256(`pasalo-missions-auth:${key}`)),
      aes: await crypto.subtle.importKey('raw', await sha256(`pasalo-missions-key:${key}`), 'AES-GCM', false, ['encrypt', 'decrypt']),
    }))();
    secrets.set(key, derived);
  }
  return derived;
}

/** What the server checks for the list with this key. */
export const authOf = async (key) => (await secretsOf(key)).auth;

/** Seals `value` (anything JSON can carry) with the list's key. */
export async function seal(key, value) {
  const { aes } = await secretsOf(key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, encoder.encode(JSON.stringify(value))));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return toBase64(out);
}

/** Opens what `seal` made. Returns null when it was not sealed with this key (or is damaged). */
export async function open(key, blob) {
  try {
    const { aes } = await secretsOf(key);
    const bytes = fromBase64(blob);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, aes, bytes.subarray(12));
    return JSON.parse(decoder.decode(plain));
  } catch {
    return null;
  }
}
