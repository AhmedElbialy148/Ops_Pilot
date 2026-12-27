# Past incident: the help centre found nothing after a rebuild

In October, searches in the help centre returned no articles for 35 minutes. The articles themselves could still be opened by link.

## What people saw

"No articles found" for every search. Monitoring stayed green, because each search was answered quickly and with status 200.

## What we found

A nightly job builds a new index and then moves the alias `help_current` to it. The article export had failed that night and produced an empty file. The job built an index with 0 articles and moved the alias all the same.

## What we changed

- The alias moves only if the new index holds at least 90 percent of the previous number of articles.
- The previous index is kept for a week, so going back takes seconds.
- A check searches for a common word every minute and expects results.
