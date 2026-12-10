import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  uploadStored,
  downloadStored,
  downloadStoredToDisk,
  burnStored,
  deleteStored,
  previewStored,
} from "../src/lib/store-transfer";
import { blobToBytes, buildChunkAAD, packFrame, FileMetadata } from "../src/lib/chunker";
import {
  bytesToBase64,
  deriveStoredAesKey,
  encryptChunk,
  generateIV,
  randomBytes,
  sha256Base64Url,
} from "../src/lib/crypto";

/**
 * Store-and-forward round trip. We mock the Worker's /api/store endpoints with
 * an in-memory store so we can prove: upload encrypts → download with the SAME
 * link secret decrypts exactly, and a WRONG link secret/passphrase fails.
 */

interface Slot {
  token: string;
  parts: Map<number, Uint8Array>;
  body?: Uint8Array;
  manifest?: string;
  size: number;
  expiresAt: number;
  uploaded: boolean;
  burn: boolean;
  burnHash?: string;
}

function installFetchMock(opts: { failComplete?: boolean } = {}) {
  const slots = new Map<string, Slot>();
  const deleted: string[] = [];
  let counter = 0;

  const mock = vi.fn(async (input: any, init: any = {}) => {
    const url = String(input);
    const method = (init.method || "GET").toUpperCase();
    // Strip origin AND query string for route matching.
    const path = url.replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "");

    if (path === "/api/store" && method === "POST") {
      const query = new URL(url, "https://x").searchParams;
      const burn = query.get("burn") === "1";
      const burnHash = query.get("burnHash") ?? undefined;
      // Mirrors the Worker: a burn slot must register its burn-token hash.
      if (burn && !burnHash) return textRes("burnHash required", 400);
      if (!query.get("size")) return textRes("size required", 400);
      const id = `store${counter++}aaaaaaaaaaaa`;
      const token = "tok" + id;
      slots.set(id, {
        token,
        parts: new Map(),
        size: 0,
        expiresAt: Date.now() + 86400000,
        uploaded: false,
        burn,
        burnHash,
      });
      return jsonRes({ id, token, partSize: 10 * 1024 * 1024, ttlSeconds: 86400 }, 201);
    }

    const burnMatch = path.match(/^\/api\/store\/([^/]+)\/burn$/);
    if (burnMatch && method === "POST") {
      const slot = slots.get(burnMatch[1]);
      if (!slot) return textRes("Not found", 404);
      const provided = init.headers?.["X-Burn-Token"];
      if (!provided || (await sha256Base64Url(provided)) !== slot.burnHash) {
        return textRes("Forbidden", 403);
      }
      if (slot.burn) slots.delete(burnMatch[1]);
      return jsonRes({ ok: true }, 200);
    }

    const deleteMatch = path.match(/^\/api\/store\/([^/]+)$/);
    if (deleteMatch && method === "DELETE") {
      const slot = slots.get(deleteMatch[1]);
      if (!slot) return textRes("Not found", 404);
      if (init.headers?.["X-Token"] !== slot.token) return textRes("Forbidden", 403);
      slots.delete(deleteMatch[1]);
      deleted.push(deleteMatch[1]);
      return new Response(null, { status: 204 }) as any;
    }

    const partMatch = path.match(/^\/api\/store\/([^/]+)\/parts\/(\d+)$/);
    if (partMatch && method === "PUT") {
      const slot = slots.get(partMatch[1]);
      if (!slot) return textRes("Not found", 404);
      if (init.headers?.["X-Token"] !== slot.token) return textRes("Forbidden", 403);
      const n = parseInt(partMatch[2], 10);
      const bytes = new Uint8Array(init.body as ArrayBuffer);
      if (bytes.byteLength === 0) return textRes("Empty part", 400);
      slot.parts.set(n, bytes);
      return jsonRes({ partNumber: n, etag: `etag-${n}` }, 200);
    }

    const completeMatch = path.match(/^\/api\/store\/([^/]+)\/complete$/);
    if (completeMatch && method === "POST") {
      if (opts.failComplete) return textRes("Boom", 500);
      const slot = slots.get(completeMatch[1]);
      if (!slot) return textRes("Not found", 404);
      if (init.headers?.["X-Token"] !== slot.token) return textRes("Forbidden", 403);
      const payload = JSON.parse(init.body as string) as {
        parts: { partNumber: number; etag: string }[];
        manifest: string;
        size: number;
      };
      // Concatenate parts in order to form the body.
      const ordered = payload.parts
        .map((p) => p.partNumber)
        .sort((a, b) => a - b);
      const total = ordered.reduce((n, pn) => n + (slot.parts.get(pn)?.length ?? 0), 0);
      const body = new Uint8Array(total);
      let off = 0;
      for (const pn of ordered) {
        const part = slot.parts.get(pn)!;
        body.set(part, off);
        off += part.length;
      }
      slot.body = body;
      slot.manifest = payload.manifest;
      slot.size = payload.size;
      slot.uploaded = true;
      return jsonRes({ ok: true }, 200);
    }

    const metaMatch = path.match(/^\/api\/store\/([^/]+)\/meta$/);
    if (metaMatch && method === "GET") {
      const slot = slots.get(metaMatch[1]);
      if (!slot || !slot.uploaded) return textRes("Not found", 404);
      return jsonRes(
        {
          manifest: slot.manifest,
          size: slot.size,
          expiresAt: slot.expiresAt,
          burn: slot.burn,
        },
        200,
      );
    }

    const getMatch = path.match(/^\/api\/store\/([^/]+)$/);
    if (getMatch && method === "GET") {
      const slot = slots.get(getMatch[1]);
      if (!slot || !slot.uploaded || !slot.body) return textRes("Not found", 404);
      const body = slot.body;
      // Provide BOTH arrayBuffer() (in-memory path) and a chunked ReadableStream
      // body (streaming path), so either download method works in tests.
      const makeStream = () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            // Emit in small slices to exercise the de-framer's split handling.
            const step = 7;
            for (let i = 0; i < body.length; i += step) {
              controller.enqueue(body.subarray(i, Math.min(i + step, body.length)));
            }
            controller.close();
          },
        });
      return {
        ok: true,
        status: 200,
        body: makeStream(),
        arrayBuffer: async () =>
          body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
      } as any;
    }

    return textRes("Not found", 404);
  });

  vi.stubGlobal("fetch", mock);
  return Object.assign(slots, { deleted });
}

