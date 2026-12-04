# Repo onboarding: the factory's requirement list, its checks, and add requests

Date: 2026-12-03. Status: draft, for the owner's approval.

## Intent

marge-web design 006 (`factory/ready/006-repo-onboarding/` in marge-web, merged) adds a Repos page to marge: every
repo the factory builds in, which of the factory's requirements each one meets, and an "Add repo" form. Its decision 2
leaves the sending side to this repo. Until it ships, a push carries no `catalog.requirements` and the Repos pages read
"Not connected yet".

The factory owns the requirement list, runs every check, writes the fix prompt, and on an accepted add request clones
the repo and puts it in `watch.json`. Marge only displays. That folder's `ApiContract.md` is canonical: marge answers
`400 invalid_sync` to a push that breaks any of its rules and stores nothing, so every rule in it is binding here.

This builds on [the marge sync spec](2026-11-23-marge-sync-design.md) (the push, its loop, its cursor) and
[the factory watch spec](2026-11-19-factory-watch-design.md) (the watcher process and `watch.json`).

## Goals

- Every push carries the requirement list (`catalog.requirements`) and every watched repo's latest checks
  (`snapshot.repos`), one entry per `watch.json` repo in its order.
- A repo's checks run again within a minute of its base branch moving, and at least every 15 minutes (the repo page
  promises "Checks rerun within 15 min of the pull request merging").
- A person who presses Add usually sees the answer in under a minute.
- An accepted repo is cloned, added to `watch.json` and built, without restarting the watcher.
- Nothing the factory sends can get a whole push refused.

## Non-goals

- Removing a repo, changing its base, pausing it, or "check again now" for a watched repo (out of scope in 006).
- Stopping or holding a build because a requirement is missing (decision 4: a missing requirement only flags).
- Running `make demo-env`, the tests or a build as part of a check: every check is a static look at GitHub.
- A waiver per repo, or skipping the Greptile requirement for a repo whose `factory/config.json` has `reviewBot: null`.

## Anti-goals

- A push refused because of something in the new fields. The history it carries would wait behind it.
- An answer that blames the person's address (`cannot_open`) for a GitHub outage. The first answer stands in marge, so a
  wrong one cannot be taken back.
- A watched repo shown as passing when it no longer is, or flipping to "Not checked yet" every time the watcher
  restarts (the updater restarts it on every factory deploy).
- The fix prompt mentioning a GitHub setting. Those are the person's steps (decision 6).

## Approaches

**Where the checks read the repo.**

- **A — the GitHub API, as the bot account (chosen).** `GET /repos/<o>/<n>`, the base branch's head commit, and the
  files at that commit. One code path for watched repos and add requests (an add request has no clone yet), no
  contention with a build's own `git fetch` in the same clone, and the push-access and Greptile checks need the API
  anyway. "Read from `origin/<base>` at its current commit" is met by reading at the commit GitHub has for `<base>`,
  the same commit the next build fetches.
- **B — git.** `git fetch` + `git show origin/<base>:<file>` in the clone for watched repos, plus a shallow, blobless
  clone in a temporary folder for each add request. Two code paths, a clone per rejected request, and fetches racing
  the build's fetch in the same clone.

**Where the checker runs.** Its own loop in the watcher process, beside the scheduler and the sender (chosen), rather
than inside `syncLoop`: the sender stays a transport and its fake-clock tests stay as they are. A separate process was
ruled out for the reason the sync spec gives: a check reporting from a dead watcher would look healthy.

**Keeping results.** On disk in `$FACTORY_HOME` (chosen) rather than in memory: the Greptile tick from an add request
must outlive restarts anyway, and without stored results every deploy would blank the Repos page for a minute.

## The requirement list

Fixed in a new `lib/requirements.ts`, in this order, sent as `catalog.requirements` on every push. `<bot>` is the login
from `settings.json` (`marge-watson` by default); the id stays `marge_watson_push` whatever the login.

