import Journey from "./journey";
import { ballAt, depth, duration, plane, radius, step, wall, width } from "./stair-geometry";

// Light falls from above and left. A highlight at the rounded front edge
// separates the two vertical faces, including at small phone sizes.
const materials = [
  ["#fbfffe", "#bef4de", "#ddfaf1", "#86cebc", "#6ab6a9"],
  ["#dbfff0", "#85e6c5", "#94ebcc", "#40b494", "#26937f"],
  ["#a6f7d9", "#48ceaa", "#52d5ae", "#138f74", "#0c695f"],
  ["#65e0b0", "#1ca882", "#22ac84", "#096856", "#074638"]
] as const;

function Tread({ index }: { index: number }) {
  const { x, y, h } = step(index);
  const { edge, body } = wall(h, 17);
  const [sky, top, light, mid, dark] = materials[index]!;
  return <g transform={`translate(${x} ${y})`}>
    <defs>
      <linearGradient id={`side${index}`} x2="1" y2="0">
        <stop stopColor={mid} />
        <stop offset=".07" stopColor={light} />
        <stop offset=".44" stopColor={mid} />
        <stop offset=".52" stopColor={light} />
        <stop offset=".6" stopColor={mid} />
        <stop offset=".79" stopColor={dark} />
        <stop offset=".97" stopColor={mid} />
        <stop offset="1" stopColor={dark} />
      </linearGradient>
      <linearGradient id={`top${index}`} x2=".8" y2="1">
        <stop stopColor={sky} />
        <stop offset=".75" stopColor={top} />
        <stop offset="1" stopColor={light} />
      </linearGradient>
    </defs>
    <g data-tread="">
      <g transform={`translate(0 ${h})`}>
        <path d={body} fill={`url(#side${index})`} />
        <path d={body} fill="url(#patina)" />
        <path d={edge} fill="none" stroke={dark} strokeWidth="2" opacity=".6" />
        <path d={edge} transform="translate(0 -6)" fill="none" stroke="white" strokeOpacity=".25" />
      </g>
      <g transform={plane}>
        <rect x={-width / 2} y={-depth / 2} width={width} height={depth} rx="17" fill={`url(#top${index})`} />
        <rect x={-width / 2 + 5} y={-depth / 2 + 5} width={width - 10} height={depth - 10}
          rx="13" fill="none" stroke="white" strokeOpacity=".55" strokeWidth="1.25" />
      </g>
      <path d={edge} fill="none" stroke="#fff" strokeOpacity=".72" strokeWidth="1.5" />
      <path d={edge} transform="translate(0 4)" fill="none" stroke="#fff" strokeOpacity=".21" />
    </g>
  </g>;
}

export default function Staircase() {
  const { centre, shadow } = ballAt(duration);
  return <Journey>
    <svg viewBox="0 0 632 532" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id="amber" cx=".32" cy=".24" r=".78">
          <stop stopColor="#fff6ae" />
          <stop offset=".38" stopColor="#ffd358" />
          <stop offset=".69" stopColor="#ffac25" />
          <stop offset=".9" stopColor="#df7312" />
          <stop offset="1" stopColor="#ffb54b" />
        </radialGradient>
        <radialGradient id="soft">
          <stop stopColor="#022f24" stopOpacity=".56" />
          <stop offset="1" stopColor="#0b4f43" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="patina" x2=".28" y2="1">
          <stop stopColor="#eefff8" stopOpacity=".35" />
          <stop offset=".56" stopColor="#0d715b" stopOpacity="0" />
          <stop offset=".93" stopColor="#004037" stopOpacity=".22" />
          <stop offset="1" stopColor="white" stopOpacity=".25" />
        </linearGradient>
        <path id="gleam" d="M0 -12Q1 -1 12 0Q1 1 0 12Q-1 1 -12 0Q-1 -1 0 -12" />
      </defs>
      <g stroke="var(--accent)" opacity=".21">
        <ellipse cx="320" cy="271" rx="308" ry="128" transform="rotate(-32 320 271)" />
        <circle cx="320" cy="271" r="229" strokeDasharray="2 8" />
      </g>
      <g fill="var(--accent)">
        <use href="#gleam" transform="translate(170 106) scale(.85)" />
        <circle cx="82" cy="249" r="4" />
        <circle cx="563" cy="397" r="6" />
      </g>
      <g fill="#f2a221">
        <use href="#gleam" transform="translate(530 60) scale(1.25)" />
        <use href="#gleam" transform="translate(556 80) scale(.58)" />
        <circle cx="295" cy="102" r="4" />
      </g>
      <ellipse cx="335" cy="392" rx="305" ry="99" transform="rotate(-12 335 392)" fill="url(#soft)" opacity=".42" />
      {materials.map((_, i) => {
        const { x, y, h } = step(i);
        return <ellipse key={i} cx={x} cy={y + h + 8} rx="143" ry="75" fill="url(#soft)" />;
      })}
      {materials.map((_, i) => <Tread index={materials.length - 1 - i} key={i} />)}
      <g data-shadow="" transform={`translate(${shadow.x} ${shadow.y})`}>
        <ellipse cx="4" cy="1" rx="53" ry="23" fill="url(#soft)" />
        <ellipse rx="27" ry="9" fill="url(#soft)" />
      </g>
      <g data-ball="" transform={`translate(${centre.x} ${centre.y})`}>
        <circle r={radius} fill="url(#amber)" />
        <path d="M-32 -14 Q-25 -31 -7 -34" stroke="white" strokeOpacity=".64" strokeWidth="4" strokeLinecap="round" />
        <path d="M-37 12 A39 39 0 0 0 34 19" stroke="#ffe890" strokeOpacity=".48" strokeWidth="2" />
      </g>
    </svg>
  </Journey>;
}
