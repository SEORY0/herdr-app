// What all bots do by themselves, on one page: whether it goes on while nobody
// looks, what they suggest, each routine, and some to begin with. `host` is the
// Bots view, `ui` is what gpui gives.

import { WIDE, avatar, card, colorOf, entry, label, pill, plate, toggle, until } from "./look.js";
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
const I = (name) => `mods/workspace-chrome/${name}.svg`;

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
      if (at.make) {
        this.begin({ ...TEMPLATES[at.template], bot: at.make });
        await this.foresee();
      }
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

  section(t, title, end, ...children) { return this.ui.v_flex().flex_none().w_full().gap(8).child(label(this.ui, t, title, end)).children(children); }

  /** Whether all of this goes on while nobody is at the machine. */
  background(t) {
    const { div, h_flex } = this.ui, { host } = this, { app, autostart, settings } = host, on = host.daemon.state === "online", along = app.shared("bots.autostart") !== false;
    const line = (key, title, note, end) => entry(this.ui, t, `bots-background-${key}`, { title, note, end: [end] });
    const tell = (args) => (_e, cx) => host.act(cx, "background", async () => { await host.botd(args, { timeout: 60000 }); await host.overview(); });
    const busy = host.doing.has("background"), starting = host.doing.has("daemon");
    return plate(this.ui, t).id("bots-background")
      .child(line("on", on ? "Bots work in the background" : "Bots are asleep", on ? "Also when this window is closed" : "The daemon does not run, so nothing starts by itself",
        on ? h_flex().flex_none().gap(7).items_center().child(host.dot(t, "done")).child(div().text_size(12).text_color(t.muted).child("running"))
          : host.button(t, "bots-background-start", starting ? "Starting…" : "Start", (_e, cx) => host.startDaemon(cx), { primary: true, off: starting })))
      .child(line("with", "Start with this window", "Otherwise bots wait until you start them", toggle(this.ui, t, "bots-background-along", along, "Start with this window", () => app.setShared("bots.autostart", !along))))
      .when(Boolean(autostart?.supported), (el) => el.child(line("in", "Start when I log in", "Bots come back by themselves after a restart of this computer",
        toggle(this.ui, t, "bots-background-login", autostart.enabled, "Start when I log in", tell(["autostart", autostart.enabled ? "off" : "on"]), { off: busy }))))
      .when(Boolean(settings?.keep_awake_supported), (el) => el.child(line("awake", "Keep this computer awake", "Otherwise bots sleep with it, as they do when you close a laptop",
        h_flex().flex_none().gap(5).children(Object.entries(AWAKE).map(([key, name]) => host.chip(t, `bots-background-awake-${key}`, name, busy ? () => {} : tell(["settings", "set", "keep-awake", key]), settings.keep_awake === key))))));
  }

  flip(t, routine) {
    const { host } = this, { id, state, name } = routine, on = state !== "paused";
    return toggle(this.ui, t, `bots-routine-switch-${id}`, on, name, (_e, cx) => { cx.stop_propagation(); this.act(cx, `routine:${id}`, ["routine", on ? "pause" : "resume", id]); },
      { color: colorOf(this.bot(routine.bot)), off: host.doing.has(`routine:${id}`) });
  }

  /** One of all: whose it is, when it comes, and how it went last. */
  row(t, routine) {
    const { div } = this.ui, { host } = this, { id, last_run: last, state } = routine, bot = this.bot(routine.bot);
    const next = state === "paused" ? "off" : routine.next_at ? until(routine.next_at) : "waits for it", failed = last?.state === "failed";
    return entry(this.ui, t, `bots-card-${id}`, {
      mark: avatar(this.ui, t, bot, host.status(bot.id), 28, card(t)), title: routine.name, note: `${bot.name} · ${routine.when} · ${next}`, onClick: (_e, cx) => this.choose(id, cx),
      end: [div().flex_none().max_w(300).truncate().text_size(12).text_color(failed ? t.blocked : t.muted).child([outcome(last), oneLine(last?.answer)].filter(Boolean).join(" · ")), this.flip(t, routine)],
    });
  }

  detail(t, routine) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, bot = this.bot(routine.bot);
    return v_flex().flex_none().w_full().gap(12)
      .child(h_flex().child(pill(this.ui, t, "bots-routines-all", { icon: I("chevron-left"), label: "All automations", onClick: (_e, cx) => this.choose(null, cx) })))
      .child(plate(this.ui, t).p(16).gap(12)
        .child(h_flex().gap(12).items_center().child(avatar(this.ui, t, bot, host.status(bot.id), 36, card(t)))
          .child(v_flex().flex_1().min_w(0).gap(1).child(div().truncate().text_size(15).font_semibold().text_color(t.foreground).child(routine.name))
            .child(div().truncate().text_size(12).text_color(t.muted).child(`${bot.name} · ${routine.when}${routine.state === "paused" ? " · off" : routine.next_at ? ` · ${until(routine.next_at)}` : ""}`)))
          .child(this.flip(t, routine)))
        .children(this.inside(t, routine, this.open.get(routine.id))));
  }

  view(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this;
    const all = this.routines ?? [], proposed = all.filter((one) => one.state === "proposed"), own = all.filter((one) => one.state !== "proposed");
    const one = this.one && all.find((routine) => routine.id === this.one);
    const make = host.bots.length && !this.form ? [host.button(t, "bots-routine-new", "New automation", (_e, cx) => { this.begin({}); cx.notify(); }, { primary: true })] : [];
    // Two beside each other.
    const half = (rest) => v_flex().flex_1().min_w(0).children(TEMPLATES.map((template, i) => [template, i]).filter(([, i]) => i % 2 === rest).map(([template, i]) => entry(this.ui, t, `bots-template-${i}`, {
      icon: I(template.icon), title: template.name, note: template.when, onClick: (_e, cx) => { this.begin(template, cx); cx.notify(); },
    })));
    const column = v_flex().flex_none().w_full().max_w(WIDE).gap(26).pt(18), strip = host.strip(t, "bots-automations-trouble");
    const body = one ? column.child(this.detail(t, one)) : column.children(strip ? [strip] : [])
      .when(Boolean(this.error), (el) => el.child(div().px(11).text_size(12.5).text_color(t.blocked).child(`Couldn't load them: ${this.error}`)))
      .when(proposed.length > 0, (el) => el.child(this.section(t, "Your bots would like to", [], ...proposed.map((routine) => this.proposal(t, routine)))))
      .child(this.section(t, "Automations", make, ...(this.form ? [this.formView(t)] : []),
        ...(!this.routines ? (this.error ? [] : [this.quiet(t, "Loading…")]) : own.length ? [plate(this.ui, t).children(own.map((routine) => this.row(t, routine)))]
          : [this.quiet(t, host.bots.length ? "None yet. Begin with one of these, or write your own." : "Make a bot first: it does the work.")])))
      .when(host.bots.length > 0 && !this.form, (el) => el.child(this.section(t, "To begin with", [], plate(this.ui, t).child(h_flex().items_start().child(half(0)).child(half(1))))))
      .when(!host.bots.length && host.daemon.state !== "loading", (el) => el.child(h_flex().px(11).child(host.button(t, "bots-routine-first", "New bot", (_e, cx) => host.go({ kind: "page", id: "new-bot" }, cx), { primary: true }))))
      .child(this.section(t, "In the background", [], this.background(t)));
    return v_flex().id("bots-automations").flex_1().min_h(0).overflow_y_scroll().items_center().px(24).pb(40).child(body);
  }
}
