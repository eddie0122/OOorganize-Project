import { BlockNoteEditor } from "@blocknote/core";
import {
  blocksToYDoc as blockNoteBlocksToYDoc,
  yDocToBlocks as blockNoteYDocToBlocks,
} from "@blocknote/core/yjs";
import type * as Y from "yjs";
import { type EditorBlock, type EditorPartialBlock, editorSchema } from "./schema.js";

/** Name of the Y.XmlFragment that holds the page blocks. */
export const DOCUMENT_FRAGMENT = "document";

function createHeadlessEditor() {
  return BlockNoteEditor.create({ schema: editorSchema });
}

type HeadlessEditor = ReturnType<typeof createHeadlessEditor>;

let headlessEditor: HeadlessEditor | undefined;

/** Creates the headless editor lazily so importing this package needs no DOM. */
function getHeadlessEditor(): HeadlessEditor {
  if (!headlessEditor) {
    headlessEditor = createHeadlessEditor();
  }
  return headlessEditor;
}

/** Converts partial blocks into a new Y.Doc, generating ids for blocks without one. */
export function blocksToYDoc(blocks: EditorPartialBlock[]): Y.Doc {
  return blockNoteBlocksToYDoc(getHeadlessEditor(), blocks, DOCUMENT_FRAGMENT);
}

/** Converts the page fragment of a Y.Doc back into full blocks. */
export function yDocToBlocks(doc: Y.Doc): EditorBlock[] {
  return blockNoteYDocToBlocks(getHeadlessEditor(), doc, DOCUMENT_FRAGMENT) as EditorBlock[];
}
