import {
  type BlockConfig,
  createBlockSpec,
  createInlineContentSpec,
  type InlineContentConfig,
} from "@blocknote/core";

/** Safe fallback icon for callouts when the stored prop is missing or malformed. */
const DEFAULT_CALLOUT_ICON = "💡";

function iconText(value: unknown): string {
  return typeof value === "string" ? value : DEFAULT_CALLOUT_ICON;
}

function formulaText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** `callout` is a highlighted note with an icon, inline content and optional child blocks. */
export const calloutConfig = {
  type: "callout",
  content: "inline",
  propSchema: {
    icon: { default: DEFAULT_CALLOUT_ICON },
  },
  children: { allow: "blocks" },
} as const satisfies BlockConfig;

/** A highlighted note; the icon is rendered as plain text and never as HTML. */
export const calloutSpec = createBlockSpec(calloutConfig, {
  render(block) {
    const dom = document.createElement("div");
    dom.className = "oo-callout";
    dom.setAttribute("role", "note");
    dom.setAttribute("aria-label", "Callout");

    const icon = document.createElement("span");
    icon.className = "oo-callout-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = iconText(block.props.icon);
    dom.appendChild(icon);

    const contentDOM = document.createElement("div");
    contentDOM.className = "oo-callout-content";
    dom.appendChild(contentDOM);

    return {
      dom,
      contentDOM,
      update(node) {
        const nextIcon = iconText(node.attrs.icon);
        if (icon.textContent !== nextIcon) {
          icon.textContent = nextIcon;
        }
        return true;
      },
    };
  },
})();

/** `equation` is a display equation stored as editable plain text. */
export const equationConfig = {
  type: "equation",
  content: "inline",
  propSchema: {},
} as const satisfies BlockConfig;

/** A display equation rendered as plain monospace text. */
export const equationSpec = createBlockSpec(equationConfig, {
  render() {
    const dom = document.createElement("div");
    dom.className = "oo-equation";
    dom.setAttribute("role", "math");
    dom.setAttribute("aria-label", "Equation");

    const contentDOM = document.createElement("div");
    contentDOM.className = "oo-equation-content";
    dom.appendChild(contentDOM);

    return { dom, contentDOM };
  },
})();

/** `inlineEquation` is an inline formula referenced by its safe string prop. */
export const inlineEquationConfig = {
  type: "inlineEquation",
  content: "none",
  propSchema: {
    formula: { default: "" },
  },
} as const satisfies InlineContentConfig;

/** An inline formula rendered as plain text, never as HTML. */
export const inlineEquationSpec = createInlineContentSpec(inlineEquationConfig, {
  render(inlineContent) {
    const dom = document.createElement("span");
    dom.className = "oo-inline-equation";
    dom.setAttribute("role", "math");
    dom.setAttribute("aria-label", "Inline equation");
    dom.textContent = formulaText(inlineContent.props.formula);

    return { dom };
  },
});
