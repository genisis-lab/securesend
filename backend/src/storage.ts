/**
 * storage.ts — OPTIONAL store-and-forward via Cloudflare R2 (multipart).
 *
 * The server stores ONLY client-side-encrypted ciphertext. It never receives
 * the encryption key (which lives in the invite link's URL fragment), so it
 * cannot read any stored file. Blobs auto-expire after STORE_TTL_SECONDS (and
 * via an R2 lifecycle rule as defense-in-depth).
 *
 * Uploads use R2 MULTIPART so there is no practical size limit (a single
 * Worker request body is capped, but each multipart PART is a separate request
 * well under that cap; R2 allows up to 10,000 parts).
 *
 * Endpoints (all under /api/store):
 *   POST   /api/store?size=N[&burn=1&burnHash=H]
 *                                      -> { id, token, partSize, ttlSeconds }
 *   PUT    /api/store/:id/parts/:n     (X-Token; body = part bytes) -> { partNumber, etag }
 *   POST   /api/store/:id/complete     (X-Token; body = { parts, manifest, size })
 *   GET    /api/store/:id/meta         -> { manifest, size, expiresAt } | 404
 *   GET    /api/store/:id              -> ciphertext bytes (streamed) | 404
 *   POST   /api/store/:id/burn         (X-Burn-Token) -> delete a burn transfer
 *   DELETE /api/store/:id              (X-Token) -> delete / abort
 *
 * Cost controls: the declared ciphertext size is REQUIRED at slot creation and
 * reserved against the uploader's byte budget immediately, so abandoned
 * multipart uploads count too. A slot only accepts as many parts as its
 * declared size needs, and completion rejects an object larger than declared.
 *
 * The manifest (filenames, sizes, mime, framing offsets) is itself a
 * client-encrypted opaque string; the server never interprets it.
 */

import type { Env } from "./index";

interface StoredMeta {
  /** Owner token required to upload parts / complete / delete. */
  token: string;
  /** R2 multipart upload id (so a fresh Worker invocation can resume). */
  uploadId: string;
  /** Total ciphertext size in bytes (set on complete). */
  size: number;
  /** Absolute epoch-ms expiry. */
  expiresAt: number;
  /** Whether the multipart upload has been completed. */
  uploaded: boolean;
  /** Opaque client-encrypted manifest (base64). */
  manifest: string | null;
  /**
   * Burn-after-download: when true, the recipient may delete the blob (via the
   * token-less /burn endpoint) once they've successfully downloaded + decrypted
   * it, so it exists for exactly one retrieval.
   */
  burn: boolean;
  /**
   * SHA-256 (base64url) of the burn token. The token is derived from the link
   * secret in the browser, so only someone holding the full invite link can
   * burn the transfer. Absent on slots created before burn tokens existed.
   */
  burnHash?: string;
  /** Ciphertext bytes reserved against the uploader's budget at creation. */
  declaredSize?: number;
  /** Highest part number this slot accepts (derived from declaredSize). */
  maxParts?: number;
  /** Opaque budget-bucket handle charged at creation, for refunds. */
  budgetBucket?: string | null;
}

/**
 * Hooks for the per-network stored-byte budget. `reserve` returns an opaque
 * bucket handle on success (null when over budget); `refund` returns bytes
 * that were reserved but never stored.
 */
export interface StoreBudget {
  reserve(size: number): Promise<string | null>;
  refund(bucket: string, size: number): Promise<void>;
}

/** Multipart part size: 10 MiB. Above R2's 5 MiB minimum, below Worker limits. */
const PART_SIZE = 10 * 1024 * 1024;

/**
 * Upper bound for the (opaque, client-encrypted) manifest string. The server
 * never reads it, but bounding it stops a client from stashing arbitrarily
 * large data in what is supposed to be small metadata.
 */
const MAX_MANIFEST_CHARS = 1_000_000;

/** R2's multipart limit; also bounds the completion payload. */
const MAX_PARTS = 10000;

/** JSON completion metadata is bounded independently of ciphertext parts. */
const MAX_COMPLETION_BYTES = 4 * 1024 * 1024;

