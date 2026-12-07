# herdr-agent-team

A [Herdr](https://herdr.dev) app mod. Press **Cmd+M** to open a three-step wizard:

1. **Mission**: name the team, write its mission, set up the orchestrator.
2. **Agents**: add steps. Steps run top to bottom; agents in one step run in parallel. Each agent
   gets a name (its tab title and `hc` address), a type and a folder.
3. **Review & start**: see the flow as cards, read each agent's brief, press **Start team**.

Each new agent opens as a tab in the current space and gets its brief: its role, its folder and
the `hc` addresses of its teammates. Agents message each other with `hc send`.

## Install

Needs the Herdr desktop app (`herdr-app`, with `hc`) and Node.js 18+.

```sh
git clone https://github.com/javierzagal/herdr-agent-team
cd herdr-agent-team
cp -R mods/agent-team ~/.config/herdr-app/mods/
install -m 755 bin/herdr-team ~/.local/bin/herdr-team   # any folder on your PATH
herdr-app check ~/.config/herdr-app/mods/agent-team
```

Then add the key to `~/.config/herdr-app/keys.json`, in the `global` section (see `keys.json`):

```json
"cmd-m": "mod.open:agent-team"
```

Or ask your Herdr agent to add this repo: it follows the steps in Herdr's `AGENTS.md`.

## What it runs

- The mod runs `herdr-team` (the CLI in `bin/`) and `find` to list git repos under your roots.
  Roots start at `~`; change them in any folder picker.
- `herdr-team` drives Herdr with `hc`. It keeps member types in `~/.config/herdr-team/types/`
  (built-ins are created on first run) and teams in `~/.config/herdr-app/data/agent-team/`.
- Agents can prefill the wizard: `herdr-team draft plan.json`. `herdr-team --skill` prints the
  agent guide; `herdr-team example` prints a sample plan.

## Files

| Path | What |
|---|---|
| `mods/agent-team/` | the mod (`main.js`, `mod.json`) |
| `bin/herdr-team` | the CLI the mod calls (Node, no dependencies) |
| `keys.json` | the key the mod expects |
| `RECIPE.md` | a brief to rebuild the mod from scratch |
