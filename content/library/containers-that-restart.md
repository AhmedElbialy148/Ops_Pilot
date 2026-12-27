# Containers that keep restarting

Use this when a container starts, runs for a short time and is started again.

## Read the reason

`kubectl describe pod` shows how the last run ended.

- `OOMKilled`, or exit code 137: it used more memory than its limit.
- Exit code 1 within seconds: the program refused to start. Read the first lines of its log with `--previous`.
- A failed liveness check: the program runs but answers too late.

`CrashLoopBackOff` is not a reason. It only says that the next start is delayed.

## Too much memory

Compare the memory curve of several days. A steady climb that ends in a restart suggests a leak, and a sudden peak suggests one large request. Take a heap snapshot before you raise the limit. For Node.js, set `--max-old-space-size` to about three quarters of the container's limit.

## Killed by its own health check

A liveness check must test only the process itself. If it calls a database, an outage there restarts every healthy container at the same time and makes recovery slower. Use the readiness check for things the program depends on.
