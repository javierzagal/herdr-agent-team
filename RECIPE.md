# Agent team

An overlay wizard (Cmd+M) to plan and start a team of coding agents: one orchestrator and agents
in steps. Start opens one tab per agent and briefs each one.

**What you see:** a 1400×860 overlay. Top bar: title, a stepper of three pills (1 Mission,
2 Agents, 3 Review & start; a pill shows ✓ when its page has no problems), "New team", Esc.
Footer: the first problem of the page in red (or a status line), Back, Next, and on the last
page a green "Start team".

- **Mission:** team name (required, a-z 0-9 -, red border while invalid), mission textarea,
  orchestrator name, folder picker and notes. Right column: saved teams with a live dot.
- **Agents:** the orchestrator card, then step cards stacked top to bottom and joined by "then".
  A step card has a number badge, "starts first" / "starts when step N is done", "N agents run
  in parallel", ↑ ↓ and "Remove step". Each agent is a row filled in its type color with a
  color bar on the left: Name * (red while empty), a type button (opens type chips), a folder
  button (opens recent, live and repo folders), notes, ↑ ↓ ×. Under the rows: "+ Add a parallel
  agent" and "+ Use a running agent". Below: "+ Add step N". Right column: the agent types
  (swatch, label, read-only or not) and "+ New type"; a click opens the type editor.
- **Review & start:** the flow centered, top to bottom: orchestrator card, ▼, "Step N" and its
  cards side by side. Right column: the brief of the selected card.

**Cards:** 210×62, rounded 10, the type color at 24% over the popover color, a 4 px bar in the
type color, bold name, type label in its color, folder in dim text. Status: working = pulsing
dot and working color, done = ✓ badge, blocked = ! badge, gone = 45% opacity.

**How it behaves:** pages can be visited in any order; Start needs every problem solved. Start
writes a plan and runs `herdr-team launch plan.json`, reading progress from a JSONL file. While a
team runs, only the review page shows, with a broadcast input, "Send briefs again" and
"Disband". An open wizard picks up drafts from `herdr-team draft` and jumps to review. State is
saved per mod (`canvas.v2`).

**Built from:** `mod.json` with `place: "none"`, an overlay and a palette entry. `main.js` uses
gpui-kit (`View`, `div`), gpui-base inputs, and `herdr` (`agents`, `terminals`, `focused`,
`exec`, `home`, `appHome`, `theme`, `run`, `settings`, `readTextFile`, `pickFolder`, `notify`).
All launch logic lives in the `herdr-team` CLI (Node, uses `hc`); the mod only calls it.
