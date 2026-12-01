# 001 — API contract

The factory calls no new endpoint. It keeps calling the two it calls today, unchanged:

- **The report server's `POST /v1/factory/sync`** (marge, for Playola). PR 1 copies the factory's side of it into
  `docs/reporting.md` so the factory repo carries its own contract. The text below is copied from marge-web
  `factory/done/002-factory-overview/ApiContract.md` at marge-web `4f54b19`. Where it and `lib/sync.ts` /
  `lib/snapshot.ts` disagree, the code is right and `docs/reporting.md` follows the code.
- **GitHub** (`gh` and its GraphQL API), with the same queries and mutations as today. Only which logins the factory
  compares against, and which account it acts as, come from the new files below.

## Files the factory reads

### `factory/config.json` (in each repo, read from the fetched base branch) — new, optional

```json
{ "approver": "briankeane", "reviewBot": "greptile" }
```

| Key | Type | When absent | Meaning |
|---|---|---|---|
| `approver` | non-empty string, a GitHub login | `"briankeane"` | The only account whose approval merges a PR. Its comments and threads are the owner's: acknowledged with 👀, answered first, and answered after merge. |
| `reviewBot` | `"greptile"` or `null` | `"greptile"` | The review bot whose checks are not counted as failures, whose confidence score is read, and who is asked to review again when the score is below 4. `null` means the repo has no review bot. |
| `afterPush` | anything | — | Left over from an abandoned plan, present today in playola and playola-radio-ios. Accepted and ignored; design 002 drops it. |

Any other key, a file that is not a JSON object, or a value of the wrong type is an error that names the key and the
allowed keys and values.

### `factory/evidence` (in each repo, in the PR's worktree) — new, optional

An executable the factory runs from the worktree root:

- `factory/evidence stamp` prints text that changes whenever evidence is recorded again (empty when none is recorded) and exits 0.
- `factory/evidence publish <pr-number>` posts the recorded evidence to that PR and exits 0, or exits non-zero on failure.
  It runs with `GH_TOKEN` set to the factory's bot account, as `make ux-evidence-publish` does today.

When the file is absent the factory does what it does today (reads `.qa-artifacts/*/result.json`, runs
`make ux-evidence-publish PR=<n>` when the Makefile has that target). A file that exists but is not executable is a
publishing failure.

### `~/.factory/settings.json` (on the factory machine, `$FACTORY_HOME/settings.json`) — new, optional

```json
{ "githubActor": { "login": "marge-watson", "name": "Marge", "email": "263082108+marge-watson@users.noreply.github.com" } }
```

`githubActor` is the account that authors the factory's commits, pushes, opens PRs, posts evidence and replies. All
three fields are non-empty strings. When the file or the key is absent, it is the value shown above. Any other key or
a wrong type is an error naming it.

### Environment

| Name | Meaning |
|---|---|
| `FACTORY_REPORT_URL` | new: the report server's address. |
| `MARGE_API_URL` | unchanged: still read when `FACTORY_REPORT_URL` is unset. |
| (neither set) | unchanged: `https://api.marge.playola.fm`. An empty value still turns reporting off. |
| `FACTORY_REPORT_TOKEN` | unchanged. |

## The report server contract (copied, for `docs/reporting.md`)

### Sync body

