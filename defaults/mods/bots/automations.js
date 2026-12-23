// What all bots do by themselves, on one page: whether it goes on while nobody
// looks, what they suggest, each routine, and some to begin with. `host` is the
// Bots view, `ui` is what gpui gives.

import { avatar, colorOf, toggle, until } from "./look.js";
import { RoutinesPage, oneLine, outcome } from "./routines.js";

/** Routines to begin with. Each says all it needs, and changes nothing by itself. */
export const TEMPLATES = [
  { icon: "file-text", name: "Morning summary", when: "weekdays 09:00", text: "Look at what changed since yesterday in the folder you work in: commits, branches and work that is not committed. Tell me in a few lines what matters today." },
  { icon: "git-compare", name: "A second look at my changes", when: "every 2h", quiet: true, text: "Look at the changes in the folder you work in that are not committed yet. Tell me about bugs and about what looks unintended, with file and line. Change nothing. If you found all of it before, say that there is nothing new." },
  { icon: "circle-check", name: "Do the tests pass?", when: "weekdays 18:00", quiet: true, text: "Run the tests of the project in the folder you work in. If one fails, find out why and tell me what it takes. Do not change files. If all pass, say that there is nothing new." },
  { icon: "terminal", name: "When an agent is done", when: "on done", quiet: true, text: "An agent in another terminal has just finished. Read the end of its screen, and tell me in two lines what it did and what is left for me." },
  { icon: "git-branch", name: "Branches to tidy up", when: "mon 10:00", quiet: true, text: "List the local branches of the repository you work in that are merged, or that nobody touched for a month. Say which I could delete and why. Delete none yourself." },
  { icon: "archive", name: "The week in short", when: "fri 17:00", text: "Tell me in a few lines what was finished this week in the folder you work in, what is still open, and what you would take up next." },
];
const AWAKE = { off: "Never", working: "While bots work", always: "Always" };
const GAP = 10;

export class AutomationsPage extends RoutinesPage {
  constructor(host, ui) {
    super(host, ui, null);
    this.one = null; // the routine that is open, in place of all of them
  }

  async load() {
    const at = this.host.at();
    // Opened on one of them, or to make one.
    if (at.t !== this.came) {
      this.came = at.t;
      this.one = at.open ?? null;
      this.open = new Map(at.open ? [[at.open, null]] : []);
      if (at.make) this.begin({ bot: at.make });
    }
    await super.load();
  }

  begin({ bot, name = "", when = "", text = "", quiet = false }, cx) {
    const last = this.form?.bot ?? this.host.app.shared("bots.who")?.bot, { bots } = this.host;
    this.form = { bot: bot ?? (bots.some((one) => one.id === last) ? last : bots[0]?.id), quiet };
    this.name.set_value(name);
    this.when.set_value(when);
    this.prompt.set_value(text);
    this.check.set_value("");
    this.prompt.focus();
    if (cx) this.preview(cx);
  }

  choose(id, cx) {
    this.one = id;
    this.sure = null;
    this.open = new Map(id ? [[id, null]] : []);
    cx.notify();
    if (id) cx.spawn(async (cx) => { await super.load(); cx.notify(); });
  }

  // Drawing

  heading(t, text, end = []) {
    const { div, h_flex } = this.ui;
    return h_flex().flex_none().w_full().px(4).items_center().child(div().flex_1().text_size(12.5).font_semibold().text_color(t.foreground).child(text)).children(end);
  }

  /** Whether all of this goes on while nobody is at the machine. */
  background(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { app, autostart, settings } = host, on = host.daemon.state === "online", along = app.shared("bots.autostart") !== false;
    const line = (title, note, end) => h_flex().flex_none().min_h(44).gap(14).items_center()
      .child(v_flex().flex_1().min_w(0).gap(1).child(div().text_size(12.5).text_color(t.foreground).child(title)).child(div().truncate().text_size(11.5).text_color(t.dim).child(note))).child(end);
    const tell = (args) => (_e, cx) => host.act(cx, "background", async () => { await host.botd(args, { timeout: 60000 }); await host.overview(); });
    const busy = host.doing.has("background"), starting = host.doing.has("daemon");
    return v_flex().id("bots-background").flex_none().w_full().px(14).py(4).rounded(14).bg(t.surface).border_1().border_color(t.border)
      .child(line(on ? "Bots work in the background" : "Bots are asleep", on ? "Also when this window is closed." : "The daemon does not run, so nothing starts by itself.",
        on ? h_flex().flex_none().gap(6).items_center().child(host.dot(t, "done")).child(div().text_size(11.5).text_color(t.dim).child("running"))
          : host.button(t, "bots-background-start", starting ? "Starting…" : "Start", (_e, cx) => host.startDaemon(cx), { primary: true, off: starting })))
      .child(line("Start with this window", "Otherwise bots wait until you start them.", toggle(this.ui, t, "bots-background-along", along, "Start with this window", () => app.setShared("bots.autostart", !along))))
      .when(Boolean(autostart?.supported), (el) => el.child(line("Start when I log in", "Bots come back by themselves after a restart of this computer.",
        toggle(this.ui, t, "bots-background-login", autostart.enabled, "Start when I log in", tell(["autostart", autostart.enabled ? "off" : "on"]), { off: busy }))))
      .when(Boolean(settings?.keep_awake_supported), (el) => el.child(line("Keep this computer awake", "Otherwise it falls asleep, and bots with it. A closed lid puts a laptop to sleep all the same.",
        h_flex().flex_none().gap(5).children(Object.entries(AWAKE).map(([key, name]) => host.chip(t, `bots-background-awake-${key}`, name, busy ? () => {} : tell(["settings", "set", "keep-awake", key]), settings.keep_awake === key))))));
  }

