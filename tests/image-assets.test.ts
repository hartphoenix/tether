import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon, type DaemonOptions, type TetherDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { imageDisplayUrl } from "../src/web/image-url";

const roots: string[] = [];
const daemons: TetherDaemon[] = [];
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(markdown: string, options: Pick<DaemonOptions, "accountCheck"> = {}) {
  const root = await realpath(await mkdtemp("/tmp/tether-images-")); roots.push(root);
  await mkdir(join(root, "docs")); await mkdir(join(root, "assets"));
  const path = join(root, "docs", "test.md"); await writeFile(path, markdown);
  await writeFile(join(root, "assets", "a b.png"), png);
  const daemon = createDaemon({ accountCheck: { status: "not_applicable" }, ...options, config: resolveConfig({ runtimeDir: join(root, "runtime"), configDir: join(root, "config") }) });
  daemons.push(daemon); await daemon.ready;
  const grant = await daemon.service.open(path);
  const response = await fetch((await daemon.launchView(grant.documentId)).url, { redirect: "manual" });
  const base = new URL(response.headers.get("location")!, daemon.origin);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const image = (src: string, headers: Record<string, string> = {}) => fetch(new URL(imageDisplayUrl(src), base), { headers: { cookie, ...headers } });
  return { root, path, daemon, base, cookie, image };
}