function jsonRes(obj: unknown, status: number) {
  return { ok: status < 400, status, json: async () => obj } as any;
}
function textRes(body: string, status: number) {
  return { ok: status < 400, status, text: async () => body, json: async () => ({}) } as any;
}

describe("store-and-forward round trip", () => {
  beforeEach(() => {
    installFetchMock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uploads encrypted, then downloads + decrypts the same files", async () => {
    const linkSecret = "test-link-secret-123";
    const salt = randomBytes(16);
    const a = randomBytes(2500);
    const b = randomBytes(300);
    const files = [
      new File([a as BlobPart], "photo.bin", { type: "application/octet-stream" }),
      new File([b as BlobPart], "note.txt", { type: "text/plain" }),
    ];

    const { id } = await uploadStored({
      files,
      linkSecret,
      salt,
      onProgress: () => {},
    });
    expect(id).toBeTruthy();

    const { items } = await downloadStored({ id, linkSecret, onProgress: () => {} });
    expect(items.map((i) => i.meta.name)).toEqual(["photo.bin", "note.txt"]);
    expect(await blobToBytes(items[0].blob!)).toEqual(a);
    expect(await blobToBytes(items[1].blob!)).toEqual(b);
    expect(items[1].meta.mime).toBe("text/plain");
  });

  it("round-trips an empty file without uploading an empty multipart part", async () => {
    const slots = installFetchMock();
    const linkSecret = "empty-file-secret";
    const { id } = await uploadStored({
      files: [new File([], "empty.txt", { type: "text/plain" })],
      linkSecret,
      salt: randomBytes(16),
      onProgress: () => {},
    });

    expect(slots.get(id)?.body?.byteLength).toBeGreaterThan(0);
    const { items } = await downloadStored({ id, linkSecret, onProgress: () => {} });
    expect(items[0].meta.name).toBe("empty.txt");
    expect(items[0].blob?.size).toBe(0);
  });

  it("fails to decrypt with the wrong link secret", async () => {
    const salt = randomBytes(16);
    const data = randomBytes(1000);
    const files = [new File([data as BlobPart], "secret.bin")];

    const { id } = await uploadStored({
      files,
      linkSecret: "correct-secret",
      salt,
      onProgress: () => {},
    });

    await expect(
      downloadStored({ id, linkSecret: "wrong-secret", onProgress: () => {} }),
    ).rejects.toThrow();
  });

  it("requires the matching passphrase when one was set", async () => {
    const salt = randomBytes(16);
    const data = randomBytes(500);
    const files = [new File([data as BlobPart], "x.bin")];

    const { id } = await uploadStored({
      files,
      linkSecret: "s",
      passphrase: "hunter2",
      salt,
      onProgress: () => {},
    });

    await expect(
      downloadStored({ id, linkSecret: "s", passphrase: "wrong", onProgress: () => {} }),
    ).rejects.toThrow();

    const ok = await downloadStored({
      id,
      linkSecret: "s",
      passphrase: "hunter2",
      onProgress: () => {},
    });
    expect(await blobToBytes(ok.items[0].blob!)).toEqual(data);
  });

  it("burn-after-download is DEFERRED: download alone does not burn", async () => {
    const slots = installFetchMock();
    const salt = randomBytes(16);
    const data = randomBytes(800);
    const files = [new File([data as BlobPart], "once.bin")];

    const { id } = await uploadStored({
      files,
      linkSecret: "burn-secret",
      salt,
      burn: true,
      onProgress: () => {},
    });
    expect(slots.has(id)).toBe(true);

    const { items, burn } = await downloadStored({
      id,
      linkSecret: "burn-secret",
      onProgress: () => {},
    });
    expect(await blobToBytes(items[0].blob!)).toEqual(data);
    // The download returns the burn intent but MUST NOT burn yet — the
    // recipient hasn't confirmed a save (e.g. could be an in-app browser that
    // fails to save). Reads stay idempotent so they can retry.
    expect(burn).toBe(true);
    expect(slots.has(id)).toBe(true);
  });

  it("previews names and sizes without downloading or burning", async () => {
    const slots = installFetchMock();
    const files = [
      new File([randomBytes(1200) as BlobPart], "contract.pdf", { type: "application/pdf" }),
      new File([randomBytes(40) as BlobPart], "note.txt", { type: "text/plain" }),
    ];
    const { id } = await uploadStored({
      files,
      linkSecret: "preview-secret",
      salt: randomBytes(16),
      passphrase: "open sesame",
      burn: true,
      onProgress: () => {},
    });
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockClear();

    const preview = await previewStored(id, "preview-secret", "open sesame");
    expect(preview.files).toEqual([
      { name: "contract.pdf", size: 1200, mime: "application/pdf" },
      { name: "note.txt", size: 40, mime: "text/plain" },
    ]);
    expect(preview.totalBytes).toBe(1240);
    expect(preview.burn).toBe(true);
    // Only the manifest was read: no blob download, and the copy is still there.
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.every((u) => u.endsWith("/meta"))).toBe(true);
    expect(slots.has(id)).toBe(true);

    await expect(previewStored(id, "preview-secret", "wrong")).rejects.toThrow(/decrypt/i);
  });

  it("stops an in-memory download when the recipient cancels", async () => {
    installFetchMock();
    const { id } = await uploadStored({
      files: [new File([randomBytes(5000) as BlobPart], "big.bin")],
      linkSecret: "cancel-secret",
      salt: randomBytes(16),
      onProgress: () => {},
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      downloadStored({ id, linkSecret: "cancel-secret", onProgress: () => {}, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
  });

  it("burnStored deletes the slot once the recipient confirms a save", async () => {
    const slots = installFetchMock();
    const salt = randomBytes(16);
    const data = randomBytes(800);
    const files = [new File([data as BlobPart], "once.bin")];

    const { id } = await uploadStored({
      files,
      linkSecret: "burn-secret",
      salt,
      burn: true,
      onProgress: () => {},
    });

    const { items, burn } = await downloadStored({
      id,
      linkSecret: "burn-secret",
      onProgress: () => {},
    });
    expect(await blobToBytes(items[0].blob!)).toEqual(data);
    expect(burn).toBe(true);
    // Re-downloading still works (idempotent) before the save is confirmed.
    const again = await downloadStored({
      id,
      linkSecret: "burn-secret",
      onProgress: () => {},
    });
    expect(await blobToBytes(again.items[0].blob!)).toEqual(data);
    expect(slots.has(id)).toBe(true);

    // A burn with the wrong link secret is refused by the server.
    await burnStored(id, "someone-else");
    expect(slots.has(id)).toBe(true);

    // Now the recipient confirms the save -> burn fires -> slot is gone.
    await burnStored(id, "burn-secret");
    expect(slots.has(id)).toBe(false);
  });

  it("registers a burn-token hash when creating a burn slot", async () => {
    const slots = installFetchMock();
    const { id } = await uploadStored({
      files: [new File([randomBytes(100) as BlobPart], "a.bin")],
      linkSecret: "hash-secret",
      salt: randomBytes(16),
      burn: true,
      onProgress: () => {},
    });
    expect(slots.get(id)?.burnHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The link secret itself never reaches the server.
    const calls = (fetch as any).mock.calls.map((c: any[]) => String(c[0]));
    expect(calls.join(" ")).not.toContain("hash-secret");
  });

  it("rejects a stored transfer whose chunks were reordered", async () => {
    const slots = installFetchMock();
    const chunk = 64 * 1024;
    const data = new Uint8Array(chunk * 3).map((_, i) => (i * 31) & 0xff);
    const { id } = await uploadStored({
      files: [new File([data as BlobPart], "three-chunks.bin")],
      linkSecret: "order-secret",
      salt: randomBytes(16),
      onProgress: () => {},
    });

    // Swap the first two (equal-size) frames, as a malicious server could.
    const slot = slots.get(id)!;
    const frame = chunk + 12 + 4 + 16;
    const body = slot.body!;
    const swapped = new Uint8Array(body);
    swapped.set(body.subarray(frame, 2 * frame), 0);
    swapped.set(body.subarray(0, frame), frame);
    slot.body = swapped;

    await expect(
      downloadStored({ id, linkSecret: "order-secret", onProgress: () => {} }),
    ).rejects.toThrow(/out of order/);

    // The streaming-to-disk path checks the same thing.
    (window as any).showSaveFilePicker = async () => ({
      createWritable: async () => ({
        write: async () => {},
        close: async () => {},
        abort: async () => {},
      }),
    });
    try {
      await expect(
        downloadStoredToDisk({ id, linkSecret: "order-secret", onProgress: () => {} }),
      ).rejects.toThrow(/out of order/);
    } finally {
      delete (window as any).showSaveFilePicker;
    }
  });

  it("still decrypts transfers stored in the v1 format", async () => {
    const slots = installFetchMock();
    const linkSecret = "legacy-secret";
    const salt = randomBytes(16);
    const data = randomBytes(1000);
    const key = await deriveStoredAesKey(linkSecret, salt, undefined, 1);
    const meta: FileMetadata = {
      name: "old.bin",
      size: data.length,
      mime: "application/octet-stream",
      chunkSize: 64 * 1024,
      totalChunks: 1,
      transferId: "legacyTransferId",
    };
    const iv = generateIV();
    const ct = await encryptChunk(key, iv, data, buildChunkAAD(meta, 0, 1));
    const frame = packFrame(iv, 0, ct);
    const manifest = {
      version: 1,
      files: [{ ...meta, byteOffset: 0, byteLength: frame.length }],
    };
    const mIv = generateIV();
    const mCt = await encryptChunk(
      key,
      mIv,
      new TextEncoder().encode(JSON.stringify(manifest)),
      new TextEncoder().encode("securesend/store/manifest"),
    );
    const env = new Uint8Array(salt.length + mIv.length + mCt.length);
    env.set(salt, 0);
    env.set(mIv, salt.length);
    env.set(mCt, salt.length + mIv.length);
    slots.set("legacyslotaaaaaaaaaaa", {
      token: "t",
      parts: new Map(),
      body: frame,
      manifest: bytesToBase64(env),
      size: frame.length,
      expiresAt: Date.now() + 60_000,
      uploaded: true,
      burn: false,
    });

    const { items } = await downloadStored({
      id: "legacyslotaaaaaaaaaaa",
      linkSecret,
      onProgress: () => {},
    });
    expect(await blobToBytes(items[0].blob!)).toEqual(data);
  });

  it("deletes the unfinished slot when an upload fails", async () => {
    const slots = installFetchMock({ failComplete: true });
    await expect(
      uploadStored({
        files: [new File([randomBytes(500) as BlobPart], "fail.bin")],
        linkSecret: "s",
        salt: randomBytes(16),
        onProgress: () => {},
      }),
    ).rejects.toThrow();
    expect(slots.deleted).toHaveLength(1);
    expect(slots.size).toBe(0);
  });

  it("lets the sender delete a stored transfer with the owner token", async () => {
    const slots = installFetchMock();
    const { id, token } = await uploadStored({
      files: [new File([randomBytes(100) as BlobPart], "x.bin")],
      linkSecret: "s",
      salt: randomBytes(16),
      onProgress: () => {},
    });
    await expect(deleteStored(id, "wrong")).rejects.toThrow();
    expect(slots.has(id)).toBe(true);
    await deleteStored(id, token);
    expect(slots.has(id)).toBe(false);
  });

  it("resumes an in-memory download via HTTP Range after a mid-stream drop", async () => {
    // First, do a normal upload with the standard mock to get a real encrypted
    // blob + manifest we can serve back.
    const slots = installFetchMock();
    const salt = randomBytes(16);
    const data = randomBytes(5000);
    const files = [new File([data as BlobPart], "resume.bin")];
    const { id } = await uploadStored({
      files,
      linkSecret: "resume-secret",
      salt,
      onProgress: () => {},
    });

    // Grab the stored ciphertext + manifest from the mock, then install a new
    // mock that (a) drops the body stream partway on the FIRST GET, and
    // (b) honors a Range header on the retry to serve the remainder.
    const slot = slots.get(id)!;
    const fullBody = slot.body!;
    const manifestMeta = { manifest: slot.manifest, size: slot.size, burn: false };

    let getCalls = 0;
    const rangeStarts: number[] = [];
    const mock = vi.fn(async (input: any, init: any = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const path = new URL(url, "https://x").pathname;
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (path.endsWith("/meta")) {
        return { ok: true, status: 200, json: async () => manifestMeta } as any;
      }
      if (path === `/api/store/${id}`) {
        getCalls += 1;
        const range = headers["Range"];
        const start = range ? parseInt(range.replace(/bytes=(\d+)-/, "$1"), 10) : 0;
        rangeStarts.push(start);
        const first = getCalls === 1;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            // On the first call, emit only half then CLOSE early (a truncated
            // response), so the downloader sees received < expected and resumes
            // with a Range request. On retries, serve the remainder from start.
            const slice = fullBody.subarray(start);
            const cut = first ? Math.floor(slice.length / 2) : slice.length;
            controller.enqueue(slice.subarray(0, cut));
            controller.close();
          },
        });
        return {
          ok: true,
          status: start > 0 ? 206 : 200,
          body: stream,
        } as any;
      }
      return { ok: false, status: 404, text: async () => "nf", json: async () => ({}) } as any;
    });
    vi.stubGlobal("fetch", mock);

    const { items } = await downloadStored({
      id,
      linkSecret: "resume-secret",
      onProgress: () => {},
    });
    expect(await blobToBytes(items[0].blob!)).toEqual(data);
    // It must have taken at least two GETs and resumed from a non-zero offset.
    expect(getCalls).toBeGreaterThanOrEqual(2);
    expect(Math.max(...rangeStarts)).toBeGreaterThan(0);
  });

  it("streams a single-file transfer straight to disk (mocked picker)", async () => {
    // Mock the File System Access API: capture everything written to "disk".
    const written: number[] = [];
    let closed = false;
    (window as any).showSaveFilePicker = async () => ({
      createWritable: async () => ({
        write: async (d: Uint8Array) => {
          for (const b of d) written.push(b);
        },
        close: async () => {
          closed = true;
        },
      }),
    });

    const salt = randomBytes(16);
    const original = randomBytes(4096);
    const files = [new File([original as BlobPart], "movie.bin")];

    const { id } = await uploadStored({
      files,
      linkSecret: "stream-secret",
      salt,
      onProgress: () => {},
    });

    const result = await downloadStoredToDisk({
      id,
      linkSecret: "stream-secret",
      onProgress: () => {},
    });

    expect(result.savedToDisk).toBe(true);
    expect(closed).toBe(true);
    expect(Uint8Array.from(written)).toEqual(original);

    delete (window as any).showSaveFilePicker;
  });
});


describe("storage allowance preflight", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("includes ciphertext overhead for 4 GiB and stops before reading file data on rejection", async () => {
    const file = { size: 4 * 1024 ** 3, name: "large.bin", type: "", slice: vi.fn() } as unknown as File;
    const fetchMock = vi.fn(async (_input: unknown, _init?: unknown) => jsonRes({ error: "byte-budget-exceeded" }, 429));
    vi.stubGlobal("fetch", fetchMock);
    await expect(uploadStored({ files: [file], linkSecret: "large-test", salt: randomBytes(16), onProgress: () => {} })).rejects.toThrow("No file data was uploaded");
    expect(new URL(fetchMock.mock.calls[0][0] as string).searchParams.get("size")).toBe(String(file.size + 65536 * 32));
    expect(file.slice).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
