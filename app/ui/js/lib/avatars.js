// The twenty profile pictures. Each is a number, 0 to 19: that number is all
// that travels to other devices, and every device draws the same picture
// from it. People see them by name (`profile.name.<n>` in i18n/).
//
// They are abstract, in the way of Material wallpapers: a few flat shapes
// (sheets, triangles, discs) laid over a ground, with their shadows. Each
// picture has a composition of its own (bands, peaks, rings, steps…) and its
// own kind of shading, so no two look alike. Nothing in them is meant to
// look like anything. The first three are plain and free; the rest take
// their colours from films, comics and games.

export const AVATAR_COUNT = 20;

/** Whether `value` is the number of a picture. */
export const isAvatar = (value) => Number.isInteger(value) && value >= 0 && value < AVATAR_COUNT;

/** The colours of each picture: its ground and the three its shapes are cut from. */
const PALETTES = [
  // Plain ones, free.
  ['#1565C0', '#42A5F5', '#0D47A1', '#FFD54F'], // 0 ocean
  ['#2E7D32', '#81C784', '#1B5E20', '#FFF176'], // 1 forest
  ['#E65100', '#FFB74D', '#BF360C', '#FFF3E0'], // 2 ember
  // Colours borrowed from popular culture.
  ['#C62828', '#1E4FA3', '#12141A', '#FAFAFA'], // 3 a wall-crawling hero: red, blue, black webbing
  ['#0B0B10', '#FFE81F', '#2B2E3A', '#B8C1CC'], // 4 a galaxy far away: black space, yellow titles
  ['#101014', '#3A3D46', '#E11D2A', '#8A8F9A'], // 5 a dark lord: black armour, red blade
  ['#5F7A2C', '#C8B58A', '#3D4F1C', '#7CFF6B'], // 6 a small green master: olive, robe, green blade
  ['#15181E', '#3B4250', '#FFD200', '#8A93A3'], // 7 a night vigilante: black, grey, yellow
  ['#0A4FA8', '#D8121B', '#06306B', '#FCD116'], // 8 a caped hero: blue, red, yellow
  ['#9B1B1B', '#F2B705', '#5E0F0F', '#8BEFFF'], // 9 an armoured hero: red, gold, a light in the chest
  ['#3F8F2A', '#5B2A86', '#27601A', '#B7F27C'], // 10 a green giant: green, purple
  ['#E52521', '#1F4FD8', '#8B4A1E', '#FFD23F'], // 11 a jumping plumber: red, blue, brown, gold
  ['#0A0A12', '#1F3BFF', '#FF6FB5', '#FFE600'], // 12 an arcade maze: black, blue walls, a yellow disc
  ['#2E7D32', '#D4AF37', '#6D4C2A', '#9AD1F5'], // 13 a hero in green: green, gold, leather
  ['#FFDE00', '#3B2A1A', '#E53935', '#FFF8C4'], // 14 an electric creature: yellow, dark tips, red cheeks
  ['#06090F', '#0E2A3A', '#FF6A00', '#18E0FF'], // 15 a world inside a computer: black, neon cyan and orange
  ['#020503', '#0B3D1E', '#00B140', '#7CFF9B'], // 16 falling green code
  ['#740001', '#EEBA30', '#3D0000', '#D3A625'], // 17 a school of magic: maroon and gold
  ['#5B3A92', '#D9A404', '#35205C', '#3FD0C9'], // 18 a titan and his stones: purple, gold
  ['#7C2BA0', '#EC3C9C', '#2A1466', '#FFB23E'], // 19 a city of vice at sunset: pink over purple, orange sun
];

/** A small seeded generator: the same number always gives the same picture. */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (value) => Math.round(value * 10) / 10;

/** A shape and, under it and a little lower, its shadow. */
function laid(shape, fill) {
  return `<g transform="translate(1.2 2.4)" fill="#000" opacity=".2">${shape}</g><g fill="${fill}">${shape}</g>`;
}

/** A disc with a long shadow: the flat band a low light would cast down and to the right. */
function longDisc(cx, cy, r, fill, length = 70) {
  const k = r * 0.7071;
  const band = `${round(cx - k)},${round(cy + k)} ${round(cx + k)},${round(cy - k)} ${round(cx + k + length)},${round(cy - k + length)} ${round(cx - k + length)},${round(cy + k + length)}`;
  return `<polygon points="${band}" fill="#000" opacity=".18"/><circle cx="${round(cx)}" cy="${round(cy)}" r="${round(r)}" fill="${fill}"/>`;
}

/** A rectangle with a long shadow. */
function longRect(x, y, w, h, fill, length = 70) {
  const band = `${x},${y + h} ${x + w},${y} ${x + w + length},${y + length} ${x + w + length},${y + h + length} ${x + length},${y + h + length}`;
  return `<polygon points="${band}" fill="#000" opacity=".18"/><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`;
}

