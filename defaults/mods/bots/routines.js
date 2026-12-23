// A bot's routines: what it does by itself, and what it would like to. `host`
// is the Bots view, `ui` is what gpui gives, as for the memory page. Without a
// bot, those of all of them.

import { clock } from "./transcript.js";

export const RUN_WORDS = { due: "starting", queued: "waits for the bot", running: "working", done: "done", failed: "failed", skipped: "skipped" };
const EXAMPLES = ["every 1h", "weekdays 09:00", "on done of <bot>"];

/** An answer where there is room for one line: without its line breaks and marks of Markdown. */
export const oneLine = (text) => String(text ?? "").replace(/^#+ /gm, "").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();

/** How a run went, in a few words. */
export function outcome(run) {
  if (!run) return "never ran";
  if (run.state === "due" && run.attempt > 1) return `trying again: ${run.error}`;
  const often = run.count > 1 ? ` ${run.count} times` : "";
  const why = run.error ? `: ${run.error}` : "";
  return run.state === "done" && run.nothing_new ? "nothing new" : `${RUN_WORDS[run.state] ?? run.state}${often}${why}`;
}

/** What sets a routine apart from a plain one. */
export function traits(routine) {
  const time = (s) => (s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);
  return [
    routine.time_zone,
    routine.fresh ? "new session each time" : "",
    routine.quiet ? "quiet when nothing is new" : "",
    routine.notify === false ? "no notifications" : "",
    routine.cooldown_s ? `at least ${time(routine.cooldown_s)} apart` : "",
    `up to ${routine.max_per_day} a day (${routine.runs_today ?? 0} today)`,
    routine.retries ? `${routine.retries} ${routine.retries === 1 ? "retry" : "retries"}` : "no retries",
  ].filter(Boolean).join(" · ");
}

/** What a notification of the daemon's says here. */
export function notification(notice) {
  const { kind, bot, name, text } = notice;
  const short = oneLine(text).slice(0, 240);
  if (kind === "outgoing") return { title: `A message to ${name} ${notice.state === "waiting" ? "waits for you" : "was not sent"}`, body: short, level: notice.state === "waiting" ? "info" : "error" };
  if (kind === "asks") return { title: `${name} needs you (@${bot})`, body: short, level: "info" };
  if (kind === "proposed") return { title: `@${bot} suggests a routine`, body: `${name} (${short})`, level: "info" };
  return { title: `${name} ${kind === "failed" ? "failed" : "is done"} (@${bot})`, body: short, level: kind === "failed" ? "error" : "success" };
}

export class RoutinesPage {
  constructor(host, ui, bot) {
    this.host = host;
    this.ui = ui;
    this.id = bot;
    this.routines = null;
    this.error = null;
    this.open = new Map(); // unfolded ones: their runs
    this.sure = null; // the one whose Delete was clicked once
    this.form = null; // { fresh, quiet, more }
    this.next = null; // { text, bad } for the time being typed
    this.asked = 0;
    this.looks = 0;
    this.name = ui.InputState.new({ placeholder: "Morning summary" });
    this.prompt = ui.TextareaState.new({ placeholder: "What it does each time. Say all it needs.", rows: 3 });
    this.when = ui.InputState.new({ placeholder: "weekdays 09:00" });
    this.check = ui.TextareaState.new({ placeholder: "A shell script that is asked first: exit code 0 goes on, 1 means nothing to do", rows: 2 });
    for (const field of [this.name, this.prompt, this.check]) field.on("change", (_e, cx) => cx.notify());
    this.when.on("change", (_e, cx) => this.preview(cx));
  }

  async load() {
    const look = ++this.looks;
    try {
      const { routines = [] } = await this.host.botd(["routine", "list", ...(this.id ? ["--bot", this.id] : [])]);
      const shown = new Map();
      for (const id of this.open.keys()) {
        if (routines.some((r) => r.id === id)) shown.set(id, (await this.host.botd(["routine", "show", id])).runs ?? []);
      }
      // An older look must not undo what a newer one shows.
      if (look !== this.looks) return;
      for (const id of this.open.keys()) {
        if (shown.has(id)) this.open.set(id, shown.get(id));
        else if (!routines.some((r) => r.id === id)) this.open.delete(id);
      }
      Object.assign(this, { routines, error: null });
    } catch (e) {
      if (look === this.looks) this.error = e.message;
    }
  }

  unfold(id, cx) {
    if (this.open.delete(id)) return cx.notify();
    this.open.set(id, null);
    cx.notify();
    cx.spawn(async (cx) => { await this.load(); cx.notify(); });
  }

  act(cx, name, args, then) {
    this.sure = null;
    this.host.act(cx, name, async () => {
      try { await this.host.botd(args); } finally { await this.load(); }
      then?.();
      await this.host.overview();
    });
  }

  /** The next times of what is being typed, from the daemon: it knows the rules. */
  preview(cx) {
    const when = this.when.value().trim(), mine = ++this.asked;
    this.next = null;
    cx.notify();
    if (!when) return;
    cx.spawn(async (cx) => {
      let next;
      try {
        const { local = [], event, time_zone } = await this.host.botd(["routine", "preview", when]);
        next = { text: event ? "Each time that happens. It starts at most every 5 minutes." : `Next: ${local.join(", ")} (${time_zone})` };
      } catch (e) {
        next = { text: e.message, bad: true };
      }
      if (mine !== this.asked) return;
      this.next = next;
      cx.notify();
    });
  }

  ready() {
    return Boolean(this.form && (this.id ?? this.form.bot) && this.prompt.value().trim() && this.when.value().trim() && this.next && !this.next.bad);
  }

  create(cx) {
    if (!this.ready()) return;
    const { fresh, quiet } = this.form, name = this.name.value().trim(), check = this.check.value().trim();
    const args = ["routine", "create", this.id ?? this.form.bot, this.prompt.value().trim(), `--when=${this.when.value().trim()}`,
      ...(name ? [`--name=${name}`] : []), ...(check ? [`--check=${check}`] : []), ...(fresh ? ["--fresh"] : []), ...(quiet ? ["--quiet"] : [])];
    // A prompt that begins with dashes is no option.
    if (args[3].startsWith("-")) args[3] = ` ${args[3]}`;
    this.act(cx, "routine:create", args, () => {
      this.form = null;
      for (const field of [this.name, this.prompt, this.when, this.check]) field.set_value("");
    });
  }

  // Drawing

  proposal(t, routine) {
    const { div, h_flex, v_flex } = this.ui, { host } = this;
    const busy = host.doing.has(`routine:${routine.id}`);
    return v_flex().id(`bots-proposal-${routine.id}`).flex_none().p(12).gap(8).rounded(9).bg(t.raised).border_1().border_color(t.accent)
      .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(`${routine.name} · ${routine.when}`))
      .when(Boolean(routine.warning), (el) => el.child(div().text_size(12).text_color(t.blocked).child(`Look closely: ${routine.warning}`)))
      .children(host.body(t, `${routine.id}-prompt`, routine.prompt))
      .when(Boolean(routine.check), (el) => el
        .child(div().text_size(11.5).text_color(t.blocked).child("It also runs this script on your machine, without asking again:"))
        .child(host.lines(t, routine.check ?? "")))
      .child(div().text_size(11.5).text_color(t.dim).child(traits(routine)))
      .child(h_flex().gap(8)
        .child(host.button(t, `bots-routine-accept-${routine.id}`, "Accept", (_e, cx) => this.act(cx, `routine:${routine.id}`, ["routine", "approve", routine.id]), { primary: true, off: busy }))
        .child(host.button(t, `bots-routine-decline-${routine.id}`, "Decline", (_e, cx) => this.act(cx, `routine:${routine.id}`, ["routine", "delete", routine.id]), { off: busy })));
  }

  row(t, routine) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this;
    const { id, last_run: last, state } = routine, unfolded = this.open.has(id), runs = this.open.get(id);
    const going = ["due", "queued", "running"].includes(last?.state), busy = host.doing.has(`routine:${id}`);
    const word = going ? "working" : state === "paused" ? "idle" : last?.state === "failed" ? "blocked" : "done";
    const next = state === "paused" ? "paused" : routine.next_at ? `next ${clock(routine.next_at)}` : "waits for it";
    return v_flex().flex_none().rounded(8).border_1().border_color(t.border).bg(t.background)
      .child(h_flex().id(`bots-routine-${id}`).px(10).py(7).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.unfold(id, cx))
        .child(svg(`mods/workspace-chrome/${unfolded ? "chevron-down" : "chevron-right"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(host.dot(t, word))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().truncate().text_size(12.5).text_color(t.foreground).child(routine.name))
          .child(div().truncate().text_size(11.5).text_color(last?.state === "failed" ? t.blocked : t.dim).child(`${routine.when} · ${outcome(last)}`)))
        .child(div().flex_none().text_size(11.5).text_color(t.muted).child(next)))
      .when(unfolded, (el) => el.child(v_flex().px(12).pb(10).gap(8).children(this.inside(t, routine, runs))));
  }

  /** What a routine that is open shows: what it does, what can be done with it, and how it went. */
  inside(t, routine, runs) {
    const { div, h_flex } = this.ui, { host } = this, { id, state, last_run: last } = routine;
    const going = ["due", "queued", "running"].includes(last?.state), busy = host.doing.has(`routine:${id}`);
    const quiet = (text) => div().text_size(11.5).text_color(t.dim).child(text);
    const button = (name, label, args, options) => host.button(t, `bots-routine-${name}-${id}`, label, (_e, cx) => this.act(cx, `routine:${id}`, args), { off: busy, ...options });
    const line = (run) => h_flex().gap(8)
      .child(div().flex_none().w(110).text_size(11.5).text_color(t.dim).child(clock(run.due_at)))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(run.state === "failed" ? t.blocked : t.muted)
        .child([outcome(run), oneLine(run.answer)].filter(Boolean).join(" · ")));
    return [
      ...host.body(t, `${id}-prompt`, routine.prompt),
      ...(routine.check ? [quiet("Asked first:"), host.lines(t, routine.check)] : []),
      quiet(traits(routine)),
      h_flex().gap(6).flex_wrap()
        .child(going ? button("stop", "Stop", ["routine", "stop", id]) : button("run", "Run now", ["routine", "run", id]))
        .child(state === "paused" ? button("resume", "Resume", ["routine", "resume", id]) : button("pause", "Pause", ["routine", "pause", id]))
        .child(this.sure === id ? button("sure", "Really delete?", ["routine", "delete", id])
          : host.button(t, `bots-routine-delete-${id}`, "Delete", (_e, cx) => { this.sure = id; cx.notify(); })),
      ...(!runs ? [quiet("Loading…")] : runs.length ? runs.map(line) : [quiet("It has not run yet.")]),
    ];
  }

  formView(t) {
    const { div, h_flex, v_flex, Input, Textarea } = this.ui, { host, form } = this;
    const label = (text) => div().pt(4).text_size(11.5).text_color(t.dim).child(text);
    const looks = (el) => el.px(9).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground);
    const choose = (key, text) => host.chip(t, `bots-routine-${key}`, text, (_e, cx) => { form[key] = !form[key]; cx.notify(); }, form[key]);
    const creating = host.doing.has("routine:create");
    return v_flex().id("bots-routine-form").flex_none().p(12).gap(6).rounded(9).border_1().border_color(t.border)
      .when(!this.id, (el) => el.child(label("Who does it"))
        .child(h_flex().gap(5).flex_wrap().children(host.bots.map((bot) => host.chip(t, `bots-routine-by-${bot.id}`, bot.name, (_e, cx) => { form.bot = bot.id; cx.notify(); }, form.bot === bot.id)))))
      .child(label("What it does"))
      .child(looks(Textarea.new(this.prompt).w_full().h(64).py(8)))
      .child(label("When"))
      .child(looks(Input.new(this.when).h(32)))
      .child(this.next ? div().text_size(11.5).text_color(this.next.bad ? t.blocked : t.muted).child(this.next.text)
        : h_flex().gap(5).flex_wrap().children(EXAMPLES.map((text, i) => host.chip(t, `bots-routine-example-${i}`, text, (_e, cx) => {
          this.when.set_value(text);
          this.preview(cx);
        }))))
      .child(label("Name (optional)"))
      .child(looks(Input.new(this.name).h(32)))
      .child(h_flex().pt(4).gap(6).flex_wrap().child(choose("quiet", "Quiet when nothing is new")).child(choose("fresh", "New session each time")).child(choose("more", "Check first")))
      .when(form.more, (el) => el.child(looks(Textarea.new(this.check).w_full().h(52).py(8))))
      .child(h_flex().pt(6).gap(8)
        .child(host.button(t, "bots-routine-create", creating ? "Turning on…" : "Turn on", (_e, cx) => this.create(cx), { primary: true, off: creating || !this.ready() }))
        .child(host.button(t, "bots-routine-cancel", "Cancel", (_e, cx) => { this.form = null; cx.notify(); })));
  }

  view(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this;
    const quiet = (text) => div().text_size(12).text_color(t.dim).child(text);
    const frame = v_flex().id(`bots-routines-${this.id}`).flex_1().min_h(0).overflow_y_scroll().p(14).gap(8);
    const proposed = (this.routines ?? []).filter((r) => r.state === "proposed"), own = (this.routines ?? []).filter((r) => r.state !== "proposed");
    return frame
      .when(Boolean(this.error), (el) => el.child(div().text_size(12.5).text_color(t.blocked).child(`Couldn't load them: ${this.error}`)))
      .child(quiet("What this bot does by itself, at a time or when something happens. It goes on while this window is closed."))
      .when(proposed.length > 0, (el) => el.child(div().text_size(11.5).font_medium().text_color(t.dim).child("The bot would like to")).children(proposed.map((r) => this.proposal(t, r))))
      .child(this.form ? this.formView(t) : h_flex().child(host.button(t, "bots-routine-new", "New routine", (_e, cx) => { this.form = {}; this.prompt.focus(); cx.notify(); })))
      .children(!this.routines ? (this.error ? [] : [quiet("Loading…")]) : own.length ? own.map((r) => this.row(t, r)) : [quiet("None yet.")]);
  }
}