```json
{
  "catalog": {
    "statuses": [
      {
        "key": "needs_you",
        "label": "Needs you",
        "shortLabel": "You",
        "role": "attention"
      },
      {
        "key": "stopped",
        "label": "Stopped",
        "shortLabel": "Stopped",
        "role": "failure"
      },
      {
        "key": "no_progress",
        "label": "No progress",
        "shortLabel": "Quiet",
        "role": "quiet"
      },
      {
        "key": "running",
        "label": "Running",
        "shortLabel": "Running",
        "role": "active"
      },
      {
        "key": "done",
        "label": "Done",
        "shortLabel": "Done",
        "role": "complete"
      }
    ]
  },
  "snapshot": {
    "builds": [
      {
        "runId": "98093cbb-16c0-43a9-b026-cc9b1d91c47a",
        "repo": "playola-radio/playola",
        "designNumber": "014",
        "designName": "Recorded shows",
        "status": "needs_you",
        "stages": ["Implement", "Review gate", "PR open", "Reviewers", "Merge"],
        "currentStage": 4,
        "reason": "Reviews answered. Ready for you to merge.",
        "pr": {
          "position": 2,
          "total": 3,
          "number": 812,
          "url": "https://github.com/playola-radio/playola/pull/812"
        },
        "lastEventAt": "2026-11-21T18:34:04.801Z"
      },
      {
        "runId": "3f0e2a51-7b8c-4d2e-9a61-0c5d8e7f1b24",
        "repo": "playola-radio/factory",
        "designNumber": "004",
        "designName": "Notify on pause",
        "status": "no_progress",
        "stages": ["Implement", "Review gate", "PR open", "Reviewers", "Merge"],
        "currentStage": 0,
        "reason": "Still implementing. Nothing new for 1 h 10 min.",
        "pr": { "position": 1, "total": 1, "number": null, "url": null },
        "lastEventAt": "2026-11-21T17:32:10.000Z"
      }
    ],
    "counts": { "upNext": 3, "planNotFinished": 1, "done": 22 }
  },
  "events": [
    {
      "id": "0d841412-1ae9-4af5-9c3d-a2e58a6099f0",
      "runId": "98093cbb-16c0-43a9-b026-cc9b1d91c47a",
      "at": "2026-11-21T18:34:04.801Z",
      "repo": "playola-radio/playola",
      "design": "014-recorded-shows",
      "pr": 2,
      "type": "pr waiting on owner",
      "details": {
        "number": 812,
        "url": "https://github.com/playola-radio/playola/pull/812"
      },
      "artifactId": "0969de36-50de-4b61-9340-408a40d162ae"
    }
  ],
  "artifacts": [
    {
      "id": "0969de36-50de-4b61-9340-408a40d162ae",
      "kind": "pr_report",
      "at": "2026-11-21T18:34:04.801Z",
      "body": {
        "implementation": {},
        "gate": {},
        "pullRequest": {},
        "review": {}
      }
    }
  ]
}
```

A push with nothing new sends `"events": []` and `"artifacts": []`. That is the 60-second heartbeat, and the factory
sends it only after a completed scan of its state (Design.md decision 8).

#### Catalog: the factory's status list

The factory owns the list of statuses: how many there are, what each is called, their order and what kind of status
each one is. Marge displays whatever the latest push says (Design.md decision 5). To add, rename or reorder a status,
change the factory; marge picks it up on the next push.

| Field              | Type   | Rule                                                 | Meaning                                                                                                                                                                                                  |
| ------------------ | ------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `catalog.statuses` | array  | 1–20 entries                                         | The statuses, in the order the page sorts them.                                                                                                                                                          |
| `.key`             | string | matches `^[a-z][a-z0-9_]{0,39}$`; unique in the list | The word a build's `status` uses.                                                                                                                                                                        |
| `.label`           | string | non-empty, ≤ 30 chars                                | Chip text and the desktop count line ("Needs you").                                                                                                                                                      |
| `.shortLabel`      | string | non-empty, ≤ 12 chars                                | The phone count line ("You").                                                                                                                                                                            |
| `.role`            | string | non-empty, ≤ 20 chars                                | What kind of status this is, which sets its colour and motion on the page: `attention`, `failure`, `quiet`, `active`, `complete`, or any other word (shown grey). Only `complete` means "not in flight". |

The factory never sends colours. Marge maps each role to its own look (Design.md decision 5).

#### Snapshot: the latest state

The factory decides every value; marge validates the shape and never recomputes them.

