import { createHash } from "node:crypto";
import {
  type BrowserContext,
  expect,
  type Page,
  type Response as PlaywrightResponse,
  test,
} from "@playwright/test";
import { type CollabServer, removeServerDir, startCollabServer } from "./collabServer.js";

interface BlockNode {
  id: string;
  type: string;
  props?: Record<string, unknown>;
  children?: BlockNode[];
}

interface TestEditor {
  document: BlockNode[];
  uploadFile?: (file: File) => Promise<string | Record<string, unknown>>;
  insertBlocks: (
    blocks: Array<{ type: string; props?: Record<string, unknown> }>,
    referenceBlock: string,
    placement?: string,
  ) => BlockNode[];
  setTextCursorPosition?: (block: string, position?: string) => void;
  focus?: () => void;
}

interface EditorWindow extends Window {
  __ooEditor?: { editor: TestEditor; doc: unknown };
  __pwned?: number;
}

interface UploadedBlock {
  type: string;
  url: string;
  name: string;
}

interface FileFetchResult {
  status: number;
  headers: Record<string, string>;
  bytes: number[];
}

interface UploadFixture {
  name: string;
  mimeType: string;
  bytes: Buffer;
}

const OWNER_EMAIL = "upload-owner@example.com";
const OWNER_NAME = "Upload Owner";
const OWNER_PASSWORD = "upload-owner-password-123";
const WORKSPACE_NAME = "Upload Workspace";

const IMAGE_NAME = "diagram 보고서.png";
const PDF_NAME = "report.pdf";
const WAV_NAME = "tone.wav";
const WEBM_NAME = "clip.webm";
const TEXT_NAME = "notes.txt";
const HTML_NAME = "page.html";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SUMMARY_KEYS = [
  "checksum",
  "createdAt",
  "createdBy",
  "id",
  "mimeType",
  "name",
  "pageId",
  "sizeBytes",
  "updatedAt",
  "workspaceId",
];

/** Valid 1x1 PNG. */
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** Valid 16x16 black VP8 WebM video. */
const WEBM_BYTES = Buffer.from(
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAHpEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggElTbuMU6uEHFO7a1OsggHT7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjIuMTIuMTAxV0GNTGF2ZjYyLjEyLjEwMUSJiEBEAAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYjLgV1xGiETYpyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAJiWgDgkLCBELqBEJqBAlWwhFW5gQESVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjIuMTIuMTAxc3PWY8CLY8WIy4FdcRohE2JnyKFFo4dFTkNPREVSRIeUTGF2YzYyLjI4LjEwMSBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjA0MDAwMDAwMAAfQ7Z1qOeBAKOjgQAAgBACAJ0BKhAAEAAARwiFhYiFhIgCAgAMDWAA/v+rUIAcU7trkbuPs4EAt4r3gQHxggGm8IED",
  "base64",
);

const PDF_BYTES = Buffer.from(
  `%PDF-1.1
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>
endobj
trailer
<< /Root 1 0 R >>
%%EOF
`,
  "latin1",
);

const TEXT_BYTES = Buffer.from("Uploaded notes\n", "utf8");
const HTML_BYTES = Buffer.from(
  "<!doctype html><html><body><script>window.top.__pwned = 1</script>active</body></html>",
  "utf8",
);

function makeWavBytes(): Buffer {
  const sampleRate = 8000;
  const samples = 800;
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

const WAV_BYTES = makeWavBytes();

let server: CollabServer | undefined;

function currentServer(): CollabServer {
  if (!server) {
    throw new Error("upload server was not started");
  }
  return server;
}

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => {
    errors.push(`pageerror: ${error.message}`);
  });
  return errors;
}

function unexpectedErrors(errors: string[]): string[] {
  return errors.filter((message) => {
    if (message.startsWith("pageerror:")) return true;
    return !/^console: Failed to load resource: .*\b(401|403)\b/.test(message);
  });
}

function flattenBlocks(blocks: BlockNode[]): BlockNode[] {
  return blocks.flatMap((block) => [block, ...flattenBlocks(block.children ?? [])]);
}

