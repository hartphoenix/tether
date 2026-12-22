import { expect, test } from "bun:test";
import { connectHostClient } from "../integrations/paseo/server/turn-sdk";

type Options = { localCredential?: () => string | undefined };
function modules(daemon: { listen: string; ownerEndpoint?: string }, control: Record<string, unknown> = {}) {
  const calls: { target: string; options: Options }[] = [];
  return {
    calls,
    modules: {
      sdk: {},
      node: { createHostClient: (target: string, options: Options) => { calls.push({ target, options }); return { connect: async () => {}, close: async () => {} }; } },
      control: { waitForDaemonReady: async () => daemon, ...control },
    } as unknown as Parameters<typeof connectHostClient>[0],
  };
}

test("connects through the owner socket when Paseo publishes one, without a credential reader (0.22)", async () => {
  const paseo = modules({ listen: "127.0.0.1:6767", ownerEndpoint: "/tmp/owner.sock" });
  await connectHostClient(paseo.modules, "/home");
  expect(paseo.calls.map(call => call.target)).toEqual(["/tmp/owner.sock"]);
  expect(paseo.calls[0]!.options.localCredential).toBeUndefined();
});

test("connects to the main address with the local credential when Paseo publishes no owner socket", async () => {
  const paseo = modules({ listen: "127.0.0.1:6767" }, { readLocalCredentialForTarget: (home: string, listen: string) => `${home} ${listen}` });
  await connectHostClient(paseo.modules, "/home");
  expect(paseo.calls.map(call => call.target)).toEqual(["127.0.0.1:6767"]);
  expect(paseo.calls[0]!.options.localCredential!()).toBe("/home 127.0.0.1:6767");
});

test("says what is missing when Paseo offers neither", async () => {
  const paseo = modules({ listen: "127.0.0.1:6767" });
  await expect(connectHostClient(paseo.modules, "/home")).rejects.toThrow("readLocalCredentialForTarget");
  expect(paseo.calls).toEqual([]);
});
