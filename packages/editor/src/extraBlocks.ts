import { type BlockConfig, createBlockSpec } from "@blocknote/core";

function stringProp(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function recordProps(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function trimmedLines(value: unknown): string[] {
  if (typeof value !== "string") {
    return [];
  }
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasUnsafeUrlCharacter(value: string): boolean {
  return hasControlCharacter(value) || /\s/.test(value);
}

/**
 * Returns a trimmed safe absolute `http:`/`https:` URL or `null` for empty,
 * relative, protocol-relative, control-character, whitespace-containing or
 * non-http(s) values.
 */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  if (hasControlCharacter(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasUnsafeUrlCharacter(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.hostname.length === 0
    ) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

/** Like {@link safeHttpUrl}, but accepts only `https:` URLs. */
export function safeHttpsUrl(raw: unknown): string | null {
  const safe = safeHttpUrl(raw);
  if (safe === null) {
    return null;
  }
  try {
    return new URL(safe).protocol === "https:" ? safe : null;
  } catch {
    return null;
  }
}

export function isSafeHttpUrl(raw: unknown): boolean {
  return safeHttpUrl(raw) !== null;
}

export function isSafeHttpsUrl(raw: unknown): boolean {
  return safeHttpsUrl(raw) !== null;
}

const DEFAULT_CHILD_PAGE_TITLE = "Untitled";

/** `childPage` is a link to another page stored by id and plain title. */
export const childPageConfig = {
  type: "childPage",
  content: "none",
  propSchema: {
    pageId: { default: "" },
    title: { default: "" },
  },
} as const satisfies BlockConfig;

function childPageLabel(props: unknown): string {
  const title = stringProp(recordProps(props).title);
  return title.length > 0 ? title : DEFAULT_CHILD_PAGE_TITLE;
}

function childPagePageId(props: unknown): string {
  return stringProp(recordProps(props).pageId).trim();
}

function createChildPageContent(kind: "link" | "span", text: string, pageId: string): HTMLElement {
  if (kind === "link") {
    const link = document.createElement("a");
    link.className = "oo-child-page-link";
    link.setAttribute("href", `/p/${encodeURIComponent(pageId)}`);
    link.textContent = text;
    return link;
  }
  const span = document.createElement("span");
  span.className = "oo-child-page-link";
  span.textContent = text;
  return span;
}

function syncChildPageContent(root: HTMLElement, props: unknown): void {
  const pageId = childPagePageId(props);
  const text = childPageLabel(props);
  const kind = pageId.length > 0 ? "link" : "span";
  const tag = kind === "link" ? "a" : "span";
  const current = root.firstElementChild;
  if (
    current !== null &&
    current.tagName.toLowerCase() === tag &&
    current.className === "oo-child-page-link" &&
    current.textContent === text &&
    (kind !== "link" || current.getAttribute("href") === `/p/${encodeURIComponent(pageId)}`)
  ) {
    return;
  }
  root.replaceChildren(createChildPageContent(kind, text, pageId));
}

/** A child-page block rendered as a safe link only for a non-empty page id. */
export const childPageSpec = createBlockSpec(childPageConfig, {
  render(block) {
    const dom = document.createElement("div");
    dom.className = "oo-child-page";
    syncChildPageContent(dom, block.props);
    return {
      dom,
      update(node) {
        syncChildPageContent(dom, node.attrs);
        return true;
      },
    };
  },
})();

/** `breadcrumb` stores newline-separated labels. */
export const breadcrumbConfig = {
  type: "breadcrumb",
  content: "none",
  propSchema: {
    items: { default: "" },
  },
} as const satisfies BlockConfig;

function labelsMatch(root: HTMLElement, labels: string[]): boolean {
  const spans = root.querySelectorAll("span");
  if (spans.length !== labels.length) {
    return false;
  }
  return labels.every((label, index) => spans[index]?.textContent === label);
}

function syncBreadcrumbContent(root: HTMLElement, props: unknown): void {
  const labels = trimmedLines(recordProps(props).items);
  if (labelsMatch(root, labels)) {
    return;
  }
  root.replaceChildren();
  labels.forEach((label, index) => {
    if (index > 0) {
      root.appendChild(document.createTextNode(" / "));
    }
    const span = document.createElement("span");
    span.textContent = label;
    root.appendChild(span);
  });
}

/** A breadcrumb trail rendered as safe label text separated by plain slashes. */
export const breadcrumbSpec = createBlockSpec(breadcrumbConfig, {
  render(block) {
    const dom = document.createElement("nav");
    dom.className = "oo-breadcrumb";
    dom.setAttribute("aria-label", "Breadcrumb");
    syncBreadcrumbContent(dom, block.props);
    return {
      dom,
      update(node) {
        syncBreadcrumbContent(dom, node.attrs);
        return true;
      },
    };
  },
})();

/** `tableOfContents` stores newline-separated heading labels. */
export const tableOfContentsConfig = {
  type: "tableOfContents",
  content: "none",
  propSchema: {
    items: { default: "" },
  },
} as const satisfies BlockConfig;

const EMPTY_TOC_TEXT = "No headings yet";

function tocMatches(root: HTMLElement, labels: string[]): boolean {
  if (labels.length === 0) {
    return root.textContent === EMPTY_TOC_TEXT && root.querySelector("ul") === null;
  }
  const list = root.querySelector("ul");
  if (list === null || root.children.length !== 1) {
    return false;
  }
  const items = list.querySelectorAll("li");
  return (
    items.length === labels.length &&
    labels.every((label, index) => items[index]?.textContent === label)
  );
}

function syncTocContent(root: HTMLElement, props: unknown): void {
  const labels = trimmedLines(recordProps(props).items);
  if (tocMatches(root, labels)) {
    return;
  }
  root.replaceChildren();
  if (labels.length === 0) {
    root.appendChild(document.createTextNode(EMPTY_TOC_TEXT));
    return;
  }
  const list = document.createElement("ul");
  for (const label of labels) {
    const item = document.createElement("li");
    item.textContent = label;
    list.appendChild(item);
  }
  root.appendChild(list);
}

/** A table-of-contents block rendered as a safe list of heading labels. */
export const tableOfContentsSpec = createBlockSpec(tableOfContentsConfig, {
  render(block) {
    const dom = document.createElement("nav");
    dom.className = "oo-toc";
    dom.setAttribute("aria-label", "Table of contents");
    syncTocContent(dom, block.props);
    return {
      dom,
      update(node) {
        syncTocContent(dom, node.attrs);
        return true;
      },
    };
  },
})();

/** `bookmark` stores a URL and optional plain title. */
export const bookmarkConfig = {
  type: "bookmark",
  content: "none",
  propSchema: {
    url: { default: "" },
    title: { default: "" },
  },
} as const satisfies BlockConfig;

function bookmarkText(props: Record<string, unknown>, safeUrl: string | null): string {
  const title = stringProp(props.title);
  if (title.length > 0) {
    return title;
  }
  if (safeUrl !== null) {
    return safeUrl;
  }
  return stringProp(props.url).trim();
}

function createSafeAnchor(
  className: string,
  href: string,
  text: string,
  extra: ReadonlyArray<readonly [string, string]> = [],
): HTMLAnchorElement {
  const anchor = document.createElement("a");
  anchor.className = className;
  anchor.setAttribute("href", href);
  for (const [name, value] of extra) {
    anchor.setAttribute(name, value);
  }
  anchor.textContent = text;
  return anchor;
}

function syncBookmarkContent(root: HTMLElement, props: unknown): void {
  const propsRecord = recordProps(props);
  const safeUrl = safeHttpUrl(propsRecord.url);
  const text = bookmarkText(propsRecord, safeUrl);
  const current = root.firstElementChild;
  if (safeUrl !== null) {
    if (
      current !== null &&
      current.tagName.toLowerCase() === "a" &&
      current.className === "oo-bookmark-link"
    ) {
      if (current.textContent !== text) {
        current.textContent = text;
      }
      if (current.getAttribute("href") !== safeUrl) {
        current.setAttribute("href", safeUrl);
      }
      if (current.getAttribute("target") !== "_blank") {
        current.setAttribute("target", "_blank");
      }
      if (current.getAttribute("rel") !== "noopener noreferrer") {
        current.setAttribute("rel", "noopener noreferrer");
      }
      return;
    }
    root.replaceChildren(
      createSafeAnchor("oo-bookmark-link", safeUrl, text, [
        ["target", "_blank"],
        ["rel", "noopener noreferrer"],
      ]),
    );
    return;
  }
  if (
    current !== null &&
    current.tagName.toLowerCase() === "span" &&
    current.className === "oo-bookmark-link"
  ) {
    if (current.textContent !== text) {
      current.textContent = text;
    }
    return;
  }
  const placeholder = document.createElement("span");
  placeholder.className = "oo-bookmark-link";
  placeholder.textContent = text;
  root.replaceChildren(placeholder);
}

/** A bookmark card; only safe http(s) URLs become anchors. */
export const bookmarkSpec = createBlockSpec(bookmarkConfig, {
  render(block) {
    const dom = document.createElement("div");
    dom.className = "oo-bookmark";
    syncBookmarkContent(dom, block.props);
    return {
      dom,
      update(node) {
        syncBookmarkContent(dom, node.attrs);
        return true;
      },
    };
  },
})();

/** `embed` stores a URL; rendering only allows safe HTTPS iframes. */
export const embedConfig = {
  type: "embed",
  content: "none",
  propSchema: {
    url: { default: "" },
  },
} as const satisfies BlockConfig;

const EMBED_SANDBOX = "allow-scripts allow-presentation";
const EMBED_PLACEHOLDER = "Unsupported embed URL";

function setAttributeIfChanged(element: HTMLElement, name: string, value: string): void {
  if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

function embedIframeAttributes(iframe: HTMLIFrameElement, src: string): void {
  setAttributeIfChanged(iframe, "src", src);
  setAttributeIfChanged(iframe, "sandbox", EMBED_SANDBOX);
  setAttributeIfChanged(iframe, "referrerpolicy", "no-referrer");
  setAttributeIfChanged(iframe, "loading", "lazy");
  setAttributeIfChanged(iframe, "title", "Embedded content");
}

function createEmbedIframe(src: string): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  embedIframeAttributes(iframe, src);
  return iframe;
}

function createEmbedPlaceholder(): HTMLSpanElement {
  const span = document.createElement("span");
  span.textContent = EMBED_PLACEHOLDER;
  return span;
}

function syncEmbedContent(root: HTMLElement, props: unknown): void {
  const safeUrl = safeHttpsUrl(recordProps(props).url);
  const current = root.firstElementChild;
  if (safeUrl !== null) {
    if (current !== null && current.tagName.toLowerCase() === "iframe") {
      embedIframeAttributes(current as HTMLIFrameElement, safeUrl);
      return;
    }
    root.replaceChildren(createEmbedIframe(safeUrl));
    return;
  }
  if (
    current !== null &&
    current.tagName.toLowerCase() === "span" &&
    current.textContent === EMBED_PLACEHOLDER
  ) {
    return;
  }
  root.replaceChildren(createEmbedPlaceholder());
}

/** An embed block; only safe https URLs render as a sandboxed iframe. */
export const embedSpec = createBlockSpec(embedConfig, {
  render(block) {
    const dom = document.createElement("div");
    dom.className = "oo-embed";
    syncEmbedContent(dom, block.props);
    return {
      dom,
      update(node) {
        syncEmbedContent(dom, node.attrs);
        return true;
      },
    };
  },
})();
