# File storage that is slow or full

Use this when reading or writing files takes far longer than usual, or fails. Services that handle uploads, pictures or exports suffer first.

## Full, or slow?

- `ENOSPC` means that no space is left. Check inodes too, with `df -i`: many tiny files can use them up while space remains.
- `EMFILE` means that the process has too many files open. The disk is fine.
- No error, only cancelled requests: the storage may still answer, but later than the client is willing to wait.

## Measure the storage itself

Run `iostat -x 5` on the storage machine, or open its dashboard. Look at the time per request, the length of the queue and the share of time in use, for each volume on its own. An average over all volumes hides one that behaves differently. Compare with last week's figures.

## Rule out the way there

Test the network between the service and the storage. Then read the same file directly on the storage machine. If it is quick there and slow from the service, the storage is not the problem.

## Reduce the harm

Serve pictures from the cache for longer, and pause exports and thumbnail jobs. Move the affected files to another volume if there is one. Do not raise the client's time limit as a first step: it keeps more requests open and can spread the trouble to pages that need no files.

## Free some space

Delete old exports and rotated logs first. Never delete files that you cannot name the owner of.
