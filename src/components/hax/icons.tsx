// 12x12 pixel icons. Letters map to palette tokens.
const PAL: Record<string, string> = {
  b: "var(--hax-bone)",
  d: "var(--hax-bone-dim)",
  l: "var(--hax-lavender)",
  i: "var(--hax-indigo)",
  k: "var(--hax-black)",
  r: "var(--hax-red)",
  g: "var(--hax-ok)",
};
const MAPS = {
  messenger: [
    "............",
    "kkkkkkkkkkkk",
    "kbbbbbbbbbbk",
    "kblbbbbbblbk",
    "kbblbbbblbbk",
    "kbbblbblbbbk",
    "kbbbbllbbbbk",
    "kbbbbbbbbbbk",
    "kbbbbbbbbbbk",
    "kkkkkkkkkkkk",
    "..........rr",
    "..........rr",
  ],
  relay: [
    "kkkkkkkkkkkk",
    "kddddddddgdk",
    "kkkkkkkkkkkk",
    "kddddddddrdk",
    "kkkkkkkkkkkk",
    "kddddddddgdk",
    "kkkkkkkkkkkk",
    ".....kk.....",
    ".....kk.....",
    "..kkkkkkkk..",
    "..kllllllk..",
    "..kkkkkkkk..",
  ],
  meteora: [
    "............",
    "......l.....",
    ".....lil....",
    "....liiil...",
    "...liiiiil..",
    "..liiiiiiil.",
    "..liiibiiil.",
    "..liibbiiil.",
    "...liiiiil..",
    "....lllll...",
    "llllllllllll",
    ".l.l.l.l.l.l",
  ],
  agent: [
    "............",
    "..kkkk......",
    ".kllllk.....",
    "kllkkllk....",
    "klk..klkkkkk",
    "kllkkllbbbbk",
    ".kllllkkkbbk",
    "..kkkk...kbk",
    ".........kbk",
    "..........k.",
    "............",
    "............",
  ],
  protocol: [
    "..kkkkkkk...",
    "..kbbbbbkk..",
    "..kbiiibbkk.",
    "..kbbbbbbbk.",
    "..kbiiiiibk.",
    "..kbbbbbbbk.",
    "..kbiiiibbk.",
    "..kbbbbbbbk.",
    "..kbiiiiibk.",
    "..kbbbbbbbk.",
    "..kkkkkkkkk.",
    "............",
  ],
  link: [
    "............",
    ".kkkk..kkkk.",
    ".kbbk..kbbk.",
    ".kbbk..kbbk.",
    ".kkkk..kkkk.",
    "..k......k..",
    "..kggggggk..",
    "..k......k..",
    ".kkkk..kkkk.",
    ".kllk..kllk.",
    ".kkkk..kkkk.",
    "............",
  ],
  hax: [
    "............",
    ".rr.gg.ii...",
    ".rr.gg.ii...",
    "............",
    "l..l.ll.l..l",
    "l..ll..l.ll.",
    "llll.lll..l.",
    "l..ll..l.ll.",
    "l..ll..ll..l",
    "............",
    "............",
    "............",
  ],
} as const;
export type IconName = keyof typeof MAPS;

export function PixelIcon({ name, size = 32 }: { name: IconName; size?: number }) {
  const rows = MAPS[name];
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden="true">
      {rows.flatMap((row, y) =>
        [...row].map((c, x) =>
          c === "." ? null : <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" fill={PAL[c] ?? "transparent"} />,
        ),
      )}
    </svg>
  );
}
