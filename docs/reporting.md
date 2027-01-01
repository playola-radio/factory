# Reporting to a report server

`factory watch` tells a report server what it is building: it pushes to one endpoint and needs only the answer `204` or
`200`; a `200` body carries marge's add requests (see "Repo requirements") and owner answers (see "Owner answers"), and nothing else is read back. This file is
the whole contract, so a server can be built from it alone. Playola's report server is marge. The sender is `lib/sync.ts` and the state it sends is built in `lib/snapshot.ts`; where this file
and that code disagree, the code is right.

## Environment

Read by the watcher when it starts. `deploy/README.md` says where to set them.

| Name | Meaning |
|---|---|
| `FACTORY_REPORT_URL` | The report server's address. Trailing slashes are dropped and `/v1/factory/sync` is added. |
| `MARGE_API_URL` | Still read when `FACTORY_REPORT_URL` is unset. |
| (neither set) | `https://api.marge.playola.fm`. |
| `FACTORY_REPORT_TOKEN` | The token sent with every push, with surrounding whitespace removed. Without it nothing is sent. |

An empty address also turns reporting off, and an empty `FACTORY_REPORT_URL` does so even when `MARGE_API_URL` is
set. Either way the watcher logs why once and builds as usual. Builds and their agents never see the token.

## POST /v1/factory/sync

