import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  base64UrlEncode,
  generateRoomId,
  isValidRoomId,
  corsHeaders,
  isOriginAllowed,
  rateLimitKey,
  type Env,
} from "../src/index";
import worker from "../src/index";

describe("base64UrlEncode", () => {
  it("uses URL-safe alphabet and strips padding", () => {
    // 0xFB 0xFF -> standard base64 "+/8=" ; url-safe "-_8"
    const out = base64UrlEncode(new Uint8Array([0xfb, 0xff]));
    expect(out).not.toMatch(/[+/=]/);
    expect(out).toBe("-_8");
  });

  it("round-trips to expected length for 18 bytes", () => {
    const out = base64UrlEncode(new Uint8Array(18));
    // 18 bytes -> 24 base64 chars, no padding.
    expect(out.length).toBe(24);
  });
});

describe("generateRoomId", () => {
  it("produces valid, unique-looking ids", () => {
    const a = generateRoomId();
    const b = generateRoomId();
    expect(isValidRoomId(a)).toBe(true);
    expect(isValidRoomId(b)).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe("isValidRoomId", () => {
  it("accepts the expected shape", () => {
    expect(isValidRoomId("A".repeat(16))).toBe(true);
    expect(isValidRoomId("aZ0_-".padEnd(24, "x"))).toBe(true);
  });

  it("rejects too-short, too-long, or illegal-char ids", () => {
    expect(isValidRoomId("short")).toBe(false);
    expect(isValidRoomId("A".repeat(49))).toBe(false);
    expect(isValidRoomId("has space".padEnd(20, "x"))).toBe(false);
    expect(isValidRoomId("path/traversal/attempt")).toBe(false);
    expect(isValidRoomId("../../etc")).toBe(false);
  });
});

describe("corsHeaders", () => {
  it("echoes any origin when ALLOWED_ORIGINS is *", () => {
    const h = corsHeaders("https://evil.test", "*") as Record<string, string>;
    expect(h["Access-Control-Allow-Origin"]).toBe("https://evil.test");
  });

  it("falls back to * when wildcard and no origin header", () => {
    const h = corsHeaders(null, "*") as Record<string, string>;
    expect(h["Access-Control-Allow-Origin"]).toBe("*");
  });

  it("allows only listed origins otherwise", () => {
    const allowed = "https://example.pages.dev,https://staging.example.com";
    const ok = corsHeaders("https://example.pages.dev", allowed) as Record<string, string>;
    expect(ok["Access-Control-Allow-Origin"]).toBe("https://example.pages.dev");

    const second = corsHeaders("https://staging.example.com", allowed) as Record<string, string>;
    expect(second["Access-Control-Allow-Origin"]).toBe("https://staging.example.com");
  });

  it("omits CORS permission for a disallowed origin", () => {
    const h = corsHeaders("https://evil.test", "https://example.pages.dev") as Record<string, string>;
    expect(h["Access-Control-Allow-Origin"]).toBeUndefined();
  });

  it("does not accidentally authorize the opaque null origin", () => {
    const h = corsHeaders("null", "https://example.pages.dev") as Record<string, string>;
    expect(h["Access-Control-Allow-Origin"]).toBeUndefined();
  });

  it("always sets Vary: Origin so caches don't leak CORS decisions", () => {
    const h = corsHeaders("https://example.pages.dev", "https://example.pages.dev") as Record<string, string>;
    expect(h["Vary"]).toBe("Origin");
  });
});

describe("isOriginAllowed (WebSocket upgrade gate)", () => {
  it("permits everything (incl. missing origin) under wildcard", () => {
    expect(isOriginAllowed("https://anything.test", "*")).toBe(true);
    expect(isOriginAllowed(null, "*")).toBe(true);
  });

  it("permits only listed origins under a locked-down policy", () => {
    const allowed = "https://example.pages.dev,https://staging.example.com";
    expect(isOriginAllowed("https://example.pages.dev", allowed)).toBe(true);
    expect(isOriginAllowed("https://staging.example.com", allowed)).toBe(true);
  });

  it("rejects disallowed and absent origins under a locked-down policy", () => {
    const allowed = "https://example.pages.dev";
    expect(isOriginAllowed("https://evil.test", allowed)).toBe(false);
    expect(isOriginAllowed(null, allowed)).toBe(false); // non-browser client, no Origin
    expect(isOriginAllowed("", allowed)).toBe(false);
  });
});

describe("production origin policy", () => {
  it("keeps both the custom domain and Pages fallback in the Worker allowlist", () => {
    const wranglerConfig = readFileSync(
      new URL("../wrangler.toml", import.meta.url),
      "utf8",
    );
    expect(wranglerConfig).toContain("https://send.builtwai.com");
    expect(wranglerConfig).toContain("https://securesend.pages.dev");
  });
});

describe("paid-resource rate limits", () => {
  it("fails closed when the limiter is unavailable", async () => {
    const env = {
      ALLOWED_ORIGINS: "https://send.builtwai.com",
      RATE_LIMITER: {
        idFromName() {
          throw new Error("limiter unavailable");
        },
      },
    } as unknown as Env;
    const response = await worker.fetch(
      new Request(`https://signal.example/api/ice?room=${"A".repeat(24)}`, {
        headers: { Origin: "https://send.builtwai.com" },
      }),
      env,
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
  });
});

describe("missing ALLOWED_ORIGINS", () => {
  it("fails closed instead of crashing", () => {
    const h = corsHeaders("https://evil.test", undefined) as Record<string, string>;
    expect(h["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(isOriginAllowed("https://evil.test", undefined)).toBe(false);
  });

  it("serves the health check without ALLOWED_ORIGINS", async () => {
    const res = await worker.fetch(new Request("https://signal.example/health"), {} as Env);
    expect(res.status).toBe(200);
  });
});

describe("rateLimitKey", () => {
  it("keeps IPv4 addresses whole", () => {
    expect(rateLimitKey("203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("groups IPv6 addresses by /64", () => {
    const a = rateLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    const b = rateLimitKey("2001:0db8:0001:0002::1");
    const c = rateLimitKey("2001:db8:1:3::1");
    expect(a).toBe("2001:db8:1:2::/64");
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(rateLimitKey("2001:db8::")).toBe("2001:db8:0:0::/64");
  });

  it("uses one shared bucket when the header is missing", () => {
    expect(rateLimitKey(null)).toBe("anonymous");
  });
});

/** Env whose rate limiter always allows and whose rooms answer `roomStatus`. */
function envWithRoom(roomStatus: number) {
  const roomCalls: string[] = [];
  const env = {
    ALLOWED_ORIGINS: "https://send.builtwai.com",
    STUN_URLS: "stun:stun.example:3478",
    RATE_LIMITER: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => new Response(JSON.stringify({ allowed: true, remaining: 1, retryAfter: 0 })),
      }),
    },
    SIGNALING_ROOM: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (url: string) => {
          roomCalls.push(new URL(url).pathname);
          return new Response(null, { status: roomStatus });
        },
      }),
    },
  } as unknown as Env;
  return { env, roomCalls };
}

describe("TURN credential gating", () => {
  it("requires a room id", async () => {
    const { env } = envWithRoom(204);
    const res = await worker.fetch(new Request("https://signal.example/api/ice"), env);
    expect(res.status).toBe(400);
  });

  it("refuses rooms that don't have both peers connected", async () => {
    const { env, roomCalls } = envWithRoom(409);
    const res = await worker.fetch(new Request(`https://signal.example/api/ice?room=${"B".repeat(24)}`), env);
    expect(res.status).toBe(403);
    expect(roomCalls).toEqual(["/ice-eligible"]);
  });

  it("returns ICE servers for an eligible room", async () => {
    const { env } = envWithRoom(204);
    const res = await worker.fetch(new Request(`https://signal.example/api/ice?room=${"B".repeat(24)}`), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { iceServers: { urls: string }[] };
    expect(body.iceServers[0].urls).toBe("stun:stun.example:3478");
  });
});

describe("room creation", () => {
  it("registers the room with its Durable Object", async () => {
    const { env, roomCalls } = envWithRoom(204);
    const res = await worker.fetch(new Request("https://signal.example/api/rooms", { method: "POST" }), env);
    expect(res.status).toBe(201);
    expect(roomCalls).toEqual(["/init"]);
  });

  it("fails if the room can't be registered", async () => {
    const { env } = envWithRoom(500);
    const res = await worker.fetch(new Request("https://signal.example/api/rooms", { method: "POST" }), env);
    expect(res.status).toBe(503);
  });
});