| Field                             | Type                            | Rule                                             | Meaning                                                                                                                                                                                       |
| --------------------------------- | ------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot.builds`                 | array, ≤ 50                     | required, may be empty                           | One entry per watched repo with a design in flight (claimed, or its repo paused), plus one per design the factory finished in the last 24 hours (a `complete` status, Design.md decision 19). |
| `.runId`                          | string                          | lower-case UUID; unique within `builds`          | This attempt at building the design. A design that is given up and claimed again gets a new one.                                                                                              |
| `.repo`                           | string                          | non-empty, ≤ 200 chars                           | `owner/name`. The page shows the part after `/`.                                                                                                                                              |
| `.designNumber`                   | string                          | three digits                                     | The design folder's number.                                                                                                                                                                   |
| `.designName`                     | string                          | non-empty, ≤ 120 chars                           | The design's name as the factory wants it read.                                                                                                                                               |
| `.status`                         | string                          | one of `catalog.statuses[].key`                  | The build's status.                                                                                                                                                                           |
| `.stages`                         | string[]                        | 1–10 non-empty strings                           | The stage names in order, as the factory defines them.                                                                                                                                        |
| `.currentStage`                   | integer                         | `0 ≤ currentStage < stages.length`               | Index of the current stage.                                                                                                                                                                   |
| `.reason`                         | string                          | ≤ 300 chars                                      | One plain-English line saying why the build has this status.                                                                                                                                  |
| `.pr.position`, `.total`          | integer                         | `1 ≤ position ≤ total`                           | "PR 2 of 3".                                                                                                                                                                                  |
| `.pr.number`, `.url`              | integer, string, or both `null` | both set or both `null`; `url` starts `https://` | The open GitHub pull request, once there is one.                                                                                                                                              |
| `.lastEventAt`                    | string                          | a UTC time (see below)                           | Time of this build's latest event (the factory's "last news").                                                                                                                                |
| `snapshot.counts.upNext`          | integer ≥ 0                     | required                                         | Designs in `factory/ready/` that are buildable and not claimed, across watched repos.                                                                                                         |
| `snapshot.counts.planNotFinished` | integer ≥ 0                     | required                                         | Designs in `factory/ready/` that are not buildable.                                                                                                                                           |
| `snapshot.counts.done`            | integer ≥ 0                     | required                                         | Designs in `factory/done/`.                                                                                                                                                                   |

#### Events: what happened

One entry per line the factory adds to its event log, sent once it is written and resent until a push carrying it
gets `204`.

| Field         | Type              | Rule                                                                              | Meaning                                                                                                                                         |
| ------------- | ----------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `events`      | array, ≤ 500      | required, may be empty                                                            | New events, oldest first.                                                                                                                       |
| `.id`         | string            | lower-case UUID; unique within `events`                                           | Set by the factory when it writes the event; the same event always carries the same id.                                                         |
| `.runId`      | string            | lower-case UUID                                                                   | The build attempt this happened in.                                                                                                             |
| `.at`         | string            | a UTC time                                                                        | When it happened, by the factory's clock.                                                                                                       |
| `.repo`       | string            | non-empty, ≤ 200 chars                                                            | `owner/name`.                                                                                                                                   |
| `.design`     | string            | non-empty, ≤ 200 chars                                                            | The design folder's name (`014-recorded-shows`).                                                                                                |
| `.pr`         | integer or `null` | ≥ 1 when set                                                                      | The PR's position in the design's plan, for PR-level events.                                                                                    |
| `.type`       | string            | non-empty, ≤ 60 chars                                                             | The factory's event type (`design claimed`, `gate clean`, `pr merged`, …).                                                                      |
| `.details`    | object            | optional, plain object                                                            | Facts that belong to this event only, for example the design name and planned PRs on `design claimed`, or the PR number and URL on `pr opened`. |
| `.artifactId` | string or `null`  | lower-case UUID when set; must be the `id` of an entry in this push's `artifacts` | The report captured at this moment.                                                                                                             |

#### Artifacts: the reports behind events

A copy of the factory's report on a PR (implementation summary, gate rounds and findings, pull request, review rounds)
taken at the moment of an event. The factory keeps a report on the Mac until a push carrying the event that points to
it gets `204`, and only then may delete it (when the design finishes). Marge keeps the copy after that.
Videos and other media stay on GitHub; a report holds their URLs, never the files.