Request headers: `Authorization: Bearer <FACTORY_REPORT_TOKEN>`, `Content-Type: application/json` and
`Content-Encoding: gzip`. The body is the sync body below, gzipped: Render's edge firewall answers 403 to a plain JSON
body that looks like a shell command, which a build's write-up can when it quotes one, and it does not read gzipped
bytes. The server inflates it before parsing (Express's `express.json()` does so by default). The server should
accept up to 5 MB once inflated: the factory stops adding history at 4 MiB of events and
reports, which leaves room for the catalog and snapshot.

Answer `204` with no body, and only once everything in the push is stored:

1. **Artifacts, then events.** Skip an `id` already stored, keeping the first copy even if the new one differs.
2. **Then the latest state** (`catalog` and `snapshot`), replacing the one before. Note the server's own time with
   it: the body has no send time, and that is how to tell when the factory last reported.

The factory looks at the status, and at the body only of a `200`. Any status other than `204` or `200` is a failure,
which it logs and resends a minute later. The contract's other answers are:

| Status | Body | When |
|---|---|---|
| 200 | `{ "onboardRequests": [ … ], "ownerAnswers": [ … ] }` | Instead of `204`, when people asked to add repos or answered a build that needs them. Stored exactly as for `204`. `onboardRequests` must always be there (an empty list when there are none); a missing `ownerAnswers` means none. See "Repo requirements" and "Owner answers". |
| 401 | `{ "error": "unauthorized" }` | The header is missing or wrong, or the server has no token set. Check it before reading the body, comparing digests in constant time. |
| 400 | `{ "error": "invalid_sync" }` | The body is not a JSON object or breaks a rule below. Store nothing. |
| 413 | `{ "error": "invalid_sync" }` | The body is over 5 MB. Store nothing. |
| 500 | `{ "error": "internal_error" }` | Anything else. |

A refusal is never final: after a `400` or `413` the same history is sent again a minute later, so a server that
keeps refusing one event gets nothing after it.

### Delivery

- The factory checks for news every 5 seconds. It pushes when its event log has grown, a watched repo was paused or
  un-paused, or its repo checks (`repo-checks.json`), add answers (`onboard.json`) or owner-answer results changed, and otherwise 60 seconds after the last accepted push (the heartbeat). A saved change to a build that
  adds no event goes with the next push.
- Each push is built from a full read of the factory's state at that moment, and nothing is sent if that read fails.
  A resend carries the latest state, never a stored copy.
- No answer within 15 seconds, or no connection, is a failure like any other: logged, and tried again 60 seconds
  later. The server is never asked sooner. A failure never stops the watcher or a build.
- History goes oldest first, and is resent until a push carrying it gets `200` or `204`. Only then does the factory
  move its place in the log (`$FACTORY_HOME/sync.json`) and delete the reports it sent (`$FACTORY_HOME/artifacts/`). It can
  send the same event again, so the server must ignore ids it has.
- One push carries at most 500 events, 50 artifacts and 4 MiB of the events, artifacts and the repo parts
  (`catalog.requirements`, `snapshot.repos`, `onboardResults` and `answerResults`) together (a first event is sent whatever its size). When more is waiting, the next push goes on the next 5-second
  check.
- If the event log is shorter than the saved place, the log was replaced and is sent again from its start.
- A log line that is not a JSON object, or breaks an event rule below, is logged and skipped for good.

## Sync body

```json
{
  "catalog": {
    "statuses": [
      { "key": "needs_you", "label": "Needs you", "shortLabel": "You", "role": "attention" },
      { "key": "stopped", "label": "Stopped", "shortLabel": "Stopped", "role": "failure" },
      { "key": "no_progress", "label": "No progress", "shortLabel": "Quiet", "role": "quiet" },
      { "key": "waiting_for_greptile", "label": "Waiting for Greptile", "shortLabel": "Greptile", "role": "active" },
      { "key": "running", "label": "Running", "shortLabel": "Running", "role": "active" },
      { "key": "done", "label": "Done", "shortLabel": "Done", "role": "complete" }
    ]
  },
  "snapshot": {
    "builds": [
      {
        "runId": "98093cbb-16c0-43a9-b026-cc9b1d91c47a",
        "repo": "owner/app",
        "designNumber": "014",
        "designName": "Recorded shows",
        "status": "needs_you",
        "stages": ["Implement", "Review gate", "PR open", "Reviewers", "Merge"],
        "currentStage": 4,
        "reason": "Reviews answered. Ready for you to merge.",
        "pr": { "position": 2, "total": 3, "number": 812, "url": "https://github.com/owner/app/pull/812" },
        "lastEventAt": "2026-11-21T18:34:04.801Z"
      }
    ],
    "counts": { "upNext": 3, "planNotFinished": 1, "done": 22 }
  },
  "events": [
    {
      "id": "0d841412-1ae9-4af5-9c3d-a2e58a6099f0",
      "runId": "98093cbb-16c0-43a9-b026-cc9b1d91c47a",
      "at": "2026-11-21T18:30:12.004Z",
      "repo": "owner/app",
      "design": "014-recorded-shows",
      "pr": 2,
      "type": "review round",
      "artifactId": "0d841412-1ae9-4af5-9c3d-a2e58a6099f0"
    }
  ],
  "artifacts": [
    {
      "id": "0d841412-1ae9-4af5-9c3d-a2e58a6099f0",
      "kind": "pr_report",
      "at": "2026-11-21T18:30:12.004Z",
      "body": { "state": "implemented", "number": 2, "attempts": 1, "branch": "factory/014-recorded-shows/pr-2" }
    }
  ]
}
```

`catalog`, `snapshot`, `events` and `artifacts` are always present; `onboardResults` is sent only when an add answer is waiting, and `answerResults` only when an owner-answer result is waiting. A push with nothing new has `"events": []` and `"artifacts": []`. A server should
allow fields it does not know, since the factory may add some.

**A UTC time** below is an ISO 8601 date-time ending `Z`, matching
`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$`, that names a real moment (no month 13 or 30 February).

**A UUID** below is 8-4-4-4-12 lower-case hex digits. Its version and variant digits carry no meaning: ids for old
history are derived from a hash.

### Catalog: the status list

The factory owns the list of statuses: how many, what each is called and their order. A server should show whatever
the latest push says, so a status added to the factory needs no change there. The factory never sends colours.

| Field | Type | Meaning |
|---|---|---|
| `catalog.statuses` | array, 1–20 | The statuses, in the order to sort builds by. |
| `.key` | string, `^[a-z][a-z0-9_]{0,39}$`, unique | What a build's `status` holds. |
| `.label` | string, 1–30 chars | The name to show. |
| `.shortLabel` | string, 1–12 chars | The name to show where space is short. |
| `.role` | string, 1–20 chars | What kind of status this is, for choosing its look: `attention`, `failure`, `quiet`, `active`, `complete`, or a word the server does not know yet. Only `complete` means "not in flight". |

### Snapshot: the latest state

The factory decides every value; the server does not recompute them.

`snapshot.builds` holds at most 50 builds: first one per watched repo with a design claimed (a paused repo with none
claimed has no entry), then one per design finished in the last 24 hours, newest first.

| Field | Type | Meaning |
|---|---|---|
| `.runId` | UUID, unique within `builds` | This attempt at building the design. A design given up and claimed again gets a new one. |
| `.repo` | string, 1–200 chars | `owner/name`. |
| `.designNumber` | three digits | The design folder's number. |
| `.designName` | string, 1–120 chars | The folder's name without its number, hyphens as spaces, first letter capitalised. |
| `.status` | one of `catalog.statuses[].key` | See "Statuses". |
| `.stages` | string[], 1–10 | The stage names in order. |
| `.currentStage` | integer, `0 ≤ n < stages.length` | Index of the current stage. |
| `.reason` | string, one line, ≤ 300 chars | Why the build has this status, in plain English. |
| `.pr.position`, `.pr.total` | integers, `1 ≤ position ≤ total` | "PR 2 of 3" of the design's plan: the first PR not merged yet, or the last one. For a finished design both are the highest PR its events name (1 when they name none). |
| `.pr.number`, `.pr.url` | integer and `https://` string, or both `null` | The GitHub pull request, once opened. Both `null` on a finished design. |
| `.lastEventAt` | UTC time | This build's latest event, or when it was claimed if it has none. On a finished design, when it finished. |
| `.ownerBlocker` | optional `{ "design", "pr", "question" }` | Present only while the build is `needs_you` because its current PR is parked on a question for the owner (an owner blocker, a stuck review gate, or attempts run out; see "Statuses"); left out otherwise (including "Reviews answered"). `question` is the full write-up in Markdown, at most 100,000 characters: the question in bold, the briefing an agent wrote for this stop (what the PR does, why it stopped, each open problem with an example, what was tried, options with an answer to send for each, a recommendation) when there is one, then every detail the factory recorded (open findings in full, every gate round's findings and fixes, where the work is). It is meant to be shown in full beside the answer box and to be copied into the owner's own assistant. `design` is the design folder's name (`^\d{3}-[A-Za-z0-9._-]{1,116}$`), `pr` the PR's number in the plan. It is what an owner answer is sent for; see "Owner answers". |

`snapshot.counts` adds up the designs across watched repos, read from each repo's checkout of its base branch:

| Field | Type | Meaning |
|---|---|---|
| `.upNext` | integer ≥ 0 | Designs in `factory/ready/` that can be built and are not claimed. |
| `.planNotFinished` | integer ≥ 0 | Designs in `factory/ready/` that cannot be built yet and are not claimed. |
| `.done` | integer ≥ 0 | Designs in `factory/done/`. |

#### Statuses

The first that applies:

| Status | When |
|---|---|
| `done` | The design finished in the last 24 hours. |
| `needs_you` | The watcher paused the repo with exit code 3 (waiting on the owner), no build is running on it, and the current PR is parked on a question only the owner can answer: it needs attention with a blocker (`needs owner:` or `demo env does not enable this feature:`), or its attempts ran out, or its review gate ended `stopped at round limit` or `fix failed`. The reason asks the question and says to answer on marge, and the build carries `ownerBlocker`. |
| `stopped` | The watcher paused the repo because its build exited non-zero, and no build is running on it now (a live process holding its `build.pid` lock, such as a `factory build` started by hand during the cooldown, means one is). The reason says it is tried again after the 30-minute cooldown, and the first problem the PR's report names. |
| `needs_you` | The current PR's latest event, leaving out `pr needs attention` and `git push failed`, is `pr waiting on owner`. |
| `no_progress` | No event for an hour or more, and the build has not written to any of its agent traces in the last five minutes (a long phase such as implementing emits no event but keeps writing its trace, so that still counts as running). |
| `waiting_for_greptile` | The current PR's latest event, leaving out the same two, is `pr waiting on review bot`: nothing is left to answer, but the review bot has not yet reviewed the head (a new PR's first review, or a push the factory asked it to re-review), and its review may bring another round. The factory waits up to 10 polls (about 20 minutes) before it gives the PR to the owner anyway. Comes after `no_progress`: once the bot's check is running the factory waits on it like any pending check, so a check stalled for an hour reads as `no_progress`. |
| `running` | Anything else. |

### Events: what happened

One per line the factory adds to `$FACTORY_HOME/events.jsonl`, oldest first.

| Field | Type | Meaning |
|---|---|---|
| `events` | array, ≤ 500 | New events; may be empty. |
| `.id` | UUID, unique within `events` | The same event always carries the same id. |
| `.runId` | UUID | The build attempt this happened in. |
| `.at` | UTC time | When it happened, by the factory's clock. |
| `.repo` | string, 1–200 chars | `owner/name`. |
| `.design` | string, 1–200 chars | The design folder's name. |
| `.pr` | integer ≥ 1, or `null` | The PR's place in the design's plan, for events about one PR. |
| `.type` | string, 1–60 chars | One of the types below; accept others, since the factory may add some. |
| `.artifactId` | UUID or `null` | The report taken at this moment: the `id` of an entry in this push's `artifacts`. `null` when there is none or it is no longer on disk. |

Types today:

- The design: `design claimed`, `design abandoned`, `design finished`, `build refused for space`.
- Implementing a PR: `pr started`, `pr implemented`, `pr needs attention`.
- The review gate: `gate started`, `gate pass cached`, `gate clean`, `gate stopped at round limit`,
  `gate did not run`, `gate fix failed`.
- The pull request: `pr opened`, `review started`, `review round`, `pr waiting on review bot`, `pr waiting on owner`, `pr merged`, `pr closed`,
  `git push failed`, `pr scored`. A `pr scored` is not a build stage: it carries the PR's grade for environment friction
  and can arrive long after the PR merged, so do not let it change what a build's state shows.
- The factory's weekly report: `metrics report`. It is not a build, so do not show it as one: its `repo` is the
  factory's own, its `design` is always `weekly-metrics`, and its `runId` is shared by every report of the same window.

### Artifacts: the reports behind events

A copy of the factory's report on a PR, of a finished PR's score, or of its weekly metrics report, taken as an event was recorded. A report never changes once sent, and the
factory deletes its copy once accepted, so the server's is the one that lasts. Recordings and screenshots stay on
GitHub; a report holds only their addresses.

| Field | Type | Meaning |
|---|---|---|
| `artifacts` | array, ≤ 50 | The reports this push's events point to; may be empty. |
| `.id` | UUID, unique within `artifacts` | Today the same as the id of its event. |
| `.kind` | string, 1–40 chars | Today `pr_report`, `pr_score` on a `pr scored` event, or `metrics_report` on a `metrics report` event. |
| `.at` | UTC time | When the report was taken: its event's `at`. |
| `.body` | object, at most 256 KiB (262,144 bytes) as UTF-8 JSON | The report. Store it as sent. |

A `pr_report` body has these fields (the types are `PrReport` and those it names in `lib/store.ts`). The optional
ones are absent until the PR gets that far.

| Field | Meaning |
|---|---|
| `state` | `implemented` or `needs attention`. |
| `number` | The PR's place in the design's plan. |
| `attempts` | How many times implementing it was tried. A new owner answer starts the count again. |
| `answersHash` | Optional. SHA-256 of the `Answers.md` the implementer saw on its last attempt; `null` when there was none. |
| `branch`, `commits` | Its branch, and the first line of each commit message. |
| `problems` | Strings saying why it needs attention; empty when implemented. |
| `implementation` | The implementer's answer: `status` (`done` or `blocked`), `summary`, `checks` (`command`, `passed`), `blockers`. |
| `gate` (optional) | The review gate: `state` (`clean`, `stopped at round limit`, `did not run` or `fix failed`), `problems`, and `rounds`. A round has `round`, `verdict` (`clean` or `not clean`), `excessAudited`, `findings` (`id`, `severity` of `P0`–`P3` or `excess`, `where`, `problem`) and, when a fix was made, `fix` (`summary`, `dispositions` of `id`, `action` of `fixed` or `declined`, `reason`; `checks`, `blockers`, lines `added` and `deleted`). |
| `pullRequest` (optional) | The GitHub pull request's `number` and `url`. |
| `evidence` (optional) | The evidence posted to it: `comment`, and the recordings in it as `files` (`file`, `kind` of `functional` or `visual`, `caption`, `url`), empty when it showed only interface changes. |
| `review` (optional) | Its reviews: `state` (`merged`, `closed` or `fix failed`, absent while open), `problems`, `answered` (ids of the owner's comments already answered), and `rounds` (`summary`, `replies` of `id`, `action` of `fixed`, `declined` or `answered`, `reply`; `checks`, `blockers`, `head`, `forBots`). |

A `metrics_report` body (`MetricsReport` in `lib/store.ts`) is what `factory metrics --publish` posted for one week:

| Field | Meaning |
|---|---|
| `since`, `until` | The window's first and last day, as `YYYY-MM-DD` UTC days, both included. |
| `text` | The report exactly as printed: plain text laid out in columns, so show it in a fixed-width font. |

A `pr_score` body (`PrScore` in `lib/store.ts`) is what `factory score` found in one finished PR's run. A PR gets one per
`scorerVersion`; keep them all and never mix two versions in one figure.

| Field | Meaning |
|---|---|
| `scorer` | Which judge gave the verdict. Always `env_friction`. |
| `scorerVersion` | Which version of its rubric, a whole number as a string, such as `"1"`. |
| `score` | `1` with no friction, `0.6` when it cost fewer than 10 tool calls, `0.2` when it cost 10 or more. |
| `passed` | Whether `score` is at least 0.8. |
| `grader` | The model that graded, as `<provider>/<model>`; `<provider>/<tier>` when the model is not known. |
| `instances` | The friction found, possibly none, at most one per `signature`: `signature` (an id in `known-signatures.json`, or a new one in the same form), `evidence` (1–200 characters quoted from the run, on one line), `toolCallsLost` (a whole number of at least 0), `fixLocation` (`host`, `repo` or `factory`) and `fixHint` (1–200 characters, on one line). |

A report over 256 KiB is sent as `{ "omitted": "<why>" }` instead.

Text in events and reports comes from agents and tools and is sent as it is. It can hold characters some databases
refuse (PostgreSQL's `text` and `jsonb` take neither NUL nor a lone UTF-16 surrogate): replace them before storing,
or that push fails on every resend.

## Repo requirements

`catalog.requirements`, `snapshot.repos` and `onboardResults` carry what the factory knows about whether each repo
meets what it needs to build there, and answer requests to add repos. They are sent only when the watcher can check
repos, and `requirements` and `repos` always go together. The code is right where this section and it disagree:
`lib/requirements.ts` is the list, `lib/syncRules.ts` the limits every body is checked against before it is sent, and
`lib/onboard.ts` how an add request is handled.

- **`catalog.requirements`**: the list of things a repo needs, each with an `id`, `title`, `description` and `scope`
  (`repo` for what is in the repo's own files, `github` for what needs a person on GitHub). The factory owns the list;
  show whatever the latest push says.
- **`snapshot.repos`**: one entry per watched repo: `repo`, `base`, the base's commit (`baseSha`), when it was last
  checked (`checkedAt`), one `check` per requirement (`pass` or `fail`, with a `detail` and, for a failing `github`
  requirement, a `step` to follow) and a `fixPrompt` that is set exactly when a `repo` requirement fails. A repo not
  checked yet has `null` for `baseSha`, `checkedAt` and `fixPrompt`, and no checks.
- **`onboardResults`**: answers to add requests, at most 20 per push, each with the request's `id` and an `outcome`:
  `added`, `not_added` (with the checks and fix prompt) or `cannot_open` (the repo is missing, hidden from the bot or
  empty).

Answer `200` with `{ "onboardRequests": [ { "id", "repo", "greptileInstalled" } ] }` to ask for a repo to be added
(`id` a UUID, `repo` as `owner/name`). List a request on every reply until its answer arrives or you give up on it.

An answer is resent on every push until a push carrying it gets `200` or `204`, so the server must ignore an answer it
already stored. The factory keeps answers for 7 days.

## Owner answers

A build parked on a question for the owner carries `ownerBlocker` (see "Snapshot"). The owner's answer to it comes back in a
`200`'s `ownerAnswers`, each `{ "id", "runId", "design", "pr", "text", "author": { "name", "email" }, "sentAt" }`
(`id` and `runId` UUIDs, `pr` a whole number of at least 1, `text` 1–16,000 characters, `author.name` 1–100 and
`author.email` 1–200, `sentAt` a UTC time). List an answer on every reply until its result arrives or it is 15 minutes
old. The factory logs and ignores an answer it does not understand. `lib/ownerAnswers.ts` is how an answer is handled.

The factory takes an answer only when that run's repo is paused with exit code 3, its claim is for that `design`, the
first PR not merged is `pr` and is parked on a question for the owner (see `needs_you` under "Statuses") and its
worktree is there. While a build is running on that same question (the watcher has un-paused the repo to check it, or a
build holds its lock) the answer is
reported as nothing and taken when it is sent again, since that build may stop on the blocker again.
It then appends to `factory/ready/<design>/Answers.md` on that PR's own branch (never the base branch):

```
<blank line if the file is not empty>
## Answer from <author.name> — <sentAt>
<!-- marge-answer: <id> -->

<text>
```

commits only that file (author: the person who answered; committer: the factory's GitHub account), pushes the branch
(even before its pull request is open) and un-pauses the repo, so the watcher retries it at once. An answer
whose marker is already in the file is not appended again; the branch is still pushed. A failed commit or push is
logged and reported as nothing (a failed commit also puts `Answers.md` back as it was), so the answer is retried when it
is sent again.

- **`answerResults`**: at most 20 per push, unique `id`s, each one of
  `{ "id", "outcome": "committed", "branch", "commitSha", "committedAt" }` (`branch` 1–200 characters, `commitSha` 40
  lower-case hex, `committedAt` a UTC time) or `{ "id", "outcome": "not_waiting", "branch": null, "commitSha": null,
  "committedAt": null }` when the build was not parked on that blocker. Results are kept in memory and resent until a
  push carrying them gets `200` or `204`; the server keeps the first result for an answer.

`factory sync-preview` prints the body the next push would carry, with `events` and `artifacts` left empty, without sending it.
