This PR changes no screen.
   Record no video or screenshots, do not bring up the demo env for evidence, and add no demo stand-in for evidence's sake.
   Instead, list every interface change this PR makes (each new, changed or removed endpoint) in `$TMPDIR/evidence/evidence.json` as `{"interface": [{"method": "POST", "path": "/v1/stations/:stationId/intros", "purpose": "<one line: what it is for>", "request": <example request body, or null>, "status": 201, "response": <example response body, or null>}]}`.
   Copy each example request body, status and response body from a request this PR's passing API or integration tests actually made: have the test log or capture them, run it, and copy what it recorded.
   Never type an example by hand.
   A removed endpoint gets `{"method": ..., "path": ..., "purpose": "<what it did>", "removed": true}` with no example.
   The factory posts the list to the pull request, shortening long arrays and strings.
   With no interface change either, write no manifest.