  bot(id) { return this.host.bots.find((one) => one.id === id) ?? { id, name: id }; }

  flip(t, routine) {
    const { host } = this, { id, state, name } = routine, on = state !== "paused";
    return toggle(this.ui, t, `bots-routine-switch-${id}`, on, name, (_e, cx) => { cx.stop_propagation(); this.act(cx, `routine:${id}`, ["routine", on ? "pause" : "resume", id]); },
      { color: colorOf(this.bot(routine.bot)), off: host.doing.has(`routine:${id}`) });
  }

  card(t, routine, width) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { id, last_run: last, state } = routine, bot = this.bot(routine.bot), on = state !== "paused";
    const next = !on ? "off" : routine.next_at ? until(routine.next_at) : "waits for it";
    return v_flex().id(`bots-card-${id}`).flex_none().w(width).h(128).p(13).gap(4).rounded(14).bg(t.surface).border_1().border_color(t.border).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.choose(id, cx))
      .child(h_flex().flex_none().items_center().gap(8).child(avatar(this.ui, t, bot, host.status(bot.id), 24, t.surface)).child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(bot.name)).child(this.flip(t, routine)))
      .child(div().flex_none().mt(6).truncate().text_size(13).font_medium().text_color(on ? t.foreground : t.muted).child(routine.name))
      .child(div().flex_none().truncate().text_size(11.5).text_color(t.dim).child(`${routine.when} · ${next}`))
      .child(div().flex_1())
      .child(div().flex_none().truncate().text_size(11.5).text_color(last?.state === "failed" ? t.blocked : t.muted).child([outcome(last), oneLine(last?.answer)].filter(Boolean).join(" · ")));
  }

  template(t, one, i, width) {
    const { div, h_flex, svg } = this.ui;
    return h_flex().id(`bots-template-${i}`).flex_none().w(width).h(52).px(13).gap(11).items_center().rounded(12).border_1().border_color(t.border).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.begin(one, cx); cx.notify(); })
      .child(svg(`mods/workspace-chrome/${one.icon}.svg`).size(15).flex_none().text_color(t.muted))
      .child(this.ui.v_flex().flex_1().min_w(0).child(div().truncate().text_size(12.5).text_color(t.foreground).child(one.name)).child(div().truncate().text_size(11).text_color(t.dim).child(one.when)));
  }

  detail(t, routine) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this, bot = this.bot(routine.bot);
    return v_flex().flex_none().w_full().gap(12)
      .child(h_flex().child(h_flex().id("bots-routines-all").px(6).py(3).gap(4).items_center().rounded(7).text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.choose(null, cx)).child(svg("mods/workspace-chrome/chevron-left.svg").size(12).flex_none()).child("All automations")))
      .child(v_flex().p(16).gap(12).rounded(14).bg(t.surface).border_1().border_color(t.border)
        .child(h_flex().gap(12).items_center().child(avatar(this.ui, t, bot, host.status(bot.id), 32, t.surface))
          .child(v_flex().flex_1().min_w(0).child(div().truncate().text_size(15).font_semibold().text_color(t.foreground).child(routine.name))
            .child(div().truncate().text_size(12).text_color(t.dim).child(`${bot.name} · ${routine.when}${routine.state === "paused" ? " · off" : routine.next_at ? ` · ${until(routine.next_at)}` : ""}`)))
          .child(this.flip(t, routine)))
        .children(this.inside(t, routine, this.open.get(routine.id))));
  }

  view(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this;
    const room = Math.max(260, Math.min(960, (host.size?.width ?? 800) / (host.app.settings()?.zoom ?? 1) - 48));
    const across = room >= 780 ? 3 : room >= 500 ? 2 : 1, width = Math.floor((room - GAP * (across - 1)) / across);
    const all = this.routines ?? [], proposed = all.filter((one) => one.state === "proposed"), own = all.filter((one) => one.state !== "proposed");
    const quiet = (text) => div().px(4).text_size(12).text_color(t.dim).child(text);
    const grid = (children) => h_flex().w_full().flex_wrap().items_start().gap(GAP).children(children);
    const one = this.one && all.find((routine) => routine.id === this.one);
    const make = host.bots.length ? [host.button(t, "bots-routine-new", "New automation", (_e, cx) => { this.begin({}); cx.notify(); }, { primary: true })] : [];
    const column = v_flex().flex_none().w(room).gap(24).pt(18);
    const body = one ? column.child(this.detail(t, one)) : column
      .child(this.background(t))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12.5).text_color(t.blocked).child(`Couldn't load them: ${this.error}`)))
      .when(proposed.length > 0, (el) => el.child(v_flex().gap(8).child(this.heading(t, "Your bots would like to")).children(proposed.map((routine) => this.proposal(t, routine)))))
      .child(v_flex().gap(10).child(this.heading(t, "Automations", this.form ? [] : make))
        .when(Boolean(this.form), (el) => el.child(this.formView(t)))
        .children(!this.routines ? (this.error ? [] : [quiet("Loading…")]) : own.length ? [grid(own.map((routine) => this.card(t, routine, width)))]
          : [quiet(host.bots.length ? "None yet. Begin with one of these, or write your own." : "Make a bot first: it does the work.")]))
      .when(host.bots.length > 0 && !this.form, (el) => el.child(v_flex().gap(10).child(this.heading(t, "To begin with")).child(grid(TEMPLATES.map((template, i) => this.template(t, template, i, width))))))
      .when(!host.bots.length && host.daemon.state !== "loading", (el) => el.child(h_flex().child(host.button(t, "bots-routine-first", "New bot", (_e, cx) => host.go({ kind: "page", id: "new-bot" }, cx), { primary: true }))));
    return v_flex().id("bots-automations").flex_1().min_h(0).overflow_y_scroll().items_center().pb(40).child(body);
  }
}
