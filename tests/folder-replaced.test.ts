import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DocumentService } from "../src/documents/index";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

test("a document whose folder a Git checkout deleted and recreated still opens, reads and saves", async () => {
  const repo = await realpath(await mkdtemp(join("/tmp", "tether-checkout-"))); directories.push(repo);
  git(repo, "init", "-q", "-b", "main");
  await mkdir(join(repo, "docs")); await writeFile(join(repo, "docs", "plan.md"), "Plan\n");
  git(repo, "add", "docs/plan.md"); git(repo, "commit", "-q", "-m", "docs");
  git(repo, "checkout", "-q", "-b", "bare"); git(repo, "rm", "-q", "-r", "docs"); git(repo, "commit", "-q", "-m", "no docs");
  git(repo, "checkout", "-q", "main");
  const path = join(repo, "docs", "plan.md");
  const service = new DocumentService({ storePath: join(repo, ".tether.sqlite") });
  const session = await service.open(path);
  expect((await service.read(session.documentId)).body).toBe("Plan\n");

  git(repo, "checkout", "-q", "bare");
  git(repo, "checkout", "-q", "main");

  const read = await service.read(session.documentId);
  expect(read.body).toBe("Plan\n");
  const reopened = await service.open(path);
  expect((await service.read(reopened.documentId)).documentId).toBe(read.documentId);
  const saved = await service.saveBody({ documentId: session.documentId, expectedLocationVersion: session.locationVersion, body: "Plan, revised\n", expectedBodyRevision: read.bodyRevision });
  expect(saved.body).toBe("Plan, revised\n");
});
