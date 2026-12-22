// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { FileApiError, type FileSummary, fileUrl, uploadFileForPage } from "../src/api/files.js";
import { stubAppFetch, stubJsonResponse } from "./support.js";

const ISO_DATE = "2026-12-23T10:00:00.000Z";
const NETWORK_MESSAGE = "Could not reach the server. Check your connection and try again.";
const INVALID_RESPONSE_MESSAGE = "The server returned an unexpected response.";

function makeFileSummary(overrides: Partial<FileSummary> = {}): FileSummary {
  return {
    id: "file-1",
    workspaceId: "workspace-test",
    pageId: "page-test",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
    checksum: "checksum-abc",
    createdBy: "user-owner",
    createdAt: ISO_DATE,
    updatedAt: ISO_DATE,
    ...overrides,
  };
}

function okUpload(summary: FileSummary = makeFileSummary()) {
  return stubAppFetch({
    overrides: {
      "POST /api/files": () => stubJsonResponse({ file: summary }, 201),
    },
  });
}

function standardError(status: number, code: string, message: string, requestId = "req-1") {
  return stubJsonResponse(
    { object: "error", status, code, message, request_id: requestId },
    status,
  );
}

async function expectFileError(promise: Promise<unknown>): Promise<FileApiError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(FileApiError);
  return caught as FileApiError;
}

