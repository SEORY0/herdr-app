// The default layout has two views in one stack: the bots, and the terminals
// with this sidebar. The button at the lower left leads to the bots; theirs is
// at the same place and leads back here.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { layout, run, setShared, shared } from "herdr";
import { findNode } from "./sidebar.js";

/** Whether this layout has a view for the bots. Someone's own may not. */
export const hasBots = () => findNode(layout(), "center")?.children?.some(c => c.id === "home") ?? false;
/** Whether what a bot works in has the place of the tabs. No space or agent is the chosen one then. */
export const botShown = () => findNode(layout(), "work-view")?.active === "bot-work";

/** The bot whose work is in view, whose chat the button leads to. */
const watched = () => botShown() ? shared("bots.watch") : null;

function across() {
  const bot = watched()?.bot;
  if (bot) setShared("bots.at", { kind: "bot", id: bot, t: Date.now() });
  run("layout.select", { stack: "center", child: "home" });
}

export function botsSwitch(t, narrow, lit) {
  const needs = shared("bots.needs") ?? 0, bot = watched();
  const says = needs ? `${needs} ${needs === 1 ? "needs" : "need"} you` : bot ? `Chat with ${bot.name}` : "Chats and routines";
  const mark = h_flex().relative().size(34).flex_none().rounded(17).items_center().justify_center().bg(lit).text_color(t.foreground)
    .child(svg("mods/bots/awake.svg").size(20))
    .when(needs > 0, el => el.child(div().absolute().top(-1).right(-1).p(2).size(10).rounded(5).bg(t.canvas).child(div().size(6).rounded(3).bg(t.blocked))));
  const el = h_flex().id("sheet-bots").items_center().rounded(22).cursor_pointer().role("button").accessibility_label(`Go to the bots: ${says}`)
    .hover(s => s.bg(t.hover)).on_click(across);
  if (narrow) return el.p(5).tooltip(`Bots · ${says}`).child(mark);
  return el.flex_1().min_w(0).h(44).pl(5).pr(12).gap(10).tooltip("Back to the bots").child(mark)
    .child(v_flex().flex_1().min_w(0).child(div().truncate().text_size(13).font_medium().text_color(t.foreground).child("Bots"))
      .child(div().truncate().text_size(11.5).text_color(needs ? t.blocked : t.muted).child(says)));
}
