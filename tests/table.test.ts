import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { addColumn, addRow, deleteColumn, deleteRow, nextCell, setCell, tableAt, toMarkdown, toText } from "../src/lib/editor/table.ts";

/** Just enough of an editor for the table commands, which only read and dispatch. */
function editor(doc: string, cursorAt: string) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor: doc.indexOf(cursorAt) } }),
    dispatch(spec: TransactionSpec) {
      this.state = this.state.update(spec).state;
    },
    focus() {},
  };
  const at = () => tableAt(view.state, view.state.selection.main.head)!;
  return { view: view as unknown as EditorView, at, text: () => view.state.doc.toString() };
}

const DOC = "before\n\n| Name | N |\n|:--|--:|\n| one | 1 |\n| `a|b` | 2 |\n\nafter";

test("typed text stays in its cell and reads back the same", () => {
  for (const text of ["a || b", "||", "|x|", "plain"]) {
    const { view, at, text: doc } = editor(DOC, "one");
    setCell(view, at(), 1, 0, toMarkdown(text));
    const { table } = tableAt(view.state, doc().indexOf("| Name"))!;
    assert.deepEqual(table.rows.map((r) => r.length), [2, 2, 2], text);
    assert.equal(toText(table.rows[1][0]), text);
  }
});

test("finds the table, its alignment and the cell", () => {
  const { at, view } = editor(DOC, "2 |");
  assert.deepEqual(at().table.rows, [["Name", "N"], ["one", "1"], ["`a|b`", "2"]]);
  assert.deepEqual(at().table.align, ["left", "right"]);
  assert.deepEqual([at().row, at().col], [2, 1]);
  assert.equal(tableAt(view.state, 0), null);
});

test("edits rows and columns without touching the text around them", () => {
  const { view, at, text } = editor(DOC, "one");
  addRow(view, at(), true);
  addColumn(view, at(), true);
  assert.deepEqual(at().table.rows, [["Name", "", "N"], ["one", "", "1"], ["", "", ""], ["`a|b`", "", "2"]]);
  deleteColumn(view, at());
  deleteRow(view, at());
  assert.deepEqual(at().table.rows, [["Name", "N"], ["one", "1"], ["`a|b`", "2"]]);
  assert.deepEqual(at().table.align, ["left", "right"]);
  assert.ok(text().startsWith("before\n\n|") && text().endsWith("|\n\nafter"));
});

test("Tab in the last cell adds a row", () => {
  const { view, at } = editor(DOC, "2 |");
  nextCell(view);
  assert.deepEqual([at().table.rows.length, at().row, at().col], [4, 3, 0]);
});
