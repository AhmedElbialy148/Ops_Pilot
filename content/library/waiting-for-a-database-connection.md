# Requests that wait for a database connection

Use this when requests fail after a fixed wait, and the database itself looks calm. Each instance of a service keeps a small pool of open connections. When all of them are busy, new requests queue inside the service and never reach the database.

## Signs

- Errors such as `timeout acquiring a client`, always after the same number of seconds.
- Many requests waiting while the database runs few queries.
- Health checks that touch the database fail together with normal requests.
- Restarting helps for a few minutes, or not at all.

## Find out what holds the connections

1. Compare the pool's own figures over time: open, idle and waiting.
2. In Postgres, group `pg_stat_activity` by `application_name` and `state`. Many rows with `idle in transaction` point to code that does not finish its work.
3. Look for slow queries. One slow query on a busy path can keep every connection occupied.
4. Compare the number of requests with a normal hour. Real growth is also possible.
5. Read what changed recently in this service, in the database, and in the jobs that share it.

## Choose a pool-size

`DB_POOL_MAX` limits the connections of one instance. Multiply it by the number of instances, add the jobs and tools, and keep the sum below `max_connections` with room to spare. A bigger pool is not always faster: past a certain size, queries only compete with each other. Set it from measurements of the live system, and change it for one service at a time.

## Restore the service

Undo the most recent change that fits the evidence. If queries are the problem, stop the slowest one with `pg_cancel_backend`. Raise a limit only after you have checked that the database can take it. Afterwards, watch the waiting count for 15 minutes: it should return to zero and stay there.