| id | scope | title | description |
|---|---|---|---|
| `marge_watson_push` | github | Push access | `<bot>` can push branches and open pull requests. |
| `greptile` | github | Greptile | Greptile reviews the repo's pull requests. |
| `agent_instructions` | repo | Agent instructions | A CLAUDE.md or AGENTS.md at the root of the base branch, telling agents how the repo works. |
| `qa_section` | repo | QA section | A “## QA” section in CLAUDE.md or AGENTS.md: how to run the tests and the linter, and how to record proof a change works. |
| `demo_environment` | repo | Demo environment | factory/DEMO.md: one command that brings up a safe demo of the app that agents record their proof against. |
| `design_canvas` | repo | Design canvas | A design/*.pen canvas, where feature designs draw their screens. |

Adding, rewording or reordering a requirement is a code change here; marge shows it on the next push. A requirement
added later is "Not checked yet" on every repo until the checker reaches it (within a minute of the watcher restarting
on the new code), then Met or Missing. It never stops a build (decision 4).

## The checks

One check run reads, as the bot account, through Node's `fetch` against `https://api.github.com` with the token from
`gh auth token --user <bot>` (read once per run, so the token never outlives a sign-in change):

1. `GET /repos/<o>/<n>`: `404` means the repo does not exist or the bot cannot see it. Otherwise `.permissions.push`
   and `.default_branch`.
2. The base: given (a watched repo's `watch.json` base), or for an add request `develop` when
   `GET /repos/<o>/<n>/branches/develop` answers, else the default branch (decision 9).
3. The base's head commit, `GET /repos/<o>/<n>/commits/<base>`. A repo with no commits on it (an empty repo) is one
   the factory cannot open.
4. At that commit: the root listing (for `CLAUDE.md`, `AGENTS.md` and `factory`), the text of each agent file present
   (a symlink at the root is followed once if its target stays inside the repo), `factory/` (for `DEMO.md`) and
   `design/` (for a `.pen`) listings.
5. Greptile, only when not already attested: `GET /search/issues?q=repo:<o>/<n>+is:pr+commenter:app/greptile-apps`
   (`total_count > 0`). This form of query is verified against `playola-radio-android`.

Then each requirement is a pure function of those facts:

| id | passes when | detail when it fails | step when it fails |
|---|---|---|---|
| `marge_watson_push` | `permissions.push` | "`<bot>` has read access only." | "Give `<bot>` write access" / "Settings → Collaborators and teams → Add people → `<bot>`, role Write. Then `<next>`." / "Open collaborator settings" / `https://github.com/<o>/<n>/settings/access` |
| `greptile` | the Add form's box was ticked for this repo, or Greptile has commented on any of its PRs | add request, box not ticked: "You didn't tick “Greptile is installed”, and Greptile hasn't reviewed a pull request here yet." Watched repo: "Greptile hasn't reviewed a pull request here yet." | "Install Greptile on this repo" / "In Greptile → Repositories, add `<o>/<n>`. Then `<greptile next>`." / "Open Greptile" / `https://app.greptile.com/repositories` |
| `agent_instructions` | `CLAUDE.md` or `AGENTS.md` at the root | "No CLAUDE.md or AGENTS.md at the root of `<base>`." | none |
| `qa_section` | some agent file has a line `## QA` (`/^##[ \t]+QA\b/m`), and its section (to the next `#` or `##` heading) mentions tests (`/\btests?\b/i`), lint (`/\blint/i`) and proof (`/\b(proof\|evidence\|record)/i`) | "No CLAUDE.md or AGENTS.md on `<base>`, so no “## QA” section." / "CLAUDE.md on `<base>` has no “## QA” section." / "The “## QA” section in CLAUDE.md on `<base>` doesn't say how to run lint or how to record proof." (names what is missing) | none |
| `demo_environment` | `factory/DEMO.md` exists | "No factory/DEMO.md on `<base>`." | none |
| `design_canvas` | a file in `design/` ends `.pen` | "No design/*.pen canvas on `<base>`." | none |

`<next>` is "wait for the next check" for a watched repo and "check again" on an add request's answer.
`<greptile next>` is "check again and tick “Greptile is installed”" on an add request, and "it passes once Greptile
reviews a pull request here" for a watched repo. When both agent files exist, the QA detail names `CLAUDE.md`.

### The fix prompt

One prompt per repo (decision 5), `null` when no `repo`-scope check fails, and never a word about a `github`
requirement. Its words live in `prompts/` like every other word the factory gives an agent:

- `prompts/onboard-fix.md`: "You are working in `<o>/<n>`, on a new branch cut from `origin/<base>`." Then: add
  what the factory needs to build here, all in one pull request against `<base>`; read the repo first so everything
  written is true of it; run its tests and lint before opening the pull request; the numbered `{{items}}`.
- `prompts/parts/onboard-<id>.md`, one per `repo` requirement, filled with the repo's `base` and the agent file to
  use (`CLAUDE.md` unless only `AGENTS.md` exists):
  - `agent_instructions`: create `CLAUDE.md` at the root: what the repo is, how it is laid out, how to build and run
    it, its conventions.
  - `qa_section`: add a `## QA` section to that file with the exact commands for the tests and the linter, and how to
    record proof a change works (screenshots or a video against the demo environment).
  - `demo_environment`: add `factory/DEMO.md`: one command (such as `make demo-env`) that brings the app up safely
    with realistic data and never writes to production, the address to record at, where its data comes from, and how
    to tear it down; add the command itself if the repo has none.
  - `design_canvas`: create `design/<name>.pen` with pen.dev's tools, drawing the app's main screens as they are today.

`prompts/README.md` gains the new files. Typical size is 2–4 KB; the contract's cap is 16,384 characters.

### When checks run

A new `checkLoop` in a new `lib/repos.ts` runs in the watcher process when reporting is on (a token and an address,
as for the sender), beside `watch` and `syncLoop`. It wakes at once and then every minute, and goes through the
watched repos one at a time:

- It reads the base's head commit (one API call). It runs the full check when the commit changed, the last check is
  15 minutes old or more, the stored result is for another base, or the stored result lacks a requirement in the
  current list.
- All its GitHub work is async (`fetch`, async `execFile`), so it never stalls the scheduler or the sender.
- A transient failure (`429`, `5xx`, a timeout or no connection) is retried twice, 2 s then 4 s apart, inside the run.
  If it still fails, the previous result stays, the failure is logged, and the next minute's pass tries again.
- Only a `404` from `GET /repos/<o>/<n>` means the repo is gone or hidden. Everything else that goes wrong (the token
  command failing, `401`, `403`, any other status, a body that is not the expected JSON) counts as transient.
- A `404` for a watched repo (the bot lost access) does not keep the old, passing results: the stored result becomes
  one failing `marge_watson_push` check with its step and no fix prompt, `baseSha` `null` and `checkedAt` now; the
  rest read "Not checked yet".
- A watched repo whose base branch is gone (`commits/<base>` answers `404` or `422`) has its stored result cleared, so
  every requirement reads "Not checked yet" rather than a stale pass, and the gap is logged.
- A result kept through transient failures keeps its old `checkedAt`, so marge's "checked … ago" shows its age.

Cost: about 12 repos × one call a minute, plus a full check (about 8 calls) when something changed or every 15
minutes, is under 1,500 of the bot's 5,000 calls an hour. The search call (30 a minute) is skipped once Greptile is
attested.

### Stored results: `$FACTORY_HOME/repo-checks.json`

Keyed by lower-case `owner/name`:

```json
{ "playola-radio/playola-radio-android": { "base": "develop", "sha": "<40 hex>", "checkedAt": "2026-12-03T18:37:50.000Z", "checks": [ … ], "fixPrompt": "…", "greptile": true } }
```

Written whole to a `.tmp` file and renamed. `greptile` is set once Greptile is attested: by an accepted add request
whose box was ticked, or by the first search that finds a Greptile comment (that stays true, so the search is not
repeated). It survives a change of base. A result for another base than `watch.json`'s is treated as never checked.

## The push

`snapshot.repos` and `catalog.requirements` are always sent together (the contract requires `repos` whenever
`requirements` is present). For each `watch.json` repo, in order:

- `repo` from the clone's origin (`repoIdFromRemote`), `base` from `watch.json`.
- From the stored result: `baseSha` as the commit's first 7 characters (marge shows it as written: "at 4f2a91c"),
  `checkedAt`, the checks whose requirement is still in the list, in list order, and `fixPrompt`. Never checked:
  `baseSha` and `checkedAt` `null`, `checks` `[]`, `fixPrompt` `null`.
- A second entry for the same `owner/name` (two clones of one repo) is left out and logged.

## Add requests

### Reading marge's answer

`SyncEffects.post` resolves `{ status, onboardRequests }`. `204` means nothing is waiting. `200` must be a JSON object
whose `onboardRequests` is an array; anything else (an HTML page from a proxy, say) is a failed push, so the cursor
does not move and the push is retried a minute later. Each entry needs a lower-case UUID `id`, an `owner/name`
`repo` (each part `^[A-Za-z0-9_.-]{1,100}$`) and a boolean `greptileInstalled`; one that breaks that is logged and
skipped. Either `2xx` (and only `200` or `204`) counts as accepted for history, as `204` did.

### Handling one

The sender hands new requests to an onboarder (in `lib/repos.ts`) the moment the reply arrives, and the onboarder
works through them one at a time in the background, never holding up a push. It skips an id it is working on (kept in
memory) or has answered (kept in `$FACTORY_HOME/onboard.json`, so a restart remembers). For each new one:

1. Check it as above, with `greptileInstalled` from the request, as GitHub spells the repo (`full_name` from
   `GET /repos`, which also follows a rename): that spelling names the clone folder and the stored result. The repo does not exist, the bot cannot see it, or it
   has no commits: answer `cannot_open`, with `base`, `baseSha`, `checkedAt` and `fixPrompt` `null` and `checks` `[]`.
2. A transient failure anywhere (the GitHub reads, the clone, writing `watch.json`) gives no answer: the id leaves the
   in-memory set, the failure is logged, and the next sync's reply (marge lists it until it is answered or 15 minutes
   old) tries again. After 15 minutes marge shows "No answer", which is true.
3. Any check fails: answer `not_added` with one check per requirement and the fix prompt.
4. Every check passes:
   1. Clone `https://github.com/<o>/<n>.git` with the bot's token (the `credential.helper=!gh auth git-credential`
      form pushes already use) into `$FACTORY_HOME/repos/<owner>/.<name>.<id>.tmp`, then rename it to
      `$FACTORY_HOME/repos/<owner>/<name>`. An existing folder there that is a clone of the same repo is reused.
   2. Add `{ path, base }` to `watch.json` (the file the watcher was started with, `--config` included): read it,
      append the entry, run the new text through `loadWatchConfig`, write it to a `.tmp` file and rename. Then add it
      to the running watcher's list, which the scheduler, the sender and the checker share, so the next scheduler pass
      starts its first build without a restart. A repo already watched (same `owner/name`, case-insensitively) is
      not added twice and is not cloned again: the answer is `added` when every check passes, as for a new one.
      A folder at the clone path that is not a clone of this repo is left alone; the request gets no answer and the
      problem is logged.
   3. Store its passing result and the Greptile tick in `repo-checks.json`.
   4. Answer `added`: every check `pass`, `fixPrompt` `null`.

   In that order, so the push that carries `added` also shows the repo on the Repos page with every check met.

An answer is written to `onboard.json` (`{ "<id>": { "at", "result", "delivered" } }`) and changes the sender's
signature, so it goes out on the next 5-second poll. It is sent on every push until a push carrying it gets `200` or
`204`, then marked delivered. Entries older than 7 days (marge forgets requests after 7 days) are dropped when the file
is written.

**Wait from Add to answer.** Marge hands the request over on the factory's next push (at most a minute away, as a
heartbeat), the check takes a few seconds, and the answer goes on the next 5-second poll. Typically about 35 s; at
worst a little over a minute.

## Validation before sending

A new `lib/syncRules.ts` holds the contract's rules for the three new fields and applies them to the body just before
it is posted. Texts are shaped where they are made (single-line fields collapsed to one line and cut to their limit;
the fix prompt keeps its line breaks and is cut to 16,384 characters), so this is a last guard against a bug or odd
data (a 300-character branch name), not the normal path. Every drop is logged.

- `catalog.requirements`: 1–30, ids matching `^[a-z][a-z0-9_]{0,39}$` and unique, title 1–40, description 1–300,
  scope `repo` or `github`. The one part that varies at run time, the bot login, is cut to GitHub's 39 characters
  when the list is built. Anything else broken is a bug in the factory: the test suite checks the real list against
  these rules, and the guard throws (the push fails and is logged) rather than sending a list marge would refuse.
- `snapshot.repos` (at most 50): `repo` as above and unique case-insensitively; `base` 1–200; `baseSha` 7–40
  lower-case hex or `null`; `checkedAt` a UTC time or `null`; at most 30 checks, each requirement in the list and
  unique; `status` `pass` or `fail`; `detail` at most 300, `null` only on a pass; `step` present exactly on a failing
  `github` check, its title 1–80, text 1–400, link label 1–40, URL starting `https://` and at most 500; `fixPrompt`
  at most 16,384 and non-empty exactly when a `repo` check fails. A broken check is dropped (it shows "Not checked
  yet"), and then the fix prompt is made consistent: dropped if no failing `repo` check is left. A broken repo entry
  is left out.
- `onboardResults` (at most 20 a push, the rest on the next poll): `id` a lower-case UUID and unique; `outcome` one of
  the three; on `added` and `not_added` every field as above with one check per requirement in the list, `added` all
  pass and `fixPrompt` `null`, `not_added` at least one fail; on `cannot_open` every field `null` and `checks` `[]`.
  A broken answer can never become valid (an answer made before a restart that added a requirement, say), so it is
  logged and marked delivered, rather than sent and refused or held forever. Marge then shows "No answer" and the
  person sends again.

The history budget (4 MiB of events and reports) shrinks by the size of the rest of the body, so a push stays under
marge's 5 MB.

## Dry run

`factory sync-preview [--config <path>]` reads `watch.json` and `settings.json`, runs every check live for every
watched repo (using stored Greptile ticks, read only), and prints the push body as it would be sent, after
validation, without posting it or writing anything. History is left out (`events` and `artifacts` empty) so the
output is the part this work adds.

## Docs

`docs/reporting.md` (the contract a report server is built from) gains the three fields, the `200` answer, and the
resend rule for answers. `README.md` gains a short "Repo requirements" section with the table above and the files in
`$FACTORY_HOME`. `prompts/README.md` lists the new prompts.

## Tests

- `test/requirements.test.ts`: each requirement passing and failing with its detail and step; both agent files, only
  one, and a symlink inside and outside the repo; each missing QA topic; Greptile ticked, commented, and neither, for
  a watched repo and an add request; the fix prompt naming only missing `repo` items and `null` when only `github`
  items fail; the reader against a fake `fetch` (`404`, empty repo, `develop` present and absent, a `503` retried then
  given up); the real list passing the catalog rules.
- `test/syncRules.test.ts`: one test per rule above, each showing the bad value is dropped or shaped and logged, and
  that dropping the only failing `repo` check clears the fix prompt.
- `test/repos.test.ts`: the stored results across a restart; a changed base; `checkLoop` on a fake clock (commit
  moved, 15 minutes passed, a new requirement, a transient failure keeping the old result, a `404`); the onboarder
  (an id answered before a restart is skipped, `cannot_open`, `not_added`, `added` cloning, writing `watch.json`
  through its validation, adding to the running list and storing the result in that order, a transient failure left
  unanswered and tried again on the next request).
- `test/sync.test.ts`: `200` with requests handed to the onboarder, a `200` that is not the expected JSON failing the
  push, answers resent until accepted and then dropped, more than 20 answers spread over pushes, an invalid answer
  marked delivered once.
- `test/prompts.test.ts` checks the new prompt files already.

Test suites run one at a time.

## Delivery

One PR into `main`, `feature: show which factory requirements each repo meets, and let marge add repos`. If it grows
past what a reviewer can read in one sitting, it splits on a `feature/repo-onboarding` branch into (1) the list, the
checks, `snapshot.repos` and the dry run, and (2) add requests.

## First real use

Once marge's 006 pages are built: add `playola-radio/quick-interview-editor` from the Add repo page and follow the
prompt it gives. Today it has `CLAUDE.md`, `AGENTS.md` and `design/` on `main`, and no `factory/`, so expect it to miss
at least the demo environment.

## Left to the builder

- Names of functions and types beyond those above.
- The exact sentences in the fix prompt and its parts, within what is said here.

## Calls made by the writer, for the owner to check

Settled by the writer after the builder check:

- The repo is named as GitHub spells it (`full_name`), not as typed.
- An empty repo (no commits) is answered `cannot_open`: the factory cannot open it, though the page's "check the
  address" hint fits it less well. Empty repos are rare enough not to need their own outcome.
- An answer that no longer passes the contract's rules (made before a restart that changed the requirement list) is
  marked delivered without being sent, a deliberate departure from "resend until accepted": resending it would get
  every push refused.

Open for the owner:

- Files are read through the GitHub API as the bot, at the base's current commit, rather than with git from the
  clone (Approaches).
- New repos are cloned into `$FACTORY_HOME/repos/<owner>/<name>`, not beside the owner's own clones in `~/playola`.
- `qa_section` is a keyword check: the section must mention tests, lint, and proof/evidence/recording.
- A transient GitHub failure on an add request gives no answer (marge eventually shows "No answer") rather than
  `cannot_open`.
- Checks only run while reporting is on; the dry run runs them on demand.
