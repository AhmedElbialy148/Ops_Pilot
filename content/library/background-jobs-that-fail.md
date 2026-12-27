# Background jobs that fail or fall behind

Use this when work that should happen after a request arrives late or never. People often notice missing e-mails or old figures first, because the pages themselves keep working.

## Falling behind or failing?

- The queue grows and jobs succeed: there are too few workers, or each job became slower.
- The queue grows and jobs fail: the same jobs are repeated and take the place of new ones.
- The queue is empty and nothing happens: the producer stopped, or it writes to another queue.

## When jobs fail

1. Group the failures by message, and by type of job. A few types point to their code or their data, and all types point to something they share.
2. Open one failed job and read its stored input. Compare it, field by field, with one that succeeded earlier.
3. Find the time of the first failure, and list what was released just before it, in the workers and in the systems that send them work.

## Jobs in the dead-letter queue

A job moves to the dead-letter queue after its last attempt. Nothing there is lost. Repair the reason first, then send one job back and check its effect, and only then the rest. Check that repeating a job is safe: a job that charges money or sends mail may have done half of its work.

## Catch up afterwards

Add workers slowly and watch the systems they call. A large backlog that is processed at full speed can overload a database that was healthy before. `VISIBILITY_TIMEOUT` must stay longer than the slowest job, or two workers will process the same one.