test("local inline and reference images resolve from the document, preserving Markdown and supporting revalidation", async () => {
  const source = "![inline](../assets/a%20b.png)\n\n![reference][PIC]\n\n[pic]: <../assets/a b.png>\n";
  const f = await fixture(source);
  for (const src of ["../assets/a%20b.png", "../assets/a b.png"]) {
    const response = await f.image(src);
    expect(response.status).toBe(200); expect(response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect((await f.image(src, { "if-none-match": response.headers.get("etag")! })).status).toBe(304);
  }
  expect(await readFile(f.path, "utf8")).toBe(source);
});

test("image access needs a scoped session and an actual image reference, not a link or code example", async () => {
  const f = await fixture("[link](../assets/a%20b.png)\n\n```md\n![example](../assets/a%20b.png)\n```\n");
  expect((await fetch(new URL(imageDisplayUrl("../assets/a%20b.png"), f.base))).status).toBe(401);
  expect((await f.image("../assets/a%20b.png")).status).toBe(403);
  await writeFile(f.path, "![actual](../assets/a%20b.png)\n");
  expect((await f.image("../assets/a%20b.png")).status).toBe(200);
  await writeFile(f.path, "Reference removed\n");
  expect((await f.image("../assets/a%20b.png")).status).toBe(403);
});

test("missing and non-image files fail; SVG responses are sandboxed", async () => {
  const f = await fixture("![missing](none.png)\n![fake](fake.png)\n![svg](drawing.svg#shape)\n");
  await writeFile(join(f.root, "docs", "fake.png"), "not an image");
  await writeFile(join(f.root, "docs", "drawing.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
  expect((await f.image("none.png")).status).toBe(404);
  expect((await f.image("fake.png")).status).toBe(415);
  const svg = await f.image("drawing.svg#shape");
  expect(svg.status).toBe(200);
  expect(svg.headers.get("content-type")).toBe("image/svg+xml");
  expect(svg.headers.get("content-security-policy")).toContain("sandbox");
  expect(svg.headers.get("x-content-type-options")).toBe("nosniff");
});

test("explicit symlink images resolve, and replaced targets must still be images", async () => {
  const f = await fixture("![linked](linked.png)\n");
  const link = join(f.root, "docs", "linked.png");
  await symlink(join(f.root, "assets", "a b.png"), link);
  expect((await f.image("linked.png")).status).toBe(200);
  await unlink(link); await symlink(f.path, link);
  expect((await f.image("linked.png")).status).toBe(415);
});

test("display mapping leaves remote and uploaded URLs alone and encodes local queries once", () => {
  for (const src of ["https://example.com/a.png", "//example.com/a.png", "data:image/png;base64,AA==", "blob:https://example.com/id"]) expect(imageDisplayUrl(src)).toBe(src);
  const url = new URL(imageDisplayUrl("a%20b.svg#shape"), "http://localhost/s/id/");
  expect(url.pathname).toBe("/s/id/api/image");
  expect(url.searchParams.get("src")).toBe("a%20b.svg#shape");
  expect(url.hash).toBe("#shape");
});

test("uploads stay beside the document, encode names, never overwrite, and load after a Markdown save", async () => {
  const f = await fixture("Original\n");
  const upload = (name: string) => fetch(new URL(`api/image?name=${encodeURIComponent(name)}`, f.base), {
    method: "POST", headers: { cookie: f.cookie, origin: f.daemon.origin, "content-type": "image/png", "x-tether-location-version": "1" }, body: png,
  });
  const first = await upload("a b#%.png"); expect(first.status).toBe(200);
  const {source} = await first.json(); expect(source).toBe("a%20b%23%25.png");
  const second = await upload("a b#%.png"); expect((await second.json()).source).toBe("a%20b%23%25-1.png");
  expect(await readFile(join(f.root, "docs", "a b#%.png"))).toEqual(png);
  const unnamed = await upload(""); expect((await unnamed.json()).source).toMatch(/^test-\d{8}-\d{6}\.png$/);
  expect(await readFile(f.path, "utf8")).toBe("Original\n");
  expect((await f.image(source)).status).toBe(403); // No directory-wide read grant.
  await writeFile(f.path, `![1.00](${source})\n`);
  expect((await f.image(source)).status).toBe(200);
});

test("colon-bearing upload names remain relative through save, collision and image reads", async () => {
  const f = await fixture("Original\n");
  const sources: string[] = [];
  for (let index = 0; index < 2; index++) {
    const response = await fetch(new URL("api/image?name=diagram%3Aoverview.png", f.base), {
      method: "POST", headers: { cookie: f.cookie, origin: f.daemon.origin, "content-type": "image/png", "x-tether-location-version": "1" }, body: png,
    });
    expect(response.status).toBe(200);
    const { source } = await response.json();
    expect(source).toBe(index ? "./diagram%3Aoverview-1.png" : "./diagram%3Aoverview.png");
    expect(await readFile(join(f.root, "docs", decodeURIComponent(source)))).toEqual(png);
    sources.push(source);
  }
  const snapshot = await (await fetch(new URL("api/file", f.base), { headers: { cookie: f.cookie } })).json();
  const markdown = sources.map(source => `![1.00](${source})`).join("\n\n") + "\n";
  const saved = await fetch(new URL("api/file", f.base), {
    method: "PUT", headers: { cookie: f.cookie, origin: f.daemon.origin, "content-type": "application/json" },
    body: JSON.stringify({ body: markdown, expectedBodyRevision: snapshot.bodyRevision, expectedLocationVersion: 1 }),
  });
  expect(saved.status).toBe(200);
  expect(await readFile(f.path, "utf8")).toBe(markdown);
  for (const source of sources) {
    const image = await f.image(source);
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
  }
});

test("uploads reject traversal, invalid MIME/content, oversize bodies, stale locations and missing authority", async () => {
  // Synthetic request bodies have no client socket; exercise the upload handler directly.
  const f = await fixture("Original\n", { accountCheck: { status: "not_applicable" } });
  const upload = async (name: string, body: BodyInit = png, headers: Record<string,string> = {}) => {
    const response = await f.daemon.server.fetch(new Request(new URL(`api/image?name=${encodeURIComponent(name)}`, f.base), {
      method: "POST", headers: { cookie: f.cookie, origin: f.daemon.origin, "content-type": "image/png", "x-tether-location-version": "1", host: new URL(f.daemon.origin).host, ...headers }, body,
    }));
    await response.arrayBuffer();
    return response;
  };
  for (const name of ["../outside.png", "/tmp/outside.png", "sub/image.png", "..\\outside.png", "bad\0.png", ".", ".."]) expect((await upload(name)).status).toBe(400);
  expect((await upload("image.png", png, {"content-type":"text/plain"})).status).toBe(415);
  expect((await upload("image.png", "not an image")).status).toBe(415);
  expect((await upload("image.png", png, {"content-type":"image/jpeg"})).status).toBe(415);
  expect((await upload("image.png", new Uint8Array(10 * 1024 * 1024 + 1))).status).toBe(413);
  expect((await upload("image.png", png, {"cookie":""})).status).toBe(401);
  expect((await upload("image.png", png, {"origin":"https://other.example"})).status).toBe(403);
  expect((await upload("image.png", png, {"x-tether-location-version":"2"})).status).toBe(409);
  expect((await upload("image.png", png, {"x-tether-location-version":""})).status).toBe(409);
});

test("uploads do not follow an existing symlink or a replaced document parent", async () => {
  const f = await fixture("Original\n");
  const outside = join(f.root, "assets", "target.png"); await writeFile(outside, "untouched");
  await symlink(outside, join(f.root, "docs", "linked.png"));
  const upload = () => fetch(new URL("api/image?name=linked.png", f.base), {method:"POST",headers:{cookie:f.cookie,origin:f.daemon.origin,"content-type":"image/png","x-tether-location-version":"1"},body:png});
  expect((await (await upload()).json()).source).toBe("linked-1.png");
  expect(await readFile(outside, "utf8")).toBe("untouched");
  await rename(join(f.root, "docs"), join(f.root, "old-docs"));
  await symlink(join(f.root, "assets"), join(f.root, "docs"));
  expect((await upload()).ok).toBe(false);
  expect(await readFile(outside, "utf8")).toBe("untouched");
});
