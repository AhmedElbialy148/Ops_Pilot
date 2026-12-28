// Tells OpsPilot about a change from a deploy script. It needs OPSPILOT_URL and OPSPILOT_KEY:
//
//   node examples/send-logs/send-change.mjs web deploy 1.4.2 "Lower the database pool size"
//
// Always ends with success, so that a deployment never fails because of it.
import { sendChange } from "./opspilot.mjs";

const [service, kind, reference, summary] = process.argv.slice(2);
if (!service || !kind || !reference || !summary) {
  console.warn('Usage: node send-change.mjs <service> <deploy|config|migration|other> <version or commit> "<what changed>"');
} else if (await sendChange({ service, kind, reference, summary })) {
  console.log("OpsPilot was told about the change.");
}
