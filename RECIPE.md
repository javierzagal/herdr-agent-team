# Agent team

An overlay canvas (Cmd+M) to plan and start a team of coding agents: one orchestrator and
members in lanes and steps. Start opens one tab per agent and briefs each one.

**What you see:** a 1400×860 overlay. Top bar: title, team name input, hint, "New team", Esc.
Left column: member types (drag onto a lane, click to edit, "+ New type") and the running agents
(drag in or click). Center: a BPMN-like canvas. The orchestrator is a start circle on the left;
lanes are folders (rows), steps are columns, joined by arrows. Each member type has a shape
(rect, pill, circle, diamond, hexagon) and a theme color. Right: an inspector for the selected
node (role, folder picker, notes). Bottom: mission (goes to the orchestrator), the selected
node's brief, errors and the "Start team" button.

**How it behaves:** drop a type on a lane to add a member in that folder; drop near a node's
right edge to start a new step after it; drop on the empty zone for a new lane. Folders come
from git repos found under the roots (default `~`). Start writes a plan and runs
`herdr-team launch plan.json` with progress. An open canvas picks up drafts written by
`herdr-team draft`. The canvas is saved per mod (`canvas.v2`).

**Built from:** `mod.json` with `place: "none"`, an overlay and a palette entry. `main.js` uses
gpui-kit (`View`, `div`, `PathBuilder`), gpui-base inputs, and `herdr` (`agents`, `terminals`,
`focused`, `exec`, `home`, `appHome`, `theme`, `run`, `settings`, `readTextFile`, `pickFolder`,
`notify`). All launch logic lives in the `herdr-team` CLI (Node, uses `hc`); the mod only
calls it.
