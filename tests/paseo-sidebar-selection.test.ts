import { expect, test } from "bun:test";
import { tetherThemes } from "../integrations/paseo/client/themes";

test("light Tether themes declare Paseo sidebarSelected tokens in-contract", () => {
  const byId = new Map(tetherThemes.map(theme => [theme.id, theme]));
  expect(byId.get("tether")?.colors.sidebarSelected).toBe("#c4d3ce");
  expect(byId.get("light-treason")?.colors.sidebarSelected).toBe("#c4cdd6");
  expect(byId.get("tether-dark")?.colors.sidebarSelected).toBeUndefined();
  expect(byId.get("dark-academia")?.colors.sidebarSelected).toBeUndefined();
});
