// Compatibility entry point. The implementation ships inside the runtime skill.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli } from "../../skills/paperclip/scripts/deliver-report.mjs";
export { deliverReport, validateVisual, verifyReport } from "../../skills/paperclip/scripts/deliver-report.mjs";
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runCli();
