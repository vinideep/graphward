Retries with backoff for background jobs

This change is in `src/jobs/queue.js`. `createQueue({ clock })` still runs one job at a time. All waiting goes through `clock.setTimeout`.

Jobs: `queue.add(job)` takes `{ id, run, retries = 0, backoffMs = 0 }` and returns a promise that settles as the job finally does. `run` is called with `{ attempt }`, where `attempt` is 1 on the first try, 2 on the first retry, and so on.

Retries: `retries` is the number of extra tries after the first one, so `retries: 2` means at most 3 runs. When an attempt throws or rejects and retries are left, the job waits and then runs again. The wait before the n-th retry is `backoffMs × 2^(n−1)`, so the waits are `backoffMs`, `2 × backoffMs`, `4 × backoffMs`, and so on. Each wait starts when the failed attempt ended, not when it started.

Errors that are not retried: if an attempt throws a `DomainError`, the job is not retried, whatever `retries` says, and its promise rejects at once with that error. If the last allowed try fails, the promise rejects with the error that this last attempt threw, not the first one.

Ordering: a job that is waiting out its backoff does not hold up the queue, so the jobs behind it keep running in the meantime. When its wait is over, the job goes to the back of the line, behind every job that is already queued at that moment.

Duplicate ids: adding a job whose `id` belongs to a job that is still queued, running or waiting for a retry does not add anything. `add` returns that existing job's promise and ignores the new `run`. Once the job has settled, the id can be added again, and that new job runs normally.

`size()` returns `{ queued, running, waiting }`, and each unfinished job is in exactly one of these counts:

- `queued` counts jobs in line that have not started, without the running job;
- `running` is 1 while a job's attempt is being run and 0 otherwise;
- `waiting` counts jobs waiting out a backoff.

`drain()` resolves when no job is queued, running or waiting, so it also waits for retries that are still pending. It resolves at once when the queue is empty.
