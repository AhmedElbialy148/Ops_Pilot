# Connect an app to OpsPilot

OpsPilot receives the logs of your app and opens an incident when one service logs too many errors in a short time, such as 10 in 5 minutes. This guide is for the developer of that app. You need the owner's sign-in for OpsPilot, and an app that can send HTTPS requests from a server.

**Know this first:** an app that sends nothing looks healthy. OpsPilot cannot tell a quiet app from one that has stopped, and it shows incidents only on its own screens.

## How it works

```mermaid
flowchart LR
  A["Your app has an error"] --> B["It sends the log to OpsPilot"]
  B --> C{"Too many errors in a short time?"}
  C -->|"yes"| D["OpsPilot opens an incident"]
  C -->|"no"| E["The log is only stored"]
```

**Your app sends, and OpsPilot receives.** OpsPilot never connects to your app, its code or its database. It knows only what your app sends.

Your app needs:

1. Two settings on its server: the address of OpsPilot and a key.
2. A way to send logs. For Node.js, copy one file and add a few lines. An app in any other language can send the same JSON over HTTPS, as in [step 2](#2-check-the-connection).
3. If you like, one command in your deploy script, so that changes are listed next to failures.

Two limits to plan for:

- **Your app must be able to reach OpsPilot.** While OpsPilot runs only on your computer, only apps on that computer can connect. An app that is online needs an OpsPilot that is online too.
- **Errors in a visitor's browser are not sent by themselves.** The setup below reports errors on the server. Do not send logs from the browser straight to OpsPilot, because every visitor could then read the key.

## 1. Create a project

1. Sign in, open **Integrations** and choose **Connect an app**.
2. Enter a name and the number of days to keep the logs (see [Choose how long logs are kept](#choose-how-long-logs-are-kept)).
3. Copy the two settings that appear. The key is shown only once.

```sh
OPSPILOT_URL=https://your-opspilot.example
OPSPILOT_KEY=op_live_...
```

Store both as environment variables of your app, on the server only. Anyone who has the key can send logs to this project, but cannot read anything.

## 2. Check the connection

In a terminal (Bash) where both variables are set:

```sh
curl -i "$OPSPILOT_URL/api/ingest/v1/logs" \
  -H "Authorization: Bearer $OPSPILOT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"batchId":"test-'$(date +%s)'","logs":[{"timestamp":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","level":"info","service":"web","message":"Hello OpsPilot"}]}'
```

The status is 202 and the body is `{"accepted":1,"duplicate":false}`. "Last log received" on the Integrations screen now shows the time.

## 3. Send logs from your app

Copy [`examples/send-logs/opspilot.mjs`](../../examples/send-logs/opspilot.mjs) into your app. It is one file without dependencies, for Node.js 18 or later.

### A Node.js server

```js
import { createLogSender } from "./opspilot.mjs";

const logs = createLogSender({ service: "web" });

logs.info("Order placed", { orderId: 42 });
logs.error(new Error("Payment provider timeout"));

// Hosts send SIGTERM before they stop an app.
process.once("SIGTERM", async () => {
  await logs.close();
  process.exit(0);
});
```

Logs are sent every 2 seconds, or sooner once 100 wait. [`app.mjs`](../../examples/send-logs/app.mjs) is a complete small app. Run it from the OpsPilot repository with both variables set, and open `http://localhost:4000/fail` ten times to see an incident:

```sh
node examples/send-logs/app.mjs
```

### Next.js on Vercel

A serverless function can be frozen as soon as it has replied. Logs that still wait in memory are then late or lost, so **flush before the function ends**.

`lib/logs.js`, next to your copy of `opspilot.mjs`:

```js
import { createLogSender } from "./opspilot.mjs";

export const logs = createLogSender({ service: "web" });
```

`instrumentation.js`, in the root of the project (or in `src`), reports every error that Next.js catches on the server:

```js
export async function onRequestError(error, request) {
  // The Edge runtime cannot load this file.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { logs } = await import("./lib/logs.js");
  // Without the part after "?", which can contain secrets.
  logs.error(error, { method: request.method, path: request.path.split("?")[0] });
  await logs.flush();
}
```

In a route or server action of your own, flush after the reply, so that nobody waits for it:

```js
import { after } from "next/server";
import { logs } from "../../../lib/logs.js";

export async function POST() {
  logs.info("Order placed");
  after(() => logs.flush());
  return Response.json({ ok: true });
}
```

Set `OPSPILOT_URL` and `OPSPILOT_KEY` in the project settings on Vercel, then deploy again. Never give them a name that starts with `NEXT_PUBLIC_`. This setup was tested with a local production build of Next.js 16, not on Vercel itself.

### What the example does when OpsPilot cannot be reached

Your app goes on as before: logging only adds to a list in memory and never throws. The example tries again with growing pauses, sends a batch again under the same ID so that it is stored once, and keeps at most 1,000 logs. After that it drops the oldest and counts them in `logs.stats.dropped`. It prints one warning when sending starts to fail.

## 4. Tell OpsPilot about deployments

Changes are listed next to the failures that follow them. At the end of a deploy script, with both variables set:

```sh
node examples/send-logs/send-change.mjs web deploy 1.4.2 "Lower the database pool size"
```

It needs `opspilot.mjs` in the same folder. The kinds are `deploy`, `config`, `migration` and `other`. The script never makes a deployment fail. Without Node.js:

```sh
curl -i "$OPSPILOT_URL/api/ingest/v1/changes" \
  -H "Authorization: Bearer $OPSPILOT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"batchId":"deploy-1.4.2","changes":[{"timestamp":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","service":"web","kind":"deploy","reference":"1.4.2","summary":"Lower the database pool size"}]}'
```

## What is stored, and what is masked

OpsPilot stores what you send: time, level, service, message and attributes. In all of them it first replaces secrets that it recognises with `[masked]`, such as passwords, tokens, API keys, cookies, `Authorization` headers and private keys.

It does **not** mask names, email addresses, network addresses, order numbers or other personal data, and it can miss a secret in an unusual form. So do not log what you would not want stored: no request bodies, no full addresses with query strings.

## Turn on AI use

At first, OpsPilot sends nothing of a connected app to an AI provider. Detection works without it. The search on the **Knowledge** screen is separate: what you type there is sent to Google, so do not paste log lines that must not leave OpsPilot. On an incident, OpsPilot says that AI use is off, and still shows the logs and changes around the failure.

To let the AI investigate this app, open **Integrations**, then **Turn on AI use** on the app's card. Read the notice, tick the box and confirm. It says:

- **Who receives the data:** Google, through the Gemini API.
- **What is sent, when someone starts an investigation or asks a question:** log lines, changes, earlier incidents and their causes, matching passages of runbooks, and the questions. Recognised secrets are masked first. The gaps described above remain: personal data is sent as it is, and an unusual secret can be missed.
- **What Google may do with it:** on the free tier of the Gemini API, Google may use it to improve its products, and people may read it. Google asks not to send personal or confidential data there.
- **What cannot be undone:** data that was sent cannot be taken back, also not by deleting the project here.

**Turn off AI use** on the same card works in one step. An investigation that is running stops before its next request to the AI, and keeps the evidence it has collected. A request that is already on its way is not interrupted.

The choice counts for one app and one provider. If OpsPilot is changed to use another provider, AI use is off until you have read the new notice and agreed again. Each time you turn it on or off is recorded, with the provider you agreed to.

## Choose how long logs are kept

From 1 to 30 days. Logs and changes are deleted within about an hour after that, counted from when they arrived. Choose the shortest time in which you would still look into a failure; 7 days covers a weekend. Fewer days are better if the logs can contain personal data. You can change it later. Making it shorter deletes older logs, for good.

Incidents stay until you delete the project, and so do the pieces of logs that an investigation has saved as evidence.

## Limits

| Limit | Value | Beyond it |
|---|---|---|
| Logs in one request | 500, and 1 MB | 413 |
| Changes in one request | 50, and 256 KB | 413 |
| Message | 8,000 characters | 422 for the whole request |
| Attributes of one log | 4 KB, 20 levels | 422 for the whole request |
| Requests with one key | 60 a minute | 429 with `Retry-After` |
| Logs of one project | 50,000 a day (UTC), unless the operator set `PROJECT_LOGS_PER_DAY` | 429 until midnight UTC |
| Space for one project | About 200 MB | 429 until older logs expire |

The example keeps to the limits of a request. If several copies of your app run at once, they share the 60 requests, so give each a longer interval: `createLogSender({ service: "web", intervalMs: 10_000 })`. The Integrations screen warns when logs were refused. While they are, OpsPilot cannot see failures in them.

All fields and replies are in the [API contract](../API.md#operation-ingest-logs).

## Replace a key

Do this at once if the key may have leaked.

1. On **Integrations**, open **Replace or revoke the key** and choose **Replace the key**. The old key stops working immediately.
2. Set the new `OPSPILOT_KEY` in your app and restart it, or deploy again.

Until step 2 is done, logs are refused. The example keeps the newest 1,000 of each running copy, but a restart loses them. To stop an app without a new key, choose **Revoke without a new one**.

## When something does not work

| What you see | Reason | What to do |
|---|---|---|
| 401 `invalid_key` | The key is missing, incomplete, replaced or revoked | Compare its start with the one on the Integrations screen |
| 400 `bad_request` | No JSON, or another `Content-Type` | Send `Content-Type: application/json` |
| 413 `too_large` | Too many logs or bytes | Send smaller batches |
| 422 `validation` | One log is not valid, so none was stored | `detail` names the log and the field, such as `logs.7.level` |
| 429 | A limit was reached | Wait as long as `Retry-After` says |
| `"duplicate": true` | This `batchId` was sent before | Nothing, after a retry. Otherwise use a new ID for each batch |
| `[opspilot] Logs are not sent: set …` | A setting is missing, or the address is not `https` | Set both variables where the app runs. `http` works for `localhost` only |
| Logs arrive, but no incident opens | Fewer errors than the rule asks for. Only the levels `error` and `fatal` count, for each service, by time of arrival | Look at the rule on the Integrations screen |
| Logs arrive late, or only sometimes, on Vercel | The function ended before they were sent | Flush, as described above |
