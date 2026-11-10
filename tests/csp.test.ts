import { expect, test } from "bun:test";
import { readerContentSecurityPolicy, secureReaderHtml } from "../src/server/csp";

test("reader HTML gets a fresh script nonce without permitting inline script generally", async () => {
  const page = () => new Response('<script>restore()</script><script type="module" src="/assets/app.js"></script>', { status: 409, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-length": "99" } });
  const first = await secureReaderHtml(page()), second = await secureReaderHtml(page());
  const policy = first.headers.get("content-security-policy")!;
  const nonce = /'nonce-([^']+)'/.exec(policy)![1]!;
  expect(policy).toBe(readerContentSecurityPolicy(nonce));
  expect(policy.split("; ").find(value => value.startsWith("script-src"))).not.toContain("unsafe-inline");
  expect(second.headers.get("content-security-policy")).not.toBe(policy);
  expect(first.status).toBe(409);
  expect(first.headers.get("content-length")).toBeNull();
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(await first.text()).toContain(`<script nonce="${nonce}">restore()`);
});

test("CSP leaves assets and already secured pages intact", async () => {
  for (const response of [new Response("asset", { headers: { "content-type": "image/svg+xml" } }), new Response("secured", { headers: { "content-type": "text/html", "content-security-policy": "default-src 'none'" } })]) {
    expect(await secureReaderHtml(response)).toBe(response);
  }
});
