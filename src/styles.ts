/** One stylesheet for every page. Chart colours are checked for colour-blind readers on --card. */
export const STYLES = `
:root { color-scheme: light dark; --bg: #fafaf9; --fg: #1c1917; --muted: #6f6862; --line: #e7e5e4; --accent: #c2410c; --on-accent: #fff; --card: #ffffff; --hover: #f5f5f4;
  --ok: #15803d; --bad: #b91c1c; --warn: #a16207; --busy: #2370cd;
  --s-passed: #257de0; --s-failed: #dc3c3d; --s-cancelled: #a8a29e; --s-cf: #f47230; --s-gh: #6a4ce2; --s-time: #00b894; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #1c1917; --fg: #f5f5f4; --muted: #a8a29e; --line: #44403c; --accent: #fb923c; --on-accent: #1c1917; --card: #292524; --hover: #35302d;
    --ok: #4ade80; --bad: #f87171; --warn: #facc15; --busy: #6aabf1;
    --s-passed: #338ced; --s-failed: #dc3c3d; --s-cancelled: #78716c; --s-cf: #e76624; --s-gh: #9887ef; --s-time: #00a888; }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1100px; margin: 0 auto; padding: 28px 16px 64px; }
h1 { font-size: 1.5rem; line-height: 1.25; margin: 0 0 4px; overflow-wrap: anywhere; }
h2 { font-size: 1.05rem; margin: 32px 0 10px; }
p, li { color: var(--fg); }
.muted { color: var(--muted); }
a { color: var(--accent); }
:focus-visible { outline: 2px solid var(--busy); outline-offset: 2px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 16px; margin: 12px 0; }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
th { color: var(--muted); font-weight: 500; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
td.wrap { white-space: normal; min-width: 180px; }
.ok { color: var(--ok); } .bad { color: var(--bad); } .warn { color: var(--warn); } .busy { color: var(--busy); }
label { display: block; margin: 8px 0 4px; font-weight: 600; }
input[type=number] { width: 130px; }
input[type=text] { width: 100%; max-width: 360px; }
input[type=text], input[type=number] { padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); font: inherit; }
.setting { padding: 12px 0; border-top: 1px solid var(--line); } .setting:first-child { border-top: 0; padding-top: 0; } .setting label { margin-top: 0; } .setting p { margin: 4px 0 0; }
button { margin-top: 12px; padding: 8px 14px; border: 0; border-radius: 6px; background: var(--accent); color: var(--on-accent); font: inherit; font-weight: 600; cursor: pointer; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }

.top { background: var(--card); border-bottom: 1px solid var(--line); }
.top nav { max-width: 1100px; margin: 0 auto; padding: 0 16px; display: flex; gap: 20px; align-items: center; overflow-x: auto; }
.top a { color: var(--muted); text-decoration: none; padding: 13px 0 11px; border-bottom: 2px solid transparent; white-space: nowrap; }
.top a:hover, .top a[aria-current] { color: var(--fg); }
.top a[aria-current] { border-color: var(--accent); }
.top .brand { color: var(--fg); font-weight: 650; }
#stale { margin-left: auto; font-size: 0.85rem; white-space: nowrap; }

.icon { width: 18px; height: 18px; flex: none; vertical-align: -4px; }
.meta .icon { width: 14px; height: 14px; vertical-align: -2px; }
.spin { animation: spin 1.1s linear infinite; transform-origin: 50% 50%; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation: none; } }

.repos { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
.repo { display: block; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; color: var(--fg); text-decoration: none; min-width: 0; }
.repo:hover { background: var(--hover); }
.repo[aria-current] { border-color: var(--accent); }
.repo div { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.repo .muted { font-size: 0.88rem; margin-top: 2px; }
.list { background: var(--card); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.row { position: relative; display: flex; gap: 12px; padding: 12px 14px; border-top: 1px solid var(--line); align-items: flex-start; }
.row:first-child { border-top: 0; }
.row:hover { background: var(--hover); }
.row > .icon { margin-top: 3px; }
.row .grow { flex: 1; min-width: 0; }
.row .title { color: var(--fg); text-decoration: none; font-weight: 550; overflow-wrap: anywhere; }
/* The whole row opens the run, while links inside it stay usable. */
.row .title::after { content: ""; position: absolute; inset: 0; }
.row form, .row .meta a { position: relative; z-index: 1; }
.row .end { text-align: right; font-size: 0.88rem; white-space: nowrap; }
.meta { display: flex; flex-wrap: wrap; gap: 2px 14px; font-size: 0.88rem; color: var(--muted); }
.meta a { color: inherit; }
.note { font-size: 0.88rem; margin-top: 4px; }
.empty { padding: 20px 14px; color: var(--muted); }
@media (max-width: 640px) { .row { flex-wrap: wrap; } .row .grow { flex-basis: calc(100% - 30px); } .row .end { text-align: left; margin-left: 30px; } .row .end br { display: none; } .row .end .muted { margin-left: 10px; } }

.problem { border-left: 3px solid var(--bad); }
.problem p { margin: 4px 0; } .problem ul { margin: 4px 0; padding-left: 20px; }
.notice { border-left: 3px solid var(--busy); }
.head { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-start; justify-content: space-between; }
.head > div:first-child { flex: 1 1 320px; min-width: 0; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
.actions form { margin: 0; }
.btn, .actions button, .filters button { display: inline-block; margin: 0; padding: 6px 12px; font: inherit; font-size: 0.9rem; font-weight: 550; border: 1px solid var(--line); border-radius: 6px; background: var(--card); color: var(--fg); text-decoration: none; cursor: pointer; }
.btn:hover, .actions button:hover { background: var(--hover); }

.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 16px 0; }
.filters label { display: inline; margin: 0; font-weight: 400; }
select { padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--card); color: var(--fg); font: inherit; font-size: 0.9rem; max-width: 260px; }
.pager { display: flex; justify-content: space-between; margin-top: 12px; }

.run { display: grid; grid-template-columns: minmax(200px, 280px) minmax(0, 1fr); gap: 16px; margin-top: 20px; align-items: start; }
@media (max-width: 760px) { .run { grid-template-columns: minmax(0, 1fr); } }
.jobs { display: grid; gap: 4px; }
.jobs a { display: flex; gap: 10px; padding: 8px 10px; border-radius: 6px; color: var(--fg); text-decoration: none; font-size: 0.93rem; }
.jobs a:hover { background: var(--hover); }
.jobs a[aria-current] { background: var(--card); box-shadow: inset 0 0 0 1px var(--line); }
.jobs .name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.jobs .muted { flex: none; }
.panel-head { padding: 14px; display: flex; gap: 12px; align-items: flex-start; }
.panel-head .grow { flex: 1; min-width: 0; }
@media (max-width: 640px) { .panel-head { flex-wrap: wrap; } .panel-head .grow { flex-basis: calc(100% - 30px); } .panel-head .actions { margin-left: 30px; } }
.panel-head h2 { margin: 0; overflow-wrap: anywhere; }
.step { border-top: 1px solid var(--line); }
.step > summary, .step > .line { display: flex; gap: 10px; padding: 9px 14px; font-size: 0.93rem; }
.step > summary { cursor: pointer; list-style: none; }
.step > summary::-webkit-details-marker { display: none; }
.step > summary:hover { background: var(--hover); }
.step .name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.log { margin: 0; padding: 10px 14px 14px; overflow: auto; max-height: 70vh; background: #161412; color: #e7e5e4; font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.t-bold, .l-group { font-weight: 650; } .t-dim { opacity: 0.65; }
.t-black { color: #a8a29e; } .t-red, .l-error { color: #f87171; } .t-green { color: #4ade80; } .t-yellow, .l-warning { color: #facc15; }
.t-blue, .l-command { color: #7cb8f7; } .t-magenta { color: #f0abfc; } .t-cyan, .l-notice { color: #67e8f9; } .t-white { color: #fff; }

.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.stat { margin: 0; padding: 12px 14px; }
.stat b { display: block; font-size: 1.4rem; font-weight: 650; }
.stat .muted { font-size: 0.88rem; }
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); gap: 12px; margin-top: 12px; }
.chart { margin: 0; }
.chart:last-child:nth-child(odd) { grid-column: 1 / -1; }
.chart figcaption { font-weight: 600; font-size: 0.95rem; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 14px; font-weight: 400; font-size: 0.85rem; color: var(--muted); min-height: 1.5em; }
.key { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; }
.plot { position: relative; height: 150px; margin: 14px 0 24px 48px; border-bottom: 1px solid var(--muted); }
.tick { position: absolute; left: 0; right: 0; border-top: 1px solid var(--line); }
.tick span { position: absolute; right: calc(100% + 8px); top: -0.75em; font-size: 0.78rem; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cols { position: absolute; inset: 0; display: flex; }
.col { position: relative; flex: 1; display: flex; align-items: flex-end; justify-content: center; gap: 2px; padding: 0 1px; }
.col.on { background: color-mix(in srgb, var(--fg) 8%, transparent); }
.bar { flex: 1; max-width: 24px; display: flex; flex-direction: column-reverse; gap: 2px; min-height: 2px; border-radius: 4px 4px 0 0; overflow: hidden; }
.bar i { display: block; min-height: 2px; }
.col .x { position: absolute; top: calc(100% + 5px); left: 50%; transform: translateX(-50%); font-size: 0.78rem; color: var(--muted); white-space: nowrap; }
#tip { position: fixed; z-index: 5; pointer-events: none; background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; font-size: 0.85rem; box-shadow: 0 4px 16px rgb(0 0 0 / 0.18); }
#tip div { display: flex; gap: 8px; align-items: center; } #tip i { width: 12px; height: 3px; border-radius: 2px; }
.spark { width: 84px; height: 22px; vertical-align: middle; }
.meter { height: 8px; border-radius: 4px; background: color-mix(in srgb, var(--busy) 22%, var(--card)); overflow: hidden; margin-top: 8px; }
.meter i { display: block; height: 100%; background: var(--busy); border-radius: 4px; }
.meter.full i { background: var(--warn); }
details.data { margin-top: 12px; } details.data > summary { cursor: pointer; color: var(--muted); }
`;
