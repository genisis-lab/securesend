import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { SenderPanel } from "../src/components/SenderPanel";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function render(ui: React.ReactElement) {
  act(() => root.render(ui));
}

function click(el: Element | null) {
  if (!el) throw new Error("element to click not found");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function change(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const baseState = {
  phase: "idle",
  role: "initiator",
  roomId: "room",
  inviteUrl: null,
  fingerprint: null,
  progress: null,
  error: null,
  receivedFiles: [],
  requiresPassphrase: false,
  expiresAt: Date.now() + 600_000,
  reconnecting: false,
  recoveringConnection: false,
  delivered: false,
  itemCount: 1,
  connectionType: null,
  transferMode: "live",
  canStreamToDisk: false,
  savedToDisk: false,
  burnPending: false,
};

describe("<SenderPanel>", () => {
  it("lets senders rename, reorder, and include a note with multiple files", () => {
    const onStart = vi.fn();
    render(
      <SenderPanel
        state={null}
        onStart={onStart}
        onCancel={() => {}}
        onReset={() => {}}
        initialFiles={[
          new File(["a"], "a.txt", { type: "text/plain" }),
          new File(["b"], "b.txt", { type: "text/plain" }),
        ]}
      />,
    );

    expect(container.textContent).toContain("2 items");
    expect(container.textContent).toContain("Move down");
    expect(container.textContent).toContain("Optional message");
    expect(container.textContent).toContain("What can the server see?");

    const renameInputs = [...container.querySelectorAll<HTMLInputElement>('input[aria-label^="Rename"]')];
    change(renameInputs[0], "renamed-a.txt");
    const moveDown = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Move down",
    );
    click(moveDown ?? null);

    const note = container.querySelector<HTMLTextAreaElement>("#file-note");
    change(note!, "please review these");

    const create = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Create secure invite"),
    );
    click(create ?? null);

    expect(onStart).toHaveBeenCalledOnce();
    const sent = onStart.mock.calls[0][0] as File[];
    expect(sent.map((file) => file.name)).toEqual([
      "b.txt",
      "renamed-a.txt",
      expect.stringMatching(/^securesend-message-/),
    ]);
  });

  it("surfaces passphrase strength and can generate a memorable passphrase", () => {
    render(
      <SenderPanel
        state={null}
        onStart={() => {}}
        onCancel={() => {}}
        onReset={() => {}}
        initialText="secret"
      />,
    );

    const passphraseToggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    click(passphraseToggle);
    expect(container.textContent).toContain("Passphrase strength");

    const generate = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Generate passphrase"),
    );
    click(generate ?? null);

    const passphraseInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(passphraseInput?.value.split("-").length).toBe(4);
  });

  it("brings the panel back into view when a send-for-later upload starts", () => {
    const onStart = vi.fn();
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(
      <SenderPanel
        state={null}
        onStart={onStart}
        onCancel={() => {}}
        onReset={() => {}}
        initialFiles={[new File(["data"], "file.txt", { type: "text/plain" })]}
      />,
    );

    const store = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Send for later"),
    );
    click(store ?? null);
    // Stored copies have a fixed lifetime, so it's stated, not offered.
    expect(container.querySelector("#expiry-select")).toBeNull();
    expect(container.textContent).toContain("Expires after 24 hours");

    // The user has scrolled down to the button: the panel top is off screen.
    const card = container.querySelector(".card") as HTMLElement;
    vi.spyOn(card, "getBoundingClientRect").mockReturnValue({ top: -400 } as DOMRect);
    const create = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Create secure invite"),
    );
    click(create ?? null);

    expect(onStart).toHaveBeenCalledWith(
      expect.any(Array),
      undefined,
      600,
      "store",
      false,
    );
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });

  it("headlines the invite screen and says what's being sent", () => {
    const files = [
      new File(["a".repeat(2048)], "photo.jpg", { type: "image/jpeg" }),
      new File(["b".repeat(1024)], "notes.pdf", { type: "application/pdf" }),
    ];
    const onStart = vi.fn();
    render(
      <SenderPanel state={null} onStart={onStart} onCancel={() => {}} onReset={() => {}} initialFiles={files} />,
    );
    click(
      [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Create secure invite"),
      ) ?? null,
    );
    const waiting = {
      ...baseState,
      phase: "waiting-for-peer",
      inviteUrl: "https://example.test/#/r/room/k/secret",
      transferMode: "live",
      itemCount: 2,
    };
    render(
      <SenderPanel state={waiting as any} onStart={onStart} onCancel={() => {}} onReset={() => {}} initialFiles={files} />,
    );
    expect(container.querySelector("h2")?.textContent).toBe("Share this link");
    expect(container.textContent).toContain("2 files · 3.07 KB");
    expect(container.textContent).toContain("photo.jpg");
    // No passphrase: the warning suggests one for next time, not "below".
    expect(container.textContent).toContain("next time, add a passphrase");
    expect(container.textContent).not.toContain("passphrase below");

    // The safety code stays on screen once the transfer starts.
    render(
      <SenderPanel
        state={{ ...waiting, phase: "transferring", fingerprint: "ABCD 1234" } as any}
        onStart={onStart}
        onCancel={() => {}}
        onReset={() => {}}
        initialFiles={files}
      />,
    );
    expect(container.querySelector("h2")?.textContent).toBe("Sending 2 files");
    expect(container.querySelector(".fingerprint")?.textContent).toBe("ABCD 1234");
    const cancel = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Cancel transfer",
    );
    expect(cancel?.className).toContain("btn--danger-outline");
  });

  it("lets the sender delete a stored copy from the share screen", async () => {
    const onDeleteStored = vi.fn(async () => {});
    const state = {
      phase: "stored",
      role: "initiator",
      roomId: null,
      inviteUrl: "https://example.test/#/s/abc/k/def",
      fingerprint: null,
      progress: null,
      error: null,
      receivedFiles: [],
      requiresPassphrase: false,
      expiresAt: Date.now() + 60_000,
      reconnecting: false,
      recoveringConnection: false,
      delivered: false,
      itemCount: 1,
      connectionType: null,
      transferMode: "store",
      canStreamToDisk: false,
      savedToDisk: false,
      burnPending: false,
    } as const;
    render(
      <SenderPanel
        state={state as any}
        onStart={() => {}}
        onCancel={() => {}}
        onReset={() => {}}
        onDeleteStored={onDeleteStored}
      />,
    );
    const del = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Delete stored copy now"),
    );
    await act(async () => {
      del?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onDeleteStored).toHaveBeenCalledTimes(1);

    render(
      <SenderPanel
        state={{ ...state, phase: "deleted", inviteUrl: null } as any}
        onStart={() => {}}
        onCancel={() => {}}
        onReset={() => {}}
        onDeleteStored={onDeleteStored}
      />,
    );
    expect(container.textContent).toContain("Stored copy deleted");
  });
});
