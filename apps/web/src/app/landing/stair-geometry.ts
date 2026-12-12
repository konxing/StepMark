// Orthographic camera. Coordinates on the ground plane are (run, depth).
// The same camera projects the tread, the ball's centre and the landing shadow.
const sin = .53;
const cos = Math.sqrt(1 - sin * sin);
const tilt = .44;
const vertical = Math.sqrt(1 - tilt * tilt);
const stride = 132;
const rise = 51;
const first = 52;
export const radius = 44;
export const duration = 4500;
export const count = 4;
export const width = 118;
export const depth = 218;

const round = (value: number) => Math.round(value * 1000) / 1000;
export function project(run: number, height: number, z = 0) {
  return {
    x: round(140 + run * cos + z * sin),
    y: round(430 + (z * cos - run * sin) * tilt - height * vertical)
  };
}

export const plane = `matrix(${[cos, -sin * tilt, sin, cos * tilt, 0, 0].join(" ")})`;
export function step(index: number) {
  const height = first + rise * index;
  return { ...project(index * stride, height), h: round(height * vertical) };
}

// Front half of the rounded tread, from the left to the right silhouette.
export function wall(height: number, r: number) {
  const x = width / 2, z = depth / 2;
  const dx = (x - r) * cos + (z - r) * sin + r;
  const dy = ((z - r) * cos - (x - r) * sin) * tilt;
  const point = (a: number, b: number) => `${round(a * cos + b * sin)} ${round((b * cos - a * sin) * tilt)}`;
  const arc = `A${r} ${round(r * tilt)} 0 0 0`;
  const edge = `M${round(-dx)} ${round(-dy)} ${arc} ${point(-x, -z + r)}
    L${point(-x, z - r)} ${arc} ${point(-x + r, z)}
    L${point(x - r, z)} ${arc} ${round(dx)} ${round(dy)}`;
  return { edge, body: `${edge} v${-height} L${round(-dx)} ${round(-dy - height)} Z` };
}

// Uniform gravity. The impulse at each landing puts the next apex above
// the higher tread. Short rebounds at the summit dissipate energy.
const landings = [760, 1660, 2560, 3460, 3930, 4180, 4310];
const gravity = .00097;
export function ballAt(ms: number) {
  const t = Math.max(0, ms);
  const leg = landings.findIndex(end => t < end);
  const from = leg < 0 ? count - 1 : Math.min(count - 1, Math.max(0, leg - 1));
  const to = leg < 0 ? from : Math.min(count - 1, leg);
  const start = landings[leg - 1] ?? 0;
  const end = landings[leg] ?? 0;
  const fraction = leg <= 0 ? 0 : (t - start) / (end - start);
  const index = from + (to - from) * fraction;
  const lift = leg < 0 ? 0 : leg === 0 ? gravity * (end * end - t * t) / 2
    : gravity * (t - start) * (end - t) / 2;
  const z = leg > 0 && leg < count ? (leg === 2 ? 1 : -1) * 24 * Math.sin(Math.PI * fraction) : 0;
  const height = first + rise * index;
  const centre = project(index * stride, height + lift + radius, z);
  const ground = Math.round(index);
  return { centre, shadow: project(index * stride, first + rise * ground, z),
    distance: round(lift + rise * (index - ground)) };
}

// Browser interpolation handles the display refresh rate. Always include exact
// contacts, even on a display where a frame would straddle the landing.
export function motionSamples() {
  const times = new Set(landings);
  for (let ms = 0; ms <= duration; ms += 30) times.add(ms);
  return [...times].sort((a, b) => a - b).map(ms => ({ ...ballAt(ms), offset: ms / duration }));
}
