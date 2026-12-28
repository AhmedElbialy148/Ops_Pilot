// A tiny web app that sends its logs to OpsPilot. From the root of this repository:
//
//   node examples/send-logs/app.mjs
//
// Then open http://localhost:4000/, and http://localhost:4000/fail ten times to open an incident. It reads OPSPILOT_URL and
// OPSPILOT_KEY, and PORT if port 4000 is taken. It works the same without OpsPilot.
import { createServer } from "node:http";
import { createLogSender } from "./opspilot.mjs";

const logs = createLogSender({ service: "example-app" });

const server = createServer((request, reply) => {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  try {
    if (pathname === "/fail") throw new Error("Payment provider timeout after 5000ms");
    if (pathname === "/stats") return void reply.setHeader("content-type", "application/json").end(JSON.stringify(logs.stats));
    logs.info("Request handled", { path: pathname });
    reply.end("It works. Open /fail to log an error.\n");
  } catch (error) {
    // The path only. An address can carry secrets after the "?".
    logs.error(error, { path: pathname });
    reply.writeHead(500).end("Something went wrong, and OpsPilot was told.\n");
  }
});

server.listen(Number(process.env.PORT ?? 4000), () => {
  const address = server.address();
  console.log(`Listening on http://localhost:${typeof address === "object" ? address?.port : address}`);
});

// Hosts send SIGTERM before they stop an app. Windows does not, but Ctrl+C works there.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, async () => {
    server.close();
    const sent = await logs.close(3_000);
    if (!sent) console.warn(`${logs.stats.unsent} logs could not be sent.`);
    process.exit(0);
  });
}
