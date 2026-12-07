// @ts-check
// Agent team: draw an orchestrator and its members on a BPMN-like canvas, give each a project
// folder, press Start. `herdr-team launch` opens one tab per new agent in the shown space and
// sends every agent its brief (role, folder, teammates' hc addresses). Agents can prefill this
// canvas with `herdr-team draft plan.json`. Member types (shape, color, brief) come from
// `herdr-team types`.

import { View, div, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { agents, terminals, focused, exec, home, appHome, theme, run, checking, settings, readTextFile, pickFolder, notify } from "herdr";
import * as fs from "fs/promises";

const DEFAULT_ROOTS = ["~"];
const CANVAS_KEY = "canvas.v2";
const SLUG = /^[a-z][a-z0-9-]{0,23}$/;
const slug = (s) => (s ?? "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
const short = (p) => (p && p.startsWith(home()) ? "~" + p.slice(home().length) : p ?? "");
const base = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop() || p;

// ---------- canvas geometry (layout px) ----------
// Columns are steps (run one after another), rows (lanes) are folders.
const LANE_X = 150;        // lanes start here; the orchestrator column is left of it
const TRUNK_X = LANE_X - 16;
const LEAD = 88;           // orchestrator: a start circle
const TOP = 8, HEAD = 28, PAD = 12, DROPZONE = 44, LANE_GAP = 8, NODE_GAP = 18, COL_GAP = 52, ARROW = 7;
const EDGE = 20;           // a drop this close to a node's right edge starts a new step after it
const SIZES = { rect: [140, 62], pill: [140, 58], circle: [78, 78], diamond: [116, 80], hexagon: [132, 68] };
const MINI = { rect: [24, 16], pill: [24, 13], circle: [17, 17], diamond: [24, 17], hexagon: [24, 16] };
const INNER = { rect: 124, pill: 116, circle: 64, diamond: 70, hexagon: 100 };
const POLY = {
  diamond: [["50%", "0%"], ["100%", "50%"], ["50%", "100%"], ["0%", "50%"]],
  hexagon: [["14%", "0%"], ["86%", "0%"], ["100%", "50%"], ["86%", "100%"], ["14%", "100%"], ["0%", "50%"]],
};
// A theme color at alpha a (0..1). Theme colors are #rrggbb[aa]; anything else is returned as is.
const alpha = (c, a) => {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(c ?? "");
  return m ? `#${m[1]}${Math.round(a * 255).toString(16).padStart(2, "0")}` : c;
};
// Colors a type may use: theme names, never the status colors (done/working/blocked) or the
// red/green/yellow ansi colors that read like them.
const TYPE_COLORS = ["accent", "foreground", "muted", "ansi4", "ansi5", "ansi6", "ansi12", "ansi13", "ansi14"];
const SHAPE_NAMES = ["rect", "pill", "circle", "diamond", "hexagon"];
const BRIEF_VARS = "{{team}} {{address}} {{role}} {{ROLE}} {{kind}} {{folder}} {{notes}} {{mission}} {{lead}} {{lead_role}} {{roster}} {{step}} {{steps}} {{before}} {{after}}";
const FALLBACK_TYPES = [
  { name: "builder", label: "Builder", shape: "rect", color: "accent", readonly: false, builtin: true },
  { name: "reviewer", label: "Reviewer", shape: "diamond", color: "ansi4", readonly: true, builtin: true },
];

export default class AgentTeam extends View {
  init(_props, cx) {
    this.size = { width: 1280, height: 800 };
    this.plane = { width: 760, height: 460 };
    this.folders = [];          // { path, name, group }
    this.types = FALLBACK_TYPES;
    this.nodes = [];
    this.nextId = 1;
    this.selected = null;
    this.menu = null;           // node id whose folder list is open in the inspector
    this.drag = null;           // { kind: "node", id, dx, dy, x, y, moved } | { kind: "rail", agent, x, y } | { kind: "palette", type, x, y }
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
      roleInput: InputState.new({ placeholder: lead ? "orchestrator" : "role", value: extra.role ?? (lead ? "orchestrator" : "") }),
      notesInput: InputState.new({ placeholder: lead ? "notes (optional)" : "scope: what this member owns", value: extra.notes ?? "" }),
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
    this.newNode(false, { role: "builder" });
    this.selected = lead.id;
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

  problems() {
    const p = [];
    const plan = this.plan();
    if (!SLUG.test(plan.team)) p.push("Name the team (a-z, 0-9, -).");
    const roles = new Set();
    for (const n of this.nodes) {
      const r = this.role(n);
      if (!r) p.push("Every node needs a role.");
      else if (roles.has(r)) p.push(`Role "${r}" is used twice.`);
      roles.add(r);
      if (!n.terminal && !n.folder) p.push(`${r || "A node"}: pick a folder.`);
      if (!n.lead && this.typeOf(n.kind).unknown) p.push(`${r || "A node"}: unknown type "${n.kind}".`);
    }
    if (this.nodes.filter((n) => !n.lead).length === 0) p.push("Add at least one member.");
    return [...new Set(p)];
  }

  // ---------- persistence ----------
  save() {
    try {
      localStorage.setItem(CANVAS_KEY, JSON.stringify({
        team: this.teamInput.value(), mission: this.mission.value(), phase: this.phase === "starting" ? "edit" : this.phase,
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

  // ---------- geometry ----------
  laneKey(n) { return n.terminal ? (this.liveCwd(n.terminal) ?? n.folder ?? "") : (n.folder ?? ""); }
  sizeOf(n) { return SIZES[this.typeOf(n.kind).shape] ?? SIZES.rect; }

  // Lanes (rows: folders) x columns (steps). A cell's nodes sit side by side, centered in the column.
  geom() {
    const dragId = this.drag?.kind === "node" && this.drag.moved ? this.drag.id : null;
    const members = this.nodes.filter((n) => !n.lead);
    const lanes = [];
    const byKey = new Map();
    for (const n of members) {
      const k = this.laneKey(n);
      if (!byKey.has(k)) { const l = { key: k, folder: k || null, nodes: [] }; byKey.set(k, l); lanes.push(l); }
      byKey.get(k).nodes.push(n);
    }
    if (!lanes.length) lanes.push({ key: "", folder: null, nodes: [] });
    const cell = (step, l) => l.nodes.filter((n) => n.step === step && n.id !== dragId);
    const cellW = (ns) => ns.reduce((a, n) => a + this.sizeOf(n)[0], 0) + Math.max(0, ns.length - 1) * NODE_GAP;
    const steps = [...new Set(members.filter((n) => n.id !== dragId).map((n) => n.step))].sort((a, b) => a - b);
    const cols = [];
    let x = LANE_X + 16;
    for (const step of steps) {
      const w = Math.max(120, ...lanes.map((l) => cellW(cell(step, l))));
      cols.push({ step, x0: x, w });
      x += w + COL_GAP;
    }
    const avail = this.plane.height - TOP - HEAD - PAD - DROPZONE;
    const laneH = Math.max(108, Math.min(150, avail / lanes.length));
    const pos = new Map();
    lanes.forEach((l, i) => {
      l.top = TOP + HEAD + i * laneH; l.h = laneH - LANE_GAP;
      cols.forEach((c, ci) => {
        const ns = cell(c.step, l);
        let cursor = c.x0 + (c.w - cellW(ns)) / 2;
        for (const n of ns) {
          const [w, h] = this.sizeOf(n);
          pos.set(n.id, { x: cursor, y: l.top + (l.h - h) / 2, w, h, lane: l, col: ci });
          cursor += w + NODE_GAP;
        }
      });
    });
    const lanesTop = TOP + HEAD, lanesBottom = lanesTop + lanes.length * laneH - LANE_GAP;
    const lead = this.nodes.find((n) => n.lead);
    if (lead) pos.set(lead.id, { x: 22, y: Math.max(lanesTop, lanesTop + (lanesBottom - lanesTop) / 2 - LEAD / 2), w: LEAD, h: LEAD, lane: null, col: -1 });
    if (dragId != null) {
      const n = this.nodes.find((k) => k.id === dragId);
      const [w, h] = this.sizeOf(n);
      pos.set(n.id, { x: this.drag.x - this.drag.dx, y: this.drag.y - this.drag.dy, w, h, lane: null, col: -1, dragging: true });
    }
    const dz = { top: lanesBottom + LANE_GAP, h: Math.max(0, Math.min(DROPZONE - 8, this.plane.height - lanesBottom - LANE_GAP - 6)) };
    const right = cols.length ? cols[cols.length - 1].x0 + cols[cols.length - 1].w : LANE_X + 16;
    return { lanes, cols, pos, laneH, dz, lanesTop, lanesBottom, right };
  }

  // The lane under y, "new" for the drop zone below the lanes, or null.
  laneAt(g, y) {
    const l = g.lanes.find((k) => y >= k.top && y < k.top + g.laneH);
    if (l) return l;
    return y >= g.dz.top ? "new" : null;
  }

  // The x of the bus between column c-1 and c (c = 0: the orchestrator's trunk).
  busX(g, c) { return c === 0 ? TRUNK_X : g.cols[c - 1].x0 + g.cols[c - 1].w + COL_GAP / 2; }

  // Where a drop at (x, y) lands: { step } (parallel, same step) or { insertAfter } (a new step), plus the lane.
  // On a node: its step, or a new step after it near its right edge. Between columns or past the last: a new step.
  dropTarget(g, x, y, excludeId) {
    const lane = this.laneAt(g, y);
    for (const n of this.nodes) {
      const p = !n.lead && n.id !== excludeId && g.pos.get(n.id);
      if (!p || p.dragging || x < p.x || x > p.x + p.w || y < p.y || y > p.y + p.h) continue;
      return x > p.x + p.w - EDGE ? { insertAfter: n.step, lane: p.lane, node: n, edge: true } : { step: n.step, lane: p.lane, node: n };
    }
    const cols = g.cols;
    if (!cols.length) return { step: 1, lane };
    if (x < cols[0].x0) return { insertAfter: 0, lane };
    for (let i = 0; i < cols.length; i++) {
      const c = cols[i], next = cols[i + 1];
      if (x <= c.x0 + c.w) return { step: c.step, lane };
      if (!next || x < next.x0) return { insertAfter: c.step, lane };
    }
    return { step: cols[cols.length - 1].step, lane };
  }

  // ---------- drag ----------
  planeMove(e, cx) {
    if (!this.drag) return;
    if (e.pressed_button !== "left") { this.drag = null; cx.notify(); return; }
    const z = settings()?.zoom || 1;
    const x = e.local_position.x / z, y = e.local_position.y / z;
    // A press becomes a drag after 4px; until then a release is a click.
    if (this.drag.sx == null) { this.drag.sx = x; this.drag.sy = y; }
    if (!this.drag.moved && Math.hypot(x - this.drag.sx, y - this.drag.sy) < 4) return;
    this.drag.moved = true;
    this.drag.x = x; this.drag.y = y;
    cx.notify();
  }

  planeUp(e, cx) {
    const d = this.drag;
    this.drag = null;
    const inside = d && d.moved && d.x != null && d.x >= 0 && d.y >= 0 && d.x <= this.plane.width && d.y <= this.plane.height;
    if (d?.kind === "node" && d.moved) {
      const n = this.nodes.find((k) => k.id === d.id);
      if (n && inside) {
        const t = this.dropTarget(this.geom(), d.x, d.y, n.id);
        n.step = this.stepFor(t, n);
        if (t.lane && t.lane !== "new" && t.lane.folder && t.lane.key !== this.laneKey(n)) {
          if (n.terminal) this.message = "A running agent stays in its own folder's lane.";
          else n.folder = t.lane.folder;
        }
        this.normalizeSteps();
      }
    } else if (d?.kind === "rail") {
      if (inside) this.dropAgent(d.agent, d.x, d.y);
      else if (!d.moved) this.dropAgent(d.agent, null, null);
    } else if (d?.kind === "palette") {
      if (inside) this.dropType(d.type, d.x, d.y);
      else if (!d.moved) this.openTypeEditor(d.type, "edit"); // a click on a palette type edits it
    }
    this.save();
    this.schedulePreview(cx);
    cx.notify();
  }

  dropType(type, x, y) {
    if (this.phase === "running") { this.message = "The team is running: disband or start a new team to change it."; return; }
    const g = this.geom();
    const t = x == null ? { step: Math.max(1, this.stepCount()), lane: g.lanes[g.lanes.length - 1] } : this.dropTarget(g, x, y, null);
    const folder = t.lane && t.lane !== "new" && t.lane.folder ? t.lane.folder : this.tabFolder() ?? this.nodes.find((n) => n.lead)?.folder ?? null;
    const step = this.stepFor(t, null);
    const n = this.newNode(false, { kind: type.name, role: this.uniqueRole(type.name), folder, step });
    this.normalizeSteps();
    this.selected = n.id;
  }

  dropAgent(a, x, y) {
    if (this.nodes.some((n) => n.terminal === a.address)) { this.message = `${a.address} is already on the canvas.`; return; }
    const g = this.geom();
    const lead = this.nodes.find((n) => n.lead);
    const lp = lead && g.pos.get(lead.id);
    const onLead = lp && x != null && x >= lp.x && x <= lp.x + lp.w && y >= lp.y && y <= lp.y + lp.h;
    if (onLead || (x == null && lead && !lead.terminal && !lead.folder)) { lead.terminal = a.address; lead.folder = null; this.selected = lead.id; return; }
    const t = x == null ? { step: Math.max(1, this.stepCount()) } : this.dropTarget(g, x, y, null);
    // Dropped on a member's body: that member becomes this agent.
    if (t.node && !t.edge) { t.node.terminal = a.address; t.node.folder = null; this.selected = t.node.id; return; }
    const role = slug(a.tab_name) || slug(base(a.cwd)) || "builder";
    const n = this.newNode(false, { role: this.uniqueRole(role), terminal: a.address, step: this.stepFor(t, null) });
    this.normalizeSteps();
    this.selected = n.id;
  }

  uniqueRole(r) {
    const used = new Set(this.nodes.map((n) => this.role(n)));
    if (!used.has(r)) return r;
    for (let i = 2; ; i++) if (!used.has(`${r}-${i}`)) return `${r}-${i}`;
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
    const [pw, ph] = SIZES[e.shape] ?? SIZES.rect;
    const scale = 0.62;

    const body = v_flex().id("type-editor-body").flex_1().min_h(0).p(12).gap(6).overflow_y_scrollbar()
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(14).font_semibold().truncate().child(editingExisting ? `Edit type · ${e.orig.name}` : "New type"))
        .when(editingExisting && e.orig.builtin, (el) => el.child(div().text_size(10.5).px(6).py(1).rounded(5).border_1().border_color(t.border).text_color(t.dim).child("built-in")))
        .child(h_flex().id("close-editor").w(24).h(24).justify_center().items_center().rounded(6).text_color(t.muted).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.closeTypeEditor(); cx.notify(); }).child("×")))
      // Live preview of the node this type draws.
      .child(h_flex().h(Math.round(ph * scale) + 20).justify_center().items_center().rounded(8).bg(t.canvas)
        .child(div().relative().w(Math.round(pw * scale)).h(Math.round(ph * scale))
          .child(this.shapeView(e.shape, Math.round(pw * scale), Math.round(ph * scale), { fill: t.popover, stroke: this.typeColor(live, t), sw: 1.5 }))
          .child(v_flex().absolute().top(0).left(0).w(Math.round(pw * scale)).h(Math.round(ph * scale)).items_center().justify_center()
            .child(div().max_w(Math.round(pw * scale) - 10).truncate().text_size(10.5).font_semibold().child(live.label)))))
      .child(label("Name (used as kind in plans)"))
      .child(editingExisting
        ? h_flex().h(30).px(8).items_center().rounded(7).border_1().border_color(t.border).text_size(13).text_color(t.muted).child(`${e.orig.name}  🔒`)
        : field(e.name))
      .child(label("Label")).child(field(e.label))
      .child(label("Shape"))
      .child(h_flex().flex_wrap().gap(5).children(SHAPE_NAMES.map((sh) => {
        const on = e.shape === sh;
        return h_flex().id(`shape-${sh}`).h(28).pl(2).pr(8).gap(2).items_center().rounded(6).border_1()
          .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background).text_size(11.5).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { e.shape = sh; cx.notify(); })
          .child(this.mini({ ...live, shape: sh }, t)).child(sh);
      })))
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
          .child(div().text_size(10.5).text_color(t.dim).child("drawn with a dashed connector; the brief should say: no edits"))))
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
        .when(editingExisting && !e.orig.builtin, (el) => el.child(btn("del-type", used ? `Delete (${used} on canvas)` : "Delete", "danger", (cx) => this.removeType(cx))))
        .when(editingExisting && e.orig.builtin, (el) => el.child(btn("reset-type", "Reset to default", "plain", (cx) => this.removeType(cx)))));
    return v_flex().id("type-editor").w(400).flex_none().h_full().bg(t.chrome).border_l_1().border_color(t.border).child(body).child(footer);
  }

  // ---------- drawing ----------
  // A shape of w x h: fill, optional status tint, outline (optionally pulsing).
  shapeView(shape, w, h, o) {
    const layer = (el) => el.absolute().top(0).left(0).w(w).h(h);
    const out = div().absolute().top(0).left(0).w(w).h(h);
    if (POLY[shape]) {
      const poly = (b) => b.add_polygon(POLY[shape], true).build();
      out.child(layer(window.paint_path(poly(PathBuilder.fill()), o.fill)));
      if (o.tint) out.child(layer(window.paint_path(poly(PathBuilder.fill()), alpha(o.tint, 0.22))));
      out.child(layer(window.paint_path(poly(PathBuilder.stroke(o.sw)), o.stroke))
        .when(Boolean(o.pulse), (el) => el.loop("opacity", { from: 0.25, to: 1, period: 1400 })));
    } else {
      const r = shape === "rect" ? Math.min(10, h / 4) : Math.min(w, h) / 2;
      out.child(layer(div()).rounded(r).bg(o.fill));
      if (o.tint) out.child(layer(div()).rounded(r).bg(alpha(o.tint, 0.22)));
      out.child(layer(div()).rounded(r).border(o.sw).border_color(o.stroke)
        .when(Boolean(o.pulse), (el) => el.loop("opacity", { from: 0.25, to: 1, period: 1400 })));
    }
    return out;
  }

  mini(type, t) {
    const shape = type.shape in SIZES ? type.shape : "rect";
    const [w, h] = MINI[shape];
    return div().relative().w(24).h(18).flex_none().flex().items_center().justify_center()
      .child(div().relative().w(w).h(h).child(this.shapeView(shape, w, h, { fill: t.popover, stroke: this.typeColor(type, t), sw: 1.5 })));
  }

  nodeView(n, p, t, running) {
    const type = n.lead ? { name: "orchestrator", label: "orchestrator", shape: "circle", color: "foreground" } : this.typeOf(n.kind);
    const st = this.statusFor(n);
    const tc = n.lead ? t.foreground : this.typeColor(type, t);
    const look = { fill: t.popover, stroke: tc, sw: n.lead ? 2.5 : 1.5, tint: null, pulse: false };
    if (st === "done") Object.assign(look, { stroke: t.done, sw: 2.5, tint: t.done });
    else if (st === "working") Object.assign(look, { stroke: t.working, sw: 2.5, pulse: true });
    else if (st === "blocked") Object.assign(look, { stroke: t.blocked, sw: 2.5, tint: t.blocked });
    const shape = n.lead ? "circle" : (type.shape in SIZES ? type.shape : "rect");
    const isSel = this.selected === n.id;
    const where = n.terminal ? n.terminal : n.folder ? base(n.folder) : "no folder";
    // Small shapes show only the status word (the lane already names the folder).
    const small = n.lead || shape === "circle" || shape === "diamond";
    const sub = st && st !== "idle" ? (small ? st : `${st} · ${where}`) : small ? (n.terminal ?? "") : where;
    const inner = n.lead ? 80 : INNER[shape];
    // Badge on the outline's upper-right edge.
    const bpos = shape === "circle" ? [p.h * 0.146 - 9, p.w * 0.146 - 9] : shape === "diamond" ? [p.h * 0.25 - 11, p.w * 0.25 - 11]
      : shape === "hexagon" ? [-7, p.w * 0.14 - 7] : [-7, -7];
    const badge = (text, bg) => div().absolute().top(bpos[0]).right(bpos[1]).w(18).h(18).rounded_full().bg(bg).flex().items_center().justify_center()
      .text_size(11).font_bold().text_color(t.background).child(text);
    const dragging = this.drag?.kind === "node" && this.drag.id === n.id && this.drag.moved;
    return div().id(`node-${n.id}`).absolute().left(p.x).top(p.y).w(p.w).h(p.h)
      .when(!n.lead && !running, (el) => el.cursor_grab())
      .when(n.lead || running, (el) => el.cursor_pointer())
      .when(st === "gone", (el) => el.opacity(0.45))
      .when(dragging, (el) => el.opacity(0.85))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (this.selected !== n.id) this.menu = null;
        this.selected = n.id;
        const z = settings()?.zoom || 1;
        if (!n.lead && !running && e.local_position) {
          const dx = e.local_position.x / z, dy = e.local_position.y / z;
          this.drag = { kind: "node", id: n.id, dx, dy, sx: p.x + dx, sy: p.y + dy, x: null, y: null, moved: false };
        }
        this.schedulePreview(cx);
        cx.notify();
      })
      .when(isSel, (el) => el.child(div().absolute().left(-5).top(-5).w(p.w + 10).h(p.h + 10)
        .rounded(shape === "rect" ? 13 : Math.min(p.w, p.h) / 2 + 5).border_1().border_dashed().border_color(t.foreground).opacity(0.55)))
      .child(this.shapeView(shape, p.w, p.h, look))
      .child(v_flex().absolute().top(0).left(0).w(p.w).h(p.h).items_center().justify_center().gap(1)
        .child(div().max_w(inner).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(this.role(n) || "?"))
        .child(div().max_w(inner).truncate().text_size(10.5).text_color(n.lead ? t.muted : tc).child(n.lead ? "orchestrator" : type.label))
        .child(div().max_w(inner).truncate().text_size(10).text_color(st === "done" ? t.done : st === "working" ? t.working : st === "blocked" ? t.blocked : t.dim).child(sub)))
      .when(st === "done", (el) => el.child(badge("✓", t.done)))
      .when(st === "blocked", (el) => el.child(badge("!", t.blocked)));
  }

  // Connectors: orchestrator -> step 1, then step N -> step N+1 through one vertical bus between
  // the columns (fan-in/fan-out, not n x m lines). One paint_path per (color, dash) group.
  edgesView(g, t) {
    const lead = this.nodes.find((n) => n.lead);
    const lp = lead && g.pos.get(lead.id);
    if (!lp || !g.cols.length) return [];
    const groups = new Map();
    const group = (color, dashed) => {
      const k = `${color}|${dashed}`;
      if (!groups.has(k)) groups.set(k, { color, dashed, segs: [], heads: [] });
      return groups.get(k);
    };
    const neutral = t.input;
    const wire = group(neutral, false);
    const span = g.cols.map(() => [Infinity, -Infinity]);
    const ext = (c, y) => { span[c][0] = Math.min(span[c][0], y); span[c][1] = Math.max(span[c][1], y); };
    const lcy = lp.y + lp.h / 2;
    wire.segs.push([[lp.x + lp.w, lcy], [TRUNK_X, lcy]]);
    ext(0, lcy);
    g.cols.forEach((col, c) => {
      const bx = this.busX(g, c);
      for (const l of g.lanes) {
        const ns = l.nodes.filter((n) => n.step === col.step).map((n) => ({ n, p: g.pos.get(n.id) }))
          .filter((k) => k.p && !k.p.dragging && k.p.lane === l).sort((a, b) => a.p.x - b.p.x);
        if (!ns.length) continue;
        const gy = Math.max(l.top + 6, Math.min(...ns.map((k) => k.p.y)) - 12);           // gutter above the cell
        const by = Math.min(l.top + l.h - 6, Math.max(...ns.map((k) => k.p.y + k.p.h)) + 12); // gutter below
        ns.forEach(({ n, p }, i) => {
          const st = this.statusFor(n);
          const into = group(st === "working" ? t.working : st === "blocked" ? t.blocked : neutral, !!this.typeOf(n.kind).readonly);
          const cy = p.y + p.h / 2, cx = p.x + p.w / 2;
          if (i === 0) {
            into.segs.push([[bx, cy], [p.x - ARROW, cy]]);
            into.heads.push([[p.x, cy], [p.x - ARROW - 1, cy - ARROW / 1.6], [p.x - ARROW - 1, cy + ARROW / 1.6]]);
            ext(c, cy);
          } else {
            into.segs.push([[bx, gy], [cx, gy], [cx, p.y - ARROW]]);
            into.heads.push([[cx, p.y], [cx - ARROW / 1.6, p.y - ARROW - 1], [cx + ARROW / 1.6, p.y - ARROW - 1]]);
            ext(c, gy);
          }
          if (c < g.cols.length - 1) {
            const ox = this.busX(g, c + 1);
            if (i === ns.length - 1) { wire.segs.push([[p.x + p.w, cy], [ox, cy]]); ext(c + 1, cy); }
            else { wire.segs.push([[cx, p.y + p.h], [cx, by], [ox, by]]); ext(c + 1, by); }
          }
        });
      }
    });
    span.forEach(([a, b], c) => { if (b > a) wire.segs.push([[this.busX(g, c), a], [this.busX(g, c), b]]); });
    const out = [];
    const full = (el) => el.absolute().top(0).left(0).size_full();
    for (const grp of groups.values()) {
      if (grp.segs.length) {
        let b = PathBuilder.stroke(1.5);
        if (grp.dashed) b = b.dash_array([5, 4]);
        for (const sg of grp.segs) { b = b.move_to(sg[0][0], sg[0][1]); for (const q of sg.slice(1)) b = b.line_to(q[0], q[1]); }
        out.push(full(window.paint_path(b.build(), grp.color)));
      }
      if (grp.heads.length) {
        let b = PathBuilder.fill();
        for (const h of grp.heads) b = b.add_polygon(h, true);
        out.push(full(window.paint_path(b.build(), grp.color)));
      }
    }
    return out;
  }

  // ---------- view ----------
  render(cx) {
    const t = theme();
    const live = new Map(terminals().map((x) => [x.address, x]));
    const agentList = agents();
    const color = (s) => ({ working: t.working, blocked: t.blocked, done: t.done, idle: t.idle })[s] ?? t.dim;
    const running = this.phase === "running";
    const starting = this.phase === "starting";

    const button = (id, text, kind, action, disabled = false) => h_flex().id(id).h(30).px(12).items_center().rounded(7).flex_none()
      .border_1().border_color(kind === "primary" ? t.solid : t.input).bg(kind === "primary" ? t.solid : t.raised)
      .text_color(kind === "primary" ? t.solid_foreground : kind === "danger" ? t.blocked : t.foreground)
      .text_size(12.5).font_medium().when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => action(cx)))
      .when(disabled, (el) => el.opacity(0.45)).child(text);
    const head = (text) => div().pt(10).pb(4).px(2).text_size(11).text_color(t.dim).child(text);

    // Top bar
    const top = h_flex().h(50).px(14).gap(10).items_center().border_b_1().border_color(t.border).bg(t.chrome)
      .child(div().text_size(15).font_semibold().child("Agent team"))
      .child(Input.new(this.teamInput).w(190).h(30).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(13))
      .child(div().flex_1().truncate().text_size(12).text_color(running ? t.done : t.muted)
        .child(running ? `Running · ${this.nodes.length} agents` : starting ? "Starting…" : "Drag member types onto the lanes, pick folders, press Start"))
      .child(button("new", "New team", "plain", (cx) => { this.resetCanvas(); this.teamInput.set_value(""); this.mission.set_value(""); this.save(); this.schedulePreview(cx); cx.notify(); }, starting))
      .child(div().text_size(11).text_color(t.dim).child("Esc"));

    // Palette: member types, running agents, saved teams.
    const onPlane = new Set(this.nodes.map((n) => n.terminal).filter(Boolean));
    const palette = v_flex().w(214).flex_none().h_full().bg(t.chrome).border_r_1().border_color(t.border).px(10).pb(10).gap(2).overflow_y_scrollbar()
      .child(head("Member types · drag onto a lane, click to edit"))
      .children(this.types.map((ty) => h_flex().id(`type-${ty.name}`).gap(8).px(6).py(5).rounded(7).items_center()
        .cursor_grab().hover((s) => s.bg(t.hover))
        .when(this.editing?.orig?.name === ty.name, (el) => el.bg(t.selected))
        .on_mouse_down("left", (_e, cx) => { this.drag = { kind: "palette", type: ty, x: null, y: null, moved: false }; cx.notify(); })
        .child(this.mini(ty, t))
        .child(v_flex().min_w(0).flex_1()
          .child(div().text_size(12.5).truncate().child(ty.label))
          .child(div().text_size(10.5).text_color(t.dim).truncate().child(ty.readonly ? `${ty.name} · read-only` : ty.name)))))
      .child(h_flex().id("new-type").mt(2).h(30).px(8).gap(6).items_center().rounded(7).border_1().border_dashed().border_color(t.input)
        .text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
        .when(this.editing?.mode === "new", (el) => el.bg(t.selected))
        .on_click((_e, cx) => { this.openTypeEditor(null, "new"); cx.notify(); }).child("+ New type"))
      .child(head("Running agents · drag in, or click"))
      .children(agentList.filter((a) => !onPlane.has(a.address)).map((a) =>
        h_flex().id(`rail-${a.address}`).gap(8).px(8).py(6).rounded(7).items_center().cursor_grab()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => { if (!running) { this.drag = { kind: "rail", agent: a, x: null, y: null, moved: false }; cx.notify(); } })
          .child(div().w(8).h(8).rounded_full().flex_none().bg(color(a.status)))
          .child(v_flex().min_w(0).flex_1()
            .child(div().text_size(12.5).truncate().child(a.tab_name || a.title || a.address))
            .child(div().text_size(11).text_color(t.dim).truncate().child(`${a.space_name} · ${a.address}`)))))
      .when(this.records.length > 0, (el) => el.child(head("Teams"))
        .children(this.records.map((r) => h_flex().id(`rec-${r.team}`).gap(8).px(8).py(6).rounded(7).items_center().cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.openRecord(r, cx); cx.notify(); })
          .child(div().w(8).h(8).rounded_full().bg(r.members.some((m) => live.has(m.terminal)) ? t.done : t.dim))
          .child(div().text_size(12.5).flex_1().truncate().child(r.team))
          .child(div().text_size(11).text_color(t.dim).child(String(r.members.length))))));

    // Canvas: lane bands, connectors, nodes, ghost.
    const g = this.geom();
    const layer = [];
    const dragging = Boolean(this.drag?.moved) && this.drag.x != null;
    const target = dragging ? this.dropTarget(g, this.drag.x, this.drag.y, this.drag.kind === "node" ? this.drag.id : null) : null;
    const hoverLane = target?.lane ?? null;
    const bandW = Math.max(this.plane.width - LANE_X - 10, g.right - LANE_X + 16);
    // Step headers: number + the first member's type, over each column.
    g.cols.forEach((c, ci) => {
      const first = g.lanes.flatMap((l) => l.nodes).find((n) => n.step === c.step);
      const hot = target && target.insertAfter == null && target.step === c.step;
      layer.push(h_flex().absolute().left(c.x0).top(TOP).w(c.w).h(HEAD - 6).justify_center().items_center().gap(6)
        .child(div().w(18).h(18).rounded_full().flex().items_center().justify_center().text_size(10.5).font_bold()
          .bg(hot ? t.accent : t.raised).text_color(hot ? t.accent_foreground : t.muted).child(String(ci + 1)))
        .child(div().max_w(c.w - 26).truncate().text_size(11.5).font_semibold().text_color(hot ? t.foreground : t.muted)
          .child(first ? this.typeOf(first.kind).label : "")));
    });
    g.lanes.forEach((l, i) => {
      const hot = hoverLane === l;
      layer.push(div().absolute().left(LANE_X).top(l.top).w(bandW).h(l.h).rounded(8)
        .border_1().border_color(hot ? t.accent : t.border).bg(hot ? t.hover : i % 2 ? t.canvas : t.surface));
      layer.push(h_flex().absolute().left(LANE_X + 10).top(l.top + l.h - 20).gap(6).items_center()
        .child(div().text_size(11).font_semibold().text_color(t.muted).child(l.folder ? base(l.folder) : "No folder yet"))
        .child(div().text_size(10.5).text_color(t.dim).child(l.folder ? short(l.folder) : "drop a member type here")));
    });
    if (g.dz.h > 12) {
      const hot = hoverLane === "new";
      layer.push(h_flex().absolute().left(LANE_X).top(g.dz.top).w(bandW).h(g.dz.h).rounded(8)
        .border_1().border_dashed().border_color(hot ? t.accent : t.border).when(hot, (el) => el.bg(t.hover))
        .justify_center().items_center().text_size(11).text_color(t.dim)
        .child("Drop here for a member in this tab's folder · pick its folder in the inspector"));
    }
    layer.push(...this.edgesView(g, t));
    if (target?.insertAfter != null) {
      // A new step goes here: a bar between the columns (or before the first / after the last).
      const ci = g.cols.findIndex((c) => c.step === target.insertAfter);
      const bx = target.insertAfter === 0 || ci < 0 ? (g.cols[0]?.x0 ?? LANE_X + 16) - 10 : g.cols[ci].x0 + g.cols[ci].w + COL_GAP / 2;
      layer.push(div().absolute().left(bx - 2).top(g.lanesTop).w(4).h(g.lanesBottom - g.lanesTop).rounded(2).bg(t.accent));
      layer.push(div().absolute().left(bx - 36).top(TOP).w(72).h(HEAD - 6).rounded(9).bg(t.accent).text_color(t.accent_foreground)
        .flex().items_center().justify_center().text_size(10.5).font_semibold().child("+ new step"));
    }
    for (const n of this.nodes) { const p = g.pos.get(n.id); if (p) layer.push(this.nodeView(n, p, t, running)); }
    if (dragging && this.drag.kind === "palette") {
      const ty = this.drag.type;
      const shape = ty.shape in SIZES ? ty.shape : "rect";
      const [w, h] = SIZES[shape];
      layer.push(div().absolute().left(this.drag.x - w / 2).top(this.drag.y - h / 2).w(w).h(h).opacity(0.75)
        .child(this.shapeView(shape, w, h, { fill: t.popover, stroke: this.typeColor(ty, t), sw: 2 }))
        .child(v_flex().absolute().top(0).left(0).w(w).h(h).items_center().justify_center()
          .child(div().text_size(12).font_semibold().child(ty.label))));
    }
    if (dragging && this.drag.kind === "rail") {
      layer.push(h_flex().absolute().left(this.drag.x - 70).top(this.drag.y - 14).w(140).h(28).px(10).items_center().rounded(8)
        .bg(t.accent).text_color(t.accent_foreground).text_size(12).opacity(0.9).child(`+ ${this.drag.agent.address}`));
    }
    const plane = div().id("plane").relative().flex_1().h_full().overflow_hidden().bg(t.canvas)
      .on_size_change((size, cx) => { const z = settings()?.zoom || 1; this.plane = { width: size.width / z, height: size.height / z }; cx.notify(); })
      .on_window_mouse_move((e, cx) => this.planeMove(e, cx))
      .on_window_mouse_up("left", (e, cx) => { if (this.drag) this.planeUp(e, cx); })
      .children(layer);

    // Bottom: mission, brief preview, actions.
    const sel = this.nodes.find((n) => n.id === this.selected);
    const problems = this.problems();
    const bottom = h_flex().h(176).flex_none().border_t_1().border_color(t.border).bg(t.chrome).p(12).gap(12)
      .child(v_flex().flex_1().h_full().gap(6)
        .child(div().text_size(11.5).text_color(t.dim).child("Mission (goes to the orchestrator)"))
        .child(Textarea.new(this.mission).flex_1().p(8).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(13)))
      .child(v_flex().w(420).h_full().gap(6)
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(sel ? `Brief for ${this.role(sel) || "?"}${sel.terminal ? " · " + sel.terminal : ""}` : "Brief"))
        .child(div().id("preview").flex_1().p(8).rounded(8).border_1().border_color(t.border).bg(t.background).overflow_y_scrollbar()
          .text_size(11.5).line_height(1.4).text_color(t.muted).font_family(settings()?.font_family ?? "Menlo")
          // Only show a brief under the name it belongs to: a pending refresh shows "…" instead.
          .child(!sel ? "Select a node to see its brief." : this.previewRole === this.role(sel) && this.preview ? this.preview : "…")))
      .child(v_flex().w(210).h_full().gap(8).justify_end()
        .child(div().text_size(12).text_color(problems.length && !running ? t.blocked : t.muted).child(this.message || (running ? "" : problems[0] ?? "Ready.")))
        .when(running, (el) => el
          .child(Input.new(this.broadcast).h(30).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(12.5))
          .child(h_flex().gap(6).child(button("rebrief", "Re-brief", "plain", (cx) => this.rebrief(cx)))
            .child(button("disband", "Disband", "danger", (cx) => this.disband(cx)))))
        .when(!running, (el) => el.child(h_flex().id("start").h(42).justify_center().items_center().rounded(9)
          .bg(t.done).text_color(t.background).text_size(14).font_semibold()
          .when(!starting && problems.length === 0, (b) => b.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => this.start(cx)))
          .when(starting || problems.length > 0, (b) => b.opacity(0.45))
          .child(starting ? "Starting…" : "Start team"))));

    return v_flex().id("root").size_full().bg(t.surface).text_color(t.foreground)
      .on_size_change((size, cx) => { this.size = size; cx.notify(); })
      .child(top)
      .child(h_flex().flex_1().min_h(0).child(palette).child(plane).child(this.inspectorView(sel, t, running)))
      .child(bottom);
  }

  // Right column: the selected node, or the type editor while one is open.
  inspectorView(n, t, running) {
    if (this.editing) return this.typeEditorView(t);
    const col = v_flex().id("inspector").w(290).flex_none().h_full().bg(t.chrome).border_l_1().border_color(t.border).p(12).gap(6).overflow_y_scrollbar();
    if (!n) return col.child(div().text_size(12).text_color(t.dim).child("Select a node on the canvas."));
    const label = (text) => div().pt(6).text_size(11).text_color(t.dim).child(text);
    const field = (state) => Input.new(state).h(30).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(13);
    const type = n.lead ? null : this.typeOf(n.kind);
    const changed = (cx) => { this.save(); this.schedulePreview(cx); cx.notify(); };

    col.child(h_flex().gap(8).items_center()
      .child(type ? this.mini(type, t) : div().w(18).h(18).rounded_full().border_2().border_color(t.foreground))
      .child(div().flex_1().text_size(14).font_semibold().truncate().child(n.lead ? "Orchestrator" : type.label))
      .when(!n.lead && !running, (el) => el.child(h_flex().id("rm-node").h(24).px(8).items_center().rounded(6).border_1().border_color(t.border)
        .text_size(11.5).text_color(t.blocked).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.removeNode(n); changed(cx); }).child("Remove"))));

    col.child(label("Role")).child(field(n.roleInput));

    if (!n.lead) {
      col.child(label("Type")).child(h_flex().flex_wrap().gap(5).children(this.types.map((ty) => {
        const on = ty.name === n.kind;
        return h_flex().id(`pick-${ty.name}`).h(26).pl(2).pr(8).gap(2).items_center().rounded(6).border_1()
          .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background).text_size(11.5)
          .when(!running, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { n.kind = ty.name; changed(cx); }))
          .child(this.mini(ty, t)).child(ty.label);
      })));
      if (type.unknown) col.child(div().text_size(11.5).text_color(t.blocked).child(`Unknown type "${n.kind}": pick one above.`));

      // Step: where this member sits in the pipeline.
      const total = this.stepCount();
      const at = (k) => this.nodes.filter((x) => !x.lead && x.step === k && x !== n).map((x) => this.role(x) || "?");
      const shares = at(n.step).length > 0;
      const move = (fn) => (_e, cx) => { fn(); this.normalizeSteps(); changed(cx); };
      const stepBtn = (id, text, ok, fn) => h_flex().id(id).h(26).px(8).items_center().rounded(6).border_1().border_color(t.border)
        .text_size(11.5).when(ok && !running, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(move(fn)))
        .when(!ok || running, (el) => el.opacity(0.4)).child(text);
      col.child(label("Step")).child(h_flex().gap(6).items_center()
        .child(stepBtn("step-prev", "◀", n.step > 1, () => { n.step -= 1; }))
        .child(div().px(4).text_size(13).font_semibold().child(`${n.step} of ${total}`))
        .child(stepBtn("step-next", "▶", n.step < total || shares, () => { n.step += 1; }))
        .when(shares, (el) => el.child(stepBtn("step-own", "Own step after", true, () => { n.step = this.stepFor({ insertAfter: n.step }, n); }))));
      const line = (k, list) => h_flex().gap(6).text_size(11.5)
        .child(div().w(64).flex_none().text_color(t.dim).child(k))
        .child(div().flex_1().min_w(0).truncate().text_color(list.length ? t.foreground : t.dim).child(list.length ? list.join(", ") : "none"));
      col.child(line("Before", n.step === 1 ? ["orchestrator"] : at(n.step - 1)))
        .child(line("Parallel", at(n.step)))
        .child(line("After", at(n.step + 1)));
    }

    col.child(label(n.terminal ? "Agent" : "Folder"));
    if (n.terminal) {
      col.child(h_flex().gap(6).items_center()
        .child(h_flex().id(`go-${n.id}`).flex_1().min_w(0).h(30).px(8).items_center().rounded(7).bg(t.raised).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click(() => run("agent.focus", { terminal: n.terminal }))
          .child(div().truncate().text_size(12).child(`${n.terminal} · ${short(this.liveCwd(n.terminal) ?? "")}`)))
        .when(!running, (el) => el.child(h_flex().id(`unbind-${n.id}`).h(30).px(8).items_center().rounded(7).border_1().border_color(t.border)
          .text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { n.terminal = null; changed(cx); }).child("×"))));
    } else {
      col.child(h_flex().id(`folder-${n.id}`).h(30).px(8).gap(6).items_center().rounded(7).border_1().border_color(n.folder ? t.input : t.blocked)
        .bg(t.background).when(!running, (el) => el.cursor_pointer().hover((s) => s.border_color(t.accent))
          .on_click((_e, cx) => { this.menu = this.menu === n.id ? null : n.id; cx.notify(); }))
        .child(div().flex_1().truncate().text_size(12).text_color(n.folder ? t.foreground : t.blocked).child(n.folder ? short(n.folder) : "Pick a project folder"))
        .child(div().text_size(10).text_color(t.dim).child(this.menu === n.id ? "▴" : "▾")));
      if (this.menu === n.id) col.child(this.folderList(n, t));
    }

    col.child(label("Notes / scope")).child(field(n.notesInput));
    return col;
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
