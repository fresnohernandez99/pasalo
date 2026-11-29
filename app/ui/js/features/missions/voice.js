// Spoken instructions through the system's built-in speech synthesis.

const MUTED_STORAGE_KEY = 'missions.voiceMuted';

/** The voice is off until the user turns it on. */
export function isVoiceMuted() {
  return localStorage.getItem(MUTED_STORAGE_KEY) !== '0';
}

export function setVoiceMuted(muted) {
  localStorage.setItem(MUTED_STORAGE_KEY, muted ? '1' : '0');
  if (muted) window.speechSynthesis?.cancel();
}

/** Says `text`, replacing anything still being said. No-op when muted or unsupported. */
export function speak(text, language) {
  if (!('speechSynthesis' in window) || isVoiceMuted()) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = language;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utterance);
}
