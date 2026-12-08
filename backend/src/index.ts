/**
 * SecureSend signaling Worker entry point.
 *
 * Responsibilities (and ONLY these):
 *   1. Create fresh random rooms (`POST /api/rooms`) — rate-limited per
 *      client network. Only rooms created here accept WebSocket connections.
 *   2. Hand out short-lived ICE/TURN credentials (`GET /api/ice?room=<id>`)
 *      to rooms that have both peers connected, so peers behind
 *      strict/symmetric NATs can still connect. TURN only relays
 *      already-encrypted bytes, so end-to-end encryption is preserved.
 *   3. Upgrade `GET /api/rooms/:id/ws` requests to WebSocket and hand them to
 *      the matching SignalingRoom Durable Object.
 *
 * The Worker never sees plaintext file data or encryption keys. In optional
 * store-and-forward mode it handles only opaque ciphertext, while live mode
 * persists nothing beyond ephemeral room coordination state in the DO.
 */

import { SignalingRoom } from "./room";
import { RateLimiter } from "./rate-limiter";
import type { RateLimitResult } from "./rate-limiter";
import { handleStore, sweepExpiredStores } from "./storage";
import type { StoreBudget } from "./storage";

export { SignalingRoom, RateLimiter };

export interface Env
  extends Omit<
    CloudflareBindings,
    | "BLOBS"
    | "ALLOWED_ORIGINS"
    | "ROOM_TTL_SECONDS"
    | "STORE_TTL_SECONDS"
    | "STORE_BYTE_CAP"
  > {
  /** R2 bucket for optional store-and-forward (encrypted blobs only). */
  BLOBS?: R2Bucket;
  ALLOWED_ORIGINS?: string;
  ROOM_TTL_SECONDS: string;
  /** Store-and-forward TTL. */
  STORE_TTL_SECONDS?: string;
  /** Per-IP store byte budget (bytes) and window (ms); optional overrides. */
  STORE_BYTE_CAP?: string;
  STORE_BYTE_WINDOW_MS?: string;
  /** Optional static TURN config (comma-separated urls + creds). */
  TURN_URLS?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
  /** Optional Cloudflare Calls TURN credentials (preferred). */
  TURN_TOKEN_ID?: string;
  TURN_API_TOKEN?: string;
  /** Comma-separated STUN urls (defaults to Google). */
  STUN_URLS?: string;
}

