import type { HostCapabilities } from "../shared/contracts";
import type { TetherConfig } from "../server/config";
import type { HostAdapter, HostTarget, OpenLocalFileRequest, OpenViewRequest, OpenViewResult } from "./host-adapter";
import { isSupportedCmuxVersion } from "./cmux";
import { openThroughCmuxBridge, openLocalFileThroughCmuxBridge } from "./cmux-bridge";

const unavailable: HostCapabilities = {
  embeddedBrowser: false,
  fileNavigatorHook: false,
  revealFile: true,
};

/** Routes daemon callbacks by their immutable launch target. */
export class HostGateway implements HostAdapter {
  readonly id = "browser" as const;

  constructor(private readonly config: TetherConfig, private readonly fallback: HostAdapter, private readonly paseo?: HostAdapter) {}

  async detect(): Promise<boolean> { return true; }

  capabilities(target?: HostTarget): HostCapabilities {
    if (target?.host === "cmux") return {
      ...unavailable,
      embeddedBrowser: isSupportedCmuxVersion(target.version),
    };
    if (target?.host === "paseo" && this.paseo) return this.paseo.capabilities(target);
    return this.fallback.capabilities(target);
  }

  async openView(request: OpenViewRequest): Promise<OpenViewResult> {
    if (request.target?.host === "cmux") {
      return openThroughCmuxBridge(this.config, request);
    }
    if (request.target?.host === "paseo" && this.paseo) return await this.paseo.openView(request) ?? { launchConsumed: true };
    const result = await this.fallback.openView(request);
    return result ?? { launchConsumed: true };
  }

  async openLocalFile(request: OpenLocalFileRequest): Promise<void> {
    if (request.target?.host === "cmux") return openLocalFileThroughCmuxBridge(this.config, request);
    if (!this.fallback.openLocalFile) throw new Error("Native local-file opening is unavailable in this host.");
    return this.fallback.openLocalFile(request);
  }

  openExternal(pathOrUrl: string): Promise<void> { return this.fallback.openExternal(pathOrUrl); }
  revealFile(path: string): Promise<void> { return this.fallback.revealFile?.(path) ?? Promise.resolve(); }
}
