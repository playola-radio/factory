# Running `factory watch` on a Mac

Three launchd agents keep the watcher up, keep it on the latest factory code, and post a weekly report:

- **`com.playola.factory-watch`** runs `factory watch` (via `run-watch.sh`), `RunAtLoad` + `KeepAlive`,
  logging to `~/.factory/watch.log`.
- **`com.playola.factory-updater`** runs `auto-update.sh` every two minutes: fetches `origin/main`, waits for any
  agent to go quiet (up to 45 min), fast-forwards this checkout, and restarts the watcher so it runs the new
  code. Restarting also clears any repo the watcher paused after a bad build. Logs to `~/.factory/updater.log`.
- **`com.playola.factory-metrics`** runs `factory metrics --publish` (via `run-metrics.sh`) every Monday at 08:00 local
  time: it comments last week's run report on the factory repo's "Weekly run metrics" issue as the bot account, and
  records it for the watcher to send to the report server. If the Mac was asleep, launchd runs it when it wakes. A week
  already posted is not posted again. Logs to `~/.factory/metrics.log`.

## Install

```bash
./deploy/install-launchd.sh      # renders the three plists into ~/Library/LaunchAgents and loads them
```

The script installs every job, and an updated checkout does not install a new one by itself. On a Mac already running the
watcher, run it again to add the metrics job only once marge-web shows `metrics report` events on their own page and
keeps them out of its build history; before that, each weekly report would show there as a finished run.

Then, on this machine (none of these files is in the repo):

1. `~/.factory/watch.json` — the repos to watch, e.g.
   ```json
   { "pollSeconds": 300, "repos": [ { "path": "~/code/my-app", "base": "main" } ] }
   ```
2. `~/.factory/env` (optional) — extra environment for the watcher and its builds; `run-watch.sh` sources it before
   starting the watcher, and `run-metrics.sh` before posting the weekly report. launchd starts with a bare
   environment, so the watcher's `PATH` must hold the factory's own tools (see the main README) and whatever each
   watched repo's builds need. Playola's, for example, sets nvm Node, Homebrew Ruby, Java, `ANDROID_HOME` and Maestro.
   To report somewhere other than `https://api.marge.playola.fm`, set `FACTORY_REPORT_URL` here to your report
   server's address (empty turns reporting off). `MARGE_API_URL` is still read when `FACTORY_REPORT_URL` is unset.
3. `~/.factory/secrets.env` (optional) — `FACTORY_REPORT_TOKEN=<token>`, the token your report server accepts. With
   it, the watcher reports every change, and a heartbeat each minute, to the report server
   ([the contract](../docs/reporting.md)); without it the watcher logs once that it is not reporting and builds as
   usual. Builds and their agents never see the token. Failed reports are logged to `watch.log` and retried each
   minute.
4. `~/.factory/settings.json` (optional) — the account the factory acts as: it authors the factory's commits, pushes,
   opens PRs, posts evidence and replies. Without the file, or without `githubActor` in it, that is:
   ```json
   { "githubActor": { "login": "marge-watson", "name": "Marge", "email": "263082108+marge-watson@users.noreply.github.com" } }
   ```
   A `githubActor` needs all three fields, each a non-empty string, and `gh` must be signed in as `login`. Any other key
   or a wrong type stops every build with an error naming it.

`install-launchd.sh` and `uninstall-launchd.sh` are both safe to run again.

## Uninstall

```bash
./deploy/uninstall-launchd.sh
```
