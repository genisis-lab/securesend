import { describe, it, expect, vi } from "vitest";
import { ControlCipher, SecureMessagePipe } from "../src/lib/control-channel";

async function aesKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
}

describe("ControlCipher", () => {
  it("round-trips messages from sender to receiver and back", async () => {
    const key = await aesKey();
    const sender = new ControlCipher(key, "send");
    const receiver = new ControlCipher(key, "receive");

    const wire = await sender.seal({ type: "manifest", count: 2 });
    expect(wire.startsWith("E")).toBe(true);
    expect(wire).not.toContain("manifest");
    expect(await receiver.open(wire)).toEqual({ type: "manifest", count: 2 });

    const ack = await receiver.seal({ type: "ack" });
    expect(await sender.open(ack)).toEqual({ type: "ack" });
  });

  it("refuses plaintext control messages", async () => {
    const receiver = new ControlCipher(await aesKey(), "receive");
    await expect(receiver.open(JSON.stringify({ type: "complete" }))).rejects.toThrow(
      "control-not-encrypted",
    );
  });

  it("refuses replayed, reordered, and reflected messages", async () => {
    const key = await aesKey();
    const sender = new ControlCipher(key, "send");
    const first = await sender.seal({ n: 1 });
    const second = await sender.seal({ n: 2 });

    // Reordered: the second message can't be opened first.
    await expect(new ControlCipher(key, "receive").open(second)).rejects.toThrow();

    // Replayed: the same message can't be opened twice.
    const receiver = new ControlCipher(key, "receive");
    await receiver.open(first);
    await expect(receiver.open(first)).rejects.toThrow();

    // Reflected: a sender's own message doesn't open as one from the receiver.
    await expect(new ControlCipher(key, "send").open(first)).rejects.toThrow();
  });

  it("refuses messages under a different key", async () => {
    const wire = await new ControlCipher(await aesKey(), "send").seal({ type: "x" });
    await expect(new ControlCipher(await aesKey(), "receive").open(wire)).rejects.toThrow();
  });
});

describe("SecureMessagePipe", () => {
  function pipePair(key: CryptoKey) {
    const delivered: (string | ArrayBuffer)[] = [];
    const failures: string[] = [];
    const wire: (string | Uint8Array)[] = [];
    const pipe = new SecureMessagePipe(
      {
        sendText: (d) => wire.push(d),
        sendBinary: (d) => wire.push(d),
      },
      (d) => delivered.push(d),
      (reason) => failures.push(reason),
    );
    return { pipe, delivered, failures, wire, key };
  }

  it("holds inbound messages until the cipher is installed, then delivers in order", async () => {
    const key = await aesKey();
    const sender = new ControlCipher(key, "send");
    const { pipe, delivered } = pipePair(key);

    const binary = new Uint8Array([1, 2, 3]).buffer;
    pipe.receive(await sender.seal({ type: "file-meta" }));
    pipe.receive(binary);
    pipe.receive(await sender.seal({ type: "file-end" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(delivered).toHaveLength(0);

    pipe.setCipher(new ControlCipher(key, "receive"));
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    expect(JSON.parse(delivered[0] as string)).toEqual({ type: "file-meta" });
    expect(delivered[1]).toBe(binary);
    expect(JSON.parse(delivered[2] as string)).toEqual({ type: "file-end" });
  });

  it("reports tampering once and drops everything after it", async () => {
    const key = await aesKey();
    const { pipe, delivered, failures } = pipePair(key);
    pipe.setCipher(new ControlCipher(key, "receive"));

    pipe.receive(JSON.stringify({ type: "complete" }));
    pipe.receive(new Uint8Array([9]).buffer);
    pipe.receive(await new ControlCipher(key, "send").seal({ type: "ok" }));
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(delivered).toHaveLength(0);
    expect(failures[0]).toMatch(/tampered/);
  });

  it("sends a binary frame after the control message queued before it", async () => {
    const key = await aesKey();
    const { pipe, wire } = pipePair(key);
    pipe.setCipher(new ControlCipher(key, "send"));

    const sent = pipe.sendControl({ type: "file-meta" });
    pipe.sendBinary(new Uint8Array([7]));
    await sent;
    await vi.waitFor(() => expect(wire).toHaveLength(2));
    expect(typeof wire[0]).toBe("string");
    expect(wire[1]).toBeInstanceOf(Uint8Array);
  });

  it("rejects control sends before the cipher exists", async () => {
    const { pipe, wire } = pipePair(await aesKey());
    await expect(pipe.sendControl({ type: "x" })).rejects.toThrow("control-cipher-missing");
    expect(wire).toHaveLength(0);
  });
});
