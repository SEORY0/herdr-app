// A bot's subagents: the jobs it handed to programs of their own. `host` is the
// Bots view, `ui` is what gpui gives, as for the memory page.

import { SESSIONS, agentOf, away, briefly, codingLines, jobFolders } from "./coding.js";
import { desk, dropdown, entry, flip, folderName, label, line, link, pill, plate, round, tilde, unbreak } from "./look.js";
import { clock, workedOn } from "./transcript.js";

export const TASK_WORDS = { starting: "starting", running: "working", blocked: "needs you", done: "done", failed: "failed", stopped: "stopped" };
/** The theme's color for a job's state. */
export const taskColor = (state) => ({ starting: "unknown", running: "working", blocked: "blocked", done: "done", failed: "blocked", stopped: "idle" }[state] ?? "unknown");
export const isOpen = (task) => ["starting", "running", "blocked"].includes(task.state);

const SHOWN = 50;
const I = (name) => `mods/workspace-chrome/${name}.svg`;

export class SubagentsPage {
  constructor(host, ui, bot) {
    this.host = host;
    this.ui = ui;
    this.id = bot;
    this.tasks = null;
    this.error = null;
    this.more = false; // older ones that are not listed
    this.limit = SHOWN;
    this.asked = 0;
    this.open = new Map(); // unfolded ones: { text, report }
    this.coding = false; // the next job is for the coding agent, in `folder`
    this.folder = null;
    this.cloud = false; // and is done in the cloud
    this.setup = false; // who does coding work is being changed
    this.job = ui.TextareaState.new({ placeholder: "What should it do?" });
    this.job.set_auto_grow(2, 10);
    this.job.on("change", (_e, cx) => cx.notify());
    this.job.on("submit", (e, cx) => {
      if (e.shift) return;
      unbreak(this.job);
      this.start(cx);
    });
  }

  async load() {
    const asked = ++this.asked;
    try {
      const { tasks = [], more = false } = await this.host.botd(["task", "list", "--bot", this.id, "--all", "--limit", String(this.limit)]);
      const shown = [];
      for (const id of this.open.keys()) shown.push([id, (await this.host.botd(["task", "show", id])).task]);
      // An older look must not undo what a newer one shows.
      if (asked !== this.asked) return;
      for (const [id, task] of shown) if (this.open.has(id)) this.open.set(id, task);
      Object.assign(this, { tasks, more, error: null });
    } catch (e) {
      if (asked === this.asked) this.error = e.message;
    }
  }

  unfold(id, cx) {
    if (this.open.delete(id)) return cx.notify();
    this.open.set(id, null);
    cx.notify();
    cx.spawn(async (cx) => { await this.load(); cx.notify(); });
  }

  act(cx, name, args) {
    this.host.act(cx, name, async () => {
      try { await this.host.botd(args, { timeout: 60000 }); } finally { await this.load(); }
      if (name === "task:start") this.job.set_value("");
      await this.host.overview();
    });
  }

  bot() { return this.host.bots.find((one) => one.id === this.id) ?? null; }

  /** Where a coding job goes: what was chosen last, as long as it is there. */
  where() {
    const all = jobFolders(this.host, this.bot());
    return this.folder ?? all[0] ?? null;
  }

  start(cx) {
    const text = this.job.value().trim(), folder = this.coding ? this.where() : null;
    if (!text || (this.coding && !folder)) return;
    // What follows a -- would be its program. The space keeps a text from being taken for an option.
    this.act(cx, "task:start", ["task", "start", "--bot", this.id, ...(folder ? [this.cloud ? "--cloud" : "--coding", "--cwd", folder] : []), text.startsWith("-") ? ` ${text}` : text]);
  }

  // Drawing

  /** Whether the job is coding work, who does that, and where. */
  kind(t) {
    const { host, ui } = this, { app } = host, coding = host.settings?.coding, user = app.home();
    if (!coding) return [];
    const does = coding.agent ? agentOf(host, coding.agent).name : "its own program";
    const kind = pill(ui, t, "bots-task-coding", { icon: I("git-compare"), label: "Coding work", on: this.coding, tip: `For ${does}, in the folder of a project`, onClick: (_e, cx) => { this.coding = !this.coding; cx.notify(); } });
    if (!this.coding) return [kind];
    const folder = this.where(), choices = jobFolders(host, this.bot());
    const place = dropdown(ui, t, host.menus, "bots-task-where", pill(ui, t, "bots-task-where", {
      icon: I("folder"), label: folder ? folderName(folder, user) : "Choose a folder", more: true, tip: folder ? tilde(folder, user) : "Where it works", onClick: (_e, cx) => flip(host.menus, "bots-task-where", cx),
    }), [
      ...choices.map((path) => ({ key: path, label: folderName(path, user), note: tilde(path, user), on: path === folder, icon: I("folder"), pick: (cx) => { this.folder = path; cx.notify(); } })),
      { key: "other", label: "Another folder…", icon: I("folder-plus"), pick: (cx) => cx.spawn(async (cx) => {
        this.folder = await app.pickFolder({ prompt: "Work here" }) ?? this.folder;
        cx.notify();
      }) },
    ], { width: 280 });
    const cloud = pill(ui, t, "bots-task-cloud", { icon: "mods/bots/cloud.svg", label: "In the cloud", on: this.cloud, tip: "By Claude Code, also while this computer is off", onClick: (_e, cx) => { this.cloud = !this.cloud; cx.notify(); } });
    const setup = pill(ui, t, "bots-task-setup", { icon: I("settings"), label: does, on: this.setup, tip: "Who does coding work, and how far it goes", onClick: (_e, cx) => { this.setup = !this.setup; cx.notify(); } });
    // What is chosen for work here does not matter there.
    return [kind, place, ...("cloud" in coding ? [cloud] : []), ...(this.cloud ? [] : [setup])];
  }

