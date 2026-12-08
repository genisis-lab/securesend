/**
 * SignalingRoom Durable Object.
 *
 * One instance == one ephemeral transfer room. It coordinates exactly two
 * peers and relays opaque handshake messages between them.
 *
 * Lifecycle / security rules implemented here:
 *   - A room must be created through `POST /api/rooms` (which calls `/init`
 *     here) before it accepts WebSockets, so the room-creation rate limit
 *     can't be skipped by inventing room ids.
 *   - Max 2 peers. A third connection is told `room-full` and closed.
 *   - The first peer to connect gets the `initiator` slot, the second the
 *     `responder` slot. Clients decide send/receive direction themselves and
 *     ignore the slot, so a peer that drops and reconnects simply takes the
 *     free slot.
 *   - Relays SDP, ICE, and *public* ECDH keys verbatim. Never inspects or
 *     stores `data` payloads.
 *   - Room auto-expires after ROOM_TTL_SECONDS (invite code lifetime) using a
 *     DO alarm. Expired rooms close all sockets and clear state.
 *   - Expired room ids are TOMBSTONED for 24h so a late connect cannot revive
 *     an expired invite link with a fresh TTL.
 *   - If a peer disconnects, the other is told `peer-left`.
 *   - Uses the WebSocket Hibernation API, so an idle room waiting for its
 *     second peer is not billed for duration.
 *   - No file bytes ever pass through here; the WebRTC DataChannel is P2P.
 */

import { Env } from "./index";
import { clampTtl, makeError, otherRole, PeerRole, SignalEnvelope } from "./protocol";

/** SDP/ICE signaling envelopes are small; bound relay memory and fan-out. */
const MAX_SIGNAL_BYTES = 64 * 1024;

/** Per-socket state that survives hibernation. */
interface PeerAttachment {
  role: PeerRole;
}

/** Hard bounds for a client-requested room TTL (defense against abuse). */
const MIN_TTL_SECONDS = 60; // 1 minute
const MAX_TTL_SECONDS = 24 * 60 * 60; // 24 hours

/**
 * How long an expired room id keeps refusing connections before its
 * tombstone is swept and storage returns to fully empty. Any realistic
 * "stale link clicked late" window is far shorter than this.
 */
const TOMBSTONE_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * A created room that nobody ever connects to is cleaned up after this long
 * (the longest TTL a sender can request).
 */
const UNUSED_ROOM_MS = MAX_TTL_SECONDS * 1000;

/** The slot a new connection should take, or null when the room is full. */
export function pickRole(occupied: PeerRole[]): PeerRole | null {
  if (!occupied.includes("initiator")) return "initiator";
  if (!occupied.includes("responder")) return "responder";
  return null;
}

/** The subset of DurableObjectState this class uses (kept small for tests). */
export type RoomState = Pick<
  DurableObjectState,
  "storage" | "blockConcurrencyWhile" | "acceptWebSocket" | "getWebSockets"
>;

export class SignalingRoom implements DurableObject {
  private state: RoomState;
  private env: Env;

  /** True once POST /api/rooms registered this room id. */
  private created = false;

  /** Absolute epoch-ms time at which this room expires (set on first connect). */
  private expiresAt = 0;

  /**
   * True once the room's TTL has elapsed. Persisted as a tombstone in storage
   * so it survives eviction. While set, ALL connection attempts are refused —
   * otherwise a connect arriving after the expiry alarm (which wipes storage)
   * would re-arm a brand-new TTL on the same room id, resurrecting an expired
   * invite link.
   */
  private expired = false;

  /** TURN credential sets handed out for this room so far. */
  private iceIssued = 0;

  constructor(state: RoomState, env: Env) {
    this.state = state;
    this.env = env;

    // Restore state after eviction or hibernation. Sockets survive
    // hibernation (see getWebSockets); everything else lives in storage.
    void this.state.blockConcurrencyWhile(async () => {
      if (await this.state.storage.get<boolean>("expired")) {
        this.expired = true;
        return;
      }
      this.created = (await this.state.storage.get<number>("createdAt")) !== undefined;
      const saved = await this.state.storage.get<number>("expiresAt");
      if (typeof saved === "number" && saved > 0) this.expiresAt = saved;
      this.iceIssued = (await this.state.storage.get<number>("iceIssued")) ?? 0;
    });
  }

