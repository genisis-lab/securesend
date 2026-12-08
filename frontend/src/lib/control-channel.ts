/**
 * control-channel.ts — end-to-end protection for live-transfer control
 * messages (manifest, per-file metadata, checkpoints, ack/nack, abort).
 *
 * The DataChannel is DTLS-encrypted, but the DTLS fingerprints travel in SDP
 * through the signaling server. A malicious relay — the attacker the link
 * secret is meant to stop — could therefore man-in-the-middle DTLS and read or
 * rewrite plain JSON control messages (file names, sizes, item counts, the
 * delivery ack). File chunks were already AES-GCM encrypted; this module does
 * the same for control messages, under the same session key:
 *
 *   wire  = "E" ‖ base64( IV(12) ‖ AES-GCM(JSON) )
 *   AAD   = "securesend/v2/control/<direction>/<sequence>"
 *
 * Each direction has its own label and a strictly increasing sequence number
 * bound into the AAD, so a message can't be forged, replayed, reordered,
 * dropped (the next one fails), or reflected back to its sender.
 */

import { base64ToBytes, bytesToBase64, decryptChunk, encryptChunk, generateIV, IV_LENGTH } from "./crypto";

/**
 * Live-transfer protocol version, announced next to the ECDH public key.
 * Peers on different versions refuse to start instead of failing later.
 */
export const PROTOCOL_VERSION = 2;

const WIRE_PREFIX = "E";

type Label = "s2r" | "r2s";

export class ControlCipher {
  private sendSeq = 0;
  private recvSeq = 0;
  private readonly sendLabel: Label;
  private readonly recvLabel: Label;

  /** @param direction Our role in the transfer: "send" or "receive". */
  constructor(
    private readonly key: CryptoKey,
    direction: "send" | "receive",
  ) {
    this.sendLabel = direction === "send" ? "s2r" : "r2s";
    this.recvLabel = direction === "send" ? "r2s" : "s2r";
  }

  /** Encrypt the next outgoing message. Call in the order messages are sent. */
  async seal(message: unknown): Promise<string> {
    const seq = this.sendSeq++;
    const iv = generateIV();
    const plaintext = new TextEncoder().encode(JSON.stringify(message));
    const ct = await encryptChunk(this.key, iv, plaintext, aad(this.sendLabel, seq));
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv, 0);
    out.set(ct, iv.length);
    return WIRE_PREFIX + bytesToBase64(out);
  }

  /**
   * Decrypt the next incoming message. Throws on anything that isn't the
   * exact next message from the peer. Call in arrival order.
   */
  async open(wire: string): Promise<unknown> {
    if (!wire.startsWith(WIRE_PREFIX)) throw new Error("control-not-encrypted");
    const bytes = base64ToBytes(wire.slice(WIRE_PREFIX.length));
    if (bytes.length < IV_LENGTH + 16) throw new Error("control-too-short");
    const seq = this.recvSeq;
    const plaintext = await decryptChunk(
      this.key,
      bytes.subarray(0, IV_LENGTH),
      bytes.subarray(IV_LENGTH),
      aad(this.recvLabel, seq),
    );
    this.recvSeq = seq + 1;
    return JSON.parse(new TextDecoder().decode(plaintext));
  }
}

function aad(label: Label, seq: number): Uint8Array {
  return new TextEncoder().encode(`securesend/v2/control/${label}/${seq}`);
}

/**
 * Keeps a DataChannel's mixed traffic in order while control messages are
 * encrypted and decrypted asynchronously.
 *
 * Outbound: control messages are sealed in a queue, and binary frames sent
 * while a control message is still being sealed wait behind it, so a file's
 * metadata always reaches the peer before its first chunk.
 *
 * Inbound: everything is delivered in arrival order, and nothing is delivered
 * until a cipher is installed (messages that arrive while this side is still
 * deriving the key are held, not dropped). A message that fails to decrypt is
 * reported once and everything after it is discarded.
 */
export class SecureMessagePipe {
  private cipher: ControlCipher | null = null;
  private cipherReady: Promise<void>;
  private resolveCipher!: () => void;
  private outbound: Promise<void> = Promise.resolve();
  private pendingOutbound = 0;
  private inbound: Promise<void> = Promise.resolve();
  private broken = false;

  constructor(
    private readonly transport: {
      sendText: (data: string) => void;
      sendBinary: (data: Uint8Array) => void;
    },
    private readonly deliver: (data: ArrayBuffer | string) => void,
    private readonly onAuthFailure: (reason: string) => void,
  ) {
    this.cipherReady = new Promise((resolve) => {
      this.resolveCipher = resolve;
    });
  }

  /** Install the session cipher. Held inbound messages start flowing. */
  setCipher(cipher: ControlCipher): void {
    if (this.cipher) return;
    this.cipher = cipher;
    this.resolveCipher();
  }

  get hasCipher(): boolean {
    return this.cipher !== null;
  }

  /** Encrypt and send a control message, in call order. */
  sendControl(message: unknown): Promise<void> {
    const cipher = this.cipher;
    if (!cipher) return Promise.reject(new Error("control-cipher-missing"));
    this.pendingOutbound += 1;
    const step = this.outbound.then(async () => {
      try {
        this.transport.sendText(await cipher.seal(message));
      } finally {
        this.pendingOutbound -= 1;
      }
    });
    this.outbound = step.catch(() => undefined);
    return step;
  }

  /** Send a binary frame, after any control message still being sealed. */
  sendBinary(frame: Uint8Array): void {
    if (this.pendingOutbound === 0) {
      this.transport.sendBinary(frame);
      return;
    }
    this.outbound = this.outbound.then(() => this.transport.sendBinary(frame));
  }

  /** Feed a raw message from the DataChannel. */
  receive(data: ArrayBuffer | string): void {
    this.inbound = this.inbound.then(async () => {
      await this.cipherReady;
      if (this.broken) return;
      if (typeof data !== "string") {
        this.deliver(data);
        return;
      }
      let message: unknown;
      try {
        message = await this.cipher!.open(data);
      } catch {
        this.broken = true;
        this.onAuthFailure(
          "Couldn't verify a message from the other device. The connection may have been tampered with.",
        );
        return;
      }
      this.deliver(JSON.stringify(message));
    });
  }
}
