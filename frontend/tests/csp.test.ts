// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { allowDevInlineStyles, stripDevCsp } from "../vite.config";

const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
const headers = readFileSync(resolve(process.cwd(), "public/_headers"), "utf8");

function connectSrc(policy: string): string {
  return /connect-src ([^;"]*)/.exec(policy)?.[1].trim() ?? "";
}

describe("production CSP", () => {
  it("drops the local dev Worker from the built page", () => {
    const transform = stripDevCsp().transformIndexHtml as (html: string) => string;
    const built = transform(indexHtml);
    const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(built)?.[1] ?? "";
    expect(meta).not.toContain("localhost");
    // The meta tag and the _headers policy allow exactly the same origins.
    const header = /Content-Security-Policy: (.*)/.exec(headers)?.[1] ?? "";
    expect(connectSrc(meta)).toBe(connectSrc(header));
  });

  it("keeps the local Worker in the source page for npm run dev", () => {
    expect(indexHtml).toContain("ws://localhost:8787");
  });

  it("keeps style-src strict in production but lets the dev server inject styles", () => {
    const build = stripDevCsp().transformIndexHtml as (html: string) => string;
    expect(build(indexHtml)).not.toContain("unsafe-inline");
    expect(allowDevInlineStyles().apply).toBe("serve");
    const dev = allowDevInlineStyles().transformIndexHtml as (html: string) => string;
    expect(dev(indexHtml)).toContain("style-src 'self' 'unsafe-inline'");
  });
});
