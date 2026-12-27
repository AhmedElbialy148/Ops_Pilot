# Failed TLS connections

Use this when two systems reach each other but cannot agree on a secure connection. The error appears before any request is sent, so the application on the other side logs nothing.

## Possible reasons

- The other side presents a certificate that is out of date, or meant for another name.
- An intermediate certificate is missing. Browsers often hide this, servers do not: `UNABLE_TO_VERIFY_LEAF_SIGNATURE`.
- The issuer is not in this machine's trust store: `SELF_SIGNED_CERT_IN_CHAIN`.
- One side requires a newer protocol version than the other supports.
- A clock is wrong, so valid dates look invalid.

An alert number in the message says which side refused and why. The TLS specification lists them.

## Look at what is presented

Run `openssl s_client -connect host:443 -servername host -showcerts` from the machine that fails. Read the names, the dates and the issuer of every certificate, and compare them with a machine that works. The same check from a laptop can give another result, because its trust store differs.

## Restore the connection

The fix belongs on the side that presents the wrong thing. Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0` or turn off verification in another way: every later connection would then accept an impostor. If another company runs the other side, contact them and send the output of the check.

## Prevent a repeat

Renew automatically, and alert three weeks before an end date. Let the alert read the certificate from outside, over the network. A renewed file on disk does not help if the server never loaded it.
