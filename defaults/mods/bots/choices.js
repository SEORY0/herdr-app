// What a bot asks with answers to pick from: a card in its chat, each option
// under a letter. What was picked stays in the card, and the others go. `host`
// is the Bots view, `ui` is what gpui gives.

import { blend, card, edge, fill, link, lit } from "./look.js";
import { waits } from "./transcript.js";

/** So many messages after a question it may still be in sight. */
const NEAR = 3;

export const letter = (place) => String.fromCharCode(65 + place);

export class Choices {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
    this.marked = new Map(); // of a question with several answers: the places chosen so far
    this.given = new Map(); // what was answered here and may not be in the log yet
  }

  /** One of a bot's messages that is a question, as the chat takes it. An answer shows from the click on. */
  of(m) {
    const { id, picked } = m.choice, sent = picked ? null : this.given.get(id), choice = sent ? { ...m.choice, picked: sent } : m.choice;
    const shown = choice.options.map((option, place) => [place, option.label]).filter(([place]) => !choice.picked?.length || choice.picked.includes(place));
    return {
      id: m.id, at: m.at, choice, steps: m.steps, error: m.error, state: picked ? m.state : sent ? "sending" : null,
      text: [m.text, "", ...shown.map(([place, label]) => `${letter(place)}. ${label}`)].join("\n"), question: m.text,
    };
  }

  /** Whether one of a bot's messages still waits for an answer. */
  any(list) { return list.some((m) => m.choice && waits(this.of(m))); }

  /** Answers a question, or passes it over with nothing picked. */
  give(id, picked, cx) {
    const { host } = this, bot = host.selected?.id;
    if (this.given.has(id) || !bot) return;
    this.given.set(id, picked);
    host.act(cx, `choice:${id}`, async () => {
      try {
        await host.botd(["choice", ...(picked.length ? ["answer", id, ...picked.map(letter)] : ["skip", id]), "--bot", bot]);
      } catch (e) {
        this.given.delete(id);
        throw e;
      } finally {
        // Also when it did not go: it may have been answered somewhere else.
        await host.converse();
        await host.overview();
      }
    });
  }

  mark(id, place, cx) {
    const marked = this.marked.get(id) ?? new Set();
    if (!marked.delete(place)) marked.add(place);
    this.marked.set(id, marked);
    cx.notify();
  }

  // Drawing

  option(t, id, place, { label, description }, { on = false, words, onClick }) {
    const { div, h_flex, v_flex } = this.ui;
    return h_flex().id(`bots-option-${id}-${letter(place)}`).w_full().px(8).py(7).gap(11).items_start().rounded(12)
      .when(Boolean(onClick), (el) => el.cursor_pointer().role("button").accessibility_label(words ?? `${letter(place)}: ${label}`).hover((s) => s.bg(lit(t))).on_click(onClick))
      .child(h_flex().size(22).flex_none().rounded(6).items_center().justify_center().bg(on ? fill("blue") : blend(t.background, t.foreground, 0.2))
        .text_size(12).font_medium().text_color(on ? "#ffffff" : t.foreground).child(letter(place)))
      .child(v_flex().flex_1().min_w(0).pt(1).gap(1).child(div().text_size(14).line_height("20px").text_color(t.foreground).child(label))
        .when(Boolean(description && onClick), (el) => el.child(div().text_size(12.5).line_height("18px").text_color(t.muted).child(description))));
  }

  card(t, one, most) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { choice, question } = one, { id, options, several, picked } = choice;
    const open = waits(one), marked = this.marked.get(id) ?? new Set(), note = (text) => div().px(8).text_size(12.5).line_height("18px").text_color(t.muted).child(text);
    const frame = v_flex().id(`bots-choice-${id}`).w(most).px(6).pt(12).pb(8).rounded(20).bg(card(t)).border_1().border_color(edge(t))
      // What is settled steps back behind the answer.
      .child(v_flex().px(8).pb(open ? 8 : 11).gap(7).when(!open, (el) => el.opacity(0.6)).children(host.body(t, one.id, question)));
    if (!open) return picked?.length ? frame.children(picked.map((place) => this.option(t, id, place, options[place] ?? { label: "" }, { on: true }))) : frame.child(note(picked ? "Skipped" : "Answered in your own words").pb(6));
    return frame
      .when(Boolean(choice.outside), (el) => el.child(note("Asked after a message from outside: look twice at what you agree to.").pb(6)))
      .when(several, (el) => el.child(note("Pick as many as you like.").pb(4)))
      .children(options.map((option, place) => this.option(t, id, place, option, {
        on: marked.has(place), words: `${letter(place)}: ${option.label}${marked.has(place) ? ", picked" : ""}`,
        onClick: (_e, cx) => (several ? this.mark(id, place, cx) : this.give(id, [place], cx)),
      })))
      .child(h_flex().px(8).pt(6).pb(4).gap(12).items_center()
        .when(several, (el) => el.child(host.button(t, `bots-choice-send-${id}`, "Send", (_e, cx) => this.give(id, [...marked].sort((a, b) => a - b), cx), { primary: true, off: !marked.size })))
        .child(link(this.ui, t, `bots-choice-skip-${id}`, "Skip", (_e, cx) => this.give(id, [], cx))));
  }

  /** The last question of a bot that still waits and is out of the way: other things were said since. */
  buried(bot, said) {
    const asked = this.host.asks(bot), place = said.findIndex((one) => one.choice?.id === asked?.id);
    if (!asked || this.given.has(asked.id)) return null;
    // One that is not here is from before what is shown, or so new that the next look brings it.
    return (place < 0 ? asked.at < (said[0]?.at ?? "") : place < said.length - NEAR - 1 && waits(said[place])) ? asked : null;
  }
}
