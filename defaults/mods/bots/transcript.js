// What the daemon's records mean for the screen. No UI and no calls here.

const FENCE = /^\s*(`{3,}|~{3,})\s*(.*)$/;
const TOOL = /^tool(?:[-_ ]?(?:call|use|result))?(?:[:\s]+(.*))?$/i;

/** Splits a message into Markdown and tool calls: { tool: null | name, text }.
 *  A tool call is a fenced block whose info says so: ```tool bash, ```tool_result: bash. */
export function segments(text) {
  const parts = [];
  let prose = [], tool = null, fence = null;
  const flush = () => {
    if (prose.join("").trim()) parts.push({ tool: null, text: prose.join("\n").trim() });
    prose = [];
  };
  for (const line of String(text ?? "").split("\n")) {
    const mark = line.match(FENCE);
    if (fence) {
      const closes = mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim();
      if (tool) {
        if (closes) { parts.push({ tool: tool.name, text: tool.lines.join("\n") }); tool = null; }
        else tool.lines.push(line);
      } else prose.push(line);
      if (closes) fence = null;
      continue;
    }
    if (mark) {
      fence = mark[1];
      const info = mark[2].trim(), named = info.match(TOOL);
      if (named) {
        flush();
        tool = { name: named[1]?.trim() || info, lines: [] };
        continue;
      }
    }
    prose.push(line);
  }
  // Never closed: still a tool call.
  if (tool) parts.push({ tool: tool.name, text: tool.lines.join("\n") });
  flush();
  return parts;
}

/** The room and the plain text of a message a room sent a bot, whose own text
 *  carries the whole context; null for other messages. */
export function fromRoom(message) {
  if (message.kind !== "room") return null;
  const room = message.client_id?.match(/^room:([^:]+):msg:/)?.[1] ?? null;
  let text = message.text ?? "";
  try {
    text = JSON.parse(text.slice(text.indexOf("```json\n") + 8, text.lastIndexOf("\n```"))).message.text ?? text;
  } catch {}
  return { room, text };
}

/** Where the work of a job from the cloud is, once that is over; null before, and for other jobs. */
export const workedOn = (cloud) => (cloud?.branch ? `Its work is on GitHub, in the branch ${cloud.branch}.` : null);

/** A subagent's end as the bot was told it: what it is about and what came of it; null for other messages. */
export function fromTask(message) {
  if (message.kind !== "task") return null;
  const text = message.text ?? "";
  try {
    const end = JSON.parse(text.slice(text.indexOf("```json\n") + 8, text.lastIndexOf("\n```")));
    const how = end.state === "done" ? "" : `**${end.state === "stopped" ? "Stopped" : "Failed"}**${end.error ? `: ${end.error}` : ""}`;
    return { title: end.title ?? "", text: [how, end.report, workedOn(end.cloud)].filter(Boolean).join("\n\n") || text, coding: text.startsWith("[herdr subagent] The coding agent"), cloud: end.cloud };
  } catch {
    return { title: "", text };
  }
}

/** What came of a question to another bot: what was asked, and the answer or why there is none; null for other messages. */
export function fromAnswer(message) {
  if (message.kind !== "answer") return null;
  const text = message.text ?? "";
  try {
    const { asked, answer, error } = JSON.parse(text.slice(text.indexOf("```json\n") + 8, text.lastIndexOf("\n```")));
    return { title: asked ?? "", text: answer ?? `**No answer**${error ? `: ${error}` : ""}` };
  } catch {
    return { title: "", text };
  }
}

/** A routine's message as the bot got it: its name and what it is to do; null for other messages. */
export function fromRoutine(message) {
  if (message.kind !== "routine") return null;
  const [head, ...body] = (message.text ?? "").split("\n\n");
  try {
    const facts = body.findIndex((part) => part.startsWith("What led to this run is information"));
    return { title: JSON.parse(head.split("\n")[0].slice("[herdr routine] ".length)), text: body.slice(0, facts < 0 ? undefined : facts).join("\n\n") };
  } catch {
    return { title: "", text: message.text ?? "" };
  }
}

/** A message from a channel: who wrote it, where, and only what they wrote; null for other messages. */
export function fromChannel(message) {
  if (message.kind !== "channel") return null;
  const text = message.text ?? "";
  try {
    // The first block: what they wrote cannot end it, for it is JSON.
    const start = text.indexOf("```json\n") + 8, said = JSON.parse(text.slice(start, text.indexOf("\n```", start)));
    return { title: said.channel ?? "", text: said.text ?? text };
  } catch {
    return { title: "", text };
  }
}

/** Whether a question with options still waits for the person. */
export const waits = ({ choice }) => Boolean(choice) && !choice.picked && !choice.over;

/** A bot's question with options, or what the person picked of them: both are told as the question. */
function asked(message, outgoing, at) {
  const { options = [], several = false, question, picked = [] } = message.choice ?? {}, id = outgoing ? message.message_id : message.client_id;
  return {
    id: `out-${id}`, key: null, kind: message.kind, from: outgoing ? message.from : message.bot, to: "user", room: null, text: question ?? message.text, coding: false, at, outgoing: true, steps: [],
    // `picked` are the places of the options, none of them when it was passed over; `over`: the person wrote something instead.
    choice: { id, options, several, outside: Boolean(message.trail?.outside), picked: outgoing ? null : picked, over: false },
  };
}

/** One item per message from a bot's log, where each delivery step is a line of its own.
 *  `outgoing`: the bot wrote it, to another bot or as its answer. What the person
 *  picked of a question's options is no item of its own: it belongs to the question. */
export function items(entries) {
  const all = new Map();
  for (const { event, at, message } of entries ?? []) {
    const outgoing = event === "sent" || event === "replied", choice = message.kind === "choice";
    const id = `${outgoing ? "out" : "in"}-${message.message_id}`;
    let item = all.get(id), step = event;
    if (!item) {
      // The message itself is on an older page.
      if (!message.text) continue;
      if (choice) {
        step = outgoing ? "asked" : "picked";
        item = outgoing ? null : all.get(`out-${message.client_id}`);
        if (item) item.choice.picked = message.choice?.picked ?? [];
        else item = asked(message, outgoing, at);
      } else {
        const room = fromRoom(message), task = outgoing ? null : fromTask(message) ?? fromAnswer(message) ?? fromRoutine(message) ?? fromChannel(message);
        item = { id, key: message.client_id ?? null, kind: message.kind, from: message.from, to: message.bot, room: room?.room ?? null, title: task?.title, text: room?.text ?? task?.text ?? message.text, coding: Boolean(task?.coding), cloud: task?.cloud, at, outgoing, steps: [] };
        // As the daemon has it: whatever the person writes next is the answer to what was asked before.
        if (message.kind === "message") for (const one of all.values()) if (waits(one)) one.choice.over = true;
      }
      all.set(id, item);
    }
    item.state = message.state;
    item.error = message.last_error ?? null;
    item.steps.push({ event: step, at, error: message.last_error ?? null });
  }
  return [...new Set(all.values())];
}

const REASONS = {
  hop_limit: (room) => `the hop limit${room ? ` of ${room.max_hops}` : ""} is reached`,
  turn_limit: (room) => `the limit of replies per turn${room ? ` (${room.max_replies_per_turn})` : ""} is reached`,
};

/** What a person should know about who a room message did not reach. */
export function notices(message, room) {
  const blocked = {};
  for (const target of message.targets ?? []) {
    if (target.state === "blocked") (blocked[target.reason] ??= []).push(`@${target.bot}`);
  }
  const lines = Object.entries(blocked).map(([reason, bots]) =>
    `Loop guard: ${bots.join(", ")} not asked, ${REASONS[reason]?.(room) ?? reason}`);
  const unknown = message.mentions?.unknown ?? [];
  if (unknown.length) lines.push(`Not in this room: ${unknown.map((name) => `@${name}`).join(", ")}`);
  return lines;
}

/** The mention being typed before the cursor: { start, query }, or null. */
export function typing(text, cursor) {
  const typed = text.slice(0, cursor).match(/(?:^|[^\w@./+-])@([\w-]*)$/);
  return typed ? { start: cursor - typed[1].length - 1, query: typed[1] } : null;
}

/** Names to offer for what is being typed, or all of them. */
export function hints(names, text, cursor) {
  const query = typing(text, cursor)?.query.toLowerCase();
  return query ? names.filter((name) => name.toLowerCase().startsWith(query)) : names;
}

/** The text with `@name ` in place of the mention being typed, else at the cursor. */
export function complete(text, cursor, name) {
  const start = typing(text, cursor)?.start ?? cursor;
  const before = text.slice(0, start);
  const put = `${before && !/\s$/.test(before) ? " " : ""}@${name} `;
  return { text: before + put + text.slice(cursor).replace(/^ /, ""), cursor: before.length + put.length };
}

/** Messages not seen yet, by the count seen last. */
export const unread = (count, seen) => Math.max(0, (count ?? 0) - (seen ?? 0));

/** The time, with the day if it isn't today. */
export function clock(at, now = new Date()) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const two = (n) => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? time : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
}

const HOUR = 3600000;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** When a stretch of talk began, as a chat says it: the last days by their names. */
export function moment(at, now = new Date()) {
  const d = new Date(at), time = clock(at, d);
  if (!time) return "";
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(), days = Math.round((midnight(now) - midnight(d)) / (24 * HOUR));
  return days === 0 ? `Today ${time}` : days === 1 ? `Yesterday ${time}` : days > 1 && days < 7 ? `${DAYS[d.getDay()]} ${time}` : clock(at, now);
}

/** Which messages hang together: `up` and `down` where the same one went on
 *  soon before and after, and `label` where the time is said, before the first
 *  and after a pause. `who` is null for what neither of them said. */
export function runs(list) {
  const time = (one) => Date.parse(one?.at ?? "");
  const apart = list.map((one, i) => i === 0 || time(one) - time(list[i - 1]) > HOUR || new Date(time(one)).toDateString() !== new Date(time(list[i - 1])).toDateString());
  const joins = (i) => i > 0 && i < list.length && !apart[i] && list[i].who != null && list[i].who === list[i - 1].who && time(list[i]) - time(list[i - 1]) < HOUR / 12;
  return list.map((one, i) => ({ up: joins(i), down: joins(i + 1), label: apart[i] && Number.isFinite(time(one)) }));
}

/** A terminal's screen for a narrower place: its rules shortened, its empty stretches closed. */
export const squeeze = (screen) => screen.trimEnd().replace(/([─━═╌┄])\1{48,}/g, (rule) => rule.slice(0, 48)).replace(/\n(?:[ \t]*\n){3,}/g, "\n\n\n");
