// A bot's memory page: who it is, what it remembers, its skills, what it wants
// to change about them, and what was changed. `host` is the Bots view, which
// owns the calls and the common elements; `ui` is what gpui gives.

import { diff } from "./diff.js";
import { entry, label, link, plate } from "./look.js";
import { clock } from "./transcript.js";

const TITLES = { soul: "Persona", memory: "Memory" };
const FILES = { soul: "SOUL.md", memory: "MEMORY.md" };
const HINTS = {
  soul: "Who this bot is and how it should behave. Told to it whenever it starts.",
  memory: "What it should know in every conversation. It can suggest additions.",
};
const I = (name) => `mods/workspace-chrome/${name}.svg`;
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

  section(t, title, end, ...children) { return this.ui.v_flex().flex_none().gap(8).child(label(this.ui, t, title, end)).children(children); }

  quiet(t, text) { return this.ui.div().px(11).text_size(12).line_height("18px").text_color(t.muted).child(text); }

  bad(t, text) { return this.quiet(t, text).text_color(t.blocked); }

  editor(t, title) {
    const { h_flex, v_flex, Textarea } = this.ui, { host } = this, changed = this.area.value() !== this.editing.was;
    const saving = [...host.doing].some((name) => name.startsWith("save:"));
    return v_flex().flex_none().gap(8)
      .child(plate(this.ui, t).child(Textarea.new(this.area).w_full().h(280).px(13).py(11).text_size(13).line_height("20px").text_color(t.foreground)))
      .child(this.quiet(t, title))
      .child(h_flex().gap(8).justify_end()
        .child(host.button(t, "bots-discard", "Cancel", (_e, cx) => { this.editing = null; cx.notify(); }))
        .child(host.button(t, "bots-save", saving ? "Saving…" : "Save", (_e, cx) => this.save(cx), { primary: true, off: saving || !changed })));
  }

  page(t, subject) {
    const { div, TextView } = this.ui, { text = "", limit_bytes, held } = this.data[subject], editing = this.editing?.subject === subject;
    const edit = link(this.ui, t, `bots-edit-${subject}`, "Edit", (_e, cx) => this.edit(subject, text, cx));
    if (editing) return this.section(t, TITLES[subject], [], this.editor(t, `${FILES[subject]}, at most ${limit_bytes} bytes`));
    return this.section(t, TITLES[subject], [edit],
      plate(this.ui, t).px(13).py(11).text_size(13).line_height("20px").child(text.trim()
        ? div().min_w(0).text_color(t.foreground).child(TextView.markdown(`bots-page-${subject}`, text).raw_html(false).selectable(true)) : div().text_color(t.muted).child("Nothing yet.")),
      ...(held ? [this.bad(t, "The file was edited outside Nightherd. The bot is told this until you accept that above.")] : []),
      this.quiet(t, HINTS[subject]));
  }

  changed(t, change) {
    const lines = diff(change.before, change.after);
    const look = { gone: ["− ", t.blocked], new: ["+ ", t.done], same: ["  ", t.muted] };
    return this.ui.v_flex().px(11).py(9).rounded(9).bg(t.hover).text_size(12).line_height("18px").children(lines.map((line) => {
      const [mark, color] = look[line.kind] ?? ["", t.dim];
      const text = line.kind === "skip" ? `… ${line.count} unchanged ${line.count === 1 ? "line" : "lines"}` : `${mark}${line.text}`;
      return this.ui.div().min_h(18).text_color(color).child(text);
    }));
  }

  proposal(t, change) {
    const { div, h_flex } = this.ui, bot = this.host.item({ kind: "bot", id: this.id }) ?? { name: this.id };
    const outside = change.from === "[file]", busy = this.host.doing.has(`change:${change.id}`), wrong = warnings(change);
    const act = (verb) => (_e, cx) => this.act(cx, `change:${change.id}`, "change", verb, this.id, change.id);
    const what = change.after === null ? "removes" : change.subject.startsWith("skill:") && change.before === null ? "adds" : "changes";
    const title = outside ? `An edit outside Nightherd ${what} ${subjectName(change.subject)}` : `${bot.name} suggests this: it ${what} ${subjectName(change.subject)}`;
    return plate(this.ui, t).id(`bots-change-${change.id}`).p(13).gap(9).when(wrong.length > 0, (el) => el.border_color(t.blocked))
      .child(div().text_size(13).line_height("19px").font_medium().text_color(t.foreground).child(title))
      .when(Boolean(change.summary), (el) => el.child(div().text_size(12).line_height("18px").text_color(t.muted).child(change.summary)))
      .children(wrong.map((line) => div().text_size(12).text_color(t.blocked).child(line)))
      .child(this.changed(t, change))
      .child(h_flex().gap(8)
        .child(this.host.button(t, `bots-approve-${change.id}`, "Accept", act("approve"), { primary: true, off: busy }))
        .child(this.host.button(t, `bots-reject-${change.id}`, outside ? "Take it back" : "Reject", act("reject"), { off: busy })));
  }

  skill(t, { name, description }) {
    const { svg, h_flex, v_flex } = this.ui, { host } = this, open = this.open.has(name), text = this.texts.get(name);
    return v_flex().flex_none()
      .child(entry(this.ui, t, `bots-skill-${name}`, {
        icon: I("file-text"), title: name, note: description, onClick: (_e, cx) => this.unfold(name, cx), end: [svg(I(open ? "chevron-down" : "chevron-right")).size(14).flex_none().text_color(t.dim)],
      }))
      .when(open, (el) => el
        .child(host.lines(t, (text ?? "Loading…").trimEnd()).mx(12).rounded(9).border_t(0).bg(t.hover))
        .child(h_flex().px(12).py(10).gap(8)
          .child(host.button(t, `bots-edit-skill-${name}`, "Edit", (_e, cx) => this.edit("skill", text ?? "", cx, name), { off: text === undefined }))
          .child(host.button(t, `bots-delete-skill-${name}`, "Delete", (_e, cx) => this.act(cx, `delete:${name}`, "skill", "delete", this.id, name)))));
  }

  past(t, change) {
    const bot = this.host.item({ kind: "bot", id: this.id }) ?? { name: this.id }, said = change.append ?? change.summary;
    const undo = () => this.host.button(t, `bots-undo-${change.id}`, "Undo", (_e, cx) => this.act(cx, `change:${change.id}`, "change", "undo", this.id, change.id), { off: this.host.doing.has(`change:${change.id}`) });
    return entry(this.ui, t, `bots-past-change-${change.id}`, {
      title: `${FILES[change.subject] ?? change.subject.replace("skill:", "Skill ")} · ${said ? `${whose(change, bot)}: ${said}` : whose(change, bot)}`,
      note: `${DONE[change.state] ?? change.state} · ${clock(change.updated_at)}`, end: change.state === "applied" ? [undo()] : [],
    });
  }

  view(t) {
    const { ui, data } = this;
    const frame = ui.v_flex().id(`bots-memory-${this.id}`).flex_1().min_h(0).overflow_y_scroll().px(14).pt(10).pb(28).gap(24);
    const failed = this.error && this.bad(t, `Couldn't load it: ${this.error}`);
    if (!data) return frame.child(failed || this.quiet(t, "Loading…"));
    const adding = this.editing?.subject === "skill";
    const add = link(ui, t, "bots-new-skill", "New", (_e, cx) => this.edit("skill", TEMPLATE, cx));
    const skills = adding ? [this.editor(t, "SKILL.md: a name and a description between --- lines, then the instructions")]
      : [data.skills.length ? plate(ui, t).children(data.skills.map((s) => this.skill(t, s))) : plate(ui, t).px(13).py(11).text_size(13).text_color(t.muted).child("No skills yet.")];
    return frame
      // What was read before stays, and with it an open editor.
      .when(Boolean(failed), (el) => el.child(failed))
      .when(data.pending.length > 0, (el) => el.child(this.section(t, `Waiting for you · ${data.pending.length}`, [], ...data.pending.map((change) => this.proposal(t, change)))))
      .child(this.page(t, "soul"))
      .child(this.page(t, "memory"))
      .child(this.section(t, "Skills", adding ? [] : [add], ...skills,
        ...data.held.map((name) => this.bad(t, `${name} is held back until you accept it above.`)), ...data.problems.map((p) => this.bad(t, `${p.id} can't be used: ${p.error}`)),
        this.quiet(t, "Instructions it reads only when a job needs them. The name and description are always known to it.")))
      .when(data.past.length > 0, (el) => el.child(this.section(t, "History", [], plate(ui, t).children(data.past.slice(0, 20).map((change) => this.past(t, change))))));
  }
}
