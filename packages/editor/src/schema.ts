import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from "@blocknote/core";
import { columnListSpec, columnSpec } from "./columns.js";
import {
  bookmarkSpec,
  breadcrumbSpec,
  childPageSpec,
  embedSpec,
  tableOfContentsSpec,
} from "./extraBlocks.js";
import { calloutSpec, equationSpec, inlineEquationSpec } from "./mainBlocks.js";
import { dateMentionSpec, pageMentionSpec } from "./mentions.js";

/** The shared block schema: BlockNote's defaults, our columns, blocks and mentions. */
export const editorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    columnList: columnListSpec,
    column: columnSpec,
    callout: calloutSpec,
    equation: equationSpec,
    childPage: childPageSpec,
    breadcrumb: breadcrumbSpec,
    tableOfContents: tableOfContentsSpec,
    bookmark: bookmarkSpec,
    embed: embedSpec,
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
