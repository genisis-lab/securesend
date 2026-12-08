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

  it("returns to the top when a send-for-later upload starts", () => {
    const onStart = vi.fn();
    const scrollTo = vi.mocked(window.scrollTo);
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
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, left: 0, behavior: "smooth" });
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
