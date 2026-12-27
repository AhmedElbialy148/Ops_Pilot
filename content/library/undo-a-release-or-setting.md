# Undo a release or a setting

Use this when a recent change is the likely reason for a failure. Going back is usually faster and safer than writing a repair while people wait.

## Decide whether to go back

Go back when the failure began within minutes of the change, and the change touches the part that fails. A change that merely happened on the same day is not enough. Write down which evidence links the two.

## Before you go back

1. Check whether the release included a database migration. Older code may not work with the new tables.
2. Check whether other systems already depend on the new behavior.
3. Say in the incident channel what you will undo, and who does it.

## Go back

Deploy the previous version by its number, never "the latest but one". For a setting, restore the whole previous revision and not a value from memory. Restart only what needs it: some services read their settings once, when they start.

## Afterwards

Watch the error rate for 15 minutes. If it does not fall, the change was not the reason: put it back, and continue looking. If it does fall, block the faulty version so that the next automatic deployment does not bring it back.
