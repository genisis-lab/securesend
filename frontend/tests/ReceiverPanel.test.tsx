import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { ReceiverPanel } from "../src/components/ReceiverPanel";
import { SessionState } from "../src/lib/session";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  URL.createObjectURL = vi.fn(() => "blob:test");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function render(ui: React.ReactElement) {
  act(() => root.render(ui));
}

function completeState(receivedFiles: SessionState["receivedFiles"]): SessionState {
  return {
    phase: "complete",
    role: "responder",
    roomId: "room",
    inviteUrl: null,
    fingerprint: null,
    progress: null,
    error: null,
    receivedFiles,
    requiresPassphrase: false,
    expiresAt: null,
    reconnecting: false,
    recoveringConnection: false,
    delivered: false,
    itemCount: receivedFiles.length,
    connectionType: null,
    transferMode: "live",
    canStreamToDisk: false,
    savedToDisk: false,
    burnPending: false,
  };
}

const baseProps = {
  mode: "live" as const,
  roomId: "room",
  linkSecret: "secret",
  requiresPassphrase: false,
  onJoin: () => {},
  onStoreJoin: () => {},
  onDownloadToDisk: () => {},
  onReset: () => {},
};

describe("<ReceiverPanel>", () => {
  it("waits for a tap before joining, so link scanners can't consume the invite", () => {
    const onJoin = vi.fn();
    render(<ReceiverPanel {...baseProps} state={null} onJoin={onJoin} />);
    expect(onJoin).not.toHaveBeenCalled();

    const button = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Receive files",
    )!;
    expect(button).toBeTruthy();
    act(() => button.click());
    expect(onJoin).toHaveBeenCalledTimes(1);
    expect(onJoin).toHaveBeenCalledWith("room", "secret", undefined);
  });

  it("waits for a tap before downloading a stored transfer", () => {
    const onStoreJoin = vi.fn();
    render(
      <ReceiverPanel {...baseProps} mode="store" state={null} onStoreJoin={onStoreJoin} />,
    );
    expect(onStoreJoin).not.toHaveBeenCalled();
    const button = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Receive files",
    )!;
    act(() => button.click());
    expect(onStoreJoin).toHaveBeenCalledTimes(1);
  });

  it("doesn't confirm a save just because a preview rendered", async () => {
    const onSaved = vi.fn();
    const state = completeState([
      {
        meta: { name: "a.png", size: 3, mime: "image/png" },
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      } as any,
    ]);
    render(<ReceiverPanel {...baseProps} state={state} onSaved={onSaved} />);
    const img = container.querySelector("img");
    if (img) act(() => img.dispatchEvent(new Event("load")));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("treats Done as the recipient's confirmation and warns when it burns", () => {
    const onSaved = vi.fn();
    const onReset = vi.fn();
    const state = {
      ...completeState([
        {
          meta: { name: "a.png", size: 3, mime: "image/png" },
          blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
        } as any,
      ]),
      transferMode: "store" as const,
      burnPending: true,
    };
    render(
      <ReceiverPanel {...baseProps} mode="store" state={state} onSaved={onSaved} onReset={onReset} />,
    );
    expect(container.textContent).toContain("Tapping Done deletes the stored copy");
    const done = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Done",
    )!;
    act(() => done.click());
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("blocks incomplete invite links before joining", () => {
    const onJoin = vi.fn();
    render(
      <ReceiverPanel
        {...baseProps}
        state={null}
        linkSecret={undefined}
        onJoin={onJoin}
      />,
    );

    expect(onJoin).not.toHaveBeenCalled();
    expect(container.textContent).toContain("missing its secret key");
  });

  it("explains resumable stored downloads while waiting for a save location", () => {
    render(
      <ReceiverPanel
        {...baseProps}
        mode="store"
        linkSecret="secret"
        state={{
          ...completeState([]),
          phase: "ready-to-save",
          transferMode: "store",
          canStreamToDisk: true,
        }}
      />,
    );

    expect(container.textContent).toContain("resume automatically");
  });

  it("offers one ZIP download action for two or more in-memory received files", () => {
    render(
      <ReceiverPanel
        {...baseProps}
        state={completeState([
          {
            blob: new Blob(["one"], { type: "image/png" }),
            meta: { name: "one.png", size: 3, mime: "image/png", transferId: "a" },
          },
          {
            blob: new Blob(["two"], { type: "application/octet-stream" }),
            meta: { name: "two.bin", size: 3, mime: "application/octet-stream", transferId: "b" },
          },
        ])}
      />,
    );

    expect(container.textContent).toContain("2 items received");
    const buttons = [...container.querySelectorAll("button")].map((button) =>
      button.textContent?.trim(),
    );
    expect(buttons).toContain("Download all (2)");
  });

  it("does not offer a ZIP action for a single received file", () => {
    render(
      <ReceiverPanel
        {...baseProps}
        state={completeState([
          {
            blob: new Blob(["one"], { type: "image/png" }),
            meta: { name: "one.png", size: 3, mime: "image/png", transferId: "a" },
          },
        ])}
      />,
    );

    expect(container.textContent).not.toContain("Download all");
  });

  it("shows what's in a stored transfer before downloading it", async () => {
    const onStoreJoin = vi.fn();
    const onStorePreview = vi.fn(async () => ({
      files: [
        { name: "contract.pdf", size: 90_000, mime: "application/pdf" },
        { name: "photo.jpg", size: 2_000, mime: "image/jpeg" },
      ],
      totalBytes: 92_000,
      burn: true,
    }));
    await act(async () => {
      root.render(
        <ReceiverPanel
          {...baseProps}
          mode="store"
          state={null}
          onStoreJoin={onStoreJoin}
          onStorePreview={onStorePreview}
        />,
      );
    });
    expect(onStorePreview).toHaveBeenCalledWith("room", "secret", undefined);
    expect(onStoreJoin).not.toHaveBeenCalled();
    expect(container.querySelector("h2")?.textContent).toBe("2 files are waiting for you");
    expect(container.textContent).toContain("contract.pdf");
    expect(container.textContent).toContain("This link works once");

    const download = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Download files",
    )!;
    act(() => download.click());
    expect(onStoreJoin).toHaveBeenCalledWith("room", "secret", undefined);
  });

  it("unlocks a passphrase-protected stored transfer and explains a wrong passphrase", async () => {
    const onStorePreview = vi.fn(async (_id: string, _secret: string, pass?: string) => {
      if (pass !== "right-pass") {
        throw new Error("Couldn't decrypt this transfer. The link may be incomplete or the passphrase is wrong.");
      }
      return {
        files: [{ name: "a.txt", size: 5, mime: "text/plain" }],
        totalBytes: 5,
        burn: false,
      };
    });
    const onStoreJoin = vi.fn();
    render(
      <ReceiverPanel
        {...baseProps}
        mode="store"
        requiresPassphrase
        state={null}
        onStoreJoin={onStoreJoin}
        onStorePreview={onStorePreview}
      />,
    );
    // Nothing is fetched until the passphrase is entered.
    expect(onStorePreview).not.toHaveBeenCalled();
    expect(container.textContent).toContain("At least 4 characters");

    const input = container.querySelector("#receive-passphrase") as HTMLInputElement;
    const unlock = () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Unlock")!;
    expect(unlock().disabled).toBe(true);

    const type = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      act(() => {
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    // The show/hide toggle reveals what was typed.
    expect(input.type).toBe("password");
    act(() => (container.querySelector(".passphrase-field__toggle") as HTMLButtonElement).click());
    expect(input.type).toBe("text");

    type("wrong-pass");
    await act(async () => unlock().click());
    expect(container.textContent).toContain("That passphrase didn't unlock this transfer");

    type("right-pass");
    await act(async () => unlock().click());
    expect(container.querySelector("h2")?.textContent).toBe("A file is waiting for you");
    act(() =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "Download file")!
        .click(),
    );
    expect(onStoreJoin).toHaveBeenCalledWith("room", "secret", "right-pass");
  });

  it("shows a neutral screen for a link that expired or never existed", async () => {
    const onReset = vi.fn();
    await act(async () => {
      root.render(
        <ReceiverPanel
          {...baseProps}
          mode="store"
          state={null}
          onReset={onReset}
          onStorePreview={async () => {
            throw new Error("This transfer no longer exists.");
          }}
        />,
      );
    });
    expect(container.querySelector("h2")?.textContent).toBe("This link isn't available");
    expect(container.querySelector(".error-text")).toBeNull();

    render(<ReceiverPanel {...baseProps} state={{ ...completeState([]), phase: "expired" }} />);
    expect(container.textContent).toContain("expired or isn't valid");
  });

  it("lets the recipient cancel and keeps the safety code visible while receiving", () => {
    const onCancel = vi.fn();
    render(
      <ReceiverPanel
        {...baseProps}
        onCancel={onCancel}
        state={{ ...completeState([]), phase: "transferring", fingerprint: "ABCD 1234", itemCount: 2 }}
      />,
    );
    expect(container.querySelector("h2")?.textContent).toBe("Receiving 2 files");
    expect(container.querySelector(".fingerprint")?.textContent).toBe("ABCD 1234");
    const cancel = [...container.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
    act(() => cancel.click());
    expect(onCancel).toHaveBeenCalledTimes(1);

    render(<ReceiverPanel {...baseProps} state={{ ...completeState([]), phase: "cancelled" }} />);
    expect(container.textContent).toContain("You stopped this transfer");
  });

  it("makes Download all the one primary action when several files arrive", () => {
    render(
      <ReceiverPanel
        {...baseProps}
        state={completeState([
          {
            blob: new Blob(["one"], { type: "application/octet-stream" }),
            meta: { name: "one.bin", size: 3, mime: "application/octet-stream", transferId: "a" },
          },
          {
            blob: new Blob(["two"], { type: "application/octet-stream" }),
            meta: { name: "two.bin", size: 3, mime: "application/octet-stream", transferId: "b" },
          },
        ] as any)}
      />,
    );
    const buttons = [...container.querySelectorAll("button")];
    const primary = buttons.filter(
      (b) => b.classList.contains("btn") && !b.classList.contains("btn--ghost"),
    );
    expect(primary.map((b) => b.textContent)).toEqual(["Download all (2)"]);
  });
});
