// Coding work that bots hand over: who does it, how far that one goes before it
// asks, and where. The person chooses it once for all bots. `host` is the Bots
// view, `ui` is what gpui gives.

import { AUTONOMY } from "./about.js";
import { brief, dropdown, flip, folderName, pill, tilde } from "./look.js";

const FOLDER = "mods/workspace-chrome/folder.svg";

/** The icon of a program, in one color or in its own. */
export const logo = (ui, agent, size = 14) => (agent.tint ? ui.svg(agent.icon) : ui.image(agent.icon)).size(size).flex_none();

/** What the window knows of a program: its name and icon, and whether it is installed. */
export const agentOf = (host, key) => host.agents.find((one) => one.key === key) ?? { key, name: key };

/** Whose work a job is, for a line about it. */
export const worker = (host, task) => (task.coding ? agentOf(host, task.harness).name : "Subagent");

/** The bot the person talks to first. */
export const mainBot = (host) => host.bots.find((bot) => bot.primary) ?? null;

/** Makes a bot the main one, or none. The home page begins with it. */
export function setMain(host, id, cx) {
  host.act(cx, "main", async () => {
    await host.botd(["settings", "set", "primary", id ?? "none"]);
    if (id) host.app.setShared("bots.who", { bot: id });
    await host.overview();
  });
}

function set(host, cx, name, ...values) {
  host.act(cx, "coding", async () => {
    await host.botd(["settings", "set", name, ...(values.length ? values : ["none"])]);
    // claude learns at its start that it need not ask before it hands something over.
    const main = mainBot(host);
    if (name === "coding-agent" && main?.harness === "claude") host.store.changed.add(main.id);
    await host.overview();
  });
}

/** The choices, each as `line(name, value)`; none before the daemon's first word. */
export function codingLines(host, ui, t, where, line) {
  const coding = host.settings?.coding;
  if (!coding) return [];
  const { h_flex, v_flex, div, svg } = ui, { app } = host, user = app.home(), projects = coding.projects ?? [];
  const chosen = coding.agent ? agentOf(host, coding.agent) : null, ids = { who: `bots-coding-who-${where}`, far: `bots-coding-far-${where}`, skills: `bots-coding-skills-${where}` };
  const mark = (agent) => (agent.icon ? logo(ui, agent) : null);
  const who = dropdown(ui, t, host.menus, ids.who, pill(ui, t, ids.who, {
    mark: chosen ? mark(chosen) : null, icon: chosen ? null : "mods/workspace-chrome/terminal.svg", label: chosen?.name ?? "What the bot runs", more: true, tip: "Who does the coding work", onClick: (_e, cx) => flip(host.menus, ids.who, cx),
  }), [
    ...(coding.agents ?? []).map((key) => agentOf(host, key)).map((agent) => ({
      key: agent.key, label: agent.name, note: agent.installed === false ? `Install the command ${agent.key} first` : "", on: coding.agent === agent.key, mark: mark(agent), pick: (cx) => set(host, cx, "coding-agent", agent.key),
    })),
    { key: "own", label: "What the bot runs", note: "Each hands it to the program it is itself", on: !coding.agent, icon: "mods/workspace-chrome/terminal.svg", pick: (cx) => set(host, cx, "coding-agent") },
  ], { width: 270 });
  const far = dropdown(ui, t, host.menus, ids.far, pill(ui, t, ids.far, {
    icon: "mods/workspace-chrome/circle-check.svg", label: AUTONOMY[coding.autonomy]?.[0] ?? coding.autonomy, more: true, tip: "How far it goes in your projects before it asks you", onClick: (_e, cx) => flip(host.menus, ids.far, cx),
  }), Object.entries(AUTONOMY).map(([key, [label, note]]) => ({ key, label, note: key === "ask" ? "Except where the bot itself need not" : `${note}. Only in your projects`, on: coding.autonomy === key, pick: (cx) => set(host, cx, "coding-autonomy", key) })), { width: 290 });
  const packs = host.library.filter((pack) => pack.coding), on = coding.packs ?? [];
  const skills = dropdown(ui, t, host.menus, ids.skills, pill(ui, t, ids.skills, {
    icon: "mods/workspace-chrome/layers.svg", label: packs.filter((pack) => on.includes(pack.id)).map((pack) => pack.title).join(", ") || "None", more: true, tip: "What every coding job is told to work by", onClick: (_e, cx) => flip(host.menus, ids.skills, cx),
  }), packs.map(({ id, title, about, cost }) => ({ key: id, label: title, note: [about, cost].filter(Boolean).join(" "), on: on.includes(id), pick: (cx) => set(host, cx, "coding-packs", ...(on.includes(id) ? on.filter((one) => one !== id) : [...on, id])) })), { width: 310 });
  const add = pill(ui, t, `bots-coding-add-${where}`, { icon: "mods/workspace-chrome/folder-plus.svg", label: "Add a project", tip: "A folder where the coding agent works", onClick: (_e, cx) => cx.spawn(async (cx) => {
    const path = await app.pickFolder({ prompt: "Add this project" });
    if (path && !projects.includes(path)) set(host, cx, "projects", ...projects, path);
  }) });
  const project = (path, i) => h_flex().id(`bots-coding-project-${where}-${i}`).flex_none().max_w_full().h(26).pl(9).pr(5).gap(6).items_center().rounded(13).bg(t.hover).text_size(12).text_color(t.muted).tooltip(tilde(path, user))
    .child(svg(FOLDER).size(13).flex_none()).child(div().min_w(0).truncate().child(brief(path, user, 24)))
    .child(h_flex().id(`bots-coding-drop-${where}-${i}`).flex_none().size(16).rounded(8).items_center().justify_center().cursor_pointer().role("button").accessibility_label(`Remove ${folderName(path, user)}`)
      .hover((s) => s.bg(t.selected).text_color(t.foreground)).on_click((_e, cx) => set(host, cx, "projects", ...projects.filter((one) => one !== path))).child(svg("mods/workspace-chrome/x.svg").size(10)));
  return [
    line("Done by", who),
    line("Asks", far),
    ...(packs.length ? [line("Skills", skills)] : []),
    line("Projects", v_flex().flex_1().min_w(0).gap(5).items_start().children(projects.map(project)).child(add)),
  ];
}

