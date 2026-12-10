/** config.ts — runtime configuration sourced from Vite env vars. */

const PRODUCTION_SIGNAL_URL = "wss://securesend-signal.neil27.workers.dev";
const PRODUCTION_APP_HOSTS = new Set([
  "send.builtwai.com",
  "securesend.pages.dev",
]);

function fromEnv(key: string, fallback: string): string {
  const v = import.meta.env[key as keyof ImportMetaEnv];
  return typeof v === "string" && v.length > 0 ? v : fallback;
}

export function defaultSignalUrl(
  hostname = typeof location !== "undefined" ? location.hostname : "",
): string {
  const host = hostname.toLowerCase();
  if (
    PRODUCTION_APP_HOSTS.has(host) ||
    host.endsWith(".securesend.pages.dev")
  ) {
    return PRODUCTION_SIGNAL_URL;
  }
  return "ws://localhost:8787";
}

export const SIGNAL_URL = fromEnv("VITE_SIGNAL_URL", defaultSignalUrl());

export const APP_BASE_URL = fromEnv(
  "VITE_APP_BASE_URL",
  typeof location !== "undefined" ? location.origin : "http://localhost:5173",
);

/** Parse comma-separated ICE servers (from env) into RTCIceServer[]. */
export function getIceServers(): RTCIceServer[] {
  const raw = fromEnv("VITE_ICE_SERVERS", "stun:stun.l.google.com:19302");
  const servers: RTCIceServer[] = [];
  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (entry.startsWith("stun:")) {
      servers.push({ urls: entry });
    } else if (entry.startsWith("turn:") || entry.startsWith("turns:")) {
      // Format: turn:user:pass@host:port  (pass may itself be empty)
      const match = entry.match(/^(turns?):(?:([^:]+):([^@]+)@)?(.+)$/);
      if (match) {
        const [, scheme, user, pass, host] = match;
        const server: RTCIceServer = { urls: `${scheme}:${host}` };
        if (user) server.username = user;
        if (pass) server.credential = pass;
        servers.push(server);
      }
    }
  }
  return servers.length > 0
    ? servers
    : [{ urls: "stun:stun.l.google.com:19302" }];
}

/**
 * Fetch ICE servers (including short-lived TURN credentials) from the signaling
 * Worker's `/api/ice` endpoint. TURN dramatically improves connection success
 * for peers behind symmetric / carrier-grade NAT. The Worker only issues
 * credentials for a room with both peers connected, so the room id is
 * required. Falls back to the static env-var list (STUN) if the endpoint is
 * unavailable or refuses.
 */
export async function fetchIceServers(roomId?: string | null): Promise<RTCIceServer[]> {
  const httpBase = SIGNAL_URL.replace(/^ws:/, "http:")
    .replace(/^wss:/, "https:")
    .replace(/\/+$/, "");
  try {
    if (!roomId) throw new Error("no room");
    const res = await fetch(`${httpBase}/api/ice?room=${encodeURIComponent(roomId)}`, {
      cache: "no-store",
    });
    if (res.ok) {
      const data = (await res.json()) as { iceServers?: RTCIceServer[] };
      if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
        return data.iceServers;
      }
    }
  } catch {
    /* fall back to static config below */
  }
  return getIceServers();
}

/** Invite link expiry shown in the UI (mirrors backend ROOM_TTL_SECONDS). */
export const INVITE_TTL_SECONDS = 10 * 60;

/**
 * How long a Send for later copy stays on the server (mirrors the Worker's
 * STORE_TTL_SECONDS). Fixed server-side, so the UI states it rather than
 * offering a choice.
 */
export const STORE_TTL_SECONDS = 24 * 60 * 60;
