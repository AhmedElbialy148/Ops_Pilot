# An outside provider is slow or refuses requests

Use this when a payment, mail, map or shipping company that you depend on answers slowly, or with errors.

## Theirs or ours?

Read the provider's status page, but do not trust it alone: it can lag behind by half an hour. Send one small request by hand, with the same account. If it works, compare it with a failing one. If only your account is affected, look at your keys, your limits and your unpaid bills.

## When requests are refused with 429

You send more than the agreed number. Respect the `Retry-After` header, and spread repeats with a random delay. Find out which job sends the most: a nightly import can use up the allowance that customers need during the day.

## When answers are slow

Set a time limit for each call that is shorter than your own caller's. After several failures in a row, stop calling for a while and show a clear message. Without this, every request waits, and a problem at one company becomes a problem on all your pages.

## Repeat payments safely

Send the same `Idempotency-Key` with every repeat of one payment. The provider then charges once, even if the first answer was lost. Never create a new key inside a repeat loop.
