// A bot's routines: what it does by itself, and what it would like to. `host`
// is the Bots view, `ui` is what gpui gives, as for the memory page. Without a
// bot, those of all of them.

import { avatar, card, edge, entry, label, line, plate, under } from "./look.js";
import { clock } from "./transcript.js";

export const RUN_WORDS = { due: "starting", queued: "waits for the bot", running: "working", done: "done", failed: "failed", skipped: "skipped" };
const EXAMPLES = ["every 1h", "weekdays 09:00", "on done of <bot>"];
const I = (name) => `mods/workspace-chrome/${name}.svg`;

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
  if (kind === "asks") return { title: `${name} ${notice.choice ? "asks" : "needs you"} (@${bot})`, body: short, level: "info" };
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
    this.next = null;
    cx.notify();
    cx.spawn(async (cx) => { await this.foresee(); cx.notify(); });
  }

  async foresee() {
    const when = this.when.value().trim(), mine = ++this.asked;
    let next = null;
    if (when) try {
      const { local = [], event, time_zone } = await this.host.botd(["routine", "preview", when]);
      next = { text: event ? "Each time that happens. It starts at most every 5 minutes." : `Next: ${local.join(", ")} (${time_zone})` };
    } catch (e) {
      next = { text: e.message, bad: true };
    }
    if (mine === this.asked) this.next = next;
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

  bot(id) { return this.host.bots.find((one) => one.id === id) ?? { id, name: id }; }

  quiet(t, text) { return this.ui.div().px(11).text_size(12).line_height("18px").text_color(t.muted).child(text); }

  /** Something a bot would like to do by itself: it begins only if the person says so. */
  proposal(t, routine) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, bot = this.bot(routine.bot);
    const busy = host.doing.has(`routine:${routine.id}`), tell = (verb) => (_e, cx) => this.act(cx, `routine:${routine.id}`, ["routine", verb, routine.id]);
    return plate(this.ui, t).id(`bots-proposal-${routine.id}`).p(14).gap(10)
      .child(h_flex().gap(11).items_center().child(avatar(this.ui, t, bot, host.status(bot.id), 28, card(t)))
        .child(v_flex().flex_1().min_w(0).gap(1).child(div().truncate().text_size(13).font_medium().text_color(t.foreground).child(routine.name))
          .child(div().truncate().text_size(12).text_color(t.muted).child(`${bot.name} · ${routine.when}`))))
      .when(Boolean(routine.warning), (el) => el.child(div().text_size(12.5).text_color(t.blocked).child(`Look closely: ${routine.warning}`)))
      .children(host.body(t, `${routine.id}-prompt`, routine.prompt))
      .when(Boolean(routine.check), (el) => el
        .child(div().text_size(12).text_color(t.blocked).child("It also runs this script on your machine, without asking again:"))
        .child(this.script(t, routine.check)))
      .child(div().text_size(12).line_height("18px").text_color(t.muted).child(traits(routine)))
      .child(h_flex().gap(8)
        .child(host.button(t, `bots-routine-accept-${routine.id}`, "Accept", tell("approve"), { primary: true, off: busy }))
        .child(host.button(t, `bots-routine-decline-${routine.id}`, "Decline", tell("delete"), { off: busy })));
  }

  script(t, text) { return this.ui.v_flex().rounded(9).bg(t.hover).child(this.host.lines(t, text ?? "").border_t(0)); }

  row(t, routine) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this, { id, last_run: last, state } = routine, unfolded = this.open.has(id);
    const going = ["due", "queued", "running"].includes(last?.state), failed = last?.state === "failed";
    const next = state === "paused" ? "paused" : routine.next_at ? `next ${clock(routine.next_at)}` : "waits for it";
    return v_flex().flex_none()
      .child(entry(this.ui, t, `bots-routine-${id}`, {
        mark: h_flex().w(15).flex_none().justify_center().child(host.dot(t, going ? "working" : state === "paused" ? "idle" : failed ? "blocked" : "done")), title: routine.name, note: `${routine.when} · ${outcome(last)}`, noteColor: failed ? t.blocked : t.muted,
        end: [div().flex_none().text_size(12).text_color(t.muted).child(next), svg(I(unfolded ? "chevron-down" : "chevron-right")).size(14).flex_none().text_color(t.dim)], onClick: (_e, cx) => this.unfold(id, cx),
      }))
      .when(unfolded, (el) => el.child(v_flex().px(14).pb(14).gap(10).children(this.inside(t, routine, this.open.get(id)))));
  }

  /** What a routine that is open shows: what it does, what can be done with it, and how it went. */
  inside(t, routine, runs) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { id, state, last_run: last } = routine;
    const going = ["due", "queued", "running"].includes(last?.state), busy = host.doing.has(`routine:${id}`);
    const quiet = (text) => div().text_size(12).line_height("18px").text_color(t.muted).child(text);
    const button = (name, text, args, options) => host.button(t, `bots-routine-${name}-${id}`, text, (_e, cx) => this.act(cx, `routine:${id}`, args), { off: busy, ...options });
    const run = (one) => h_flex().gap(8).text_size(12)
      .child(div().flex_none().w(110).text_color(t.dim).child(clock(one.due_at)))
      .child(div().flex_1().min_w(0).truncate().text_color(one.state === "failed" ? t.blocked : t.muted).child([outcome(one), oneLine(one.answer)].filter(Boolean).join(" · ")));
    return [
      ...host.body(t, `${id}-prompt`, routine.prompt),
      ...(routine.check ? [quiet("Asked first:"), this.script(t, routine.check)] : []),
      quiet(traits(routine)),
      h_flex().gap(6).flex_wrap()
        .child(going ? button("stop", "Stop", ["routine", "stop", id]) : button("run", "Run now", ["routine", "run", id]))
        .child(state === "paused" ? button("resume", "Resume", ["routine", "resume", id]) : button("pause", "Pause", ["routine", "pause", id]))
        .child(this.sure === id ? button("sure", "Really delete?", ["routine", "delete", id])
          : host.button(t, `bots-routine-delete-${id}`, "Delete", (_e, cx) => { this.sure = id; cx.notify(); })),
      v_flex().gap(4).pt(10).border_t(1).border_color(edge(t)).children(!runs ? [quiet("Loading…")] : runs.length ? runs.map(run) : [quiet("It has not run yet.")]),
    ];
  }

  formView(t) {
    const { h_flex, Input, Textarea } = this.ui, { host, form } = this;
    const text = (el) => el.w_full().text_size(13).text_color(t.foreground), field = (state) => text(Input.new(state).h(28));
    const row = (name, ...values) => line(this.ui, t, name, ...values), says = (words, bad) => under(this.ui, t, words, bad);
    const choose = (key, words) => host.chip(t, `bots-routine-${key}`, words, (_e, cx) => { form[key] = !form[key]; cx.notify(); }, form[key]);
    const creating = host.doing.has("routine:create");
    const examples = EXAMPLES.map((when, i) => host.chip(t, `bots-routine-example-${i}`, when, (_e, cx) => {
      this.when.set_value(when);
      this.preview(cx);
    }));
    return plate(this.ui, t).id("bots-routine-form")
      .when(!this.id, (el) => el.child(row("Who does it", ...host.bots.map((bot) => host.chip(t, `bots-routine-by-${bot.id}`, bot.name, (_e, cx) => { form.bot = bot.id; cx.notify(); }, form.bot === bot.id)))))
      .child(row("What it does", text(Textarea.new(this.prompt).h(72).line_height("20px"))).items_start().py(12))
      .child(row("When", field(this.when)))
      .child(this.next ? says(this.next.text, this.next.bad) : h_flex().pl(114).pr(14).pb(12).gap(6).flex_wrap().children(examples))
      .child(row("Name", field(this.name)))
      .child(row("Runs", choose("quiet", "Quiet when nothing is new"), choose("fresh", "New session each time"), choose("more", "Check first")))
      .when(form.more, (el) => el.child(row("Check", text(Textarea.new(this.check).h(60).line_height("20px"))).items_start().py(12)))
      .child(h_flex().px(14).pt(4).pb(13).gap(8).justify_end()
        .child(host.button(t, "bots-routine-cancel", "Cancel", (_e, cx) => { this.form = null; cx.notify(); }))
        .child(host.button(t, "bots-routine-create", creating ? "Turning on…" : "Turn on", (_e, cx) => this.create(cx), { primary: true, off: creating || !this.ready() })));
  }

  view(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this;
    const proposed = (this.routines ?? []).filter((r) => r.state === "proposed"), own = (this.routines ?? []).filter((r) => r.state !== "proposed");
    const make = host.button(t, "bots-routine-new", "New routine", (_e, cx) => { this.form = {}; this.prompt.focus(); cx.notify(); });
    return v_flex().id(`bots-routines-${this.id}`).flex_1().min_h(0).overflow_y_scroll().px(14).pt(12).pb(28).gap(22)
      .when(Boolean(this.error), (el) => el.child(div().px(11).text_size(12.5).text_color(t.blocked).child(`Couldn't load them: ${this.error}`)))
      .when(proposed.length > 0, (el) => el.child(v_flex().flex_none().gap(8).child(label(this.ui, t, "The bot would like to")).children(proposed.map((r) => this.proposal(t, r)))))
      .child(v_flex().flex_none().gap(8).child(label(this.ui, t, "Routines"))
        .children(!this.routines ? (this.error ? [] : [this.quiet(t, "Loading…")]) : own.length ? [plate(this.ui, t).children(own.map((r) => this.row(t, r)))] : [this.quiet(t, "None yet.")])
        .child(this.quiet(t, "What this bot does by itself, at a time or when something happens. It goes on while this window is closed.")))
      .child(this.form ? this.formView(t) : h_flex().flex_none().px(11).child(make));
  }
}
