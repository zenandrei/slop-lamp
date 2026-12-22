// Styles live inside a shadow root so pages can't restyle the lamp and the lamp can't break pages.
export const CSS = /* css */ `
:host { all: initial; }
.root {
  --lamp: #5B21D6; --ink: #1C1433; --ink-2: #2A1F4A; --paper: #F4F1FF; --haze: #A69DC4;
  --ai: #FF4FA3; --mark: #F2E34B; --signed: #3DA5FF; --broken: #FF9F1C; --claude: #C9A7FF; --none: #8C879B;
  --serif: ui-serif, "New York", "Iowan Old Style", Georgia, serif;
  --sans: ui-sans-serif, -apple-system, "Segoe UI", system-ui, sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, monospace;
  position: fixed; inset: 0; pointer-events: none; z-index: 2147483646;
  font: 13px/1.4 var(--sans); color: var(--paper);
}
/* Layers that the browser scrolls together with the page: see layers.js */
.port { position: absolute; left: 0; top: 0; } .port.clip { overflow: clip; }
.moves { position: absolute; left: 0; top: 0; width: 1px; height: 1px; will-change: transform; }
.spot { position: absolute; left: 0; top: 0; }
.mark { position: absolute; left: 0; top: 0; pointer-events: none; }
.mark[hidden] { display: none; }

.tone-ai { --c: var(--ai); } .tone-mark { --c: var(--mark); } .tone-signed { --c: var(--signed); }
.tone-broken { --c: var(--broken); } .tone-claude { --c: var(--claude); } .tone-none { --c: var(--none); }
.tone-pending { --c: var(--lamp); }

/* Frame: a hairline in the verdict colour, with a soft fluorescent bleed. */
/* --ct/--cr/--cb/--cl: how much of the media is cropped on each side, set in place() */
.frame { position: absolute; inset: var(--ct, 0) var(--cr, 0) var(--cb, 0) var(--cl, 0); border-radius: 3px; opacity: 0; transition: opacity .3s; }
.mark.found .frame { opacity: 1; box-shadow: inset 0 0 0 1.5px var(--c), 0 0 18px -4px var(--c); }
.mark.tone-broken.found .frame { box-shadow: none; outline: 1.5px dashed var(--c); outline-offset: -1.5px; }

/* Stamp: the verdict, pinned to the corner like an inspector's mark. */
.stamp {
  pointer-events: auto; position: absolute; left: calc(8px + var(--cl, 0px)); top: calc(8px + var(--ct, 0px)); max-width: calc(100% - 16px - var(--cl, 0px) - var(--cr, 0px));
  display: inline-flex; align-items: center; gap: 7px; padding: 5px 10px 5px 7px; border: 0; border-radius: 999px;
  background: rgba(28, 20, 51, .86); color: var(--paper); font: 600 12px/1.2 var(--sans); cursor: pointer;
  backdrop-filter: blur(8px) saturate(1.4); box-shadow: 0 0 0 1px rgba(255,255,255,.08), 0 4px 14px rgba(10, 4, 30, .35);
  /* visibility, not just opacity: an unseen stamp must not catch clicks or keyboard focus */
  visibility: hidden; opacity: 0; transform: translateY(-3px); transition: opacity .25s, transform .25s, visibility .25s;
}
.mark.found .stamp, .mark.show-none .stamp, .mark.scanning .stamp, .mark.open .stamp { visibility: visible; opacity: 1; transform: none; }
/* Scanning chip: small and quiet, in the stamp's spot. Clean media loses it when the check ends. */
.mark.scanning:not(.found) .stamp { --c: var(--lamp); padding: 4px 9px 4px 7px; font-weight: 500; font-size: 11px; color: var(--haze); background: rgba(28, 20, 51, .62); }
.mark.scanning:not(.found) .stamp .dot { width: 7px; height: 7px; background: #9B7BFF; box-shadow: 0 0 6px #9B7BFF; animation: pulse 1.1s ease-in-out infinite; }
.stamp:focus-visible { outline: 2px solid var(--paper); outline-offset: 2px; }
.stamp .dot { width: 9px; height: 9px; flex: none; border-radius: 50%; background: var(--c); box-shadow: 0 0 8px var(--c); }
.mark.pending .stamp .dot { animation: pulse 1.2s ease-in-out infinite; }
/* Video Seal still running: a faint ring breathes around the dot */
.mark.deep .stamp .dot { animation: ring 1.6s ease-out infinite; }
@keyframes ring { 0% { box-shadow: 0 0 0 0 rgba(166, 157, 196, .7), 0 0 8px var(--c); } 100% { box-shadow: 0 0 0 5px rgba(166, 157, 196, 0), 0 0 8px var(--c); } }
@keyframes pulse { 50% { opacity: .35; } }
.stamp .t { white-space: nowrap; }
.stamp .s { font-weight: 400; color: var(--haze); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 0; transition: max-width .3s; }
.stamp:hover .s, .stamp:focus-visible .s, .mark.open .stamp .s { max-width: 240px; }
.mark.small .stamp { left: calc(4px + var(--cl, 0px)); top: calc(4px + var(--ct, 0px)); padding: 4px; }
.mark.small .stamp .t, .mark.small .stamp .s { display: none; }

/* UV inspection: the lamp switches on over the media. */
.uv { position: absolute; inset: 0; clip-path: inset(var(--ct, 0) var(--cr, 0) var(--cb, 0) var(--cl, 0)); border-radius: 3px; opacity: 0; transition: opacity .35s; overflow: hidden;
  backdrop-filter: grayscale(.7) brightness(.42) contrast(1.25); background: rgba(70, 22, 190, .42); }
.mark.open .uv { opacity: 1; }
.uv svg { position: absolute; inset: 0; width: 100%; height: 100%; }
.uv canvas { position: absolute; }
.uv .fibers { filter: drop-shadow(0 0 2px var(--mark)) drop-shadow(0 0 6px rgba(242, 227, 75, .45)); }
.uv .seal { opacity: .95; }
.uv .seal circle { fill: none; stroke: var(--c); stroke-width: 1.5; stroke-dasharray: 600; stroke-dashoffset: 600; }
.mark.open .uv .seal circle { animation: draw 1.1s .1s cubic-bezier(.2, .7, .2, 1) forwards; }
@keyframes draw { to { stroke-dashoffset: 0; } }
.uv .seal text { fill: var(--c); font: 600 9.5px var(--sans); letter-spacing: .6px; }
.uv .seal .center { font: 600 15px var(--serif); letter-spacing: 0; text-anchor: middle; }
.uv .none-msg { position: absolute; inset: auto 0 14px 0; text-align: center; color: var(--haze); font: 13px var(--sans); }

/* Seal track: Video Seal confidence along the video's timeline. */
.track { display: none; position: absolute; left: 0; right: 0; bottom: var(--cb, 0); height: 22px; pointer-events: none; opacity: 0; transition: opacity .3s;
  background: linear-gradient(transparent, rgba(28, 20, 51, .55)); }
.mark.video .track { display: block; }
.mark.sealed .track, .mark.video.open .track { opacity: 1; }
.track i { position: absolute; bottom: 3px; width: 3px; margin-left: -1.5px; border-radius: 2px; background: var(--none); }
.track i.hit { background: var(--mark); box-shadow: 0 0 6px var(--mark); }
.track i.live { width: 2px; }
.track b { position: absolute; top: 2px; bottom: 2px; width: 1px; background: var(--paper); opacity: .8; }

/* Card: the evidence, next to the media. */
.card {
  box-sizing: border-box; pointer-events: auto; position: absolute; width: 344px; max-height: min(70vh, 560px); overflow: auto;
  background: var(--ink); color: var(--paper); border-radius: 14px; padding: 16px 16px 12px;
  box-shadow: 0 0 0 1px rgba(255,255,255,.07), 0 24px 60px -12px rgba(10, 4, 30, .6), 0 0 40px -18px var(--c);
  opacity: 0; transform: translateY(4px) scale(.98); transform-origin: top left; transition: opacity .2s, transform .2s;
}
.card.in { opacity: 1; transform: none; }
.card h2 { margin: 0; font: 600 20px/1.2 var(--serif); display: flex; align-items: center; gap: 9px; }
.card h2 .dot { width: 11px; height: 11px; border-radius: 50%; background: var(--c); box-shadow: 0 0 10px var(--c); flex: none; }
.card .sub { margin: 4px 0 0 20px; color: var(--haze); }
.card section { margin-top: 14px; padding-top: 12px; border-top: 1px solid rgba(166, 157, 196, .18); }
.card h3 { margin: 0 0 8px; font: 600 13px var(--sans); color: var(--paper); display: flex; justify-content: space-between; gap: 8px; }
.card h3 small { font-weight: 400; color: var(--haze); }
.card dl { display: grid; grid-template-columns: 74px 1fr; gap: 5px 10px; margin: 0; }
.card dt { color: var(--haze); }
.card dd { margin: 0; overflow-wrap: anywhere; }
.card .ok { color: #8FE3B5; } .card .warn { color: var(--broken); }
.card ol { margin: 0; padding-left: 18px; } .card li { margin: 2px 0; }
.card p { margin: 8px 0 0; color: var(--haze); }
.bits { display: grid; gap: 2px; margin: 4px 0 6px; }
.bits i { aspect-ratio: 1; border-radius: 1.5px; background: rgba(166, 157, 196, .18); }
.bits i.on { background: var(--mark); box-shadow: 0 0 4px rgba(242, 227, 75, .6); }
.bits i.off { background: var(--broken); }
.matrix { display: grid; grid-template-columns: repeat(16, 1fr); gap: 3px; width: 176px; margin: 6px 0; }
.matrix i { aspect-ratio: 1; border-radius: 50%; box-shadow: inset 0 0 0 1.2px var(--mark); }
.matrix i.one { background: var(--mark); }
.spark { display: flex; align-items: flex-end; gap: 2px; height: 34px; margin: 6px 0 2px; }
.spark i { flex: 1; border-radius: 2px 2px 0 0; background: var(--none); min-height: 2px; }
.spark i.hit { background: var(--mark); }
.card footer { display: flex; justify-content: space-between; align-items: center; margin-top: 14px; color: var(--haze); font-size: 12px; }
.card button.close { pointer-events: auto; border: 0; background: var(--ink-2); color: var(--paper); font: 600 12px var(--sans);
  padding: 6px 12px; border-radius: 999px; cursor: pointer; }
.card button.close:focus-visible { outline: 2px solid var(--paper); }
.mono { font-family: var(--mono); font-size: 11.5px; }

@media (prefers-reduced-motion: reduce) {
  .mark.scanning .stamp .dot, .mark.deep .stamp .dot { animation: none; }
  .mark.open .uv .seal circle { animation: none; stroke-dashoffset: 0; }
  .stamp, .card, .frame, .uv { transition: none; }
}
`;
