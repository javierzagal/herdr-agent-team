// @ts-check
// Agent team: a three-step wizard. 1 Mission: team name, mission, orchestrator. 2 Agents: steps
// run top to bottom; agents in one step run in parallel; each needs a name, a type and a folder.
// 3 Review & start: the flow as cards, each agent's brief, Start. `herdr-team launch` opens one
// tab per new agent in the shown space and sends every agent its brief (role, folder,
// teammates' hc addresses). Agents can prefill it with `herdr-team draft plan.json`. Agent
// types (color, brief) come from `herdr-team types`.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { agents, terminals, focused, exec, home, appHome, theme, run, checking, settings, readTextFile, pickFolder, notify } from "herdr";
import * as fs from "fs/promises";

const DEFAULT_ROOTS = ["~"];
const PAGES = [["mission", "Mission"], ["agents", "Agents"], ["review", "Review & start"]];
const CANVAS_KEY = "canvas.v2";
const SLUG = /^[a-z][a-z0-9-]{0,23}$/;
const slug = (s) => (s ?? "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
const short = (p) => (p && p.startsWith(home()) ? "~" + p.slice(home().length) : p ?? "");
const base = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop() || p;

// A theme color at alpha a (0..1). Theme colors are #rrggbb[aa]; anything else is returned as is.
const alpha = (c, a) => {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(c ?? "");
  return m ? `#${m[1]}${Math.round(a * 255).toString(16).padStart(2, "0")}` : c;
};
// Colors a type may use: theme names, never the status colors (done/working/blocked) or the
// red/green/yellow ansi colors that read like them.
const TYPE_COLORS = ["accent", "foreground", "muted", "ansi4", "ansi5", "ansi6", "ansi12", "ansi13", "ansi14"];
const BRIEF_VARS = "{{team}} {{address}} {{role}} {{ROLE}} {{kind}} {{folder}} {{notes}} {{mission}} {{lead}} {{lead_role}} {{roster}} {{step}} {{steps}} {{before}} {{after}}";
const FALLBACK_TYPES = [
  { name: "builder", label: "Builder", shape: "rect", color: "accent", readonly: false, builtin: true },
  { name: "reviewer", label: "Reviewer", shape: "diamond", color: "ansi4", readonly: true, builtin: true },
];

export default class AgentTeam extends View {
  init(_props, cx) {
    this.page = "mission";      // mission | agents | review: the wizard step on screen
    this.typePick = null;       // node id whose type list is open
    this.addMenu = null;        // step whose "running agent" list is open
    this.folders = [];          // { path, name, group }
    this.types = FALLBACK_TYPES;
    this.nodes = [];
    this.nextId = 1;
    this.selected = null;
    this.menu = null;           // node id whose folder list is open in the inspector
    this.preview = "";
    this.previewRole = null;    // whose brief this.preview is
    this.editing = null;        // the type editor's state, or null
    this.phase = "edit";        // edit | starting | running
    this.progress = {};         // role -> state
    this.message = "";
    this.teamRecord = null;
    this.records = [];
    this.dataDir = `${appHome()}/data/agent-team`;

    this.teamInput = InputState.new({ placeholder: "team-name" });
    this.teamInput.on("change", (_e, cx) => { this.schedulePreview(cx); cx.notify(); });
    this.mission = TextareaState.new({ placeholder: "Mission for the orchestrator: what the team must achieve. Empty = it waits for you.", rows: 4 });
    this.mission.on("change", (_e, cx) => { this.schedulePreview(cx); cx.notify(); });
    this.broadcast = InputState.new({ placeholder: "Message every member…" });
    this.broadcast.on("submit", (_e, cx) => this.sendBroadcast(cx));

    this.resetCanvas();
    if (checking()) return;
    this.restore(cx);
    this.schedulePreview(cx);
    cx.spawn(async (cx) => { await this.loadTypes(); await this.scanFolders(); await this.loadRecords(); cx.notify(); });
    // Open marker for `herdr-team draft`, and draft pickup while open.
    cx.timer.every(1500, (cx) => this.tick(cx));
    this.tick(cx);
  }

  async close() {
    if (checking()) return;
    this.save();
    await fs.unlink(`${this.dataDir}/open`).catch(() => {});
  }

  // ---------- types ----------
  async loadTypes() {
    try {
      const r = await this.cli(["types"]);
      const list = JSON.parse(r.stdout);
      if (Array.isArray(list) && list.length) this.types = list;
    } catch (e) { console.log("agent-team types", String(e)); }
  }

  typeOf(kind) {
    return this.types.find((x) => x.name === kind) ?? { name: kind, label: kind, shape: "rect", color: "accent", readonly: false, unknown: true };
  }

  typeColor(type, t) { return t[type.color] ?? t.accent; }

  // ---------- model ----------
  newNode(lead, extra = {}) {
    const node = {
      id: this.nextId++, lead, kind: lead ? "orchestrator" : (extra.kind && extra.kind !== "orchestrator" ? extra.kind : "builder"),
      roleInput: InputState.new({ placeholder: lead ? "orchestrator" : "name, e.g. api", value: extra.role ?? (lead ? "orchestrator" : "") }),
      notesInput: InputState.new({ placeholder: lead ? "notes (optional)" : "what it owns (optional)", value: extra.notes ?? "" }),
      folder: extra.folder ?? (extra.terminal ? null : this.tabFolder()), terminal: extra.terminal ?? null,
      step: Number.isInteger(extra.step) && extra.step >= 1 ? extra.step : 1,
    };
    node.roleInput.on("change", (_e, cx) => { this.schedulePreview(cx); cx.notify(); });
    node.notesInput.on("change", (_e, cx) => { this.schedulePreview(cx); cx.notify(); });
    this.nodes.push(node);
    return node;
  }

  // The folder of the tab that is open now: the start folder for every new node.
  tabFolder() {
    if (checking()) return null;
    try { return focused()?.cwd ?? null; } catch { return null; }
  }

  removeNode(node) {
    node.roleInput.release(); node.notesInput.release();
    this.nodes = this.nodes.filter((n) => n !== node);
    if (this.selected === node.id) this.selected = this.nodes[0]?.id ?? null;
    if (this.menu === node.id) this.menu = null;
    this.normalizeSteps();
  }

  // Steps become 1..n in order: gaps close, empty steps collapse.
  normalizeSteps() {
    const ms = this.nodes.filter((n) => !n.lead);
    const order = [...new Set(ms.map((n) => n.step ?? 1))].sort((a, b) => a - b);
    for (const n of ms) n.step = order.indexOf(n.step ?? 1) + 1;
  }

  stepCount() { return Math.max(0, ...this.nodes.filter((n) => !n.lead).map((n) => n.step)); }

  // The step a drop target means; an insert shifts later steps (except `moving`) by one.
  stepFor(target, moving) {
    if (target.insertAfter == null) return target.step;
    for (const n of this.nodes) if (!n.lead && n !== moving && n.step > target.insertAfter) n.step++;
    return target.insertAfter + 1;
  }

  resetCanvas() {
    for (const n of [...this.nodes]) this.removeNode(n);
    const lead = this.newNode(true);
    this.newNode(false, { role: "" });
    this.selected = lead.id;
    this.page = "mission"; this.typePick = null; this.addMenu = null;
    this.phase = "edit"; this.progress = {}; this.message = ""; this.teamRecord = null;
  }

  role(n) { return slug(n.roleInput.value()) || (n.lead ? "orchestrator" : ""); }

  plan() {
    const mem = (n) => {
      const m = { role: this.role(n), notes: n.notesInput.value().trim() };
      if (!n.lead) { m.kind = n.kind; m.step = n.step; }
      if (n.terminal) m.terminal = n.terminal; else m.folder = n.folder;
      return m;
    };
    const lead = this.nodes.find((n) => n.lead);
    return {
      team: slug(this.teamInput.value()),
      mission: this.mission.value().trim(),
      orchestrator: lead ? mem(lead) : null,
      builders: this.nodes.filter((n) => !n.lead).map(mem),
    };
  }

  problems() { return [...this.pageProblems("mission"), ...this.pageProblems("agents")]; }

  // What blocks a wizard page. The orchestrator belongs to "mission", the members to "agents".
  pageProblems(page) {
    const p = [];
    const roles = new Map();
    for (const n of this.nodes) { const r = this.role(n); if (r) roles.set(r, (roles.get(r) ?? 0) + 1); }
    const check = (n, who) => {
      const r = this.role(n);
      if (!r) p.push(`${who}: give it a name.`);
      else if (roles.get(r) > 1) p.push(`The name "${r}" is used twice.`);
      if (!n.terminal && !n.folder) p.push(`${r || who}: pick a folder.`);
      if (!n.lead && this.typeOf(n.kind).unknown) p.push(`${r || who}: unknown type "${n.kind}".`);
    };
    if (page === "mission") {
      if (!SLUG.test(slug(this.teamInput.value()))) p.push("Name the team (a-z, 0-9, -).");
      const lead = this.nodes.find((n) => n.lead);
      if (lead) check(lead, "The orchestrator");
    } else if (page === "agents") {
      const ms = this.nodes.filter((n) => !n.lead);
      if (!ms.length) p.push("Add at least one agent.");
      ms.forEach((n) => check(n, `Step ${n.step} agent`));
    } else return this.problems();
    return [...new Set(p)];
  }

  // ---------- persistence ----------
  save() {
    try {
      localStorage.setItem(CANVAS_KEY, JSON.stringify({
        team: this.teamInput.value(), mission: this.mission.value(), page: this.page, phase: this.phase === "starting" ? "edit" : this.phase,
        nodes: this.nodes.map((n) => ({ lead: n.lead, kind: n.kind, role: n.roleInput.value(), notes: n.notesInput.value(), folder: n.folder, terminal: n.terminal, step: n.lead ? undefined : n.step })),
      }));
    } catch {}
  }

  restore(cx) {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(CANVAS_KEY) || "null"); } catch {}
    if (s?.nodes?.length) this.loadCanvas(s, cx);
  }

  loadCanvas(s, cx) {
    for (const n of [...this.nodes]) this.removeNode(n);
    this.teamInput.set_value(s.team ?? "");
    this.mission.set_value(s.mission ?? "");
    for (const n of s.nodes) this.newNode(!!n.lead, n);
    if (!this.nodes.some((n) => n.lead)) this.newNode(true);
    this.normalizeSteps();
    this.selected = this.nodes.find((n) => n.lead).id;
    this.phase = s.phase === "running" ? "running" : "edit";
    this.page = this.phase === "running" ? "review" : PAGES.some(([k]) => k === s.page) ? s.page : "mission";
    this.progress = {};
    this.schedulePreview(cx);
  }

  // A plan (from `herdr-team draft`): lanes and positions come from the folders.
  loadPlan(plan, cx) {
    const b = Array.isArray(plan.builders) ? plan.builders : [];
    const expand = (p) => (p && p.startsWith("~") ? home() + p.slice(1) : p ?? null);
    const nodes = [{ lead: true, role: plan.orchestrator?.role ?? "orchestrator", notes: plan.orchestrator?.notes ?? "",
      folder: expand(plan.orchestrator?.folder), terminal: plan.orchestrator?.terminal ?? null }];
    for (const m of b) nodes.push({ lead: false, kind: m.kind ?? "builder", role: m.role ?? "", notes: m.notes ?? "",
      folder: expand(m.folder), terminal: m.terminal ?? null, step: m.step });
    this.loadCanvas({ team: plan.team, mission: plan.mission, nodes }, cx);
    this.page = "review";
    this.message = "Draft loaded from an agent. Check it, then press Start.";
  }

  async loadRecords() {
    try {
      const files = (await fs.readdir(`${this.dataDir}/teams`)).filter((f) => f.endsWith(".json"));
      const out = [];
      for (const f of files) { try { out.push(JSON.parse(await fs.readFile(`${this.dataDir}/teams/${f}`, "utf8"))); } catch {} }
      this.records = out.sort((a, b) => (b.created ?? "").localeCompare(a.created ?? ""));
    } catch { this.records = []; }
  }

  openRecord(rec, cx) {
    const nodes = rec.members.map((m) => ({ lead: m.lead, kind: m.kind, role: m.role, notes: m.notes, folder: m.folder,
      terminal: m.terminal, step: m.step }));
    this.loadCanvas({ team: rec.team, mission: rec.mission, nodes, phase: "running" }, cx);
    this.teamRecord = rec;
    this.phase = "running";
  }

  tick(cx) {
    cx.spawn(async (cx) => {
      try {
        await fs.mkdir(this.dataDir, { recursive: true });
        await fs.writeFile(`${this.dataDir}/open`, String(Date.now()));
        const draft = await readTextFile(`${this.dataDir}/draft.json`);
        if (draft) {
          await fs.unlink(`${this.dataDir}/draft.json`).catch(() => {});
          const d = JSON.parse(draft);
          if (typeof d.open === "string") {
            // {"open": "<team>"}: show a saved team (its running view).
            await this.loadRecords(); await this.loadTypes();
            const rec = this.records.find((r) => r.team === d.open);
            if (rec) this.openRecord(rec, cx); else this.message = `No saved team named ${d.open}.`;
          } else this.loadPlan(d, cx);
          this.save();
          cx.notify();
        }
        if (this.phase === "starting") {
          const log = await readTextFile(`${this.dataDir}/progress.jsonl`);
          for (const line of (log ?? "").split("\n")) {
            try { const e = JSON.parse(line); if (e.role) this.progress[e.role] = e.state; if (e.msg) this.message = e.msg; } catch {}
          }
          cx.notify();
        }
      } catch (e) { console.log("agent-team tick", String(e)); }
    });
  }

  // Folder sources: recent picks, where live agents run, git repos under the roots.
  roots() { try { const r = JSON.parse(localStorage.getItem("roots") || "null"); if (Array.isArray(r) && r.length) return r; } catch {} return DEFAULT_ROOTS; }
  recent() { try { return JSON.parse(localStorage.getItem("recent") || "[]"); } catch { return []; } }
  useFolder(n, path) {
    n.folder = path;
    try { localStorage.setItem("recent", JSON.stringify([path, ...this.recent().filter((p) => p !== path)].slice(0, 8))); } catch {}
  }
  addRoot(path, cx) {
    const r = this.roots().map((x) => (x.startsWith("~") ? home() + x.slice(1) : x));
    if (!r.includes(path)) { try { localStorage.setItem("roots", JSON.stringify([...r, path])); } catch {} }
    cx.spawn(async (cx) => { await this.scanFolders(); cx.notify(); });
  }
  removeRoot(path, cx) {
    const r = this.roots().map((x) => (x.startsWith("~") ? home() + x.slice(1) : x)).filter((x) => x !== path);
    try { localStorage.setItem("roots", JSON.stringify(r.length ? r : DEFAULT_ROOTS)); } catch {}
    cx.spawn(async (cx) => { await this.scanFolders(); cx.notify(); });
  }

  async scanFolders() {
    const out = [];
    for (const r of this.roots()) {
      const root = r.startsWith("~") ? home() + r.slice(1) : r;
      out.push({ path: root, name: base(root) + " (root)", group: "" });
      try {
        const res = await exec("find", [root, "-mindepth", "2", "-maxdepth", "3", "-name", ".git", "-not", "-path", "*/node_modules/*"], { timeout: 8000 });
        const dirs = res.stdout.split("\n").filter(Boolean).map((p) => p.replace(/\/\.git$/, "")).sort();
        for (const d of dirs) {
          const rel = d.slice(root.length + 1);
          const wt = rel.match(/^(.+)\.worktrees\/(.+)$/);
          out.push({ path: d, name: wt ? `${wt[1]} › ${wt[2]}` : rel, group: wt ? "worktree" : "" });
        }
      } catch {}
    }
    // Repos first, worktrees after.
    this.folders = [...out.filter((f) => f.group !== "worktree"), ...out.filter((f) => f.group === "worktree")];
  }

  // ---------- actions ----------
  schedulePreview(cx) {
    this.previewWanted = (this.previewWanted ?? 0) + 1;
    const want = this.previewWanted;
    cx.timer.after(350, (cx) => { if (want === this.previewWanted) this.refreshPreview(cx); });
  }

  refreshPreview(cx) {
    if (checking()) return;
    const node = this.nodes.find((n) => n.id === this.selected);
    if (!node) return;
    cx.spawn(async (cx) => {
      try {
        const file = `${this.dataDir}/preview.json`;
        await fs.mkdir(this.dataDir, { recursive: true });
        const plan = this.plan();
        plan.team = plan.team || "team";
        for (const m of [plan.orchestrator, ...plan.builders]) if (m && !m.terminal && !m.folder) m.folder = home();
        await fs.writeFile(file, JSON.stringify(plan));
        const r = await this.cli(["brief-preview", file]);
        const j = JSON.parse(r.stdout);
        if (this.selected !== node.id) return; // a newer selection owns the preview
        this.preview = j.briefs?.[this.role(node)] ?? (j.problems ?? []).join("\n");
        this.previewRole = this.role(node);
      } catch (e) { this.preview = `Preview failed: ${String(e)}`; this.previewRole = this.role(node); }
      cx.notify();
    });
  }

  async cli(args, timeout = 30000) {
    try { return await exec("herdr-team", args, { timeout }); }
    catch { return await exec("/bin/zsh", ["-lc", `herdr-team ${args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ")}`], { timeout }); }
  }

  start(cx) {
    const problems = this.problems();
    if (problems.length) { this.message = problems[0]; cx.notify(); return; }
    this.phase = "starting"; this.progress = {}; this.message = "Starting…"; this.menu = null;
    this.save();
    cx.spawn(async (cx) => {
      const file = `${this.dataDir}/launch.json`;
      try {
        await fs.mkdir(this.dataDir, { recursive: true });
        await fs.writeFile(file, JSON.stringify(this.plan(), null, 2));
        await fs.writeFile(`${this.dataDir}/progress.jsonl`, "");
        const progress = `${this.dataDir}/progress.jsonl`;
        let r;
        try { r = await exec("/usr/bin/env", [`HERDR_TEAM_PROGRESS=${progress}`, "HERDR_TEAM_QUIET=1", "herdr-team", "launch", file], { timeout: 300000 }); }
        catch { r = await exec("/bin/zsh", ["-lc", `HERDR_TEAM_PROGRESS='${progress}' HERDR_TEAM_QUIET=1 herdr-team launch '${file}'`], { timeout: 300000 }); }
        const res = JSON.parse(r.stdout || "{}");
        if (res.members) {
          for (const m of res.members) {
            const n = this.nodes.find((x) => this.role(x) === m.role);
            if (n) n.terminal = m.terminal;
          }
        }
        if (res.ok) {
          this.phase = "running";
          this.message = `Team ${res.team} is running. Briefs sent to ${res.sent.length} agents.`;
          notify({ title: `Team ${res.team} started`, body: `${res.sent.length} agents briefed`, level: "success" });
        } else {
          this.phase = res.members ? "running" : "edit";
          this.message = res.error ?? (res.failed ?? []).join("; ") ?? "Start failed.";
        }
      } catch (e) { this.phase = "edit"; this.message = `Start failed: ${String(e)}`; }
      await this.loadRecords();
      this.teamRecord = this.records.find((x) => x.team === slug(this.teamInput.value())) ?? null;
      this.save();
      cx.notify();
    });
  }

  sendBroadcast(cx) {
    const text = this.broadcast.value().trim();
    const team = slug(this.teamInput.value());
    if (!text || !team) return;
    cx.spawn(async (cx) => {
      const r = await this.cli(["broadcast", team, text]).catch((e) => ({ stdout: JSON.stringify({ ok: false, failed: [String(e)] }) }));
      const j = JSON.parse(r.stdout || "{}");
      this.message = j.ok ? "Sent to every member." : `Broadcast: ${(j.failed ?? []).join("; ")}`;
      if (j.ok) this.broadcast.set_value("");
      cx.notify();
    });
  }

  rebrief(cx) {
    const team = slug(this.teamInput.value());
    cx.spawn(async (cx) => {
      const r = await this.cli(["brief", team]).catch((e) => ({ stdout: "", stderr: String(e) }));
      this.message = r.stdout.includes('"ok": true') ? "Briefs sent again." : `Re-brief failed: ${r.stderr ?? ""}`;
      cx.notify();
    });
  }

  disband(cx) {
    const team = slug(this.teamInput.value());
    cx.spawn(async (cx) => {
      await this.cli(["disband", team]).catch(() => {});
      await this.loadRecords();
      this.phase = "edit";
      for (const n of this.nodes) n.terminal = null;
      this.message = `Team ${team} disbanded. The agents keep running.`;
      this.save();
      cx.notify();
    });
  }

  // ---------- status ----------
  liveCwd(addr) {
    const x = terminals().find((k) => k.address === addr);
    return x ? (x.foreground?.cwd ?? x.cwd ?? null) : null;
  }

  statusOf(addr) {
    const x = terminals().find((k) => k.address === addr);
    if (!x) return addr ? "gone" : null;
    return x.status?.state ?? (typeof x.status === "string" ? x.status : null) ?? (x.state === "live" ? "idle" : "gone");
  }

  // One of done | working | blocked | idle | gone | null (not started).
  statusFor(n) {
    if (this.phase === "starting") {
      const p = this.progress[this.role(n)];
      if (p === "starting" || p === "busy") return "working";
      if (p === "blocked" || p === "error") return "blocked";
      if (p) return "idle";
      return n.terminal ? this.statusOf(n.terminal) : null;
    }
    return n.terminal ? this.statusOf(n.terminal) : null;
  }

  // ---------- model edits (wizard) ----------
  addMember(step, extra = {}) {
    const n = this.newNode(false, { kind: "builder", role: "", folder: this.lastFolder(), ...extra, step });
    this.normalizeSteps();
    this.selected = n.id;
    return n;
  }

  // A new agent starts in the folder of the agent added last, else the orchestrator's.
  lastFolder() {
    const ms = this.nodes.filter((n) => !n.lead && n.folder);
    return ms[ms.length - 1]?.folder ?? this.nodes.find((n) => n.lead)?.folder ?? this.tabFolder();
  }

  addRunning(a, step) {
    if (this.nodes.some((n) => n.terminal === a.address)) { this.message = `${a.address} is already in this team.`; return; }
    const role = slug(a.tab_name) || slug(base(a.cwd)) || "";
    this.addMember(step, { role: role ? this.uniqueRole(role) : "", terminal: a.address, folder: null });
  }

  moveMember(n, delta) {
    const total = this.stepCount();
    const alone = this.nodes.filter((x) => !x.lead && x.step === n.step).length === 1;
    if (delta > 0 && n.step === total && alone) return;
    if (delta > 0 && n.step === total) n.step = total + 1;       // its own new last step
    else n.step = Math.max(1, n.step + delta);
    this.normalizeSteps();
  }

  swapSteps(a, b) {
    for (const n of this.nodes) if (!n.lead) n.step = n.step === a ? b : n.step === b ? a : n.step;
  }

  removeStep(k) {
    for (const n of this.nodes.filter((x) => !x.lead && x.step === k)) this.removeNode(n);
  }

  uniqueRole(r) {
    const used = new Set(this.nodes.map((n) => this.role(n)));
    if (!used.has(r)) return r;
    for (let i = 2; ; i++) if (!used.has(`${r}-${i}`)) return `${r}-${i}`;
  }

  go(page, cx) {
    this.page = page; this.typePick = null; this.addMenu = null; this.menu = null;
    if (page === "review" && !this.nodes.some((n) => n.id === this.selected)) this.selected = this.nodes[0]?.id ?? null;
    this.save(); this.schedulePreview(cx); cx.notify();
  }

  // ---------- drawing ----------
  // A type's swatch: a small filled square in its color.
  mini(type, t) {
    const c = this.typeColor(type, t);
    return div().w(14).h(14).flex_none().rounded(4).bg(c).border_1().border_color(c);
  }

  statusColor(st, t) { return ({ working: t.working, blocked: t.blocked, done: t.done })[st] ?? null; }

  // A filled card: soft fill in the type color, a solid bar on the left, name, type, folder, status.
  cardView(n, t, o = {}) {
    const type = n.lead ? { name: "orchestrator", label: "Orchestrator", color: "foreground" } : n.sample ?? this.typeOf(n.kind);
    const c = n.lead ? t.foreground : this.typeColor(type, t);
    const st = n.sample ? null : this.statusFor(n);
    const sc = this.statusColor(st, t);
    const w = o.w ?? 210, h = 62;
    const name = o.sampleName ?? (this.role(n) || "unnamed");
    const sub = o.sampleSub ?? (n.terminal ? `${n.terminal} · ${short(this.liveCwd(n.terminal) ?? "")}` : n.folder ? short(n.folder) : "no folder");
    const sel = !n.sample && o.selectable && this.selected === n.id;
    const dot = st === "done" ? "✓" : st === "blocked" ? "!" : null;
    return div().id(o.id ?? `card-${n.id ?? "sample"}`).relative().w(w).h(h).flex_none().rounded(10).overflow_hidden().bg(t.popover)
      .border_1().border_color(sel ? t.foreground : sc ?? alpha(c, 0.5))
      .when(st === "gone", (el) => el.opacity(0.45))
      .when(Boolean(o.onClick), (el) => el.cursor_pointer().hover((s) => s.border_color(t.foreground)).on_click((_e, cx) => o.onClick(cx)))
      .child(div().absolute().top(0).left(0).size_full().bg(alpha(sc ?? c, n.lead ? 0.08 : 0.24)))
      .child(div().absolute().top(0).left(0).w(4).h_full().bg(sc ?? c))
      .child(v_flex().relative().size_full().pl(14).pr(10).justify_center().gap(1)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(this.role(n) || o.sampleName ? t.foreground : t.blocked).child(name))
          .when(st === "working", (el) => el.child(div().w(8).h(8).rounded_full().bg(t.working).loop("opacity", { from: 0.25, to: 1, period: 1400 })))
          .when(Boolean(dot), (el) => el.child(div().w(16).h(16).rounded_full().bg(sc).flex().items_center().justify_center()
            .text_size(10).font_bold().text_color(t.background).child(dot))))
        .child(div().truncate().text_size(11).font_medium().text_color(c).child(st && st !== "idle" ? `${type.label} · ${st}` : type.label))
        .child(div().truncate().text_size(10.5).text_color(t.dim).child(sub)));
  }

  // ---------- view ----------
  render(cx) {
    const t = theme();
    const running = this.phase === "running";
    const starting = this.phase === "starting";
    if ((running || starting) && this.page !== "review") this.page = "review";
    const ui = this.kit(t);

    // Top bar: title, stepper, New team.
    const idx = PAGES.findIndex(([k]) => k === this.page);
    const stepper = h_flex().flex_1().justify_center().items_center().gap(6).children(PAGES.flatMap(([k, label], i) => {
      const on = i === idx;
      const ok = k !== "review" && this.pageProblems(k).length === 0;
      const locked = running || starting;
      const pill = h_flex().id(`page-${k}`).h(30).pl(4).pr(12).gap(8).items_center().rounded_full()
        .bg(on ? t.selected : t.chrome).border_1().border_color(on ? t.accent : t.border)
        .when(!locked, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.go(k, cx)))
        .when(locked && !on, (el) => el.opacity(0.45))
        .child(div().w(22).h(22).rounded_full().flex().items_center().justify_center().text_size(11).font_bold()
          .bg(on ? t.accent : ok ? alpha(t.done, 0.25) : t.raised).text_color(on ? t.accent_foreground : ok ? t.done : t.muted)
          .child(ok && !on ? "✓" : String(i + 1)))
        .child(div().text_size(12.5).font_medium().text_color(on ? t.foreground : t.muted).child(label));
      return i === 0 ? [pill] : [div().w(28).h(1).bg(t.border), pill];
    }));
    const top = h_flex().h(54).px(16).gap(12).items_center().border_b_1().border_color(t.border).bg(t.chrome)
      .child(div().w(200).text_size(15).font_semibold().child("Agent team"))
      .child(stepper)
      .child(h_flex().w(200).justify_end().gap(10).items_center()
        .child(ui.button("new", "New team", "plain", (cx) => { this.resetCanvas(); this.teamInput.set_value(""); this.mission.set_value(""); this.save(); this.schedulePreview(cx); cx.notify(); }, starting))
        .child(div().text_size(11).text_color(t.dim).child("Esc")));

    const body = this.page === "mission" ? this.missionPage(t, ui) : this.page === "agents" ? this.agentsPage(t, ui) : this.reviewPage(t, ui);

    // Footer: what blocks this page, Back / Next (or Start).
    const probs = this.pageProblems(this.page);
    const note = this.message && (this.page === "review" || running) ? this.message : probs[0] ?? (this.page === "review" ? "Ready to start." : "");
    const noteBad = !running && probs.length > 0 && !(this.message && this.page === "review");
    const footer = h_flex().h(58).flex_none().px(16).gap(10).items_center().border_t_1().border_color(t.border).bg(t.chrome)
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(noteBad ? t.blocked : running ? t.done : t.muted)
        .child(probs.length > 1 && noteBad ? `${note}  (+${probs.length - 1} more)` : note))
      .when(idx > 0 && !running && !starting, (el) => el.child(ui.button("back", "← Back", "plain", (cx) => this.go(PAGES[idx - 1][0], cx))))
      .when(idx < PAGES.length - 1, (el) => el.child(ui.button("next", `Next: ${PAGES[idx + 1][1]} →`, "primary", (cx) => this.go(PAGES[idx + 1][0], cx))))
      .when(this.page === "review" && !running, (el) => el.child(h_flex().id("start").h(36).px(22).justify_center().items_center().rounded(9)
        .bg(t.done).text_color(t.background).text_size(14).font_semibold()
        .when(!starting && this.problems().length === 0, (b) => b.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => this.start(cx)))
        .when(starting || this.problems().length > 0, (b) => b.opacity(0.45))
        .child(starting ? "Starting…" : "Start team")));

    return v_flex().id("root").size_full().bg(t.surface).text_color(t.foreground)
      .child(top)
      .child(h_flex().flex_1().min_h(0).child(body).when(Boolean(this.editing), (el) => el.child(this.typeEditorView(t))))
      .child(footer);
  }

  // Small shared pieces.
  kit(t) {
    return {
      button: (id, text, kind, action, disabled = false) => h_flex().id(id).h(32).px(14).items_center().rounded(8).flex_none()
        .border_1().border_color(kind === "primary" ? t.solid : t.input).bg(kind === "primary" ? t.solid : t.raised)
        .text_color(kind === "primary" ? t.solid_foreground : kind === "danger" ? t.blocked : t.foreground)
        .text_size(12.5).font_medium().when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => action(cx)))
        .when(disabled, (el) => el.opacity(0.45)).child(text),
      small: (id, text, action, enabled = true, danger = false) => h_flex().id(id).h(26).px(8).items_center().justify_center().rounded(6).flex_none()
        .border_1().border_color(t.border).text_size(12).text_color(danger ? t.blocked : t.muted)
        .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => action(cx)))
        .when(!enabled, (el) => el.opacity(0.35)).child(text),
      label: (text, hint) => h_flex().pt(10).pb(4).gap(8).items_center()
        .child(div().text_size(12).font_medium().text_color(t.foreground).child(text))
        .when(Boolean(hint), (el) => el.child(div().text_size(11).text_color(t.dim).child(hint))),
      field: (state, bad = false) => Input.new(state).h(34).px(10).rounded(8).border_1().border_color(bad ? t.blocked : t.input).bg(t.background).text_size(13),
      section: (title, sub) => v_flex().gap(2).pb(4)
        .child(div().text_size(16).font_semibold().child(title))
        .when(Boolean(sub), (el) => el.child(div().text_size(12).text_color(t.muted).child(sub))),
    };
  }

  // A folder button that opens the folder list under it.
  folderButton(n, t, ui) {
    if (n.terminal) {
      return h_flex().gap(6).items_center()
        .child(h_flex().id(`go-${n.id}`).flex_1().min_w(0).h(34).px(10).items_center().rounded(8).bg(t.raised).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click(() => run("agent.focus", { terminal: n.terminal }))
          .child(div().truncate().text_size(12).child(`agent ${n.terminal} · ${short(this.liveCwd(n.terminal) ?? "")}`)))
        .when(this.phase !== "running", (el) => el.child(ui.small(`unbind-${n.id}`, "×", (cx) => { n.terminal = null; n.folder = this.lastFolder(); this.save(); cx.notify(); })));
    }
    return h_flex().id(`folder-${n.id}`).h(34).px(10).gap(6).items_center().rounded(8).border_1().border_color(n.folder ? t.input : t.blocked)
      .bg(t.background).cursor_pointer().hover((s) => s.border_color(t.accent))
      .on_click((_e, cx) => { this.menu = this.menu === n.id ? null : n.id; this.typePick = null; cx.notify(); })
      .child(div().flex_1().truncate().text_size(12.5).text_color(n.folder ? t.foreground : t.blocked).child(n.folder ? short(n.folder) : "Pick a project folder"))
      .child(div().text_size(10).text_color(t.dim).child(this.menu === n.id ? "▴" : "▾"));
  }

  // ① Mission: team name, mission, orchestrator. Saved teams on the right.
  missionPage(t, ui) {
    const lead = this.nodes.find((n) => n.lead);
    const live = new Map(terminals().map((x) => [x.address, x]));
    const form = v_flex().id("mission-form").flex_1().min_w(0).h_full().overflow_y_scrollbar().px(40).py(24)
      .child(v_flex().w_full().max_w(760).gap(2)
        .child(ui.section("What should the team do?", "The orchestrator gets the mission and coordinates the agents you add in the next step."))
        .child(ui.label("Team name *", "a-z, 0-9, -  ·  names the team's tabs"))
        .child(ui.field(this.teamInput, !SLUG.test(slug(this.teamInput.value()))).w(320))
        .child(ui.label("Mission", "empty = the orchestrator waits for you"))
        .child(Textarea.new(this.mission).h(180).p(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(13))
        .child(div().h(18))
        .child(ui.section("Orchestrator", "One agent that plans, hands out work and checks it."))
        .child(h_flex().gap(16).items_start()
          .child(v_flex().w(240).flex_none()
            .child(ui.label("Name *", "tab title and address"))
            .child(ui.field(lead.roleInput, !this.role(lead))))
          .child(v_flex().flex_1().min_w(0)
            .child(ui.label("Folder *", "where it runs"))
            .child(this.folderButton(lead, t, ui))))
        .when(this.menu === lead.id, (el) => el.child(div().pt(6).child(this.folderList(lead, t))))
        .child(ui.label("Notes", "optional"))
        .child(ui.field(lead.notesInput)));
    const saved = v_flex().id("saved").w(260).flex_none().h_full().bg(t.chrome).border_l_1().border_color(t.border).px(12).py(16).gap(2).overflow_y_scrollbar()
      .child(div().pb(6).text_size(12).font_medium().text_color(t.muted).child("Saved teams"))
      .when(this.records.length === 0, (el) => el.child(div().text_size(12).text_color(t.dim).child("None yet. Teams you start show here.")))
      .children(this.records.map((r) => h_flex().id(`rec-${r.team}`).gap(8).px(8).py(7).rounded(7).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.openRecord(r, cx); this.page = "review"; cx.notify(); })
        .child(div().w(8).h(8).rounded_full().bg(r.members.some((m) => live.has(m.terminal)) ? t.done : t.dim))
        .child(div().text_size(12.5).flex_1().truncate().child(r.team))
        .child(div().text_size(11).text_color(t.dim).child(`${r.members.length} agents`))));
    return h_flex().flex_1().min_w(0).h_full().child(form).child(saved);
  }

  // ② Agents: steps top to bottom; agents inside a step run in parallel.
  agentsPage(t, ui) {
    const total = this.stepCount();
    const onTeam = new Set(this.nodes.map((n) => n.terminal).filter(Boolean));
    const free = agents().filter((a) => !onTeam.has(a.address));
    const changed = (cx) => { this.save(); this.schedulePreview(cx); cx.notify(); };
    const cols = h_flex().gap(10).pl(23).pr(16).pt(2).text_size(11).text_color(t.dim)
      .child(div().w(170).child("Name *")).child(div().w(150).child("Type")).child(div().flex_1().child("Folder *"))
      .child(div().w(190).child("Notes")).child(div().w(94));
    const stepCard = (k) => {
      const ms = this.nodes.filter((n) => !n.lead && n.step === k);
      const head = h_flex().gap(10).items_center().px(14).py(10)
        .child(div().w(24).h(24).rounded_full().flex().items_center().justify_center().text_size(12).font_bold().bg(t.accent).text_color(t.accent_foreground).child(String(k)))
        .child(div().text_size(13.5).font_semibold().child(`Step ${k}`))
        .child(div().flex_1().text_size(12).text_color(t.muted)
          .child((k === 1 ? "starts first" : `starts when step ${k - 1} is done`) + (ms.length > 1 ? ` · ${ms.length} agents run in parallel` : "")))
        .child(ui.small(`up-${k}`, "↑", (cx) => { this.swapSteps(k, k - 1); changed(cx); }, k > 1))
        .child(ui.small(`down-${k}`, "↓", (cx) => { this.swapSteps(k, k + 1); changed(cx); }, k < total))
        .child(ui.small(`rm-step-${k}`, "Remove step", (cx) => { this.removeStep(k); changed(cx); }, total > 1, true));
      const rows = ms.flatMap((n) => {
        const out = [this.memberRow(n, t, ui, changed)];
        if (this.typePick === n.id) out.push(h_flex().flex_wrap().gap(6).px(14).pb(8).children(this.types.map((ty) =>
          h_flex().id(`pick-${n.id}-${ty.name}`).h(30).px(10).gap(6).items_center().rounded(7).border_1()
            .border_color(ty.name === n.kind ? this.typeColor(ty, t) : t.border).bg(ty.name === n.kind ? alpha(this.typeColor(ty, t), 0.16) : t.background)
            .text_size(12).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { n.kind = ty.name; this.typePick = null; changed(cx); })
            .child(this.mini(ty, t)).child(ty.label).when(ty.readonly, (el) => el.child(div().text_size(10.5).text_color(t.dim).child("read-only"))))));
        if (this.menu === n.id) out.push(div().px(14).pb(8).child(this.folderList(n, t)));
        return out;
      });
      const add = h_flex().gap(8).px(14).py(10)
        .child(h_flex().id(`add-${k}`).h(30).px(10).items_center().rounded(7).border_1().border_dashed().border_color(t.input)
          .text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.addMember(k); changed(cx); }).child(ms.length ? "+ Add a parallel agent" : "+ Add agent"))
        .when(free.length > 0, (el) => el.child(h_flex().id(`addrun-${k}`).h(30).px(10).items_center().rounded(7).border_1().border_dashed().border_color(t.input)
          .text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.addMenu = this.addMenu === k ? null : k; cx.notify(); }).child(`+ Use a running agent ${this.addMenu === k ? "▴" : "▾"}`)));
      const runList = this.addMenu === k ? v_flex().px(14).pb(10).gap(2).children(free.map((a) =>
        h_flex().id(`run-${k}-${a.address}`).gap(8).px(8).py(6).rounded(7).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.addRunning(a, k); this.addMenu = null; changed(cx); })
          .child(div().w(8).h(8).rounded_full().bg(this.statusColor(a.status, t) ?? t.dim))
          .child(div().text_size(12.5).truncate().child(a.tab_name || a.title || a.address))
          .child(div().text_size(11).text_color(t.dim).truncate().child(`${a.space_name} · ${a.address}`)))) : null;
      return v_flex().w_full().rounded(12).border_1().border_color(t.border).bg(t.chrome)
        .child(head).child(cols).child(v_flex().gap(6).pt(4).children(rows)).child(add).when(Boolean(runList), (el) => el.child(runList));
    };
    const then = () => h_flex().h(30).pl(26).gap(8).items_center()
      .child(div().w(2).h_full().bg(t.input)).child(div().text_size(11).text_color(t.dim).child("then"));
    const list = v_flex().w_full().max_w(1000).gap(0)
      .child(ui.section("Who does the work?", "Steps run top to bottom. Agents in the same step work at the same time. Every agent needs a name: it is its tab title and its address."))
      .child(div().h(10))
      .child(h_flex().gap(10).items_center().pb(2)
        .child(this.cardView(this.nodes.find((n) => n.lead), t, { w: 230, id: "lead-mini" }))
        .child(div().text_size(11.5).text_color(t.dim).child("hands the work to step 1")))
      .child(then())
      .children(Array.from({ length: total }, (_, i) => i + 1).flatMap((k) => (k === 1 ? [stepCard(k)] : [then(), stepCard(k)])))
      .child(h_flex().pt(12).child(h_flex().id("add-step").h(34).px(14).items_center().rounded(8).border_1().border_dashed().border_color(t.input)
        .text_size(12.5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.addMember(total + 1); changed(cx); }).child(`+ Add step ${total + 1}`)));
    const typesCol = this.editing ? null : v_flex().id("types").w(250).flex_none().h_full().bg(t.chrome).border_l_1().border_color(t.border).px(12).py(16).gap(4).overflow_y_scrollbar()
      .child(div().pb(4).text_size(12).font_medium().text_color(t.muted).child("Agent types · click to edit"))
      .children(this.types.map((ty) => h_flex().id(`type-${ty.name}`).gap(10).px(8).py(7).rounded(8).items_center().cursor_pointer()
        .bg(alpha(this.typeColor(ty, t), 0.16)).hover((s) => s.bg(alpha(this.typeColor(ty, t), 0.28)))
        .on_click((_e, cx) => { this.openTypeEditor(ty, "edit"); cx.notify(); })
        .child(this.mini(ty, t))
        .child(v_flex().min_w(0).flex_1()
          .child(div().text_size(12.5).truncate().child(ty.label))
          .child(div().text_size(10.5).text_color(t.dim).truncate().child(ty.readonly ? "read-only" : "can edit files")))))
      .child(h_flex().id("new-type").mt(4).h(32).px(10).items_center().rounded(8).border_1().border_dashed().border_color(t.input)
        .text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.openTypeEditor(null, "new"); cx.notify(); }).child("+ New type"));
    return h_flex().flex_1().min_w(0).h_full()
      .child(v_flex().id("agents-list").flex_1().min_w(0).h_full().overflow_y_scrollbar().px(32).py(22).child(list))
      .when(Boolean(typesCol), (el) => el.child(typesCol));
  }

  // One agent in a step: a filled row in its type color.
  memberRow(n, t, ui, changed) {
    const ty = this.typeOf(n.kind);
    const c = this.typeColor(ty, t);
    const named = Boolean(this.role(n));
    return div().id(`row-${n.id}`).relative().mx(8).rounded(9).overflow_hidden().bg(t.popover).border_1().border_color(alpha(c, 0.45))
      .child(div().absolute().top(0).left(0).size_full().bg(alpha(c, 0.2)))
      .child(div().absolute().top(0).left(0).w(4).h_full().bg(c))
      .child(h_flex().relative().gap(10).pl(14).pr(8).py(8).items_center()
        .child(ui.field(n.roleInput, !named).w(170))
        .child(h_flex().id(`type-btn-${n.id}`).w(150).h(34).px(10).gap(8).items_center().rounded(8).border_1().border_color(t.input).bg(t.background)
          .cursor_pointer().hover((s) => s.border_color(t.accent))
          .on_click((_e, cx) => { this.typePick = this.typePick === n.id ? null : n.id; this.menu = null; cx.notify(); })
          .child(this.mini(ty, t)).child(div().flex_1().truncate().text_size(12.5).text_color(ty.unknown ? t.blocked : t.foreground).child(ty.label))
          .child(div().text_size(10).text_color(t.dim).child(this.typePick === n.id ? "▴" : "▾")))
        .child(div().flex_1().min_w(0).child(this.folderButton(n, t, ui)))
        .child(ui.field(n.notesInput).w(190))
        .child(ui.small(`mup-${n.id}`, "↑", (cx) => { this.moveMember(n, -1); changed(cx); }, n.step > 1))
        .child(ui.small(`mdown-${n.id}`, "↓", (cx) => { this.moveMember(n, 1); changed(cx); },
          n.step < this.stepCount() || this.nodes.filter((x) => !x.lead && x.step === n.step).length > 1))
        .child(ui.small(`rm-${n.id}`, "×", (cx) => { this.removeNode(n); changed(cx); }, true, true)));
  }

  // ③ Review & start: the flow, read-only, top to bottom. Click a card to read its brief.
  reviewPage(t, ui) {
    const running = this.phase === "running";
    const lead = this.nodes.find((n) => n.lead);
    const total = this.stepCount();
    const pick = (n) => (cx) => { this.selected = n.id; this.schedulePreview(cx); cx.notify(); };
    const arrow = () => v_flex().items_center().py(2)
      .child(div().w(2).h(16).bg(t.input)).child(div().text_size(10).text_color(t.input).child("▼"));
    const flow = v_flex().items_center().gap(0)
      .child(this.cardView(lead, t, { w: 240, selectable: true, onClick: pick(lead) }))
      .children(Array.from({ length: total }, (_, i) => i + 1).flatMap((k) => {
        const ms = this.nodes.filter((n) => !n.lead && n.step === k);
        return [arrow(), v_flex().items_center().gap(6)
          .child(div().text_size(11).font_medium().text_color(t.dim).child(ms.length > 1 ? `Step ${k} · in parallel` : `Step ${k}`))
          .child(h_flex().flex_wrap().justify_center().gap(10).max_w(700)
            .children(ms.map((n) => this.cardView(n, t, { selectable: true, onClick: pick(n) }))))];
      }));
    const sel = this.nodes.find((n) => n.id === this.selected);
    const side = v_flex().w(460).flex_none().h_full().bg(t.chrome).border_l_1().border_color(t.border).p(14).gap(8)
      .child(div().text_size(12).font_medium().text_color(t.muted).truncate()
        .child(sel ? `Brief for ${this.role(sel) || "unnamed"}${sel.terminal ? " · " + sel.terminal : ""}` : "Brief"))
      .child(div().id("preview").flex_1().min_h(0).p(10).rounded(8).border_1().border_color(t.border).bg(t.background).overflow_y_scrollbar()
        .text_size(11.5).line_height(1.45).text_color(t.muted).font_family(settings()?.font_family ?? "Menlo")
        .child(!sel ? "Click a card to read its brief." : this.previewRole === this.role(sel) && this.preview ? this.preview : "…"))
      .when(running, (el) => el
        .child(div().pt(4).text_size(12).font_medium().text_color(t.muted).child("Talk to the team"))
        .child(Input.new(this.broadcast).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5))
        .child(h_flex().gap(6).child(ui.button("rebrief", "Send briefs again", "plain", (cx) => this.rebrief(cx)))
          .child(ui.button("disband", "Disband", "danger", (cx) => this.disband(cx)))));
    const probs = running ? [] : this.problems();
    const main = v_flex().id("review-flow").flex_1().min_w(0).h_full().overflow_y_scrollbar().px(32).py(22).gap(14)
      .child(ui.section(running ? `Team ${slug(this.teamInput.value())} is running` : `Review team ${slug(this.teamInput.value()) || "(no name yet)"}`,
        running ? "Cards show each agent's live status. Click one to read its brief." : "Check the flow and each brief, then press Start team. Each agent opens as a tab in this space."))
      .when(probs.length > 0, (el) => el.child(v_flex().gap(3).p(10).rounded(8).border_1().border_color(t.blocked).bg(alpha(t.blocked, 0.08))
        .children(probs.map((p) => div().text_size(12).text_color(t.blocked).child(p)))))
      .child(div().w_full().py(8).child(flow));
    return h_flex().flex_1().min_w(0).h_full().child(main).child(side);
  }

  // ---------- type editor ----------
  // mode: "edit" (an existing type; name locked) or "new" (blank, or prefilled from `type` for Duplicate).
  openTypeEditor(type, mode) {
    this.closeTypeEditor();
    const nameValue = mode === "new" && type ? slug(`${type.name}-copy`).slice(0, 24) : type?.name ?? "";
    const e = {
      mode, orig: mode === "edit" ? type : null,
      name: InputState.new({ placeholder: "type-name (a-z, 0-9, -)", value: nameValue }),
      label: InputState.new({ placeholder: "Label", value: mode === "new" && type ? `${type.label} copy` : type?.label ?? "" }),
      template: TextareaState.new({ placeholder: "The brief this type's agents get. Use the {{vars}} below.", rows: 12, value: type?.template ?? "" }),
      shape: type?.shape ?? "rect", color: type?.color ?? "accent", readonly: !!type?.readonly,
      problems: [], busy: false,
    };
    e.name.on("change", (_e, cx) => cx.notify());
    e.label.on("change", (_e, cx) => cx.notify());
    this.editing = e;
  }

  closeTypeEditor() {
    const e = this.editing;
    if (!e) return;
    e.name.release(); e.label.release(); e.template.release();
    this.editing = null;
  }

  async typeCli(args) {
    const r = await this.cli(args);
    try { return JSON.parse(r.stdout || "{}"); } catch { return { ok: false, error: (r.stderr || r.stdout || "no answer").trim() }; }
  }

  saveType(cx) {
    const e = this.editing;
    if (!e || e.busy) return;
    const type = { name: e.mode === "edit" ? e.orig.name : slug(e.name.value()), label: e.label.value().trim(), shape: e.shape,
      color: e.color, readonly: e.readonly, template: e.template.value() };
    if (e.orig?.icon) type.icon = e.orig.icon;
    if (e.mode === "new" && this.types.some((x) => x.name === type.name)) { e.problems = [`A type named "${type.name}" exists: pick another name.`]; cx.notify(); return; }
    e.busy = true; e.problems = [];
    cx.spawn(async (cx) => {
      try {
        const file = `${this.dataDir}/type-edit.json`;
        await fs.mkdir(this.dataDir, { recursive: true });
        await fs.writeFile(file, JSON.stringify(type));
        const j = await this.typeCli(["type", "save", file]);
        if (j.ok) {
          await this.loadTypes();
          this.message = `Type ${type.name} saved.`;
          this.closeTypeEditor();
          this.schedulePreview(cx);
        } else e.problems = j.problems ?? [j.error ?? "Save failed."];
      } catch (err) { e.problems = [String(err)]; }
      e.busy = false;
      cx.notify();
    });
  }

  // Delete a user type, or reset a built-in to its default text.
  removeType(cx) {
    const e = this.editing;
    if (!e?.orig || e.busy) return;
    const { name, builtin } = e.orig;
    e.busy = true; e.problems = [];
    cx.spawn(async (cx) => {
      const j = await this.typeCli(builtin ? ["type", "rm", name, "--force"] : ["type", "rm", name]).catch((err) => ({ ok: false, error: String(err) }));
      if (j.ok) {
        await this.loadTypes();
        if (builtin) { this.openTypeEditor(this.types.find((x) => x.name === name) ?? e.orig, "edit"); this.message = `Type ${name} reset to its default.`; }
        else { this.closeTypeEditor(); this.message = `Type ${name} deleted.`; }
        this.schedulePreview(cx);
      } else { e.problems = [j.error ?? "Failed."]; e.busy = false; }
      cx.notify();
    });
  }

  typeEditorView(t) {
    const e = this.editing;
    const editingExisting = e.mode === "edit";
    const live = { name: editingExisting ? e.orig.name : slug(e.name.value()) || "new-type", label: e.label.value().trim() || "New type", shape: e.shape, color: e.color, readonly: e.readonly };
    const label = (text) => div().pt(6).text_size(11).text_color(t.dim).child(text);
    const field = (state) => Input.new(state).h(30).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(13);
    const btn = (id, text, kind, action) => h_flex().id(id).h(30).px(12).items_center().rounded(7).flex_none()
      .border_1().border_color(kind === "primary" ? t.solid : t.input).bg(kind === "primary" ? t.solid : t.raised)
      .text_color(kind === "primary" ? t.solid_foreground : kind === "danger" ? t.blocked : t.foreground).text_size(12.5).font_medium()
      .when(!e.busy, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => action(cx)))
      .when(e.busy, (el) => el.opacity(0.5)).child(text);
    const used = editingExisting ? this.nodes.filter((n) => !n.lead && n.kind === e.orig.name).length : 0;
    const colors = TYPE_COLORS.includes(e.color) ? TYPE_COLORS : [...TYPE_COLORS, e.color];

    const body = v_flex().id("type-editor-body").flex_1().min_h(0).p(12).gap(6).overflow_y_scrollbar()
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(14).font_semibold().truncate().child(editingExisting ? `Edit type · ${e.orig.name}` : "New type"))
        .when(editingExisting && e.orig.builtin, (el) => el.child(div().text_size(10.5).px(6).py(1).rounded(5).border_1().border_color(t.border).text_color(t.dim).child("built-in")))
        .child(h_flex().id("close-editor").w(24).h(24).justify_center().items_center().rounded(6).text_color(t.muted).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.closeTypeEditor(); cx.notify(); }).child("×")))
      // Live preview of a card of this type.
      .child(h_flex().h(84).px(16).justify_center().items_center().rounded(8).bg(t.canvas)
        .child(this.cardView({ lead: false, kind: live.name, sample: live }, t, { w: 210, sampleName: "agent-name", sampleSub: "~/project" })))
      .child(label("Name (used as kind in plans)"))
      .child(editingExisting
        ? h_flex().h(30).px(8).items_center().rounded(7).border_1().border_color(t.border).text_size(13).text_color(t.muted).child(`${e.orig.name}  🔒`)
        : field(e.name))
      .child(label("Label")).child(field(e.label))
      .child(label(`Color · ${e.color}`))
      .child(h_flex().flex_wrap().gap(6).children(colors.map((c) => {
        const on = e.color === c;
        return div().id(`color-${c}`).w(24).h(24).rounded_full().p(3).border_2().border_color(on ? t.foreground : t.chrome).cursor_pointer()
          .on_click((_e, cx) => { e.color = c; cx.notify(); })
          .child(div().size_full().rounded_full().bg(t[c] ?? t.accent));
      })))
      .child(h_flex().id("readonly").pt(8).gap(8).items_center().cursor_pointer().on_click((_e, cx) => { e.readonly = !e.readonly; cx.notify(); })
        .child(div().w(32).h(18).rounded_full().p(2).bg(e.readonly ? t.accent : t.input).flex().when(e.readonly, (el) => el.justify_end())
          .child(div().w(14).h(14).rounded_full().bg(t.background)))
        .child(v_flex()
          .child(div().text_size(12.5).child("Read-only"))
          .child(div().text_size(10.5).text_color(t.dim).child("its brief should say: no edits"))))
      .child(label("Brief"))
      .child(Textarea.new(e.template).h(200).p(8).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12)
        .font_family(settings()?.font_family ?? "Menlo"))
      .child(div().text_size(10.5).text_color(t.dim).child(BRIEF_VARS));
    // Footer: always visible, with the CLI's problems above the buttons.
    const footer = v_flex().flex_none().p(12).gap(8).border_t_1().border_color(t.border)
      .when(e.problems.length > 0, (el) => el.child(v_flex().gap(2).p(8).rounded(7).border_1().border_color(t.blocked)
        .children(e.problems.map((pr) => div().text_size(11.5).text_color(t.blocked).child(pr)))))
      .child(h_flex().gap(6).flex_wrap()
        .child(btn("save-type", e.busy ? "Saving…" : "Save", "primary", (cx) => this.saveType(cx)))
        .when(editingExisting, (el) => el.child(btn("dup-type", "Duplicate", "plain", (cx) => { this.openTypeEditor(e.orig, "new"); cx.notify(); })))
        .when(editingExisting && !e.orig.builtin, (el) => el.child(btn("del-type", used ? `Delete (${used} in this team)` : "Delete", "danger", (cx) => this.removeType(cx))))
        .when(editingExisting && e.orig.builtin, (el) => el.child(btn("reset-type", "Reset to default", "plain", (cx) => this.removeType(cx)))));
    return v_flex().id("type-editor").w(400).flex_none().h_full().bg(t.chrome).border_l_1().border_color(t.border).child(body).child(footer);
  }

  folderList(n, t) {
    const pick = (path, cx) => { this.useFolder(n, path); this.menu = null; this.save(); this.schedulePreview(cx); cx.notify(); };
    const item = (id, text, sub, action, extra) => h_flex().id(id).gap_2().px(8).py(4).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => action(cx))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(12).truncate().child(text))
        .when(Boolean(sub), (el) => el.child(div().text_size(10.5).text_color(t.dim).truncate().child(sub))))
      .when(Boolean(extra), (el) => el.child(extra));
    const head = (text) => div().px(8).pt(6).pb(1).text_size(10.5).text_color(t.dim).child(text);
    const seen = new Set();
    const once = (p) => (p && !seen.has(p) ? (seen.add(p), true) : false);
    const recent = this.recent().filter(once);
    const live = [...new Set(terminals().map((x) => x.foreground?.cwd ?? x.cwd).filter(Boolean))].filter(once);
    const repos = this.folders.filter((f) => once(f.path));
    const rootPaths = this.roots().map((r) => (r.startsWith("~") ? home() + r.slice(1) : r));
    return v_flex().id("folder-list").h(280).flex_none().p(3).rounded(8).bg(t.popover).border_1().border_color(t.input).overflow_y_scrollbar()
      .child(item("other", "Choose folder…", "any folder on this Mac", (cx) => {
        this.menu = null;
        cx.spawn(async (cx) => { const f = await pickFolder({ prompt: "Use folder" }); if (f) { this.useFolder(n, f); this.save(); this.schedulePreview(cx); } cx.notify(); });
      }))
      .when(recent.length > 0, (el) => el.child(head("Recent")).children(recent.map((p, i) => item(`r-${i}`, base(p), short(p), (cx) => pick(p, cx)))))
      .when(live.length > 0, (el) => el.child(head("Where agents run now")).children(live.map((p, i) => item(`l-${i}`, base(p), short(p), (cx) => pick(p, cx)))))
      .child(head(`Repos under ${rootPaths.map(short).join(", ")}`))
      .children(repos.map((f, i) => item(`f-${i}`, f.name, f.group === "worktree" ? "worktree" : null, (cx) => pick(f.path, cx))))
      .child(head("Repo roots"))
      .children(rootPaths.map((p, i) => item(`root-${i}`, short(p), "scanned for git repos", (cx) => pick(p, cx),
        div().id(`rm-root-${i}`).px(6).rounded(4).text_size(11).text_color(t.dim).hover((s) => s.bg(t.hover)).cursor_pointer()
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.removeRoot(p, cx); }).child("×"))))
      .child(item("add-root", "Add repo root…", "scan another folder for repos", (cx) => {
        cx.spawn(async (cx) => { const f = await pickFolder({ prompt: "Add repo root" }); if (f) this.addRoot(f, cx); cx.notify(); });
      }));
  }
}