/** Keep an individual R2 ETag small and free of header/control characters. */
const MAX_ETAG_CHARS = 512;

/**
 * Slot metadata lives under `meta/<id>` so the expiry sweep can list only
 * metadata. Slots created before this layout used `<id>:meta`; reads fall
 * back to that key until those slots expire.
 */
const META_PREFIX = "meta/";
const LEGACY_META_SUFFIX = ":meta";
const BODY_PREFIX = "blob/";
const BURN_HASH_RE = /^[A-Za-z0-9_-]{43}$/;

export function randomToken(bytes = 18): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function storeTtl(env: Env): number {
  const n = parseInt(env.STORE_TTL_SECONDS ?? "86400", 10);
  return Number.isFinite(n) && n > 0 ? n : 86400;
}

export function isValidId(id: string): boolean {
  return /^[A-Za-z0-9_-]{16,48}$/.test(id);
}

class PayloadTooLargeError extends Error {}
class EmptyPayloadError extends Error {}

function validateDeclaredBodyLength(request: Request, maxBytes: number): void {
  const declared = request.headers.get("Content-Length");
  if (declared === null) return;
  if (!/^\d+$/.test(declared)) throw new TypeError("Invalid Content-Length");
  const length = Number(declared);
  if (!Number.isSafeInteger(length)) throw new TypeError("Invalid Content-Length");
  if (length > maxBytes) throw new PayloadTooLargeError();
  if (length === 0) throw new EmptyPayloadError();
}

async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  validateDeclaredBodyLength(request, maxBytes);

  if (!request.body) throw new EmptyPayloadError();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }

  if (total === 0) throw new EmptyPayloadError();

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function tokenMatches(
  provided: string | null,
  expected: string,
): Promise<boolean> {
  if (!provided) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a[index] ^ b[index];
  }
  return difference === 0;
}

interface UploadedPart {
  partNumber: number;
  etag: string;
}

function validateUploadedParts(value: unknown): UploadedPart[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PARTS) {
    return null;
  }
  const seen = new Set<number>();
  const parts: UploadedPart[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") return null;
    const { partNumber, etag } = candidate as Partial<UploadedPart>;
    if (
      !Number.isInteger(partNumber) ||
      (partNumber as number) < 1 ||
      (partNumber as number) > MAX_PARTS ||
      seen.has(partNumber as number) ||
      typeof etag !== "string" ||
      etag.length === 0 ||
      etag.length > MAX_ETAG_CHARS ||
      /[\u0000-\u001f\u007f]/.test(etag)
    ) {
      return null;
    }
    seen.add(partNumber as number);
    parts.push({ partNumber: partNumber as number, etag });
  }
  return parts;
}

/**
 * Handle a /api/store/* request. Returns null only if R2 isn't configured.
 *
 * @param budget Optional per-network byte budget. The declared size is
 *   reserved at slot creation; completion refunds any unused reservation and
 *   rejects an object larger than declared.
 */
