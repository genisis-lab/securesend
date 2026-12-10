import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { InviteLink } from "../src/components/InviteLink";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // jsdom has no navigator.share; remove the stub if a test added one.
  delete (navigator as { share?: unknown }).share;
});

const url = "https://example.test/#/r/room/k/secret";
const buttonLabels = () =>
  [...container.querySelectorAll("button")].map((b) => b.textContent?.trim());

describe("<InviteLink>", () => {
  it("offers the native share sheet first where the browser has one", async () => {
    const share = vi.fn(async () => {});
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    act(() => root.render(<InviteLink url={url} expiresAt={Date.now() + 60_000} />));
    expect(buttonLabels()).toEqual(["Share link", "Copy link", "QR code"]);
    await act(async () => (container.querySelector("button") as HTMLButtonElement).click());
    expect(share).toHaveBeenCalledWith({ title: "SecureSend invite", url });
  });

  it("falls back to Copy as the main button without a share sheet", () => {
    act(() => root.render(<InviteLink url={url} expiresAt={Date.now() + 60_000} />));
    expect(buttonLabels()).toEqual(["Copy link", "QR code"]);
    expect(container.querySelector("button")?.className).not.toContain("btn--ghost");
  });

  it("tells a passphrase sender to send the passphrase separately", () => {
    act(() =>
      root.render(<InviteLink url={url} expiresAt={Date.now() + 60_000} hasPassphrase />),
    );
    expect(container.textContent).toContain("send the passphrase separately");
    expect(container.textContent).not.toContain("add a passphrase");
  });
});
