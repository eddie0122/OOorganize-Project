import { type BlockConfig, createBlockSpec } from "@blocknote/core";

/** `columnList` holds the columns of one column layout row. */
export const columnListConfig = {
  type: "columnList",
  content: "none",
  layoutOnly: true,
  children: { allow: ["column"], min: 2 },
  propSchema: {},
} as const satisfies BlockConfig;

/** `column` is one column inside a `columnList`; it cannot stand alone. */
export const columnConfig = {
  type: "column",
  content: "none",
  layoutOnly: true,
  children: { allow: "blocks", exclude: ["columnList"] },
  placeable: "namedOnly",
  propSchema: {
    widthRatio: { default: 1 },
  },
} as const satisfies BlockConfig;

function setColumnWidth(dom: HTMLElement, widthRatio: number): void {
  dom.style.setProperty("--oo-width-ratio", String(widthRatio > 0 ? widthRatio : 1));
}

/** A row of side-by-side columns. The frame renders the flex container. */
export const columnListSpec = createBlockSpec(columnListConfig, {
  renderFrame() {
    const dom = document.createElement("div");
    dom.className = "oo-column-list";
    const slot = document.createElement("div");
    slot.className = "oo-column-list-slot";
    dom.appendChild(slot);
    return { dom, slot };
  },
})();

/** One column. The frame renders the column container; its blocks live in the slot. */
export const columnSpec = createBlockSpec(columnConfig, {
  renderFrame(block) {
    const dom = document.createElement("div");
    dom.className = "oo-column";
    const slot = document.createElement("div");
    slot.className = "oo-column-slot";
    dom.appendChild(slot);
    setColumnWidth(dom, block.props.widthRatio);
    return {
      dom,
      slot,
      update(nextBlock) {
        setColumnWidth(dom, nextBlock.props.widthRatio);
        return true;
      },
    };
  },
})();
