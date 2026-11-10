import type { HostTarget } from "./host-adapter";
import { isSupportedCmuxVersion } from "./cmux";
import { PASEO_HOST } from "./paseo";

/** Placement decisions belong to the embedding host, not the HTTP handler. */
export const nativeFileTarget = (target?: HostTarget) => target?.host === "cmux";
export const readerHost = (target?: HostTarget): "paseo" | "cmux" | "browser" | "unknown" =>
  !target ? "browser" : target.host === PASEO_HOST ? "paseo"
    : target.host === "cmux" ? (isSupportedCmuxVersion(target.version) ? "cmux" : "unknown") : "unknown";
export const readerPlacement = (target: HostTarget | undefined, policy: "source-pane" | "focused-workspace", sourceUrl?: string) =>
  nativeFileTarget(target) ? { targetPolicy: policy, ...(sourceUrl ? { sourceUrl } : {}) } : {};