  private ttlSeconds(): number {
    const n = parseInt(this.env.ROOM_TTL_SECONDS ?? "600", 10);
    return Number.isFinite(n) && n > 0 ? n : 600;
  }

  /**
   * Resolve the effective room TTL. The first peer MAY request a custom TTL
   * via the `?ttl=<seconds>` query param; we clamp it to [MIN, MAX]. If absent
   * or invalid, fall back to the configured default.
   */
  private resolveTtlSeconds(requested: number | null): number {
    return clampTtl(requested, this.ttlSeconds(), MIN_TTL_SECONDS, MAX_TTL_SECONDS);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal: POST /init from the Worker's room-creation endpoint.
    if (url.pathname === "/init" && request.method === "POST") {
      if (this.expired) return new Response("expired", { status: 410 });
      if (!this.created) {
        this.created = true;
        await this.state.storage.put("createdAt", Date.now());
        await this.state.storage.setAlarm(Date.now() + UNUSED_ROOM_MS);
      }
      return new Response(null, { status: 204 });
    }

    // Internal: may this room receive TURN credentials? Only while both peers
    // are connected, and at most `max` times per room.
    if (url.pathname === "/ice-eligible" && request.method === "POST") {
      const max = parseInt(url.searchParams.get("max") ?? "", 10);
      if (!this.created || this.expired || this.isPastDeadline()) {
        return new Response("not-found", { status: 404 });
      }
      if (this.openSockets().length < 2) {
        return new Response("waiting-for-peer", { status: 409 });
      }
      if (Number.isFinite(max) && this.iceIssued >= max) {
        return new Response("ice-limit", { status: 429 });
      }
      this.iceIssued += 1;
      await this.state.storage.put("iceIssued", this.iceIssued);
      return new Response(null, { status: 204 });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    // The first peer may request a custom expiry via ?ttl=<seconds>.
    const ttlParam = url.searchParams.get("ttl");
    const requestedTtl = ttlParam !== null ? parseInt(ttlParam, 10) : null;

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    await this.acceptPeer(server, requestedTtl);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Decide the role for an incoming connection, or refuse it. */
  async acceptPeer(socket: WebSocket, requestedTtl: number | null): Promise<void> {
    // Refuse rooms that were never created, have been tombstoned by the
    // alarm, or are past their deadline while the alarm hasn't fired yet.
    // Close code 4002 is terminal on the client (no reconnect loop).
    if (!this.created || this.expired || this.isPastDeadline()) {
      this.refuse(socket, "room-expired", 4002);
      return;
    }

    const role = pickRole(this.occupiedRoles());
    if (!role) {
      this.refuse(socket, "room-full", 4001);
      return;
    }

    // Schedule room expiry on the first ever connection. The TTL is fixed for
    // the room's lifetime once set, so only the first peer's value matters.
    if (this.expiresAt === 0) {
      const ttl = this.resolveTtlSeconds(requestedTtl);
      this.expiresAt = Date.now() + ttl * 1000;
      await this.state.storage.put("expiresAt", this.expiresAt);
      await this.state.storage.setAlarm(this.expiresAt);
    }

    // Hibernatable accept: the DO can be evicted between messages without
    // dropping the socket, and duration billing stops while idle.
    this.state.acceptWebSocket(socket);
    socket.serializeAttachment({ role } satisfies PeerAttachment);

    const peers = this.openSockets();
    const peerPresent = peers.length === 2;

    // Tell the new peer its slot, whether the other peer is already here, and
    // the room's absolute expiry time so the UI can show an accurate countdown.
    this.sendRaw(
      socket,
      JSON.stringify({
        kind: "welcome",
        role,
        peerPresent,
        expiresAt: this.expiresAt,
      } satisfies SignalEnvelope),
    );

    // Notify the other peer that someone joined.
    if (peerPresent) {
      for (const other of peers) {
        if (other !== socket) {
          this.sendRaw(other, JSON.stringify({ kind: "peer-joined" } satisfies SignalEnvelope));
        }
      }
    }
  }

  /** Relay a peer message to the other peer. Server never reads `data`. */
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const from = this.roleOf(socket);
    if (!from) return;

    let parsed: SignalEnvelope;
    try {
      let text: string;
      if (typeof message === "string") {
        if (new TextEncoder().encode(message).byteLength > MAX_SIGNAL_BYTES) {
          this.sendRaw(socket, makeError("message-too-large"));
          return;
        }
        text = message;
      } else {
        if (message.byteLength > MAX_SIGNAL_BYTES) {
          this.sendRaw(socket, makeError("message-too-large"));
          return;
        }
        text = new TextDecoder().decode(message);
      }
      parsed = JSON.parse(text) as SignalEnvelope;
    } catch {
      this.sendRaw(socket, makeError("malformed-message"));
      return;
    }

    // The only message kind a peer is allowed to send is `signal`.
    // Everything else is ignored to keep the relay surface minimal.
    if (!parsed || parsed.kind !== "signal") return;

    const target = this.socketFor(otherRole(from));
    if (!target) {
      // Other peer not present yet; let sender know so it can wait.
      this.sendRaw(socket, JSON.stringify({ kind: "peer-left" } satisfies SignalEnvelope));
      return;
    }

    // Relay verbatim. We deliberately re-serialize ONLY the envelope we trust
    // (kind + data) so no extra fields leak through, but we never look inside
    // `data.payload`.
    this.sendRaw(
      target,
      JSON.stringify({ kind: "signal", data: parsed.data } satisfies SignalEnvelope),
    );
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    this.onPeerGone(socket);
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      /* already closed */
    }
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    this.onPeerGone(socket);
  }

