import { BlockNoteEditor } from "@blocknote/core";
import { editorSchema } from "./schema.js";

function createHeadlessEditor() {
  return BlockNoteEditor.create({ schema: editorSchema });
}

type HeadlessEditor = ReturnType<typeof createHeadlessEditor>;

let headlessEditor: HeadlessEditor | undefined;

/** The shared headless editor, created lazily so importing needs no DOM. */
export function getHeadlessEditor(): HeadlessEditor {
  if (!headlessEditor) {
    headlessEditor = createHeadlessEditor();
  }
  return headlessEditor;
}
