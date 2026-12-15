import { readFileSync, writeFileSync } from "node:fs";
import { createFixtureSeam, type FixtureState } from "./github-fixture-seam.ts";
import type { SettingsSeam } from "./github-seam.ts";

export function fileFixtureSeam(filePath: string): SettingsSeam {
  // SAFETY: JSON fixture file follows the FixtureState schema verified by tests.
  const state = JSON.parse(readFileSync(filePath, "utf8")) as FixtureState;
  return createFixtureSeam(state, () => {
    writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`);
  });
}
