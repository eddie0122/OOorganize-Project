import { createInlineContentSpec, type InlineContentConfig } from "@blocknote/core";
import { sanitizeText } from "./sanitize.js";

function safeString(value: unknown): string {
  return typeof value === "string" ? sanitizeText(value) : "";
}

function propRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** `pageMention` is an inline reference to a page, stored by id and plain title. */
export const pageMentionConfig = {
  type: "pageMention",
  content: "none",
  propSchema: {
    pageId: { default: "" },
    title: { default: "" },
  },
} as const satisfies InlineContentConfig;

/** A page mention rendered as safe text with no navigation or HTML injection. */
export const pageMentionSpec = createInlineContentSpec(pageMentionConfig, {
  render(inlineContent) {
    const props = propRecord(inlineContent.props);
    const pageId = safeString(props.pageId);
    const title = safeString(props.title);
    const dom = document.createElement("span");
    dom.className = "oo-page-mention";
    dom.setAttribute("data-page-id", pageId);
    dom.setAttribute("title", title.length > 0 ? title : "Untitled");
    dom.textContent = `@${title.length > 0 ? title : "Untitled"}`;
    return { dom };
  },
});

/** `dateMention` is an inline calendar date reference with an optional label. */
export const dateMentionConfig = {
  type: "dateMention",
  content: "none",
  propSchema: {
    date: { default: "" },
    label: { default: "" },
  },
} as const satisfies InlineContentConfig;

/** A date mention rendered as a safe `<time>` element without HTML injection. */
export const dateMentionSpec = createInlineContentSpec(dateMentionConfig, {
  render(inlineContent) {
    const props = propRecord(inlineContent.props);
    const date = safeString(props.date);
    const label = safeString(props.label);
    const dom = document.createElement("time");
    dom.className = "oo-date-mention";
    if (date.length > 0) {
      dom.setAttribute("datetime", date);
    }
    dom.textContent = label.length > 0 ? label : date;
    return { dom };
  },
});