describe("uploadFileForPage request shape", () => {
  it("posts the raw file to the encoded query URL with same-origin cookie credentials", async () => {
    const summary = makeFileSummary({ id: "file-id-1" });
    const stub = okUpload(summary);
    localStorage.clear();
    sessionStorage.clear();
    const name = '보고서 "최종".pdf';
    const file = new File(["%PDF-bytes"], name, { type: "application/pdf" });

    const result = await uploadFileForPage(file, "page/one & two");

    expect(result).toEqual(summary);
    expect(stub.calls).toHaveLength(1);
    const call = stub.calls[0];
    if (!call) throw new Error("expected one upload call");
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/api/files");
    expect(call.search).toBe(
      `?name=${encodeURIComponent(name)}&pageId=${encodeURIComponent("page/one & two")}`,
    );
    expect(new URLSearchParams(call.search).get("name")).toBe(name);
    expect(new URLSearchParams(call.search).get("pageId")).toBe("page/one & two");
    expect(call.search).not.toContain(name);
    expect(call.body).toBe(file);
    expect(call.headers["content-type"]).toBe("application/pdf");
    expect(call.headers.accept).toBe("application/json");
    expect(call.headers.authorization).toBeUndefined();
    expect(call.credentials).toBe("same-origin");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("builds same-origin encoded file URLs and rejects empty ids", () => {
    expect(fileUrl("file-id-1")).toBe("/api/files/file-id-1");
    expect(fileUrl("file/id with space")).toBe("/api/files/file%2Fid%20with%20space");
    for (const invalid of ["", "   "]) {
      let caught: unknown;
      try {
        fileUrl(invalid);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FileApiError);
      expect(caught).toMatchObject({
        kind: "validation",
        status: null,
        code: "invalid_request",
      });
    }
  });
});

describe("uploadFileForPage input handling", () => {
  it("falls back to name=file and application/octet-stream for blank metadata", async () => {
    const stub = okUpload();
    const blankName = new File(["bytes"], "   ", { type: "" });

    await uploadFileForPage(blankName, "page-test");

    expect(stub.calls).toHaveLength(1);
    const call = stub.calls[0];
    if (!call) throw new Error("expected one upload call");
    expect(new URLSearchParams(call.search).get("name")).toBe("file");
    expect(call.headers["content-type"]).toBe("application/octet-stream");
    expect(call.body).toBe(blankName);
  });

  it("rejects invalid page ids and non-File input without calling fetch", async () => {
    const stub = okUpload();
    const file = new File(["bytes"], "a.txt", { type: "text/plain" });

    for (const pageId of ["", "   "]) {
      const error = await expectFileError(uploadFileForPage(file, pageId));
      expect(error.kind).toBe("validation");
      expect(error.status).toBeNull();
      expect(error.code).toBe("invalid_request");
      expect(error.message).toBe("A page is required to upload a file.");
    }

    for (const input of [null, {}, { name: 1, type: "text/plain", size: 1 }]) {
      const error = await expectFileError(uploadFileForPage(input as unknown as File, "page-test"));
      expect(error.kind).toBe("validation");
      expect(error.status).toBeNull();
      expect(error.code).toBe("invalid_request");
      expect(error.message).toBe("Choose a file to upload.");
    }

    expect(stub.calls).toHaveLength(0);
  });
});

describe("uploadFileForPage response parsing", () => {
  it("returns exactly the ten public fields, dropping unknown properties", async () => {
    const summary = makeFileSummary({ pageId: null, createdBy: null });
    const body = {
      ...summary,
      storageKey: "secret/storage-key",
      workspacePath: "/tmp/files/secret",
    };
    stubAppFetch({
      overrides: {
        "POST /api/files": () => stubJsonResponse({ file: body }, 201),
      },
    });

    const result = await uploadFileForPage(
      new File(["bytes"], "a.txt", { type: "text/plain" }),
      "page-test",
    );

    expect(result).toEqual(summary);
    expect(Object.keys(result).sort()).toEqual(
      [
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
      ].sort(),
    );
    expect("storageKey" in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("rejects missing or malformed file summaries as invalid-response", async () => {
    const file = new File(["bytes"], "a.txt", { type: "text/plain" });
    const base = makeFileSummary();
    const cases: Array<{ name: string; body: () => Response }> = [
      { name: "missing file", body: () => stubJsonResponse({}, 201) },
      { name: "non-object file", body: () => stubJsonResponse({ file: null }, 201) },
      {
        name: "missing id",
        body: () => stubJsonResponse({ file: { ...base, id: "" } }, 201),
      },
      {
        name: "wrong workspace",
        body: () => stubJsonResponse({ file: { ...base, workspaceId: 7 } }, 201),
      },
      {
        name: "wrong pageId",
        body: () => stubJsonResponse({ file: { ...base, pageId: 3 } }, 201),
      },
      {
        name: "blank name",
        body: () => stubJsonResponse({ file: { ...base, name: "  " } }, 201),
      },
      {
        name: "empty mime",
        body: () => stubJsonResponse({ file: { ...base, mimeType: "" } }, 201),
      },
      {
        name: "empty checksum",
        body: () => stubJsonResponse({ file: { ...base, checksum: "" } }, 201),
      },
      {
        name: "wrong createdBy",
        body: () => stubJsonResponse({ file: { ...base, createdBy: 5 } }, 201),
      },
      {
        name: "negative size",
        body: () => stubJsonResponse({ file: { ...base, sizeBytes: -1 } }, 201),
      },
      {
        name: "fractional size",
        body: () => stubJsonResponse({ file: { ...base, sizeBytes: 1.5 } }, 201),
      },
      {
        name: "string size",
        body: () => stubJsonResponse({ file: { ...base, sizeBytes: "12" } }, 201),
      },
      {
        name: "invalid createdAt",
        body: () => stubJsonResponse({ file: { ...base, createdAt: "yesterday" } }, 201),
      },
      {
        name: "invalid updatedAt",
        body: () => stubJsonResponse({ file: { ...base, updatedAt: "2026-12-23" } }, 201),
      },
      {
        name: "non-json success body",
        body: () =>
          new Response("rawsecret non-json body", {
            status: 201,
            headers: { "content-type": "application/json" },
          }),
      },
    ];

    for (const testCase of cases) {
      stubAppFetch({
        overrides: {
          "POST /api/files": testCase.body,
        },
      });
      let caught: unknown;
      try {
        await uploadFileForPage(file, "page-test");
      } catch (error) {
        caught = error;
      }
      expect(caught, testCase.name).toBeInstanceOf(FileApiError);
      expect(caught, testCase.name).toMatchObject({
        kind: "invalid-response",
        status: 201,
        code: "invalid_response",
        message: INVALID_RESPONSE_MESSAGE,
      });
      expect((caught as Error).message, testCase.name).not.toContain("rawsecret");
    }
  });
});

describe("uploadFileForPage HTTP errors", () => {
  it("maps standard error bodies to safe typed HTTP errors", async () => {
    const file = new File(["bytes"], "a.txt", { type: "text/plain" });
    const cases = [
      { status: 400, code: "validation_error", message: "Invalid upload request." },
      { status: 401, code: "unauthorized", message: "Authentication required." },
      {
        status: 403,
        code: "restricted_resource",
        message: "You do not have permission to perform this action.",
      },
      { status: 413, code: "validation_error", message: "File is too large." },
      { status: 500, code: "internal_error", message: "Something went wrong." },
    ];

    for (const entry of cases) {
      const stub = stubAppFetch({
        overrides: {
          "POST /api/files": () =>
            standardError(entry.status, entry.code, entry.message, "req-upload"),
        },
      });
      const error = await expectFileError(uploadFileForPage(file, "page-test"));
      expect(error.kind).toBe("http");
      expect(error.status).toBe(entry.status);
      expect(error.code).toBe(entry.code);
      expect(error.message).toBe(entry.message);
      expect(error.requestId).toBe("req-upload");
      expect(stub.calls).toHaveLength(1);
    }
  });

  it("falls back to a status-only error for non-standard error bodies", async () => {
    const file = new File(["bytes"], "a.txt", { type: "text/plain" });
    const responses: Array<{ status: number; response: () => Response }> = [
      {
        status: 500,
        response: () => stubJsonResponse({ message: "raw secret json" }, 500),
      },
      {
        status: 500,
        response: () =>
          stubJsonResponse({ object: "error", status: 500, code: "", message: "x" }, 500),
      },
      {
        status: 502,
        response: () =>
          new Response("raw secret html", {
            status: 502,
            headers: { "content-type": "text/html" },
          }),
      },
    ];

    for (const entry of responses) {
      stubAppFetch({
        overrides: {
          "POST /api/files": entry.response,
        },
      });
      const error = await expectFileError(uploadFileForPage(file, "page-test"));
      expect(error.kind).toBe("http");
      expect(error.code).toBe("http_error");
      expect(error.status).toBe(entry.status);
      expect(error.message).toBe(`The request failed with status ${entry.status}.`);
      expect(error.message).not.toContain("raw secret");
    }
  });
});

describe("uploadFileForPage network and abort handling", () => {
  it("maps fetch failures to a fixed network error without raw exception text", async () => {
    const stub = stubAppFetch({
      overrides: {
        "POST /api/files": () => {
          throw new TypeError("raw network secret sql");
        },
      },
    });

    const error = await expectFileError(
      uploadFileForPage(new File(["bytes"], "a.txt", { type: "text/plain" }), "page-test"),
    );

    expect(stub.calls).toHaveLength(1);
    expect(error.kind).toBe("network");
    expect(error.status).toBeNull();
    expect(error.code).toBe("network_error");
    expect(error.message).toBe(NETWORK_MESSAGE);
    expect(error.message).not.toContain("raw");
  });

  it("forwards AbortSignal and maps aborts to a safe cancelled error", async () => {
    let receivedSignal: AbortSignal | null | undefined;
    const stub = stubAppFetch({
      overrides: {
        "POST /api/files": (call) => {
          receivedSignal = call.signal;
          return new Promise<Response>((_resolve, reject) => {
            const rejectAbort = () => {
              reject(new DOMException("raw abort secret", "AbortError"));
            };
            if (call.signal?.aborted) {
              rejectAbort();
              return;
            }
            call.signal?.addEventListener("abort", rejectAbort);
          });
        },
      },
    });
    const controller = new AbortController();
    const pending = uploadFileForPage(
      new File(["bytes"], "a.txt", { type: "text/plain" }),
      "page-test",
      controller.signal,
    );

    expect(receivedSignal).toBe(controller.signal);
    controller.abort();
    const error = await expectFileError(pending);

    expect(stub.calls).toHaveLength(1);
    expect(error.kind).toBe("network");
    expect(error.status).toBeNull();
    expect(error.code).toBe("aborted");
    expect(error.message).toBe("The upload was cancelled.");
    expect(error.message).not.toContain("raw");
  });

  it("maps a thrown AbortError to the same cancelled error", async () => {
    stubAppFetch({
      overrides: {
        "POST /api/files": () => {
          throw new DOMException("raw abort secret", "AbortError");
        },
      },
    });

    const error = await expectFileError(
      uploadFileForPage(new File(["bytes"], "a.txt", { type: "text/plain" }), "page-test"),
    );

    expect(error.kind).toBe("network");
    expect(error.code).toBe("aborted");
    expect(error.message).toBe("The upload was cancelled.");
  });
});
