// What a bot can read when a job needs it: its own skills, and the packs that
// come with the app, which the person switches on. `host` is the Bots view,
// `ui` is what gpui gives.

import { toggle } from "./look.js";

const I = (name) => `mods/workspace-chrome/${name}.svg`;

/** What a skill says, without the lines that name it. */
export const told = (text) => text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();

/** The name being typed after a slash that begins a message, also when it is still empty; else null. */
export const naming = (text, cursor) => text.slice(0, cursor).match(/^\s*\/([\w-]*)$/)?.[1] ?? null;

/** The text with a skill at its start, in place of the one there or of what was typed of it, up to `end`. */
export const beginWith = (text, name, end = text.match(/^\s*\/[\w-]+(?=\s|$)/)?.[0].length ?? 0) => `/${name} ${text.slice(end).trimStart()}`;

/** The skills whose names fit what is typed: those that begin like it first, those that others lead to last. */
export function offers(skills, typed) {
  const query = typed.toLowerCase(), rank = ({ name, quiet }) => (name.toLowerCase().startsWith(query) ? 0 : 1) + (quiet ? 2 : 0);
  return skills.filter((one) => (query ? one.name.toLowerCase().includes(query) : !one.quiet)).sort((a, b) => rank(a) - rank(b));
}

/** All that a message to a bot can begin with: its own skills, then those of its packs. */
export async function repertoire(host, bot) {
  const { skills = [], packs = [] } = await host.botd(["skill", "list", bot]);
  return [...skills, ...packs.flatMap(({ id, skills }) => skills.map((one) => ({ ...one, quiet: isQuiet(host.library.find((pack) => pack.id === id), one.name) })))];
}

/** Whether a skill of a pack is one that its other skills lead to, and that nobody needs to look for. */
const isQuiet = (pack, name) => Boolean(pack?.quiet) && name.startsWith(pack.quiet);

const MOST = 6;

/** What a message to a bot can begin with, over the place where it is written; nothing without a slash there. */
export function slash(host, ui, t, bot) {
  const typed = bot ? naming(host.composer.value(), host.composer.selected_range().start) : null;
  if (typed === null || !host.skills?.all) return [];
  const { div, h_flex, v_flex, svg } = ui, all = offers(host.skills.all, typed);
  if (typed && !all.length) return [];
  const row = (id, onClick) => h_flex().id(id).flex_none().h(30).px(10).gap(9).items_center().rounded(7).cursor_pointer().role("list_box_option").hover((s) => s.bg(t.hover)).on_click(onClick);
  const quiet = (text) => div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(text);
  return [v_flex().id("bots-slash").flex_none().w_full().max_w(780).p(5).rounded(12).border_1().border_color(t.border).bg(t.popover).role("list_box")
    .children(all.slice(0, MOST).map(({ name, description }) => row(`bots-slash-${name}`, (_e, cx) => host.write(beginWith(host.composer.value(), name, host.composer.selected_range().start), cx, name.length + 2))
      .child(div().flex_none().text_size(12.5).font_medium().text_color(t.foreground).child(`/${name}`)).child(quiet(description))))
    .child(row("bots-slash-library", (_e, cx) => host.see(bot.id, "library", cx)).child(svg(I("layers")).size(13).flex_none().text_color(t.dim))
      .child(quiet(all.length > MOST ? `${all.length - MOST} more: type on, or look in the library` : all.length ? "Its library" : "It has no skills yet. Look at those that come with the app")))];
}

export class LibraryPage {
  constructor(host, ui, bot) {
    this.host = host;
    this.ui = ui;
    this.id = bot;
    this.own = null; // { skills, held, problems }
    this.error = null;
    this.asked = 0;
    this.open = new Set(); // unfolded packs, what is folded in them, and skills
    this.texts = new Map(); // of the unfolded skills
  }

  bot() { return this.host.bots.find((one) => one.id === this.id) ?? null; }

  async load() {
    const asked = ++this.asked;
    try {
      const { skills = [], held = [], problems = [] } = await this.host.botd(["skill", "list", this.id]);
      if (asked === this.asked) Object.assign(this, { own: { skills, held, problems }, error: null });
    } catch (e) {
      if (asked === this.asked) this.error = e.message;
    }
  }

  /** Switches a pack on or off, and leaves the others as they are, also one that only a newer app knows. */
  choose(id, cx) {
    const { host } = this, now = this.bot()?.packs ?? [], next = now.includes(id) ? now.filter((one) => one !== id) : [...now, id];
    host.act(cx, `packs:${this.id}`, async () => {
      await host.botd(["bot", "update", this.id, `--packs=${next.join(",")}`]);
      await host.overview();
    });
  }

  /** `args` reads the skill's text, once it is unfolded. */
  unfold(key, cx, args) {
    if (this.open.delete(key)) return cx.notify();
    this.open.add(key);
    cx.notify();
    if (!args) return;
    cx.spawn(async (cx) => {
      const shown = await this.host.botd(args).catch((e) => ({ text: `Couldn't read it: ${e.message}` }));
      this.texts.set(key, told(shown.text));
      cx.notify();
    });
  }

  // Drawing

  quiet(t, text) { return this.ui.div().text_size(12).text_color(t.dim).child(text); }

  heading(t, text) { return this.ui.div().flex_none().text_size(13).font_semibold().text_color(t.foreground).child(text); }

  arrow(t, open) { return this.ui.svg(I(open ? "chevron-down" : "chevron-right")).size(12).flex_none().text_color(t.dim); }

