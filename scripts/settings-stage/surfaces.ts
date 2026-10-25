import { builtInDesign, builtInThemes, type CustomTheme, type ThemeDesign } from "../../src/shared/themes";

export function stageTheme(name: string | null): ThemeDesign {
  if (name !== "custom") return builtInDesign(builtInThemes.find(theme => theme.value === name)?.value ?? "tether") ?? builtInDesign("tether")!;
  const design = structuredClone(builtInDesign("tether")!);
  Object.assign(design.colors, { background: "#f0f3f5", surface: "#e4ebef", "surface-low": "#dce5eb", primary: "#315b90", selected: "#bed5eb", annotation: "#d180b9" });
  return { ...design, id: "custom-stage", name: "Stage blue" } as CustomTheme;
}

/** Fixtures feed the production update renderer; no installer is reachable here. */
export function updateScenario(name: string): { managed: boolean; version: string; installing?: boolean; failed?: boolean; available?: { version: string; tag: string; notes: string } } {
  const state = { managed: true, version: "0.1.5" };
  if (name === "installing") return { ...state, installing: true };
  if (name === "failed") return { ...state, failed: true };
  return { ...state, available: { version: "0.1.6", tag: "v0.1.6", notes: "#stage-release-notes" } };
}