async function getDocument(page: Page): Promise<BlockNode[]> {
  return page.evaluate(() => {
    const editor = (window as unknown as EditorWindow).__ooEditor?.editor;
    if (!editor) throw new Error("window.__ooEditor.editor is missing");
    return editor.document;
  });
}

function uploadedBlocks(blocks: BlockNode[]): UploadedBlock[] {
  return flattenBlocks(blocks)
    .filter((block) => ["image", "audio", "video", "file"].includes(block.type))
    .map((block) => ({
      type: block.type,
      url: typeof block.props?.url === "string" ? block.props.url : "",
      name: typeof block.props?.name === "string" ? block.props.name : "",
    }));
}

async function waitForEditor(page: Page): Promise<void> {
  await expect(page.locator(".bn-editor")).toBeVisible({ timeout: 20_000 });
  await page.waitForFunction(() => Boolean((window as unknown as EditorWindow).__ooEditor));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible({ timeout: 20_000 });
}

async function closeFilePanelIfOpen(page: Page): Promise<void> {
  const input = page.locator('[data-test="upload-input"]');
  if (await input.isVisible()) {
    await page.keyboard.press("Escape");
    await expect(input).toBeHidden();
  }
}

async function insertViaSlashMenu(page: Page, query: string, optionName: RegExp): Promise<void> {
  await page.keyboard.type(`/${query}`);
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  const option = menu.getByRole("option", { name: optionName });
  await expect(option).toBeVisible();
  await option.click();
}

async function uploadThroughBlockUi(
  page: Page,
  blockType: string,
  fixture: UploadFixture,
): Promise<PlaywrightResponse> {
  const addButton = page
    .locator(`.bn-block-content[data-content-type="${blockType}"] .bn-add-file-button`)
    .last();
  await expect(addButton).toBeVisible();
  await addButton.click();
  const input = page.locator('[data-test="upload-input"]');
  await expect(input).toBeVisible();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/files",
  );
  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), input.click()]);
  await fileChooser.setFiles({
    name: fixture.name,
    mimeType: fixture.mimeType,
    buffer: fixture.bytes,
  });
  const response = await responsePromise;
  await closeFilePanelIfOpen(page);
  return response;
}

async function appendParagraphAndFocus(page: Page): Promise<void> {
  await page.evaluate(() => {
    const editor = (window as unknown as EditorWindow).__ooEditor?.editor;
    if (!editor) throw new Error("window.__ooEditor.editor is missing");
    const reference = editor.document.at(-1);
    if (!reference) throw new Error("document has no blocks");
    const inserted = editor.insertBlocks([{ type: "paragraph" }], reference.id, "after");
    const blockId = inserted[0]?.id;
    if (!blockId) throw new Error("paragraph block was not inserted");
    editor.setTextCursorPosition?.(blockId, "start");
    editor.focus?.();
  });
}

async function appendBlock(
  page: Page,
  type: "audio" | "video" | "file",
  props: { url: string; name: string },
): Promise<void> {
  await page.evaluate(
    ({ blockType, blockProps }) => {
      const editor = (window as unknown as EditorWindow).__ooEditor?.editor;
      if (!editor) throw new Error("window.__ooEditor.editor is missing");
      const reference = editor.document.at(-1);
      if (!reference) throw new Error("document has no blocks");
      const inserted = editor.insertBlocks(
        [{ type: blockType, props: blockProps }],
        reference.id,
        "after",
      );
      if (inserted.length === 0) throw new Error("block was not inserted");
    },
    { blockType: type, blockProps: props },
  );
}

async function uploadThroughEditorApi(
  page: Page,
  fixture: UploadFixture,
): Promise<{ uploadedUrl: string; response: PlaywrightResponse }> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/files",
  );
  const uploadedUrl = await page.evaluate(
    async ({ name, mimeType, bytes }) => {
      const editor = (window as unknown as EditorWindow).__ooEditor?.editor;
      if (!editor?.uploadFile) throw new Error("window.__ooEditor.editor.uploadFile is missing");
      const file = new File([new Uint8Array(bytes)], name, { type: mimeType });
      const result = await editor.uploadFile(file);
      if (typeof result !== "string") throw new Error("uploadFile did not resolve to a URL");
      return result;
    },
    { name: fixture.name, mimeType: fixture.mimeType, bytes: Array.from(fixture.bytes) },
  );
  const response = await responsePromise;
  return { uploadedUrl, response };
}

