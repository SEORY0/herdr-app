// A bot's memory page: who it is, what it remembers, its skills, what it wants
// to change about them, and what was changed. `host` is the Bots view, which
// owns the calls and the common elements; `ui` is what gpui gives.

import { diff } from "./diff.js";
import { clock } from "./transcript.js";

const TITLES = { soul: "Persona", memory: "Memory" };
const FILES = { soul: "SOUL.md", memory: "MEMORY.md" };
const HINTS = {
  soul: "Who this bot is and how it should behave. Told to it whenever it starts.",
  memory: "What it should know in every conversation. It can suggest additions.",
};
const DONE = { applied: "Applied", undone: "Undone", rejected: "Rejected" };
const RULES = {
  ignore_instructions: "tells it to ignore instructions", new_identity: "gives it another identity", hide_from_person: "tells it to hide something from you",
  fake_role: "poses as a system message", send_secrets: "sends secrets somewhere", run_download: "runs something it downloads",
  skip_approval: "skips approvals", invisible_text: "has text you cannot see",
};
export const TEMPLATE = "---\nname: my-skill\ndescription: What it does, and when to use it\n---\n\nHow to do it, step by step.\n";

/** `soul`, `memory` or `skill:<name>` for a person. */
export const subjectName = (subject) => FILES[subject] ?? `the skill ${subject.replace(/^skill:/, "")}`;

/** The name a SKILL.md gives itself, which is its folder's too. */
export const skillName = (text) => text.match(/^---\r?\n[\s\S]*?^name:[ \t]*["']?([^"'\s]+)["']?[ \t]*$/m)?.[1] ?? "";

/** Who wants or made a change. */
const whose = (change, bot) => change.from === "[user]" ? "You" : change.from === "[file]" ? "An edit outside Nightherd" : bot.name;

/** What a proposal looks like to the guard, in words. */
export const warnings = (change) => [...new Set((change.findings ?? []).map((f) =>
  `Line ${f.line} ${RULES[f.rule] ?? (f.risk === "secret" ? "looks like a secret" : "looks like a planted instruction")}.`))];

export class MemoryPage {
  constructor(host, ui, bot) {
    this.host = host;
    this.ui = ui;
    this.id = bot;
    this.data = null; // { soul, memory, skills, held, problems, pending, past }
    this.error = null;
    this.editing = null; // { subject, was, skill }: the skill that was opened, null for a new one
    this.asked = 0;
    this.open = new Set();
    this.texts = new Map(); // unfolded skills
    this.area = ui.TextareaState.new({ rows: 14 });
    this.area.on("change", (_e, cx) => cx.notify());
  }

  async load() {
    const asked = ++this.asked, ask = (...args) => this.host.botd(args);
    try {
      const [soul, memory, skills, waiting, { changes = [] }] = [
        await ask("soul", "show", this.id), await ask("memory", "show", this.id),
        await ask("skill", "list", this.id), await ask("change", "list", this.id, "--pending"), await ask("change", "list", this.id, "--limit", "60"),
      ];
      const pending = [];
      for (const { id } of waiting.changes ?? []) pending.push((await ask("change", "show", this.id, id)).change);
      // An older look must not undo what a newer one shows.
      if (asked !== this.asked) return;
      this.data = {
        soul, memory, skills: skills.skills ?? [], held: skills.held ?? [], problems: skills.problems ?? [],
        pending, past: changes.filter((c) => c.state !== "pending"),
      };
      this.error = null;
    } catch (e) {
      if (asked === this.asked) this.error = e.message;
    }
  }

  /** Runs a command, then shows what came of it. */
  act(cx, name, ...args) {
    this.host.act(cx, name, async () => {
      try { await this.host.botd(args); } finally { await this.load(); }
      this.editing = name.startsWith("save:") ? null : this.editing;
      await this.host.overview();
    });
  }

  edit(subject, text, cx, skill = null) {
    this.editing = { subject, was: text, skill };
    this.area.set_value(text);
    this.area.focus();
    cx.notify();
  }

  save(cx) {
    const { subject, skill } = this.editing, text = this.area.value();
    // A lone "-" would mean standard input.
    const said = ["--", text === "-" ? "- " : text];
    if (TITLES[subject]) this.act(cx, `save:${subject}`, subject, "write", this.id, ...said);
    // Under the name it was opened by: with another one in the text, the daemon says why not.
    else this.act(cx, "save:skill", "skill", "write", this.id, skill ?? (skillName(text) || "unnamed"), ...said);
  }

