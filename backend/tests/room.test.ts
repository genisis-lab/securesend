import { describe, it, expect } from "vitest";
import { SignalingRoom, pickRole, type RoomState } from "../src/room";
import type { Env } from "../src/index";

/** Server-side socket double with the Hibernation API surface the room uses. */
class FakeSocket {
  readyState = 1;
  sent: { kind: string; [k: string]: unknown }[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private attachment: unknown = null;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  serializeAttachment(value: unknown) {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment() {
    return this.attachment;
  }
}

async function makeRoom() {
  const storage = new Map<string, unknown>();
  let alarm: number | null = null;
  const sockets: FakeSocket[] = [];
  const state = {
    storage: {
      get: async (key: string) => storage.get(key),
      put: async (key: string, value: unknown) => {
        storage.set(key, value);
      },
      deleteAll: async () => storage.clear(),
      setAlarm: async (at: number) => {
        alarm = at;
      },
    },
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
    acceptWebSocket: (ws: FakeSocket) => {
      sockets.push(ws);
    },
    getWebSockets: () => sockets.filter((ws) => ws.readyState !== 3),
  } as unknown as RoomState;
  const room = new SignalingRoom(state, { ROOM_TTL_SECONDS: "600" } as Env);
  // The runtime holds events until the constructor's blockConcurrencyWhile
  // finishes; the fake can't, so let it settle first.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const connect = async () => {
    const ws = new FakeSocket();
    await room.acceptPeer(ws as unknown as WebSocket, null);
    return ws;
  };
  const init = () => room.fetch(new Request("https://room/init", { method: "POST" }));
  const iceEligible = () =>
    room.fetch(new Request("https://room/ice-eligible?max=2", { method: "POST" }));
  return { room, storage, connect, init, iceEligible, alarmAt: () => alarm };
}

describe("pickRole", () => {
  it("fills initiator, then responder, then refuses", () => {
    expect(pickRole([])).toBe("initiator");
    expect(pickRole(["initiator"])).toBe("responder");
    expect(pickRole(["responder"])).toBe("initiator");
    expect(pickRole(["initiator", "responder"])).toBeNull();
  });
});

describe("SignalingRoom", () => {
  it("refuses WebSockets for rooms that were never created", async () => {
    const { connect } = await makeRoom();
    const ws = await connect();
    expect(ws.sent).toEqual([{ kind: "room-expired" }]);
    expect(ws.closed?.code).toBe(4002);
  });

  it("welcomes two peers, relays signals, and rejects a third", async () => {
    const { init, connect } = await makeRoom();
    expect((await init()).status).toBe(204);
    const a = await connect();
    expect(a.sent[0]).toMatchObject({ kind: "welcome", role: "initiator", peerPresent: false });
    const b = await connect();
    expect(b.sent[0]).toMatchObject({ kind: "welcome", role: "responder", peerPresent: true });
    expect(a.sent.at(-1)).toEqual({ kind: "peer-joined" });

    const c = await connect();
    expect(c.sent).toEqual([{ kind: "room-full" }]);
    expect(c.closed?.code).toBe(4001);
  });

  it("relays only signal envelopes between peers", async () => {
    const { room, init, connect } = await makeRoom();
    await init();
    const a = await connect();
    const b = await connect();
    await room.webSocketMessage(
      a as unknown as WebSocket,
      JSON.stringify({ kind: "signal", data: { type: "offer", payload: "x" }, extra: "dropped" }),
    );
    expect(b.sent.at(-1)).toEqual({ kind: "signal", data: { type: "offer", payload: "x" } });
    const before = b.sent.length;
    await room.webSocketMessage(a as unknown as WebSocket, JSON.stringify({ kind: "welcome" }));
    expect(b.sent.length).toBe(before);
  });

  it("tells the remaining peer when the other leaves, and frees the slot", async () => {
    const { room, init, connect } = await makeRoom();
    await init();
    const a = await connect();
    const b = await connect();
    a.readyState = 3;
    await room.webSocketClose(a as unknown as WebSocket, 1001, "gone");
    expect(b.sent.at(-1)).toEqual({ kind: "peer-left" });
    const a2 = await connect();
    expect(a2.sent[0]).toMatchObject({ kind: "welcome", role: "initiator", peerPresent: true });
  });

  it("grants TURN eligibility only with both peers present, up to the cap", async () => {
    const { init, connect, iceEligible } = await makeRoom();
    expect((await iceEligible()).status).toBe(404);
    await init();
    await connect();
    expect((await iceEligible()).status).toBe(409);
    await connect();
    expect((await iceEligible()).status).toBe(204);
    expect((await iceEligible()).status).toBe(204);
    expect((await iceEligible()).status).toBe(429);
  });

  it("tombstones on expiry so a late connect can't revive the room", async () => {
    const { room, init, connect, storage, alarmAt } = await makeRoom();
    await init();
    const a = await connect();
    expect(alarmAt()).toBeGreaterThan(Date.now());
    await room.alarm();
    expect(a.sent.at(-1)).toEqual({ kind: "room-expired" });
    expect(storage.get("expired")).toBe(true);
    expect((await init()).status).toBe(410);
    const late = await connect();
    expect(late.closed?.code).toBe(4002);
    // Phase 2 sweeps the tombstone.
    await room.alarm();
    expect(storage.size).toBe(0);
  });
});
