import { expect, spyOn, test } from "bun:test";
import { RecentsService } from "../src/recents/service";
import type { RecentsRegistry, FolioEntry } from "../src/recents/registry";
import type { HostAdapter } from "../src/hosts/host-adapter";

test("Folio pages asking together share a snapshot; a rescan publishes only a change, and mutation refresh replaces cache", async () => {
  let scans = 0;
  let files = [{ id: 'one', name: 'Old' }] as FolioEntry[];
  const registry = {
    listFolio: async () => { scans++; await Bun.sleep(1); return files.map(file => ({ ...file })); },
    getRetention: async () => ({ mode: 'forever' }), getFilters: async () => [],
  } as unknown as RecentsRegistry;
  const service = new RecentsService(registry, {} as HostAdapter);
  const versions: number[] = [];
  service.subscribeFolio(snapshot => versions.push(snapshot.sequence));
  const pages = await Promise.all(Array.from({ length: 10 }, () => service.pageFolioSnapshot()));
  expect(scans).toBe(1);
  expect(new Set(pages.map(page => page.sequence)).size).toBe(1);
  // A Folio returning to view rescans; other open Folios hear of it only when something changed.
  await service.pageFolioSnapshot();
  expect(versions).toHaveLength(0);
  files = [{ id: 'one', name: 'Changed externally' }] as FolioEntry[];
  expect((await service.pageFolioSnapshot()).files[0]!.name).toBe('Changed externally');
  expect(versions).toHaveLength(1);
  await service.pageFolioSnapshot();
  expect(versions).toHaveLength(1);
  files = [];
  await service.refresh();
  expect((await service.pageFolioSnapshot()).files).toHaveLength(0);
});

test("a Folio page's ask sees a file lost since the last snapshot, without waiting for anything else", async () => {
  let missing = false, scans = 0;
  const registry = {
    listFolio: async () => { scans++; return [{ id: 'one', name: 'Plan', missing }] as FolioEntry[]; },
    getRetention: async () => ({ mode: 'forever' }), getFilters: async () => [],
  } as unknown as RecentsRegistry;
  const service = new RecentsService(registry, {} as HostAdapter);
  expect((await service.pageFolioSnapshot()).files[0]!.missing).toBe(false);
  missing = true;
  expect((await service.pageFolioSnapshot()).files[0]!.missing).toBe(true);
  // An ask that arrives while a computation is already running gets a later one.
  const running = service.pageFolioSnapshot();
  await Bun.sleep(0);
  const later = service.pageFolioSnapshot();
  expect((await running).sequence).toBeLessThan((await later).sequence);
  expect(scans).toBe(4);
});

test("an operation that waits or runs past about 5 s is logged with its name and both durations", async () => {
  let clock = 0;
  const registry = {
    listFolio: async () => { clock += 6_000; return [] as FolioEntry[]; },
    getRetention: async () => { clock += 100; return { mode: 'forever' }; }, getFilters: async () => [],
  } as unknown as RecentsRegistry;
  const service = new RecentsService(registry, {} as HostAdapter, () => clock);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await service.getRetention();
    expect(warn).not.toHaveBeenCalled();
    await Promise.all([service.pageFolioSnapshot(), service.getRetention()]);
    expect(warn.mock.calls.map(call => call[0])).toEqual([
      "Recents queue: pageFolioSnapshot waited 0 ms and ran 6100 ms.",
      "Recents queue: getRetention waited 6100 ms and ran 100 ms.",
    ]);
  } finally { warn.mockRestore(); }
});

test("a refresh after a change that shows nowhere in the Folio publishes nothing; one that shows publishes once", async () => {
  let files = [{ id: 'one', name: 'Plan', agents: [{ agentId: 'sol', state: 'ready' }] }] as unknown as FolioEntry[];
  const registry = {
    listFolio: async () => files.map(file => structuredClone(file)),
    getRetention: async () => ({ mode: 'forever' }), getFilters: async () => [],
  } as unknown as RecentsRegistry;
  const service = new RecentsService(registry, {} as HostAdapter);
  const published: number[] = [];
  service.subscribeFolio(snapshot => published.push(snapshot.sequence));
  // The first refresh has nothing to compare with, so it publishes.
  await service.refresh();
  expect(published).toHaveLength(1);
  // An agent update that leaves every row as it was, as Paseo sends while its agents work.
  for (let n = 0; n < 5; n++) await service.refresh();
  expect(published).toHaveLength(1);
  files = [{ id: 'one', name: 'Plan', agents: [{ agentId: 'sol', state: 'busy' }] }] as unknown as FolioEntry[];
  await service.refresh();
  expect(published).toHaveLength(2);
});
