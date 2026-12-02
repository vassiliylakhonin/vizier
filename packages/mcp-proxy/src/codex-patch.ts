// Interpret the text edits needed for a preview. If a hunk cannot be matched
// exactly, the caller can still cite the ADR and leave the verdict to CI.
export type CodexEdit = { path: string; operation: "Add" | "Update" | "Delete"; lines: string[] };

export function readCodexEdits(patch: string): CodexEdit[] {
  const lines = patch.replaceAll("\r\n", "\n").trimEnd().split("\n");
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") {
    throw new Error("Expected a Codex apply_patch document.");
  }
  const edits: CodexEdit[] = [];
  for (const line of lines) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header?.[1] && header[2]) {
      edits.push({ operation: header[1] as CodexEdit["operation"], path: header[2], lines: [] });
    } else {
      const edit = edits.at(-1);
      if (!edit) throw new Error("Missing Codex patch file header.");
      edit.lines.push(line);
    }
  }
  return edits;
}

export function previewCodexEdit(before: string | null, edit: CodexEdit): string | null {
  if (edit.operation === "Add" && before === null && edit.lines.every(line => line.startsWith("+"))) {
    return `${edit.lines.map(line => line.slice(1)).join("\n")}\n`;
  }
  if (edit.operation === "Delete" && before !== null && edit.lines.length === 0) return null;
  if (edit.operation !== "Update" || before === null || edit.lines.length === 0) throw new Error("Cannot preview this edit.");

  const file = before.replaceAll("\r\n", "\n").split("\n");
  if (file.at(-1) === "") file.pop();
  let offset = 0;
  let remaining = edit.lines.slice();
  while (remaining.length > 0) {
    const header = remaining.shift();
    if (header !== "@@" && !header?.startsWith("@@ ")) throw new Error("Cannot preview this hunk.");
    if (header.length > 2) {
      const anchor = file.indexOf(header.slice(3), offset);
      if (anchor < 0) throw new Error("Hunk anchor is unavailable.");
      offset = anchor + 1;
    }
    const end = remaining.findIndex(line => line === "@@" || line.startsWith("@@ "));
    const hunk = end < 0 ? remaining : remaining.slice(0, end);
    remaining = end < 0 ? [] : remaining.slice(end);
    const atEnd = hunk.at(-1) === "*** End of File";
    if (atEnd) hunk.pop();
    if (!hunk.length || hunk.some(line => !/^[ +-]/.test(line))) throw new Error("Cannot preview this hunk.");
    const oldLines = hunk.filter(line => !line.startsWith("+")).map(line => line.slice(1));
    const newLines = hunk.filter(line => !line.startsWith("-")).map(line => line.slice(1));
    const candidates: number[] = [];
    for (let index = offset; index <= file.length - oldLines.length; index++) {
      if (atEnd && index + oldLines.length !== file.length) continue;
      if (oldLines.every((line, n) => file[index + n] === line)) candidates.push(index);
    }
    const position = candidates[0];
    if (position === undefined || candidates.length !== 1) throw new Error("Hunk context is unavailable or ambiguous.");
    file.splice(position, oldLines.length, ...newLines);
    offset = position + newLines.length;
  }
  return `${file.join("\n")}\n`;
}