/** Room IDs: 18 random bytes -> base64url. ~144 bits of entropy, unguessable. */
export function generateRoomId(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Validate a room id has the expected shape (defensive, avoids DO name abuse). */
export function isValidRoomId(id: string): boolean {
  return /^[A-Za-z0-9_-]{16,48}$/.test(id);
}

/** Parse ALLOWED_ORIGINS. A missing value allows nothing (fail closed). */
function originList(allowed: string | undefined): string[] {
  return (allowed ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function corsHeaders(origin: string | null, allowed: string | undefined): HeadersInit {
  // When ALLOWED_ORIGINS is "*", echo any origin. Otherwise only allow listed.
  const list = originList(allowed);
  let allowOrigin: string | undefined;
  if ((allowed ?? "").trim() === "*") {
    allowOrigin = origin ?? "*";
  } else if (origin && list.includes(origin)) {
    allowOrigin = origin;
  }
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Token, X-Manifest, X-Burn-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (allowOrigin) headers["Access-Control-Allow-Origin"] = allowOrigin;
  return headers;
}

/**
 * Is `origin` permitted by the ALLOWED_ORIGINS policy?
 *
 * CORS headers don't apply to the WebSocket handshake, so another website's
 * JavaScript could otherwise open `/api/rooms/:id/ws` from a visitor's
 * browser. We enforce the same origin allow-list on the upgrade request. This
 * only constrains browsers: a non-browser client can send any Origin header,
 * so it is not an authentication boundary. A wildcard policy ("*", dev only)
 * permits everything, INCLUDING a missing Origin header; a locked-down policy
 * rejects both disallowed and absent origins, and a missing ALLOWED_ORIGINS
 * rejects everything.
 */
export function isOriginAllowed(origin: string | null, allowed: string | undefined): boolean {
  if ((allowed ?? "").trim() === "*") return true;
  if (!origin) return false;
  return originList(allowed).includes(origin);
}

/**
 * Rate-limit bucket for a client address. IPv4 addresses are used as-is.
 * IPv6 addresses are grouped by their /64 prefix: a single subscriber usually
 * controls a whole /64, so keying on the full address would let one client
 * mint a fresh bucket per request by rotating addresses.
 */
export function rateLimitKey(ip: string | null): string {
  if (!ip) return "anonymous";
  const addr = ip.trim().toLowerCase();
  if (!addr.includes(":")) return addr; // IPv4
  const mapped = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1]; // IPv4-mapped IPv6
  let hextets: string[];
  if (addr.includes("::")) {
    const [head, tail] = addr.split("::", 2);
    const headParts = head ? head.split(":") : [];
    const tailParts = tail ? tail.split(":") : [];
    const missing = Math.max(0, 8 - headParts.length - tailParts.length);
    hextets = [...headParts, ...Array<string>(missing).fill("0"), ...tailParts];
  } else {
    hextets = addr.split(":");
  }
  const prefix = hextets
    .slice(0, 4)
    .map((h) => (parseInt(h, 16) || 0).toString(16));
  while (prefix.length < 4) prefix.push("0");
  return `${prefix.join(":")}::/64`;
}

/**
 * Client key for rate-limit bucketing. Cloudflare sets CF-Connecting-IP at the
 * edge and clients cannot forge it. We deliberately do NOT fall back to
 * X-Forwarded-For: that header is attacker-controlled, so honoring it would
 * let a client mint a fresh rate-limit bucket per request and bypass every
 * budget. (Local dev without the CF header simply shares one bucket.)
 */
function clientKey(request: Request): string {
  return rateLimitKey(request.headers.get("CF-Connecting-IP"));
}

/** Check the per-IP rate limit via the RateLimiter Durable Object. */
async function checkRateLimit(request: Request, env: Env): Promise<RateLimitResult> {
  return rateLimit(request, env, "rooms", null);
}

/**
 * Per-IP rate-limit check with an independent bucket per `scope`. Different
 * endpoints get separate budgets so a flood of one (e.g. costly R2 store
 * uploads) can't exhaust another (cheap room creation). `cap`/`win` override
 * the bucket capacity and refill window (ms); null uses the DO defaults.
 */
async function rateLimit(
  request: Request,
  env: Env,
  scope: string,
  opts: { cap: number; win: number } | null,
): Promise<RateLimitResult> {
  try {
    // Namespacing the DO id by scope gives each scope its own token bucket.
    const id = env.RATE_LIMITER.idFromName(`${scope}:${clientKey(request)}`);
    const stub = env.RATE_LIMITER.get(id);
    const qs = opts ? `?cap=${opts.cap}&win=${opts.win}` : "";
    const res = await stub.fetch("https://rl/consume" + qs);
    return (await res.json()) as RateLimitResult;
  } catch {
    // Rate limits protect paid storage/TURN resources, so dependency failures
    // must not silently disable them.
    return { allowed: false, remaining: 0, retryAfter: 60 };
  }
}

/**
 * Store-upload budget: tighter than room creation because each slot consumes
 * real R2 storage + egress. 6 new stored transfers per hour per IP.
 */
const STORE_RL = { cap: 6, win: 60 * 60 * 1000 };

/** TURN credential minting is a paid upstream resource. */
const ICE_RL = { cap: 60, win: 60 * 60 * 1000 };

/**
 * Per-network byte budget for stored transfers. The declared ciphertext size
 * is reserved when a slot is created (so abandoned uploads count) and unused
 * bytes are refunded later. Defaults to the DO's 20 GiB / 24h; override via env.
 */
function storeBudget(request: Request, env: Env): StoreBudget {
  const cap = parseInt(env.STORE_BYTE_CAP ?? "", 10);
  const win = parseInt(env.STORE_BYTE_WINDOW_MS ?? "", 10);
  const withWindow = (params: URLSearchParams) => {
    if (Number.isFinite(win) && win > 0) params.set("win", String(win));
    return params;
  };
  return {
    async reserve(size: number): Promise<string | null> {
      try {
        const id = env.RATE_LIMITER.idFromName(`storebytes:${clientKey(request)}`);
        const params = withWindow(
          new URLSearchParams({ add: String(Math.max(0, Math.floor(size))) }),
        );
        if (Number.isFinite(cap) && cap > 0) params.set("cap", String(cap));
        const res = await env.RATE_LIMITER.get(id).fetch("https://rl/bytes?" + params.toString());
        const data = (await res.json()) as { allowed: boolean };
        return data.allowed ? id.toString() : null;
      } catch {
        return null; // fail closed: storage costs real money
      }
    },
    async refund(bucket: string, size: number): Promise<void> {
      const id = env.RATE_LIMITER.idFromString(bucket);
      const params = withWindow(new URLSearchParams({ sub: String(Math.floor(size)) }));
      await env.RATE_LIMITER.get(id).fetch("https://rl/bytes?" + params.toString());
    },
  };
}

/** Max TURN credential sets handed out per room (handshake retries included). */
const MAX_ICE_PER_ROOM = 8;

function jsonResponse(body: unknown, status: number, headers: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** STUN servers (always safe to expose). */
function stunServers(env: Env): RTCIceServerLike[] {
  const raw = env.STUN_URLS || "stun:stun.l.google.com:19302";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((urls) => ({ urls }));
}

interface RTCIceServerLike {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/**
 * Build the ICE server list. Prefers Cloudflare's TURN service (short-lived
 * credentials minted per request) when configured, else falls back to static
 * TURN env vars, else STUN-only.
 */
async function buildIceServers(env: Env): Promise<RTCIceServerLike[]> {
  const servers = stunServers(env);

  // 1. Cloudflare Calls TURN: mint short-lived credentials.
  if (env.TURN_TOKEN_ID && env.TURN_API_TOKEN) {
    try {
      const turnUrl =
        "https://rtc.live.cloudflare.com/v1/turn/keys/" +
        env.TURN_TOKEN_ID +
        "/credentials/generate";
      const resp = await fetch(turnUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.TURN_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: 3600 }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          iceServers?: RTCIceServerLike | RTCIceServerLike[];
        };
        const ice = data.iceServers;
        if (Array.isArray(ice)) servers.push(...ice);
        else if (ice) servers.push(ice);
        return servers;
      }
    } catch {
      /* fall through to static / STUN */
    }
  }

  // 2. Static TURN credentials.
  if (env.TURN_URLS) {
    const urls = env.TURN_URLS.split(",").map((s) => s.trim()).filter(Boolean);
    if (urls.length > 0) {
      servers.push({
        urls,
        username: env.TURN_USERNAME,
        credential: env.TURN_CREDENTIAL,
      });
    }
  }

  return servers;
}

export default {
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    if (env.BLOBS) await sweepExpiredStores(env.BLOBS);
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const cors = corsHeaders(origin, env.ALLOWED_ORIGINS);

    // Pre-flight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // Health check
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(
        JSON.stringify({ service: "securesend-signal", status: "ok" }),
        { headers: { "Content-Type": "application/json", ...cors } },
      );
    }

    // ICE/TURN servers for the client's RTCPeerConnection. TURN relay is a
    // paid resource, so credentials go only to a room created here that has
    // both peers connected, at most MAX_ICE_PER_ROOM times per room.
    if (url.pathname === "/api/ice" && request.method === "GET") {
      const roomId = url.searchParams.get("room") ?? "";
      if (!isValidRoomId(roomId)) {
        return jsonResponse({ error: "room-required" }, 400, cors);
      }
      const rl = await rateLimit(request, env, "ice", ICE_RL);
      if (!rl.allowed) {
        return new Response(
          JSON.stringify({ error: "rate-limited", retryAfter: rl.retryAfter }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": String(rl.retryAfter),
              ...cors,
            },
          },
        );
      }
      let eligible = false;
      try {
        const stub = env.SIGNALING_ROOM.get(env.SIGNALING_ROOM.idFromName(roomId));
        const res = await stub.fetch(
          `https://room/ice-eligible?max=${MAX_ICE_PER_ROOM}`,
          { method: "POST" },
        );
        eligible = res.ok;
      } catch {
        eligible = false;
      }
      if (!eligible) {
        return jsonResponse({ error: "room-not-ready" }, 403, cors);
      }
      const iceServers = await buildIceServers(env);
      return new Response(JSON.stringify({ iceServers }), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          ...cors,
        },
      });
    }

    // Create a new room: returns a fresh random room id. Rate-limited per IP.
    if (url.pathname === "/api/rooms" && request.method === "POST") {
      const rl = await checkRateLimit(request, env);
      if (!rl.allowed) {
        return new Response(
          JSON.stringify({ error: "rate-limited", retryAfter: rl.retryAfter }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": String(rl.retryAfter),
              ...cors,
            },
          },
        );
      }
      const roomId = generateRoomId();
      // Register the room with its Durable Object. WebSocket connects to ids
      // that were never created here are refused, so this endpoint's rate
      // limit can't be skipped by inventing room ids.
      try {
        const stub = env.SIGNALING_ROOM.get(env.SIGNALING_ROOM.idFromName(roomId));
        const init = await stub.fetch("https://room/init", { method: "POST" });
        if (!init.ok) throw new Error(`init ${init.status}`);
      } catch {
        return jsonResponse({ error: "room-unavailable" }, 503, cors);
      }
      return new Response(JSON.stringify({ roomId }), {
        status: 201,
        headers: { "Content-Type": "application/json", ...cors },
      });
    }

    // Store-and-forward (optional, R2). Slot creation gets its own, tighter
    // per-IP budget (independent of room creation) because each stored blob
    // costs real R2 storage + egress.
    if (url.pathname.startsWith("/api/store")) {
      if (url.pathname === "/api/store" && request.method === "POST") {
        const rl = await rateLimit(request, env, "store", STORE_RL);
        if (!rl.allowed) {
          return new Response(
            JSON.stringify({ error: "rate-limited", retryAfter: rl.retryAfter }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": String(rl.retryAfter),
                ...cors,
              },
            },
          );
        }
      }
      const stored = await handleStore(request, env, cors, storeBudget(request, env));
      if (stored) return stored;
      // R2 not configured -> feature unavailable.
      return new Response(
        JSON.stringify({ error: "store-and-forward-unavailable" }),
        { status: 503, headers: { "Content-Type": "application/json", ...cors } },
      );
    }

    // WebSocket signaling endpoint: /api/rooms/:id/ws
    const wsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/ws$/);
    if (wsMatch) {
      const roomId = decodeURIComponent(wsMatch[1]);
      if (!isValidRoomId(roomId)) {
        return new Response("Invalid room id", { status: 400, headers: cors });
      }
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket upgrade", {
          status: 426,
          headers: cors,
        });
      }
      // CORS headers don't gate WebSocket handshakes, so enforce the origin
      // allow-list here to stop other websites from opening rooms through a
      // visitor's browser. (Non-browser clients can still forge Origin; the
      // room itself refuses ids that weren't created via POST /api/rooms.)
      if (!isOriginAllowed(origin, env.ALLOWED_ORIGINS)) {
        return new Response("Forbidden origin", { status: 403, headers: cors });
      }
      // Route to the Durable Object that owns this room id.
      const id = env.SIGNALING_ROOM.idFromName(roomId);
      const stub = env.SIGNALING_ROOM.get(id);
      return stub.fetch(request);
    }

    return new Response("Not found", { status: 404, headers: cors });
  },
};