/** A lighter face over part of the picture, as if the paper were folded there. */
const fold = (points) => `<polygon points="${points}" fill="#fff" opacity=".12"/>`;

/**
 * The compositions. Each gets the three colours of the shapes and `between`
 * (a number in a range, from the picture's own sequence) and returns markup.
 */
const LAYOUTS = {
  /** Three bands of different widths across the picture, and a disc. */
  bands([a, b, c], between) {
    const turn = Math.round(between(24, 50));
    const first = between(16, 26);
    const wide = between(17, 24);
    const mid = between(10, 14);
    const strips =
      laid(`<rect x="-40" y="${round(first)}" width="180" height="${round(wide)}"/>`, a) +
      laid(`<rect x="-40" y="${round(first + wide + 7)}" width="180" height="${round(mid)}"/>`, b) +
      laid(`<rect x="-40" y="${round(first + wide + mid + 13)}" width="180" height="6"/>`, c);
    return `<g transform="rotate(-${turn} 50 50)">${strips}</g>${laid(`<circle cx="${round(between(66, 78))}" cy="${round(between(68, 78))}" r="${round(between(8, 11))}"/>`, c)}`;
  },
  /** Triangles rising from the bottom, one over the other, and a disc above. */
  peaks([a, b, c], between) {
    const back = laid(`<polygon points="-12,100 ${round(between(24, 38))},${round(between(26, 40))} ${round(between(64, 78))},100"/>`, a);
    const front = laid(`<polygon points="${round(between(22, 36))},100 ${round(between(62, 76))},${round(between(44, 58))} 114,100"/>`, b);
    return longDisc(between(62, 76), between(18, 28), between(8, 11), c, 40) + back + front + fold('50,100 114,100 114,60');
  },
  /** Discs one inside the other, off centre, over a bar. */
  rings([a, b, c], between) {
    const cx = between(38, 62);
    const cy = between(40, 58);
    const bar = laid(`<rect x="-20" y="${round(between(70, 80))}" width="140" height="50" transform="rotate(${Math.round(between(-14, 14))} 50 80)"/>`, b);
    return bar + laid(`<circle cx="${round(cx)}" cy="${round(cy)}" r="36"/>`, a) + laid(`<circle cx="${round(cx + 4)}" cy="${round(cy + 3)}" r="23"/>`, c) + laid(`<circle cx="${round(cx + 7)}" cy="${round(cy + 5)}" r="10"/>`, b);
  },
  /** Steps climbing from one side, and a disc in the open corner. */
  steps([a, b, c], between) {
    const rise = between(17, 21);
    const run = between(18, 23);
    let stairs = '';
    for (let step = 0; step < 4; step++) {
      stairs += laid(`<rect x="-10" y="${round(24 + step * rise)}" width="${round(40 + step * run)}" height="110"/>`, step % 2 ? b : a);
    }
    return stairs + laid(`<circle cx="${round(between(72, 80))}" cy="${round(between(22, 30))}" r="${round(between(9, 12))}"/>`, c);
  },
  /** A wide disc casting a long shadow, a triangle across it, and a small disc beside. */
  orbit([a, b, c], between) {
    const cx = between(40, 52);
    const cy = between(42, 54);
    const wedge = laid(`<polygon points="112,${round(between(30, 46))} 112,112 ${round(between(34, 50))},112"/>`, b);
    return longDisc(cx, cy, between(26, 31), a) + wedge + laid(`<circle cx="${round(cx + between(20, 28))}" cy="${round(cy - between(22, 28))}" r="${round(between(7, 9))}"/>`, c);
  },
  /** Quarter discs growing from two opposite corners, and a small square between them. */
  quarters([a, b, c], between) {
    const big = laid(`<circle cx="0" cy="100" r="${round(between(56, 68))}"/>`, a);
    const small = laid(`<circle cx="100" cy="0" r="${round(between(34, 44))}"/>`, b);
    const x = between(46, 56);
    const y = between(42, 52);
    return big + small + laid(`<rect x="${round(x)}" y="${round(y)}" width="15" height="15" transform="rotate(${Math.round(between(15, 60))} ${round(x + 7.5)} ${round(y + 7.5)})"/>`, c);
  },
  /** Sheets fanned out from a corner, and a disc. */
  fan([a, b, c], between) {
    const sheet = (turn, fill) => laid(`<rect x="-30" y="100" width="170" height="90" transform="rotate(-${turn} 0 100)"/>`, fill);
    const first = Math.round(between(60, 68));
    return sheet(first, a) + sheet(first - 22, b) + sheet(first - 44, c) + fold('0,100 100,100 100,72') + laid(`<circle cx="${round(between(66, 78))}" cy="${round(between(20, 30))}" r="${round(between(8, 11))}"/>`, b);
  },
  /** A slanted half, a half disc rising from the bottom, a small triangle; one face lit. */
  split([a, b, c], between) {
    const top = between(42, 62);
    const half = laid(`<polygon points="-10,-10 ${round(top)},-10 ${round(top - between(16, 26))},110 -10,110"/>`, a);
    const sun = laid(`<circle cx="${round(between(58, 70))}" cy="104" r="${round(between(32, 40))}"/>`, b);
    const x = between(64, 76);
    const y = between(16, 26);
    return half + sun + fold('110,-10 110,110 -10,110') + laid(`<polygon points="${round(x)},${round(y)} ${round(x + 18)},${round(y + 8)} ${round(x + 3)},${round(y + 21)}"/>`, c);
  },
  /** Rectangles of different sizes set side by side, with long shadows, and a disc. */
  tiles([a, b, c], between) {
    const nudge = () => Math.round(between(-3, 3));
    return (
      longRect(14 + nudge(), 12 + nudge(), 32, 32, a, 50) +
      longRect(54 + nudge(), 24 + nudge(), 26, 44, b, 50) +
      longRect(22 + nudge(), 56 + nudge(), 24, 28, c, 50) +
      laid(`<circle cx="${round(between(64, 72))}" cy="${round(between(78, 84))}" r="8"/>`, a)
    );
  },
  /** A sheet, a triangle from a corner and a disc. */
  sheets([paper, wedge, dot], between, next) {
    // The sheet covers about half of the picture, cut across at an angle.
    const turn = Math.round(between(18, 62)) * (next() < 0.5 ? -1 : 1);
    const sheet = laid(`<rect x="${round(between(32, 52))}" y="-40" width="120" height="180" transform="rotate(${turn} 50 50)"/>`, paper);

    // The triangle comes in from a corner, over the edge of the sheet.
    const corners = [[-8, 108], [108, 108], [108, -8], [-8, -8]];
    const [cx, cy] = corners[Math.floor(next() * corners.length)];
    const reach = between(62, 84);
    const towards = (x, y, amount) => `${round(cx + (x - cx) * amount)},${round(cy + (y - cy) * amount)}`;
    const points = cx === cy || cx + cy === 100
      ? `${cx},${cy} ${towards(100 - cx, cy, reach / 100)} ${towards(cx, 100 - cy, between(0.45, 0.8))}`
      : `${cx},${cy} ${towards(cx, 100 - cy, reach / 100)} ${towards(100 - cx, cy, between(0.45, 0.8))}`;
    const triangle = laid(`<polygon points="${points}"/>`, wedge);

    // The disc sits away from that corner.
    const dx = cx < 50 ? between(52, 74) : between(26, 48);
    const dy = cy < 50 ? between(52, 74) : between(26, 48);
    return sheet + triangle + laid(`<circle cx="${round(dx)}" cy="${round(dy)}" r="${round(between(13, 19))}"/>`, dot);
  },
};

