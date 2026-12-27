# Past incident: monthly reports kept connections open

On the first Monday of March, the internal reporting site was unavailable for 52 minutes. Customers were not affected.

## What people saw

Every report page showed an error after 30 seconds. The database was almost idle, with a processor load of 6 percent.

## What we found

A new export opened a transaction, and returned early when a report was empty. The transaction was never closed. Each empty report kept one connection as `idle in transaction`, until none was free. The first theory was heavy month-end traffic, but the number of requests was normal.

## What we changed

- The export now closes its transaction on every path, with a test for the empty report.
- `idle_in_transaction_session_timeout` is set to one minute.
- The dashboard shows how long the oldest transaction has been open.