export async function handleStore(
  request: Request,
  env: Env,
  cors: HeadersInit,
  budget?: StoreBudget,
): Promise<Response | null> {
  if (!env.BLOBS) return null; // feature unavailable
  const bucket = env.BLOBS;
  const url = new URL(request.url);
  const path = url.pathname;

  // POST /api/store -> create a slot + multipart upload.
  if (path === "/api/store" && request.method === "POST") {
    // The ciphertext size is required: it bounds how many parts the slot will
    // accept and is reserved against the byte budget right away, so an upload
    // that is never completed still counts.
    const declaredSize = url.searchParams.get("size");
    const size = declaredSize === null ? NaN : Number(declaredSize);
    if (!Number.isSafeInteger(size) || size <= 0 || size > PART_SIZE * MAX_PARTS) {
      return text("Invalid or missing upload size", 400, cors);
    }
    // The sender can request burn-after-download via ?burn=1, together with
    // the hash of a burn token derived from the link secret.
    const burn = url.searchParams.get("burn") === "1";
    const burnHash = url.searchParams.get("burnHash");
    if (burn && (!burnHash || !BURN_HASH_RE.test(burnHash))) {
      return text("Burn transfers need a burn token hash", 400, cors);
    }

    let budgetBucket: string | null = null;
    if (budget) {
      budgetBucket = await budget.reserve(size);
      if (budgetBucket === null) {
        return json({ error: "byte-budget-exceeded" }, 429, cors);
      }
    }

    const id = randomToken(18);
    const token = randomToken(18);
    let uploadId: string;
    try {
      uploadId = (await bucket.createMultipartUpload(BODY_PREFIX + id)).uploadId;
    } catch (error) {
      if (budget && budgetBucket) await budget.refund(budgetBucket, size);
      throw error;
    }
    const meta: StoredMeta = {
      token,
      uploadId,
      size: 0,
      expiresAt: Date.now() + storeTtl(env) * 1000,
      uploaded: false,
      manifest: null,
      burn,
      burnHash: burn ? (burnHash as string) : undefined,
      declaredSize: size,
      maxParts: Math.ceil(size / PART_SIZE),
      budgetBucket,
    };
    await bucket.put(META_PREFIX + id, JSON.stringify(meta));
    return json(
      { id, token, partSize: PART_SIZE, ttlSeconds: storeTtl(env), burn },
      201,
      cors,
    );
  }

  // PUT /api/store/:id/parts/:n -> upload one multipart part.
  const partMatch = path.match(/^\/api\/store\/([^/]+)\/parts\/(\d+)$/);
  if (partMatch && request.method === "PUT") {
    const id = decodeURIComponent(partMatch[1]);
    const partNumber = parseInt(partMatch[2], 10);
    if (!isValidId(id)) return text("Invalid id", 400, cors);
    if (!(partNumber >= 1 && partNumber <= MAX_PARTS)) {
      return text("Invalid part number", 400, cors);
    }
    const record = await readMeta(bucket, id);
    if (!record) return text("Not found", 404, cors);
    const { meta } = record;
    if (!(await tokenMatches(request.headers.get("X-Token"), meta.token))) {
      return text("Forbidden", 403, cors);
    }
    if (meta.uploaded) return text("Upload already completed", 409, cors);
    if (partNumber > (meta.maxParts ?? MAX_PARTS)) {
      return text("Part number exceeds the declared upload size", 413, cors);
    }
    if (meta.expiresAt < Date.now()) {
      // Expired before completion: opportunistically abort the multipart
      // upload and drop the slot, so uncommitted parts don't linger in R2
      // (uncommitted parts consume storage until aborted).
      try {
        await bucket
          .resumeMultipartUpload(BODY_PREFIX + id, meta.uploadId)
          .abort();
      } catch {
        /* ignore */
      }
      await deleteMeta(bucket, id);
      return text("Expired", 410, cors);
    }

    try {
      // R2 accepts fixed-length values for uploadPart. Do not wrap the inbound
      // body in a new generic ReadableStream: doing so discards the runtime's
      // known-length semantics and causes production R2 uploads to fail with
      // HTTP 400. Parts are capped at 10 MiB, so buffering this one bounded
      // part is safe while still enforcing the bound when Content-Length is
      // absent or dishonest.
      const body = await readBoundedBody(request, PART_SIZE);
      const mp = bucket.resumeMultipartUpload(BODY_PREFIX + id, meta.uploadId);
      const part = await mp.uploadPart(partNumber, body);
      return json({ partNumber: part.partNumber, etag: part.etag }, 200, cors);
    } catch (error) {
      return text(
        error instanceof PayloadTooLargeError
          ? "Part too large"
          : error instanceof EmptyPayloadError
            ? "Empty part"
            : "Invalid body",
        error instanceof PayloadTooLargeError ? 413 : 400,
        cors,
      );
    }
  }

  // POST /api/store/:id/complete -> finalize the multipart upload.
  const completeMatch = path.match(/^\/api\/store\/([^/]+)\/complete$/);
  if (completeMatch && request.method === "POST") {
    const id = decodeURIComponent(completeMatch[1]);
    if (!isValidId(id)) return text("Invalid id", 400, cors);
    const record = await readMeta(bucket, id);
    if (!record) return text("Not found", 404, cors);
    const { meta } = record;
    if (!(await tokenMatches(request.headers.get("X-Token"), meta.token))) {
      return text("Forbidden", 403, cors);
    }
    if (meta.uploaded) return text("Upload already completed", 409, cors);

    let payload: Record<string, unknown>;
    try {
      const bytes = await readBoundedBody(request, MAX_COMPLETION_BYTES);
      payload = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    } catch (error) {
      return text(
        error instanceof PayloadTooLargeError ? "Completion payload too large" : "Invalid JSON",
        error instanceof PayloadTooLargeError ? 413 : 400,
        cors,
      );
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return text("Invalid payload", 400, cors);
    }
    const parts = validateUploadedParts(payload.parts);
    if (!parts) {
      return text("No parts", 400, cors);
    }
    if (
      typeof payload.manifest !== "string" ||
      payload.manifest.length > MAX_MANIFEST_CHARS
    ) {
      return text("Invalid manifest", 400, cors);
    }

    // Finalize the multipart upload FIRST so R2 can tell us the REAL object
    // size; the client-declared `payload.size` is never trusted.
    const mp = bucket.resumeMultipartUpload(BODY_PREFIX + id, meta.uploadId);
    let actualSize: number;
    try {
      const committed = await mp.complete(parts);
      actualSize = committed.size;
    } catch {
      return text("Complete failed", 400, cors);
    }

    const reserved = meta.declaredSize;
    if (typeof reserved === "number") {
      // Bytes were reserved at creation. An object larger than declared is
      // rejected outright; a smaller one gets the difference refunded.
      if (actualSize > reserved) {
        await bucket.delete(BODY_PREFIX + id);
        await deleteMeta(bucket, id);
        await refundReservation(budget, meta, reserved);
        return json({ error: "upload-larger-than-declared" }, 413, cors);
      }
      await refundReservation(budget, meta, reserved - actualSize);
    } else if (budget) {
      // Slot created before reservations existed: charge the measured size now.
      if ((await budget.reserve(actualSize)) === null) {
        await bucket.delete(BODY_PREFIX + id);
        await deleteMeta(bucket, id);
        return json({ error: "byte-budget-exceeded" }, 429, cors);
      }
    }

    meta.uploaded = true;
    meta.size = actualSize;
    meta.manifest = payload.manifest as string;
    await bucket.put(record.key, JSON.stringify(meta));
    return json({ ok: true }, 200, cors);
  }

  // POST /api/store/:id/burn -> recipient deletes the blob after a confirmed
  // save (burn-after-download). Only slots created with burn=1 can be burned,
  // and the caller must present the burn token derived from the link secret
  // (its hash was registered at creation), so knowing the store id alone — it
  // appears in request logs — is not enough.
  const burnMatch = path.match(/^\/api\/store\/([^/]+)\/burn$/);
  if (burnMatch && request.method === "POST") {
    const id = decodeURIComponent(burnMatch[1]);
    if (!isValidId(id)) return text("Invalid id", 400, cors);
    const record = await readMeta(bucket, id);
    if (!record) return json({ ok: true }, 200, cors); // already gone
    const { meta } = record;
    if (!meta.burn) {
      // Not a burn transfer; only the owner token may delete it.
      return text("Forbidden", 403, cors);
    }
    // Slots created before burn tokens existed carry no hash; they expire
    // within STORE_TTL_SECONDS of this change and keep the old behavior.
    if (meta.burnHash) {
      const provided = request.headers.get("X-Burn-Token");
      if (!provided || !(await tokenMatches(await sha256Base64Url(provided), meta.burnHash))) {
        return text("Forbidden", 403, cors);
      }
    }
    await bucket.delete(BODY_PREFIX + id);
    await deleteMeta(bucket, id);
    return json({ ok: true }, 200, cors);
  }

  const m = path.match(/^\/api\/store\/([^/]+)(\/meta)?$/);
  if (!m) return text("Not found", 404, cors);
  const id = decodeURIComponent(m[1]);
  const isMeta = !!m[2];
  if (!isValidId(id)) return text("Invalid id", 400, cors);

  const record = await readMeta(bucket, id);
  const meta = record?.meta ?? null;

  // GET /api/store/:id/meta
  if (request.method === "GET" && isMeta) {
    if (!meta || !meta.uploaded) return text("Not found", 404, cors);
    if (meta.expiresAt < Date.now()) return text("Expired", 410, cors);
    return json(
      {
        manifest: meta.manifest,
        size: meta.size,
        expiresAt: meta.expiresAt,
        burn: meta.burn,
      },
      200,
      cors,
    );
  }

  // GET /api/store/:id  -> stream ciphertext. Supports HTTP Range so a dropped
  // download can RESUME from where it stopped (resilient on flaky mobile
  // networks) instead of restarting from zero. Reads are idempotent and never
  // consume the blob, so any number of attempts (from any IP) are safe; the
  // copy is removed only by an explicit burn after a verified save, or expiry.
  if (request.method === "GET" && !isMeta) {
    if (!meta || !meta.uploaded) return text("Not found", 404, cors);
    if (meta.expiresAt < Date.now()) return text("Expired", 410, cors);

    const rangeHeader = request.headers.get("Range");
    const parsed = rangeHeader ? parseRange(rangeHeader, meta.size) : null;

    // Malformed / unsatisfiable range -> 416 with the valid extent.
    if (rangeHeader && !parsed) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${meta.size}`, ...cors },
      });
    }

    const obj = await bucket.get(
      BODY_PREFIX + id,
      parsed
        ? { range: { offset: parsed.start, length: parsed.end - parsed.start + 1 } }
        : undefined,
    );
    if (!obj) return text("Not found", 404, cors);

    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      // Advertise range support so clients know they can resume.
      "Accept-Ranges": "bytes",
    };

    if (parsed) {
      const len = parsed.end - parsed.start + 1;
      return new Response(obj.body, {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Length": String(len),
          "Content-Range": `bytes ${parsed.start}-${parsed.end}/${meta.size}`,
          ...cors,
        },
      });
    }

    return new Response(obj.body, {
      headers: { ...baseHeaders, "Content-Length": String(meta.size), ...cors },
    });
  }

  // DELETE /api/store/:id -> delete body + meta (and abort if incomplete).
  if (request.method === "DELETE" && !isMeta) {
    if (!meta) return json({ ok: true }, 200, cors);
    if (!(await tokenMatches(request.headers.get("X-Token"), meta.token))) {
      return text("Forbidden", 403, cors);
    }
    if (!meta.uploaded) {
      try {
        await bucket
          .resumeMultipartUpload(BODY_PREFIX + id, meta.uploadId)
          .abort();
      } catch {
        /* ignore */
      }
      // Nothing was stored, so return the reservation.
      await refundReservation(budget, meta, meta.declaredSize ?? 0);
    }
    await bucket.delete(BODY_PREFIX + id);
    await deleteMeta(bucket, id);
    return json({ ok: true }, 200, cors);
  }

  return text("Method not allowed", 405, cors);
}

interface MetaRecord {
  meta: StoredMeta;
  /** The key the metadata was read from (new or legacy layout). */
  key: string;
}

async function readMeta(bucket: R2Bucket, id: string): Promise<MetaRecord | null> {
  for (const key of [META_PREFIX + id, id + LEGACY_META_SUFFIX]) {
    const raw = await bucket.get(key);
    if (raw) return { meta: (await raw.json()) as StoredMeta, key };
  }
  return null;
}

async function deleteMeta(bucket: R2Bucket, id: string): Promise<void> {
  await bucket.delete(META_PREFIX + id);
  await bucket.delete(id + LEGACY_META_SUFFIX);
}

async function refundReservation(
  budget: StoreBudget | undefined,
  meta: StoredMeta,
  bytes: number,
): Promise<void> {
  if (!budget || !meta.budgetBucket || !(bytes > 0)) return;
  try {
    await budget.refund(meta.budgetBucket, bytes);
  } catch {
    /* best effort: an unrefunded reservation only errs on the safe side */
  }
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  let binary = "";
  for (const b of digest) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

/**
 * Parse a single-range HTTP `Range: bytes=start-end` header against a known
 * total size. Returns null for syntactically invalid, multi-range, or
 * unsatisfiable ranges (caller responds 416). Supports:
 *   bytes=START-END   bytes=START-   bytes=-SUFFIX
 * Pure + exported for unit testing.
 */
export function parseRange(header: string, size: number): ByteRange | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // not a byte range or multiple ranges (commas) -> ignore
  const startStr = m[1];
  const endStr = m[2];
  if (startStr === "" && endStr === "") return null;

  let start: number;
  let end: number;
  if (startStr === "") {
    // Suffix range: last N bytes.
    const suffix = parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    if (size === 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = parseInt(startStr, 10);
    if (!Number.isFinite(start)) return null;
    end = endStr === "" ? size - 1 : parseInt(endStr, 10);
    if (!Number.isFinite(end)) return null;
  }

  // Clamp end to the last byte; reject if start is past the end of content.
  if (end > size - 1) end = size - 1;
  if (start > end || start < 0) return null;
  return { start, end };
}

function json(obj: unknown, status: number, cors: HeadersInit): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

function text(body: string, status: number, cors: HeadersInit): Response {
  return new Response(body, { status, headers: cors });
}


/**
 * Bounded scheduled sweep. Lists only `meta/` keys (keeping a cursor so large
 * buckets cannot starve later keys), plus one page of legacy `<id>:meta` keys,
 * which are the only top-level keys without a "/".
 */
export async function sweepExpiredStores(bucket: R2Bucket, now = Date.now()): Promise<void> {
  const cursorKey = "maintenance/expiration-cursor";
  const saved = await bucket.get(cursorKey);
  let cursor = saved ? await saved.text() : undefined;
  let deleted = 0;
  let failed = 0;

  const sweepOne = async (key: string, id: string) => {
    if (!isValidId(id)) return;
    try {
      const raw = await bucket.get(key);
      const meta = raw ? ((await raw.json()) as StoredMeta) : null;
      if (!meta || !Number.isFinite(meta.expiresAt) || meta.expiresAt > now) return;
      if (!meta.uploaded) {
        try {
          await bucket.resumeMultipartUpload(BODY_PREFIX + id, meta.uploadId).abort();
        } catch (error) {
          // Completed/previously aborted uploads have no multipart state left.
          // Other failures must retain metadata so the next sweep can retry.
          if (!(error instanceof Error) || !/NoSuchUpload|does not exist/i.test(error.message)) throw error;
        }
      }
      await bucket.delete(BODY_PREFIX + id);
      await bucket.delete(key);
      deleted++;
    } catch {
      failed++;
    }
  };

  for (let page = 0; page < 4; page++) {
    const listing = await bucket.list({ prefix: META_PREFIX, limit: 100, cursor: cursor || undefined });
    for (const object of listing.objects) {
      await sweepOne(object.key, object.key.slice(META_PREFIX.length));
    }
    cursor = listing.truncated ? listing.cursor : undefined;
    if (!cursor) break;
  }
  if (cursor) await bucket.put(cursorKey, cursor);
  else await bucket.delete(cursorKey);

  // Legacy layout: `<id>:meta` at the top level. `delimiter: "/"` hides every
  // key under blob/, meta/ and maintenance/, so this is one cheap call once
  // the old slots are gone.
  const legacy = await bucket.list({ delimiter: "/", limit: 100 });
  for (const object of legacy.objects) {
    if (!object.key.endsWith(LEGACY_META_SUFFIX)) continue;
    await sweepOne(object.key, object.key.slice(0, -LEGACY_META_SUFFIX.length));
  }

  console.log(JSON.stringify({ operation: "store-expiration-sweep", deleted, failed, more: Boolean(cursor) }));
  if (failed) throw new Error(`Store expiration sweep failed for ${failed} entries; retained for retry`);
}
