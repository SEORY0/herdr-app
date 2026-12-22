// A bot's subagents: the jobs it handed to programs of their own. `host` is the
// Bots view, `ui` is what gpui gives, as for the memory page.

import { clock } from "./transcript.js";

export const TASK_WORDS = { starting: "starting", running: "working", blocked: "needs you", done: "done", failed: "failed", stopped: "stopped" };
/** The theme's color for a job's state. */
export const taskColor = (state) => ({ starting: "unknown", running: "working", blocked: "blocked", done: "done", failed: "blocked", stopped: "idle" }[state] ?? "unknown");
export const isOpen = (task) => ["starting", "running", "blocked"].includes(task.state);

const SHOWN = 50;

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
    this.job = ui.TextareaState.new({ placeholder: "Hand a job to a subagent. It knows nothing of the chat, so say all it needs.", rows: 3 });
    this.job.on("change", (_e, cx) => cx.notify());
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

  start(cx) {
    const text = this.job.value().trim();
    // What follows a -- would be its program. The space keeps a text from being taken for an option.
    if (text) this.act(cx, "task:start", ["task", "start", "--bot", this.id, text.startsWith("-") ? ` ${text}` : text]);
  }

  // Drawing

  row(t, task) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this;
    const unfolded = this.open.has(task.id), full = this.open.get(task.id), color = t[taskColor(task.state)] ?? t.dim;
    const terminal = isOpen(task) || task.keep_open ? host.taskTerminal(task.id) : null;
    const stopping = host.doing.has(`task:${task.id}`);
    const part = (title, text) => [div().text_size(11.5).font_medium().text_color(t.dim).child(title), ...host.body(t, `${task.id}-${title}`, text)];
    return v_flex().flex_none().rounded(8).border_1().border_color(task.state === "blocked" ? t.blocked : t.border).bg(t.background)
      .child(h_flex().id(`bots-task-${task.id}`).px(10).py(7).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.unfold(task.id, cx))
        .child(svg(`mods/workspace-chrome/${unfolded ? "chevron-down" : "chevron-right"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(host.dot(t, taskColor(task.state)))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(task.title))
        .child(div().flex_none().text_size(11.5).text_color(color).child(TASK_WORDS[task.state] ?? task.state))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(clock(task.created_at)))
        .when(Boolean(terminal), (el) => el.child(host.button(t, `bots-task-open-${task.id}`, task.state === "blocked" ? "Respond" : "Peek",
          () => host.openTerminal(terminal.address), { primary: task.state === "blocked" })))
        .when(isOpen(task), (el) => el.child(host.button(t, `bots-task-stop-${task.id}`, stopping ? "Stopping…" : "Stop",
          (_e, cx) => this.act(cx, `task:${task.id}`, ["task", "stop", task.id]), { off: stopping }))))
      .when(Boolean(task.error), (el) => el.child(div().px(10).pb(8).text_size(12).text_color(task.state === "failed" ? t.blocked : t.dim).child(task.error)))
      .when(unfolded, (el) => el.child(v_flex().px(12).pb(10).gap(6)
        .children(full ? [...part("Job", full.text), ...(full.report ? part("Report", full.report) : [])] : [div().text_size(12).text_color(t.dim).child("Loading…")])));
  }

  view(t) {
    const { div, h_flex, v_flex, Textarea } = this.ui, { host } = this;
    const quiet = (text) => div().text_size(12).text_color(t.dim).child(text);
    const starting = host.doing.has("task:start");
    const frame = v_flex().id(`bots-tasks-${this.id}`).flex_1().min_h(0).overflow_y_scroll().p(14).gap(8);
    return frame
      .when(Boolean(this.error), (el) => el.child(div().text_size(12.5).text_color(t.blocked).child(`Couldn't load them: ${this.error}`)))
      .child(quiet("Jobs this bot handed to agents of their own. Each reports back to it when it is done, and asks you when it needs a permission."))
      .child(Textarea.new(this.job).w_full().h(64).p(9).rounded(9).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground))
      .child(h_flex().child(host.button(t, "bots-task-start", starting ? "Starting…" : "Start a subagent", (_e, cx) => this.start(cx), { off: starting || !this.job.value().trim() })))
      .children(!this.tasks ? (this.error ? [] : [quiet("Loading…")]) : this.tasks.length ? this.tasks.map((task) => this.row(t, task)) : [quiet("None yet.")])
      .when(this.more, (el) => el.child(h_flex().child(host.button(t, "bots-tasks-older", "Show older", (_e, cx) => {
        this.limit += SHOWN;
        cx.spawn(async (cx) => { await this.load(); cx.notify(); });
      }))));
  }
}