| Field       | Type        | Rule                                        | Meaning                                                                                                                                                 |
| ----------- | ----------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `artifacts` | array, ≤ 50 | required, may be empty                      | Reports that new events point to.                                                                                                                       |
| `.id`       | string      | lower-case UUID; unique within `artifacts`  | Set by the factory; a report never changes once sent.                                                                                                   |
| `.kind`     | string      | non-empty, ≤ 40 chars                       | `pr_report` today.                                                                                                                                      |
| `.at`       | string      | a UTC time                                  | When the report was captured.                                                                                                                           |
| `.body`     | object      | plain object; ≤ 262,144 bytes as UTF-8 JSON | The report. Marge stores it as sent and does not read inside it. The factory leaves out anything that only means something on the Mac (worktree paths). |

**A UTC time** is an ISO 8601 date-time ending `Z`, matching `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$`, that
names a real calendar moment (no month 13, hour 25 or 30 February), for example `2026-11-21T17:32:10.000Z`. It is
stored as sent.

**Characters PostgreSQL cannot hold.** PostgreSQL's `jsonb` and `text` refuse the NUL character (U+0000) and
lone UTF-16 surrogates. Before writing the history, marge replaces each of them with U+FFFD (�) in every string of an
event or artifact, object keys included; everything else is stored as sent. Without this, a push holding one would
fail with 500 on every resend and the latest state would never move past it. Known limit: two keys in one object that
differ only by such a character are stored as one. The latest state in `kv_store` is kept exactly as sent.

Fields not listed are allowed. Inside `catalog` and `snapshot` they are stored with the rest; on events and artifacts
they are dropped.

### POST /v1/factory/sync

**Repo:** `marge-web` (`server/`). **Status:** new. **Caller:** `factory watch` on the factory machine.

Auth: `Authorization: Bearer <FACTORY_REPORT_TOKEN>`. The server compares SHA-256 digests of the sent token and its
`FACTORY_REPORT_TOKEN` with `crypto.timingSafeEqual`, before it reads the body. The marge sign-in token
(`JWT_SECRET`) is never accepted here, and the factory token is never accepted on any other route.

Request: the sync body above, `Content-Type: application/json`, at most 5 MB.

Response `204` with no body once everything is stored:

1. **Artifacts, then events,** are added to `factory_artifacts` and `factory_events` (ModelChanges.md). An `id`
   marge already has is skipped: the first copy is kept and a later copy with the same id is ignored, even if it
   differs.
2. **Then the latest state** replaces the `kv_store` row `factory:snapshot` (365-day TTL):

   ```json
   { "catalog": { "statuses": [ … ] }, "snapshot": { "builds": [ … ], "counts": { … } }, "receivedAt": "2026-11-21T18:42:31.410Z" }
   ```

   `receivedAt` is the server's own clock at that moment.

**Delivery:** the factory resends a push until it gets `204`. Every send, first or resend, carries the factory's
latest completed state scan, never a stored copy of an earlier one, so a resend can only make the page as fresh as a
real scan. Resending is always safe: history already stored is skipped, and the latest state is replaced again. If a push fails partway (say the history is stored but the latest
state is not), the server answers `500` and the resend completes it. Nothing is lost as long as the factory keeps an
event, and the report it points to, until a push carrying them gets `204`.

| Status | Body                            | When                                                                                                   |
| ------ | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 401    | `{ "error": "unauthorized" }`   | Header missing or wrong, or `FACTORY_REPORT_TOKEN` unset on the server. Always 401, whatever the body. |
| 400    | `{ "error": "invalid_sync" }`   | The body is not JSON, is a bare `null` or number, or breaks any rule above. Nothing is stored.         |
| 413    | `{ "error": "invalid_sync" }`   | The body is over 5 MB. Nothing is stored.                                                              |
| 500    | `{ "error": "internal_error" }` | Anything else (existing `errorHandler`). The factory resends.                                          |