  unfold(name, cx) {
    if (this.open.delete(name)) return cx.notify();
    this.open.add(name);
    cx.notify();
    cx.spawn(async (cx) => {
      const shown = await this.host.botd(["skill", "show", this.id, name]).catch((e) => ({ text: e.message }));
      this.texts.set(name, shown.text);
      cx.notify();
    });
  }

  // Drawing

  heading(t, text, right = []) {
    return this.ui.h_flex().flex_none().pt(6).gap(8).items_center()
      .child(this.ui.div().flex_1().min_w(0).text_size(13).font_semibold().text_color(t.foreground).child(text)).children(right);
  }

  quiet(t, text) {
    return this.ui.div().text_size(12).text_color(t.dim).child(text);
  }

  box(t) {
    return this.ui.v_flex().flex_none().rounded(8).border_1().border_color(t.border).bg(t.background);
  }

  editor(t, title) {
    const { button, doing } = this.host, changed = this.area.value() !== this.editing.was;
    const saving = [...doing].some((name) => name.startsWith("save:"));
    return this.ui.v_flex().flex_none().gap(8)
      .child(this.ui.Textarea.new(this.area).w_full().h(280).p(9).rounded(9).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground))
      .child(this.ui.h_flex().gap(8)
        .child(button.call(this.host, t, "bots-save", saving ? "Saving…" : "Save", (_e, cx) => this.save(cx), { primary: true, off: saving || !changed }))
        .child(button.call(this.host, t, "bots-discard", "Cancel", (_e, cx) => { this.editing = null; cx.notify(); }))
        .child(this.ui.div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(title)));
  }

  page(t, subject) {
    const { text = "", limit_bytes, held } = this.data[subject];
    const editing = this.editing?.subject === subject;
    const edit = this.host.button(t, `bots-edit-${subject}`, "Edit", (_e, cx) => this.edit(subject, text, cx));
    const body = text.trim() ? this.box(t).p(10).child(this.ui.div().min_w(0).text_size(13).text_color(t.foreground)
      .child(this.ui.TextView.markdown(`bots-page-${subject}`, text).raw_html(false).selectable(true))) : this.quiet(t, "Nothing yet.");
    return [
      this.heading(t, TITLES[subject], editing ? [] : [edit]),
      this.quiet(t, HINTS[subject]),
      ...(held ? [this.ui.div().text_size(12).text_color(t.blocked).child("The file was edited outside Nightherd. The bot is told this until you accept that above.")] : []),
      editing ? this.editor(t, `${FILES[subject]}, at most ${limit_bytes} bytes`) : body,
    ];
  }

  changed(t, change) {
    const lines = diff(change.before, change.after);
    const look = { gone: ["− ", t.blocked], new: ["+ ", t.done], same: ["  ", t.muted] };
    return this.ui.v_flex().p(8).rounded(6).bg(t.raised).text_size(12).children(lines.map((line) => {
      const [mark, color] = look[line.kind] ?? ["", t.dim];
      const text = line.kind === "skip" ? `… ${line.count} unchanged ${line.count === 1 ? "line" : "lines"}` : `${mark}${line.text}`;
      return this.ui.div().min_h(16).text_color(color).child(text);
    }));
  }

  proposal(t, change) {
    const bot = this.host.item({ kind: "bot", id: this.id }) ?? { name: this.id };
    const outside = change.from === "[file]", busy = this.host.doing.has(`change:${change.id}`);
    const act = (verb) => (_e, cx) => this.act(cx, `change:${change.id}`, "change", verb, this.id, change.id);
    const what = change.after === null ? "removes" : change.subject.startsWith("skill:") && change.before === null ? "adds" : "changes";
    const title = outside ? `An edit outside Nightherd ${what} ${subjectName(change.subject)}` : `${bot.name} suggests this: it ${what} ${subjectName(change.subject)}`;
    return this.box(t).id(`bots-change-${change.id}`).p(10).gap(8).border_color(warnings(change).length ? t.blocked : t.border)
      .child(this.ui.div().text_size(12.5).font_medium().text_color(t.foreground).child(title))
      .when(Boolean(change.summary), (el) => el.child(this.quiet(t, change.summary)))
      .children(warnings(change).map((line) => this.ui.div().text_size(12).text_color(t.blocked).child(line)))
      .child(this.changed(t, change))
      .child(this.ui.h_flex().gap(8)
        .child(this.host.button(t, `bots-approve-${change.id}`, "Accept", act("approve"), { primary: true, off: busy }))
        .child(this.host.button(t, `bots-reject-${change.id}`, outside ? "Take it back" : "Reject", act("reject"), { off: busy })));
  }

  skill(t, { name, description }) {
    const { svg, div, h_flex } = this.ui, open = this.open.has(name), text = this.texts.get(name);
    return this.box(t)
      .child(h_flex().id(`bots-skill-${name}`).px(10).py(7).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.unfold(name, cx))
        .child(svg(`mods/workspace-chrome/${open ? "chevron-down" : "chevron-right"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(div().flex_none().text_size(12.5).font_medium().text_color(t.foreground).child(name))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(description)))
      .when(open, (el) => el
        .child(this.host.lines(t, (text ?? "Loading…").trimEnd()))
        .child(h_flex().px(10).pb(10).gap(8)
          .child(this.host.button(t, `bots-edit-skill-${name}`, "Edit", (_e, cx) => this.edit("skill", text ?? "", cx, name), { off: text === undefined }))
          .child(this.host.button(t, `bots-delete-skill-${name}`, "Delete", (_e, cx) => this.act(cx, `delete:${name}`, "skill", "delete", this.id, name)))));
  }

  past(t, change) {
    const bot = this.host.item({ kind: "bot", id: this.id }) ?? { name: this.id };
    const said = change.append ?? change.summary;
    const what = said ? `${whose(change, bot)}: ${said}` : whose(change, bot);
    const { div, h_flex, v_flex } = this.ui;
    return h_flex().flex_none().gap(8).items_center()
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12).text_color(t.muted).child(`${FILES[change.subject] ?? change.subject.replace("skill:", "Skill ")} · ${what}`))
        .child(h_flex().gap(5).text_size(11).text_color(t.dim).child(div().flex_none().text_color(change.state === "applied" ? t.done : t.dim).child(DONE[change.state] ?? change.state)).child(clock(change.updated_at))))
      .when(change.state === "applied", (el) => el.child(this.host.button(t, `bots-undo-${change.id}`, "Undo",
        (_e, cx) => this.act(cx, `change:${change.id}`, "change", "undo", this.id, change.id), { off: this.host.doing.has(`change:${change.id}`) })));
  }

  view(t) {
    const { ui, data } = this;
    const frame = ui.v_flex().id(`bots-memory-${this.id}`).flex_1().min_h(0).overflow_y_scroll().p(14).gap(8);
    const failed = this.error && ui.div().text_size(12.5).text_color(t.blocked).child(`Couldn't load it: ${this.error}`);
    if (!data) return frame.child(failed || this.quiet(t, "Loading…"));
    const adding = this.editing?.subject === "skill";
    const add = this.host.button(t, "bots-new-skill", "New skill", (_e, cx) => this.edit("skill", TEMPLATE, cx));
    return frame
      // What was read before stays, and with it an open editor.
      .when(Boolean(failed), (el) => el.child(failed))
      .when(data.pending.length > 0, (el) => el
        .child(this.heading(t, `Waiting for you (${data.pending.length})`))
        .children(data.pending.map((change) => this.proposal(t, change))))
      .children(this.page(t, "soul"))
      .children(this.page(t, "memory"))
      .child(this.heading(t, "Skills", adding ? [] : [add]))
      .child(this.quiet(t, "Instructions it reads only when a job needs them. The name and description are always known to it."))
      .children(adding ? [this.editor(t, "SKILL.md: a name and a description between --- lines, then the instructions")] : data.skills.map((s) => this.skill(t, s)))
      .children(data.held.map((name) => ui.div().text_size(12).text_color(t.blocked).child(`${name} is held back until you accept it above.`)))
      .children(data.problems.map((p) => ui.div().text_size(12).text_color(t.blocked).child(`${p.id} can't be used: ${p.error}`)))
      .when(!adding && !data.skills.length && !data.held.length, (el) => el.child(this.quiet(t, "No skills yet.")))
      .when(data.past.length > 0, (el) => el.child(this.heading(t, "History")).children(data.past.slice(0, 20).map((change) => this.past(t, change))));
  }
}
