import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from "@blocknote/core";
import { columnListSpec, columnSpec } from "./columns.js";
import { calloutSpec, equationSpec, inlineEquationSpec } from "./mainBlocks.js";
import { dateMentionSpec, pageMentionSpec } from "./mentions.js";

/** The shared block schema: BlockNote's defaults, our columns, callout and equations. */
export const editorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    columnList: columnListSpec,
    column: columnSpec,
    callout: calloutSpec,
    equation: equationSpec,
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    inlineEquation: inlineEquationSpec,
    pageMention: pageMentionSpec,
    dateMention: dateMentionSpec,
  },
});

export type EditorBlock = typeof editorSchema.Block;
export type EditorPartialBlock = typeof editorSchema.PartialBlock;
