// What changed between two texts, line by line. No UI here.

const MAX_CELLS = 1_000_000;

/** Lines as { kind: "same" | "gone" | "new", text }, with long runs of the same cut to `around`
 *  lines and { kind: "skip", count }. */
export function diff(before, after, around = 2) {
  const a = split(before), b = split(after);
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const lines = [
    ...a.slice(0, head).map((text) => ({ kind: "same", text })),
    ...middle(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map((text) => ({ kind: "same", text })),
  ];
  return folded(lines, around);
}

const split = (text) => {
  const lines = String(text ?? "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

function middle(a, b) {
  const gone = (text) => ({ kind: "gone", text }), fresh = (text) => ({ kind: "new", text });
  // Too much to compare: the whole of it changed.
  if (!a.length || !b.length || a.length * b.length > MAX_CELLS) return [...a.map(gone), ...b.map(fresh)];
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1] + 1 : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  const lines = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { lines.push({ kind: "same", text: a[i] }); i++; j++; }
    else if (common[(i + 1) * width + j] >= common[i * width + j + 1]) lines.push(gone(a[i++]));
    else lines.push(fresh(b[j++]));
  }
  return [...lines, ...a.slice(i).map(gone), ...b.slice(j).map(fresh)];
}

function folded(lines, around) {
  const near = lines.map(() => false);
  lines.forEach((line, i) => {
    if (line.kind !== "same") for (let k = Math.max(0, i - around); k <= Math.min(lines.length - 1, i + around); k++) near[k] = true;
  });
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (near[i]) { out.push(lines[i]); continue; }
    const last = out.at(-1);
    if (last?.kind === "skip") last.count++;
    else out.push({ kind: "skip", count: 1 });
  }
  return out;
}
