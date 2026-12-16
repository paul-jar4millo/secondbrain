# Usage metric and weekly check-in

SecondBrain measures whether agents really use the owner's memory, which is
the success measure in the [roadmap](roadmap.md#how-we-know-it-works). Two
numbers answer it, both on `/status`, `status_get` and `sb status`, for the
owner's token only (agents may check health but not the metric or the score):

- **Used days:** the days in the last 7 and the last 14 on which an agent
  looked something up in the memory.
- **Weekly check-in:** the owner's latest answer, from 1 to 5, to "Did my
  agents decide my way this week?", recorded with `sb checkin`.

Next to them, **Session brief** counts the decisions and principles every
session starts with, and the active ones that did not fit, as the owner's
token sees them. `EMPTY` means agents start without knowing you: make a
decision or principle active. It is not a health problem, so `overall` stays
`ok`; a new install starts empty.

The first is behaviour; the second is the outcome. Use both: an agent can
read the memory every day and still ignore it, and good weeks can happen by
chance.

## What counts as a used day

A day is used when a credential other than the owner's successfully calls
`notes_search`, `notes_read`, or `brief_get` with tags or a query, or when
the owner approves a proposal that credential made (`sb inbox approve`). An
approval counts on the day the owner approves it, for the proposing role; the
owner's own proposals never count.

What does not count:

- **The brief sent when a session starts.** A hook or client sends it on
  every session, so it says nothing about use. Those days are shown apart as
  "Sessions with a brief", which is useful next to used days: many sessions
  and few used days means agents get the brief but never look further.
  A `brief_get` without tags or a query counts the same way: it returns what
  a session-start hook fetches, so it is no sign of a deliberate lookup.
- **The owner's own calls**, through `sb` or any client with the owner token.
  The metric asks whether agents use the memory; counting the owner would
  make it look better than it is.
- Failed calls, such as a read of a note the token may not see.

## Days and time zones

Days are calendar days in `SB_TIMEZONE`, an IANA name such as
`America/Mexico_City` (default `UTC`). Events are stored in UTC, so changing
the zone recounts the past correctly.

## What is stored

One row per lookup in the `usage_events` table, with the kind, the role and
the time only: never a query, a note path or a result. Check-ins are stored
as a score and a time. Nothing leaves the server.

The table grows by one row per agent lookup and is not pruned yet. At a few
thousand lookups a day that is a few megabytes a year; pruning is added if it
ever matters.

## The weekly check-in

Run it once a week, for example during the weekly review in the roadmap:

```sh
sb checkin            # asks the question and reads the answer
sb checkin --score 4  # for scripts
```

It needs the `checkin:write` scope, which only the owner credential may hold
and which the owner must list in the roster (it is not granted implicitly).
Agents never see the `checkin_record` tool, so they cannot grade themselves.
`sb status` reminds you when the last check-in is more than a week old.

## If recording fails

The metric never breaks the tools. If an event cannot be stored, the lookup
still succeeds and the server logs a warning; if the summary cannot be
computed, `/status` answers without `usage`. While a sync holds the notes for
more than a second, it answers without the session brief count; if the notes
cannot be read, `model` is degraded (`brief_failed`).