  /** A skill, and below it all it says. `buttons` are what can be done with it, `note` what else there is to know. */
  skill(t, where, { name, description }, args, buttons, note = "") {
    const { div, h_flex, v_flex, TextView } = this.ui, key = `${where}/${name}`, open = this.open.has(key), text = this.texts.get(key);
    return v_flex().flex_none()
      .child(h_flex().id(`bots-library-${where}-${name}`).px(10).py(6).gap(8).items_start().cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.unfold(key, cx, args))
        .child(this.arrow(t, open).mt(3))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().gap(6).items_center().child(div().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(name))
            .when(Boolean(note), (el) => el.child(this.host.badge(t, note))))
          .child(div().text_size(11.5).text_color(t.muted).when(!open, (el) => el.truncate()).child(description))))
      .when(open, (el) => el.child(v_flex().pl(30).pr(12).pb(10).gap(8)
        .when(buttons.length > 0, (inner) => inner.child(h_flex().gap(8).children(buttons)))
        .child(text === undefined ? this.quiet(t, "Loading…") : div().min_w(0).text_size(12.5).text_color(t.foreground)
          .child(TextView.markdown(`bots-library-text-${where}-${name}`, text || "It says nothing.").raw_html(false).selectable(true)))));
  }

  use(t, name) {
    return this.host.button(t, `bots-library-use-${name}`, "Use", (_e, cx) => this.host.begin(this.id, name, cx), { primary: true }).tooltip(`Begin a message with /${name}`);
  }

  /** What a pack says of itself, its switch, and its skills once somebody wants to see them. */
  pack(t, pack, own) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { id, title, about, by, license, source, start, cost } = pack;
    const on = Boolean(this.bot()?.packs?.includes(id)), open = this.open.has(id), folded = `${id}/more`;
    const skills = [...pack.skills].sort((a, b) => Number(b.name === start?.skill) - Number(a.name === start?.skill));
    const shown = skills.filter((one) => !isQuiet(pack, one.name)), more = skills.filter((one) => isQuiet(pack, one.name));
    const row = (one) => this.skill(t, id, one, ["library", "show", id, one.name], on && !own.has(one.name) ? [this.use(t, one.name)] : [], own.has(one.name) ? "its own is used" : "");
    const fold = (key, text) => h_flex().id(`bots-library-fold-${key}`).flex_none().px(10).h(28).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.unfold(key, cx))
      .child(this.arrow(t, this.open.has(key))).child(div().min_w(0).truncate().text_size(12).text_color(t.muted).child(text));
    const line = (text, color = t.muted) => div().text_size(12).text_color(color).child(text);
    return v_flex().id(`bots-library-pack-${id}`).flex_none().rounded(10).border_1().border_color(t.border).bg(t.background)
      .child(v_flex().px(12).pt(10).pb(8).gap(5)
        .child(h_flex().gap(10).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground).child(title))
          .child(toggle(this.ui, t, `bots-library-switch-${id}`, on, title, (_e, cx) => this.choose(id, cx), { off: !this.bot() || host.doing.has(`packs:${this.id}`) })))
        .child(line(about))
        .when(Boolean(start), (el) => el.child(line(`For ${start?.when} it begins with ${start?.skill}. The others are yours to begin, or that one leads to them.`)))
        .when(Boolean(cost), (el) => el.child(line(cost, t.dim)))
        .child(h_flex().child(div().id(`bots-library-by-${id}`).min_w(0).text_size(11.5).text_color(t.dim).child(`By ${by} · ${license}`)
          .when(Boolean(source), (el) => el.cursor_pointer().role("link").tooltip(source).hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => cx.open_url(source))))))
      .child(fold(id, `${skills.length} ${skills.length === 1 ? "skill" : "skills"}`))
      .when(open, (el) => el.children(shown.map(row))
        .when(more.length > 0, (inner) => inner.child(fold(folded, `${more.length} more that these lead to`)).children(this.open.has(folded) ? more.map(row) : [])))
      .child(div().flex_none().h(4));
  }

  view(t) {
    const { div, v_flex } = this.ui, { host, own } = this, packs = host.library, bad = (text) => div().text_size(12).text_color(t.blocked).child(text);
    const names = new Set([...(own?.skills ?? []).map((one) => one.name), ...(own?.held ?? []), ...(own?.problems ?? []).map((one) => one.id)]);
    const edit = (name) => host.button(t, `bots-library-edit-${name}`, "Edit", (_e, cx) => host.see(this.id, "memory", cx)).tooltip("Its skills are written beside its memory");
    return v_flex().id(`bots-library-${this.id}`).flex_1().min_h(0).overflow_y_scroll().p(14).gap(10)
      .child(this.quiet(t, "What it reads when a job needs it. It chooses by itself, or you begin a message with / and a name."))
      .when(Boolean(this.error), (el) => el.child(bad(`Couldn't load its own: ${this.error}`)))
      .child(this.heading(t, "Its own"))
      .children(!own ? (this.error ? [] : [this.quiet(t, "Loading…")]) : own.skills.length
        ? [v_flex().flex_none().py(3).rounded(10).border_1().border_color(t.border).bg(t.background).children(own.skills.map((one) => this.skill(t, "own", one, ["skill", "show", this.id, one.name], [this.use(t, one.name), edit(one.name)])))]
        : [this.quiet(t, "None yet. Ask it to save what went well as a skill: it writes down how, and you decide whether it keeps that.")])
      .children((own?.held ?? []).map((name) => bad(`${name} is held back until you accept it under Memory.`)))
      .children((own?.problems ?? []).map((one) => bad(`${one.id} can't be used: ${one.error}`)))
      .when(packs.length > 0, (el) => el.child(this.heading(t, "From the app").pt(8)).children(packs.map((pack) => this.pack(t, pack, names))));
  }
}
