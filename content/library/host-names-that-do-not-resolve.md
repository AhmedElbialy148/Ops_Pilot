# Host names that do not resolve

Use this when a service cannot find the address of another machine. The connection was never attempted, so firewalls and the other machine's health are not the first place to look.

## What the error codes mean

- `ENOTFOUND` or `NXDOMAIN`: the name server answered that this name does not exist.
- `EAI_AGAIN`: no answer arrived in time. The name server is overloaded or cannot be reached.
- `ECONNREFUSED`: the name was found and the machine answered, but nothing listens on that port. This runbook does not apply.

## Check the name

1. Copy the name from the log exactly as written, and look it up from inside the failing container with `dig` or `nslookup`.
2. Look up another internal name in the same way. If both fail, the resolver is at fault. If only one fails, look at that name.
3. Ask the owner of the target which name is current.
4. Compare the name the service uses at this moment with the one it used yesterday.

## Check the resolver

Read `/etc/resolv.conf` in the container, and the resolver's own error rate. In Kubernetes, a short name is tried with several endings because of `ndots`, which multiplies the number of lookups. A full name that ends in a dot avoids this.

## Restore the service

Correct whichever side is wrong: the record, the resolver, or the name that the client asks for. Old answers stay cached for as long as the record's time to live, so wait for that before you decide that a repair did not work.