  private onPeerGone(socket: WebSocket): void {
    const role = this.roleOf(socket);
    if (!role) return;
    const other = this.socketFor(otherRole(role));
    if (other) {
      this.sendRaw(other, JSON.stringify({ kind: "peer-left" } satisfies SignalEnvelope));
    }
  }

  /**
   * DO alarm — fires twice per room:
   *   Phase 1 (TTL elapsed, or created but never used): close everything,
   *   wipe state, and leave a persisted tombstone so a late connect cannot
   *   revive the room id with a fresh TTL. Schedules phase 2.
   *   Phase 2 (tombstone window over): sweep the tombstone so the DO's storage
   *   returns to fully empty (no per-room residue).
   */
  async alarm(): Promise<void> {
    if (this.expired) {
      await this.state.storage.deleteAll();
      return;
    }

    for (const socket of this.state.getWebSockets()) {
      this.sendRaw(socket, JSON.stringify({ kind: "room-expired" } satisfies SignalEnvelope));
      try {
        socket.close(4002, "room-expired");
      } catch {
        /* socket may already be closed */
      }
    }
    await this.state.storage.deleteAll();

    this.expired = true;
    await this.state.storage.put("expired", true);
    await this.state.storage.setAlarm(Date.now() + TOMBSTONE_MS);
  }

  // --- helpers ---------------------------------------------------------------

  private isPastDeadline(): boolean {
    return this.expiresAt > 0 && Date.now() >= this.expiresAt;
  }

  /** Sockets that are still open (closing sockets don't hold a slot). */
  private openSockets(): WebSocket[] {
    return this.state
      .getWebSockets()
      .filter((ws) => ws.readyState === 1 /* OPEN */ && this.roleOf(ws) !== null);
  }

  private occupiedRoles(): PeerRole[] {
    return this.openSockets()
      .map((ws) => this.roleOf(ws))
      .filter((r): r is PeerRole => r !== null);
  }

  private roleOf(socket: WebSocket): PeerRole | null {
    try {
      const attachment = socket.deserializeAttachment() as PeerAttachment | null;
      return attachment?.role ?? null;
    } catch {
      return null;
    }
  }

  private socketFor(role: PeerRole): WebSocket | null {
    return this.openSockets().find((ws) => this.roleOf(ws) === role) ?? null;
  }

  private refuse(socket: WebSocket, kind: "room-full" | "room-expired", code: number): void {
    // Accepted through the Hibernation API too (with no role attachment, so
    // it never counts as a peer); its close is handled by webSocketClose.
    this.state.acceptWebSocket(socket);
    this.sendRaw(socket, JSON.stringify({ kind } satisfies SignalEnvelope));
    try {
      socket.close(code, kind);
    } catch {
      /* ignore */
    }
  }

  private sendRaw(socket: WebSocket, data: string): void {
    try {
      socket.send(data);
    } catch {
      /* peer gone; ignore */
    }
  }
}