/** Where a coding job can go: the person's projects, then what is open in the window. */
export function jobFolders(host, bot) {
  const open = host.app.spaces().filter((space) => !space.machine && space.folder).map((space) => space.folder);
  return [...new Set([...(host.settings?.coding?.projects ?? []), ...(bot?.working_directory ? [bot.working_directory] : []), ...open])];
}

/** The jobs of a bot that are under way, over the place where it is written to. */
export function jobStrip(host, ui, t, bot, color, words) {
  const { div, h_flex, v_flex, svg } = ui, jobs = host.tasks.filter((task) => task.bot === bot.id);
  if (!jobs.length) return [];
  const row = (task) => {
    const agent = agentOf(host, task.harness), terminal = task.terminal ?? host.taskTerminal(task.id)?.address, waits = task.state === "blocked";
    return h_flex().id(`bots-job-${task.id}`).flex_none().h(38).px(12).gap(9).items_center().rounded(11).bg(t.surface).border_1().border_color(waits ? t.blocked : t.border)
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => host.see(bot.id, "jobs", cx))
      .child(agent.icon ? logo(ui, agent).text_color(t.muted) : svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(task.title))
      .child(host.dot(t, color(task.state)))
      .child(div().flex_none().text_size(11.5).text_color(waits ? t.blocked : t.dim).child(`${worker(host, task)} · ${words[task.state] ?? task.state}`))
      .when(Boolean(terminal), (el) => el.child(host.button(t, `bots-job-open-${task.id}`, waits ? "Respond" : "Watch", (_e, cx) => { cx.stop_propagation(); host.openTerminal(terminal); }, { primary: waits })));
  };
  return [v_flex().id("bots-jobs").flex_none().max_h(170).overflow_y_scroll().items_center().px(12).pb(4).gap(5).children(jobs.map((task) => row(task).w_full().max_w(780)))];
}
