import { commands } from "./commands.ts";
import { contractFor, runProcess } from "agent-cli-kernel";

const contract = contractFor({
  cli: "compass-login-helper",
  commands,
  installedAddons: [],
});

if (import.meta.main) await runProcess(contract)(process.argv.slice(2));
