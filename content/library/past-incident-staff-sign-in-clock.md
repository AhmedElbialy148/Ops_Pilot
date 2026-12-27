# Past incident: staff could not sign in because a clock was wrong

In August, sign-in to the staff portal failed on one of three servers for two hours. A second try often worked, which made it hard to report.

## What people saw

"Your sign-in is not valid yet", for roughly one attempt in three.

## What we found

One server's clock was 7 minutes behind. Time synchronisation had been off since the machine was replaced. New sign-in tokens carry a start time, the `nbf` claim, and this server believed that the time had not come. We first suspected the company that issues the tokens, but the other two servers accepted the very same ones.

## What we changed

- Synchronisation with `chrony` is part of the machine image.
- A difference of more than 5 seconds raises an alert.
- Sign-in errors now include the server's name.
