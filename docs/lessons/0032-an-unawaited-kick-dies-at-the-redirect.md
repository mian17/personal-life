# 0032 — An unawaited "fire-and-forget" dies when the action redirects

**Summary:** in a Next server action, `void somethingAsync()` is not best-effort — it is
best-effort *until the action returns*. `redirect()` throws a control-flow error, the action
unwinds, and the request context the work was borrowing goes with it. Work that must outlive the
response belongs in `after()` from `next/server`.

- **Date:** 2026-11-30
- **Source:** eleven `todos.complete` rows stuck in meal-service's outbox, while every
  `todos.create` row was published

## What happened

`kickPendingTodos()` was a bare `void deliverPendingTodos().catch(...)`. Meal logging and
meditation both called it and then redirected. On a live stack:

```
destination      publishedAt          lastError
todos.complete   null                 outbox delivery not configured: no producer credential …
todos.create     2026-11-30T…         null
```

The rows that drained were kicked from request paths that stayed alive (a tick that returns a
revalidated page). The rows that stuck were kicked from paths that redirect.

Two things made this expensive to find:

- There was **no** `todo outbox:` warn line. That silence ruled out a failed queue read and a
  failed send, which is what left "the work never ran" as the only explanation. A missing log
  line is evidence, not an absence of evidence.
- Every unit test passed. The drain helper was tested directly (`await deliverPendingTodos()`),
  and the action tests settled the fire-and-forget with a real macrotask boundary — a test
  process has no response to end, so the context never dies there.

## The rule

- **Server action, work must outlive the response → `after()`.** It runs the task after the
  response is sent, inside the request's lifetime, so `redirect()` and `revalidatePath()`
  cannot cut it short.
- **`after()` throws outside a request scope** (a test, a script, a module import). If the same
  helper is called from both places, catch that and fall back to the plain unawaited call —
  one helper, and no call site has to know which kind of caller it is.
- **Keep the inner catch.** `after()` only guarantees the task runs; it does not make it safe.
  A rejection inside the scheduled task is still an unhandled rejection unless the task
  itself catches and warns.
- **A fire-and-forget test that settles with `setTimeout` proves nothing about the request.**
  It proves the promise chain resolves when nobody is tearing the request down. That is the
  case these suites cannot cover; the live check is the one that decides.

## The live check

Log a meal, then in meal-service's `meal.db`:

```sql
select destination, publishedAt, lastError from outbox order by createdAt desc limit 3;
```

The new `todos.complete` row must have `publishedAt` set and `lastError` null, and `/todos`
must show the task ticked. Already-pending rows flush on the same drain, so the batch can be
larger than the new row.