async function fetchFileInPage(page: Page, filePath: string): Promise<FileFetchResult> {
  return page.evaluate(async (path) => {
    const response = await fetch(path, { credentials: "same-origin" });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      bytes: Array.from(bytes),
    };
  }, filePath);
}

function inlineDisposition(name: string): string {
  return `inline; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function expectServeHeaders(
  result: FileFetchResult,
  expected: {
    contentType: string;
    disposition: string;
    bytes: Buffer;
  },
): void {
  expect(result.status).toBe(200);
  expect(result.headers["content-type"]).toBe(expected.contentType);
  expect(result.headers["content-disposition"]).toBe(expected.disposition);
  expect(result.headers["x-content-type-options"]).toBe("nosniff");
  expect(result.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
  expect(result.headers["cache-control"]).toBe("private, no-store");
  expect(result.headers["content-length"]).toBe(String(expected.bytes.length));
  expect(Buffer.from(result.bytes).equals(expected.bytes)).toBe(true);
}

function expectUploadRequest(
  response: PlaywrightResponse,
  expected: {
    baseURL: string;
    name: string;
    mimeType: string;
    pageId: string;
    bytes: Buffer;
  },
): void {
  expect(response.status()).toBe(201);
  const request = response.request();
  expect(request.method()).toBe("POST");
  const url = new URL(request.url());
  expect(url.origin).toBe(expected.baseURL);
  expect(url.pathname).toBe("/api/files");
  expect(url.searchParams.get("name")).toBe(expected.name);
  expect(url.searchParams.get("pageId")).toBe(expected.pageId);
  expect(url.search).toContain(`name=${encodeURIComponent(expected.name)}`);
  if (encodeURIComponent(expected.name) !== expected.name) {
    expect(url.search).not.toContain(`name=${expected.name}`);
  }
  const headers = request.headers();
  expect(headers["content-type"]).toBe(expected.mimeType);
  expect(headers.accept).toBe("application/json");
  expect(headers.authorization).toBeUndefined();
  const body = request.postDataBuffer();
  if (body !== null) {
    expect(body.equals(expected.bytes)).toBe(true);
  }
}

async function expectUploadSummary(
  response: PlaywrightResponse,
  expected: {
    name: string;
    mimeType: string;
    pageId: string;
    sizeBytes: number;
    bytes?: Buffer;
    uploadedUrl: string;
  },
): Promise<void> {
  const body = (await response.json()) as { file: Record<string, unknown> };
  const file = body.file;
  expect(file).toBeTruthy();
  expect(Object.keys(file).sort()).toEqual(SUMMARY_KEYS);
  expect("storageKey" in file).toBe(false);
  expect(file.name).toBe(expected.name);
  expect(file.mimeType).toBe(expected.mimeType);
  expect(file.pageId).toBe(expected.pageId);
  expect(file.sizeBytes).toBe(expected.sizeBytes);
  expect(typeof file.id).toBe("string");
  expect(file.id).toMatch(UUID_PATTERN);
  expect(typeof file.workspaceId).toBe("string");
  expect(typeof file.checksum).toBe("string");
  expect(typeof file.createdAt).toBe("string");
  expect(typeof file.updatedAt).toBe("string");
  if (expected.bytes !== undefined) {
    const checksum = createHash("sha256").update(expected.bytes).digest("hex");
    expect(file.checksum).toBe(checksum);
  }
  expect(expected.uploadedUrl).toBe(`/api/files/${file.id}`);
}

test.describe("authenticated file uploads", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    server = await startCollabServer();
  });

  test.afterAll(async () => {
    const active = server;
    server = undefined;
    if (active) {
      await active.stop();
      await removeServerDir(active.root);
    }
  });

  test("BlockNote media/file blocks upload through /api/files and persist", async ({ browser }) => {
    const active = currentServer();
    const baseURL = active.baseURL;
    const contexts: BrowserContext[] = [];
    const tracked: Array<{ page: Page; errors: string[] }> = [];
    try {
      const ownerContext = await browser.newContext({ baseURL });
      contexts.push(ownerContext);
      const owner = await ownerContext.newPage();
      const ownerErrors = trackErrors(owner);
      tracked.push({ page: owner, errors: ownerErrors });

      await owner.goto(`${baseURL}/`);
      await owner.waitForURL((url) => url.pathname === "/setup");
      await expect(owner.getByRole("heading", { name: "Set up your workspace" })).toBeVisible();
      await owner.getByLabel("Email", { exact: true }).fill(OWNER_EMAIL);
      await owner.getByLabel("Name", { exact: true }).fill(OWNER_NAME);
      await owner.getByLabel("Password", { exact: true }).fill(OWNER_PASSWORD);
      await owner.getByLabel("Workspace name", { exact: true }).fill(WORKSPACE_NAME);
      await owner.getByRole("button", { name: "Create owner account", exact: true }).click();
      await owner.waitForURL((url) => url.pathname === "/");
      await expect(owner.getByRole("heading", { name: "Home" })).toBeVisible();
      await expect(owner.locator("[data-drop-root]")).toBeVisible();

      await owner.getByRole("button", { name: "New page", exact: true }).click();
      await owner.waitForURL(/\/p\/[0-9a-f-]+$/);
      const pageId = new URL(owner.url()).pathname.split("/").pop() ?? "";
      expect(pageId).toMatch(UUID_PATTERN);
      await expect(owner.getByLabel("Page title")).toBeVisible();
      await waitForEditor(owner);

      // 1. Real BlockNote UI: slash menu Image block + upload input (image/png).
      await owner.locator(".bn-editor").click();
      await insertViaSlashMenu(owner, "image", /Image/);
      const imageResponse = await uploadThroughBlockUi(owner, "image", {
        name: IMAGE_NAME,
        mimeType: "image/png",
        bytes: PNG_BYTES,
      });
      expectUploadRequest(imageResponse, {
        baseURL,
        name: IMAGE_NAME,
        mimeType: "image/png",
        pageId,
        bytes: PNG_BYTES,
      });
      const imageUrl = await imageResponse
        .json()
        .then((body: { file: { id: string } }) => `/api/files/${body.file.id}`);
      await expectUploadSummary(imageResponse, {
        name: IMAGE_NAME,
        mimeType: "image/png",
        pageId,
        sizeBytes: PNG_BYTES.length,
        bytes: PNG_BYTES,
        uploadedUrl: imageUrl,
      });
      await expect
        .poll(async () => uploadedBlocks(await getDocument(owner)), { timeout: 15_000 })
        .toEqual([{ type: "image", url: imageUrl, name: IMAGE_NAME }]);
      await expect
        .poll(
          async () =>
            owner.evaluate(() => {
              const img = document.querySelector<HTMLImageElement>(".bn-editor img");
              if (!img) return null;
              return {
                src: img.getAttribute("src"),
                pathname: new URL(img.src).pathname,
                naturalWidth: img.naturalWidth,
              };
            }),
          { timeout: 15_000 },
        )
        .toEqual({ src: imageUrl, pathname: imageUrl, naturalWidth: 1 });
      expectServeHeaders(await fetchFileInPage(owner, imageUrl), {
        contentType: "image/png",
        disposition: inlineDisposition(IMAGE_NAME),
        bytes: PNG_BYTES,
      });

      // 2. Real BlockNote UI: slash menu File block + upload input (PDF).
      await appendParagraphAndFocus(owner);
      await insertViaSlashMenu(owner, "file", /File/);
      const pdfResponse = await uploadThroughBlockUi(owner, "file", {
        name: PDF_NAME,
        mimeType: "application/pdf",
        bytes: PDF_BYTES,
      });
      expectUploadRequest(pdfResponse, {
        baseURL,
        name: PDF_NAME,
        mimeType: "application/pdf",
        pageId,
        bytes: PDF_BYTES,
      });
      const pdfUrl = await pdfResponse
        .json()
        .then((body: { file: { id: string } }) => `/api/files/${body.file.id}`);
      await expectUploadSummary(pdfResponse, {
        name: PDF_NAME,
        mimeType: "application/pdf",
        pageId,
        sizeBytes: PDF_BYTES.length,
        bytes: PDF_BYTES,
        uploadedUrl: pdfUrl,
      });
      await expect
        .poll(async () => uploadedBlocks(await getDocument(owner)), { timeout: 15_000 })
        .toEqual([
          { type: "image", url: imageUrl, name: IMAGE_NAME },
          { type: "file", url: pdfUrl, name: PDF_NAME },
        ]);
      expectServeHeaders(await fetchFileInPage(owner, pdfUrl), {
        contentType: "application/pdf",
        disposition: inlineDisposition(PDF_NAME),
        bytes: PDF_BYTES,
      });

      // 3. Public editor.uploadFile API fallback for audio, video, text file and active type.
      const wavFixture: UploadFixture = { name: WAV_NAME, mimeType: "audio/wav", bytes: WAV_BYTES };
      const wavUpload = await uploadThroughEditorApi(owner, wavFixture);
      expectUploadRequest(wavUpload.response, {
        baseURL,
        name: WAV_NAME,
        mimeType: "audio/wav",
        pageId,
        bytes: WAV_BYTES,
      });
      await expectUploadSummary(wavUpload.response, {
        name: WAV_NAME,
        mimeType: "audio/wav",
        pageId,
        sizeBytes: WAV_BYTES.length,
        bytes: WAV_BYTES,
        uploadedUrl: wavUpload.uploadedUrl,
      });
      await appendBlock(owner, "audio", { url: wavUpload.uploadedUrl, name: WAV_NAME });
      expectServeHeaders(await fetchFileInPage(owner, wavUpload.uploadedUrl), {
        contentType: "audio/wav",
        disposition: inlineDisposition(WAV_NAME),
        bytes: WAV_BYTES,
      });

      const webmFixture: UploadFixture = {
        name: WEBM_NAME,
        mimeType: "video/webm",
        bytes: WEBM_BYTES,
      };
      const webmUpload = await uploadThroughEditorApi(owner, webmFixture);
      expectUploadRequest(webmUpload.response, {
        baseURL,
        name: WEBM_NAME,
        mimeType: "video/webm",
        pageId,
        bytes: WEBM_BYTES,
      });
      await expectUploadSummary(webmUpload.response, {
        name: WEBM_NAME,
        mimeType: "video/webm",
        pageId,
        sizeBytes: WEBM_BYTES.length,
        bytes: WEBM_BYTES,
        uploadedUrl: webmUpload.uploadedUrl,
      });
      await appendBlock(owner, "video", { url: webmUpload.uploadedUrl, name: WEBM_NAME });
      expectServeHeaders(await fetchFileInPage(owner, webmUpload.uploadedUrl), {
        contentType: "video/webm",
        disposition: inlineDisposition(WEBM_NAME),
        bytes: WEBM_BYTES,
      });

      const textFixture: UploadFixture = {
        name: TEXT_NAME,
        mimeType: "text/plain",
        bytes: TEXT_BYTES,
      };
      const textUpload = await uploadThroughEditorApi(owner, textFixture);
      expectUploadRequest(textUpload.response, {
        baseURL,
        name: TEXT_NAME,
        mimeType: "text/plain",
        pageId,
        bytes: TEXT_BYTES,
      });
      await expectUploadSummary(textUpload.response, {
        name: TEXT_NAME,
        mimeType: "text/plain",
        pageId,
        sizeBytes: TEXT_BYTES.length,
        bytes: TEXT_BYTES,
        uploadedUrl: textUpload.uploadedUrl,
      });
      await appendBlock(owner, "file", { url: textUpload.uploadedUrl, name: TEXT_NAME });
      expectServeHeaders(await fetchFileInPage(owner, textUpload.uploadedUrl), {
        contentType: "text/plain",
        disposition: inlineDisposition(TEXT_NAME),
        bytes: TEXT_BYTES,
      });

      const htmlFixture: UploadFixture = {
        name: HTML_NAME,
        mimeType: "text/html",
        bytes: HTML_BYTES,
      };
      const htmlUpload = await uploadThroughEditorApi(owner, htmlFixture);
      expectUploadRequest(htmlUpload.response, {
        baseURL,
        name: HTML_NAME,
        mimeType: "text/html",
        pageId,
        bytes: HTML_BYTES,
      });
      await expectUploadSummary(htmlUpload.response, {
        name: HTML_NAME,
        mimeType: "text/html",
        pageId,
        sizeBytes: HTML_BYTES.length,
        bytes: HTML_BYTES,
        uploadedUrl: htmlUpload.uploadedUrl,
      });
      await appendBlock(owner, "file", { url: htmlUpload.uploadedUrl, name: HTML_NAME });
      expectServeHeaders(await fetchFileInPage(owner, htmlUpload.uploadedUrl), {
        contentType: "application/octet-stream",
        disposition: `attachment; filename*=UTF-8''${HTML_NAME}`,
        bytes: HTML_BYTES,
      });

      const expectedBlocks: UploadedBlock[] = [
        { type: "image", url: imageUrl, name: IMAGE_NAME },
        { type: "file", url: pdfUrl, name: PDF_NAME },
        { type: "audio", url: wavUpload.uploadedUrl, name: WAV_NAME },
        { type: "video", url: webmUpload.uploadedUrl, name: WEBM_NAME },
        { type: "file", url: textUpload.uploadedUrl, name: TEXT_NAME },
        { type: "file", url: htmlUpload.uploadedUrl, name: HTML_NAME },
      ];
      await expect
        .poll(async () => uploadedBlocks(await getDocument(owner)), { timeout: 15_000 })
        .toEqual(expectedBlocks);
      expect(
        await owner.evaluate(() => (window as unknown as EditorWindow).__pwned),
      ).toBeUndefined();

      // 4. Reload: Yjs/projection round trip keeps every uploaded block URL.
      await owner.reload();
      await waitForEditor(owner);
      await expect
        .poll(async () => uploadedBlocks(await getDocument(owner)), { timeout: 20_000 })
        .toEqual(expectedBlocks);
      await expect
        .poll(
          async () =>
            owner.evaluate(() => {
              const img = document.querySelector<HTMLImageElement>(".bn-editor img");
              if (!img) return null;
              return {
                src: img.getAttribute("src"),
                pathname: new URL(img.src).pathname,
                naturalWidth: img.naturalWidth,
              };
            }),
          { timeout: 20_000 },
        )
        .toEqual({ src: imageUrl, pathname: imageUrl, naturalWidth: 1 });
      expectServeHeaders(await fetchFileInPage(owner, imageUrl), {
        contentType: "image/png",
        disposition: inlineDisposition(IMAGE_NAME),
        bytes: PNG_BYTES,
      });
      expect(unexpectedErrors(ownerErrors)).toEqual([]);

      // 5. Anonymous access is denied with the standard error body.
      const anonymousContext = await browser.newContext({ baseURL });
      contexts.push(anonymousContext);
      const anonymous = await anonymousContext.newPage();
      const anonymousErrors = trackErrors(anonymous);
      tracked.push({ page: anonymous, errors: anonymousErrors });
      await anonymous.goto(`${baseURL}/sign-in`);
      await expect(anonymous.getByRole("heading", { name: "Sign in" })).toBeVisible();
      const anonymousResult = await anonymous.evaluate(async (fileUrl) => {
        const response = await fetch(fileUrl, { credentials: "same-origin" });
        const text = await response.text();
        return {
          status: response.status,
          contentType: response.headers.get("content-type"),
          body: JSON.parse(text) as {
            object?: unknown;
            status?: unknown;
            code?: unknown;
            request_id?: unknown;
          },
        };
      }, imageUrl);
      expect(anonymousResult.status).toBe(401);
      expect(anonymousResult.contentType).toContain("application/json");
      expect(anonymousResult.body.object).toBe("error");
      expect(anonymousResult.body.status).toBe(401);
      expect(anonymousResult.body.code).toBe("unauthorized");
      expect(typeof anonymousResult.body.request_id).toBe("string");
      expect(unexpectedErrors(anonymousErrors)).toEqual([]);
    } finally {
      for (const context of contexts) {
        await context.close();
      }
    }
  });
});
