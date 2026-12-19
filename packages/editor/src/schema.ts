import { BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { columnListSpec, columnSpec } from "./columns.js";

/** The shared block schema: BlockNote's default blocks plus our columns. */
export const editorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    columnList: columnListSpec,
    column: columnSpec,
  },
});

export type EditorBlock = typeof editorSchema.Block;
export type EditorPartialBlock = typeof editorSchema.PartialBlock;
