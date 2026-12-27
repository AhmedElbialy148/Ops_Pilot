# Past incident: the newsletter was sent twice

In May, about 8,400 subscribers received the same newsletter two times, 20 minutes apart.

## What people saw

Subscribers replied to complain. The system reported no error at all, and all jobs were marked as finished.

## What we found

One job sent the newsletter to 10,000 addresses, which took 26 minutes. The queue waited only 20 minutes for a sign of life. It then assumed that the worker had died, and handed the job to a second worker. Both were healthy.

## What we changed

- One job now covers 200 addresses, and takes under a minute.
- Each address is recorded before its mail is sent, so a repeated job skips it.
- An alert fires when two workers hold the same job.
