// The sounds of the missions: a tick for every item checked off and, for a
// completed mission, a short rising fanfare followed by a shower of coins, one
// clink per few points earned. Everything is synthesised
// with the Web Audio API, so there are no audio files to load.

let context = null;

/**
 * Sound is only allowed when it starts from a tap or click. Call this
 * directly inside the click handler; the sound itself can then play later.
 */
export function primeSounds() {
  try {
    context ??= new AudioContext();
    if (context.state === 'suspended') context.resume();
  } catch {
    context = null; // No audio on this device: the celebration is silent.
  }
}

const FANFARE_NOTES_HZ = [523.25, 659.25, 783.99, 1046.5]; // C5, E5, G5, C6
const FANFARE_NOTE_SPACING_S = 0.11;
const POINTS_PER_COIN = 5;
const MIN_COINS = 3;
const MAX_COINS = 12;

/**
 * When the coins fall for a reward of `points`, so visuals can keep time with
 * the sound: how many coins, when the first one lands and the gap between two.
 */
export function completionTiming(points) {
  return {
    coins: Math.min(MAX_COINS, Math.max(MIN_COINS, Math.round(points / POINTS_PER_COIN))),
    coinsStartMs: 650,
    coinIntervalMs: 85,
  };
}

/** One note with a sharp attack and a ringing decay, like something struck. `start` is on the audio clock. */
function playTone(audio, { frequency, start, duration, type, volume }) {
  const oscillator = audio.createOscillator();
  const gain = audio.createGain();
  oscillator.type = type;
  oscillator.frequency.value = frequency;
  gain.gain.setValueAtTime(0, start);
  gain.gain.linearRampToValueAtTime(volume, start + 0.005);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  oscillator.connect(gain).connect(audio.destination);
  oscillator.start(start);
  oscillator.stop(start + duration);
}

const CHECK_BASE_HZ = 659.25; // E5
const CHECK_MAX_STEPS = 12;

/**
 * The tick of an item checked off: two quick rising notes. `step` is how many
 * items are ticked now, so the sound climbs a semitone with each one and the
 * list is heard filling up. Needs `primeSounds` first.
 */
export function playCheck(step = 1) {
  if (!context) return;
  const audio = context;
  const start = audio.currentTime + 0.01;
  const frequency = CHECK_BASE_HZ * 2 ** (Math.min(Math.max(step, 1), CHECK_MAX_STEPS) / 12);
  playTone(audio, { frequency, start, duration: 0.12, type: 'triangle', volume: 0.15 });
  playTone(audio, { frequency: frequency * 1.5, start: start + 0.07, duration: 0.28, type: 'sine', volume: 0.13 });
}

/** Plays the fanfare and the coins for a reward of `points`. Needs `primeSounds` first. */
export function playMissionComplete(points) {
  if (!context) return;
  const audio = context;
  const start = audio.currentTime + 0.03;

  FANFARE_NOTES_HZ.forEach((frequency, index) => {
    playTone(audio, { frequency, start: start + index * FANFARE_NOTE_SPACING_S, duration: 0.55, type: 'triangle', volume: 0.16 });
  });

  const { coins, coinsStartMs, coinIntervalMs } = completionTiming(points);
  for (let coin = 0; coin < coins; coin++) {
    const at = start + (coinsStartMs + coin * coinIntervalMs) / 1000;
    // A coin is two bright partials a fifth apart; a little random pitch keeps them from sounding identical.
    const pitch = 1900 + Math.random() * 500;
    playTone(audio, { frequency: pitch, start: at, duration: 0.12, type: 'sine', volume: 0.13 });
    playTone(audio, { frequency: pitch * 1.5, start: at + 0.025, duration: 0.22, type: 'sine', volume: 0.09 });
  }
}