/** The composition of each picture. Those that share one are drawn mirrored from each other. */
const COMPOSITIONS = [
  'bands', 'peaks', 'rings',
  'fan', 'orbit', 'steps', 'quarters', 'tiles', 'split', 'rings', 'peaks',
  'tiles', 'orbit', 'fan', 'quarters', 'bands', 'steps', 'split', 'orbit', 'sheets',
];

/** The inner markup of picture `n`, for a `viewBox="0 0 100 100"` SVG. */
function shapes(n) {
  const next = random(n * 7919 + 101);
  const between = (min, max) => min + next() * (max - min);
  const [ground, ...colours] = PALETTES[n];
  const name = COMPOSITIONS[n];
  const drawing = LAYOUTS[name](colours, between, next);
  // The second and third pictures of a composition face the other way.
  const earlier = COMPOSITIONS.slice(0, n).filter((other) => other === name).length;
  const facing = earlier === 1 ? ' transform="translate(100 0) scale(-1 1)"' : earlier === 2 ? ' transform="translate(0 100) scale(1 -1)"' : '';
  return `<rect width="100" height="100" fill="${ground}"/><g${facing}>${drawing}</g>`;
}

const drawn = new Map();

/** Picture `n` as an `<svg>` (square: whoever shows it gives it its shape). */
export function avatarSvg(n) {
  if (!isAvatar(n)) return '';
  if (!drawn.has(n)) drawn.set(n, `<svg class="avatar-pic" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice" aria-hidden="true">${shapes(n)}</svg>`);
  return drawn.get(n);
}