  row(t, task) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this;
    const unfolded = this.open.has(task.id), full = this.open.get(task.id), waits = task.state === "blocked", bad = task.state === "failed";
    const terminal = isOpen(task) || task.keep_open ? host.taskTerminal(task.id) : null, stopping = host.doing.has(`task:${task.id}`);
    const small = (id, icon, name, onClick, options) => round(this.ui, t, id, icon, name, (e, cx) => { cx.stop_propagation(); onClick(e, cx); }, { size: 28, bare: true, ...options });
    const part = (title, text) => [div().text_size(12).text_color(t.muted).child(title), ...host.body(t, `${task.id}-${title}`, text)];
    const branch = workedOn(task.cloud), stop = away(task) ? "Stop waiting for it. The session goes on" : "Stop";
    const look = terminal && (waits ? host.button(t, `bots-task-open-${task.id}`, "Respond", (_e, cx) => { cx.stop_propagation(); host.openTerminal(terminal.address); }, { primary: true })
      : small(`bots-task-open-${task.id}`, I("terminal"), "Watch it in herdr", () => host.openTerminal(terminal.address)))
      || (isOpen(task) && away(task) && small(`bots-task-away-${task.id}`, "mods/bots/cloud.svg", "Your sessions at claude.ai/code", (_e, cx) => cx.open_url(SESSIONS)));
    return v_flex().flex_none()
      .child(entry(this.ui, t, `bots-task-${task.id}`, {
        mark: h_flex().w(15).flex_none().justify_center().child(host.dot(t, taskColor(task.state))), title: task.title,
        note: [...(task.coding ? [briefly(host, task)] : []), TASK_WORDS[task.state] ?? task.state, clock(task.created_at)].join(" · "), noteColor: waits || bad ? t.blocked : t.muted, onClick: (_e, cx) => this.unfold(task.id, cx),
        end: [h_flex().flex_none().gap(2).items_center().children(look ? [look] : [])
          .children(isOpen(task) ? [small(`bots-task-stop-${task.id}`, "mods/bots/stop.svg", stopping ? "Stopping…" : stop, (_e, cx) => this.act(cx, `task:${task.id}`, ["task", "stop", task.id]), { glyph: 11, off: stopping })] : [])
          .child(svg(I(unfolded ? "chevron-down" : "chevron-right")).size(14).flex_none().text_color(t.dim))],
      }))
      .when(Boolean(task.error), (el) => el.child(div().px(14).pb(10).text_size(12).text_color(bad ? t.blocked : t.muted).child(task.error)))
      .when(unfolded, (el) => el.child(v_flex().px(14).pb(14).gap(7)
        .children(full ? [...part("Job", full.text), ...(full.report ? part("Report", full.report) : []), ...(branch ? [div().text_size(12).line_height("18px").text_color(t.muted).child(branch)] : [])] : [div().text_size(12).text_color(t.muted).child("Loading…")])));
  }

  view(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { tasks } = this;
    const quiet = (text) => div().px(11).text_size(12).line_height("18px").text_color(t.muted).child(text);
    const section = (title, ...children) => v_flex().flex_none().gap(8).child(label(this.ui, t, title)).children(children);
    const starting = host.doing.has("task:start"), off = starting || !this.job.value().trim() || (this.coding && !this.where());
    const cloud = this.coding && this.cloud;
    const older = (_e, cx) => { this.limit += SHOWN; cx.spawn(async (cx) => { await this.load(); cx.notify(); }); };
    return v_flex().id(`bots-tasks-${this.id}`).flex_1().min_h(0).overflow_y_scroll().px(14).pt(10).pb(28).gap(24)
      .when(Boolean(this.error), (el) => el.child(quiet(`Couldn't load them: ${this.error}`).text_color(t.blocked)))
      .child(section("Hand over a job",
        desk(this.ui, t, { id: "bots-task-start", state: this.job, left: this.kind(t), busy: starting ? "Starting…" : "", off, label: cloud ? "Send it to the cloud" : this.coding ? "Start coding" : "Start a subagent", onSend: (_e, cx) => this.start(cx) }),
        ...(this.coding && this.setup && !cloud ? [plate(this.ui, t).children(codingLines(host, this.ui, t, "jobs", (name, value) => line(this.ui, t, name, value)))] : []),
        quiet(cloud ? "Claude Code does it in the cloud and reports back to this bot. It has what you pushed to GitHub, brings its work back as a branch, and asks nobody, so say all it needs."
          : "An agent of its own does it, reports back to this bot, and asks you when it needs a permission. It knows nothing of the chat, so say all it needs.")))
      .child(section("Jobs", ...(!tasks ? (this.error ? [] : [quiet("Loading…")]) : tasks.length ? [plate(this.ui, t).children(tasks.map((task) => this.row(t, task)))] : [quiet("None yet.")]),
        ...(this.more ? [h_flex().justify_center().child(link(this.ui, t, "bots-tasks-older", "Show older", older))] : [])));
  }
}
