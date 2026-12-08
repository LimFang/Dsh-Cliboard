# Research state service

The service stores coding-agent task definitions, attempts, and artifact references in SQLite. The DSH Web plugin reads this service on the Mac. Experiment commands, output files, and model credentials stay with the runner.

## Start the service

For a server running both DSH Web and the state API, use the [versioned image deployment](../../deploy/research/README.md).

Run from this directory. Use distinct random values for the operator and each project. For a local test without containers, run `node main.mjs` with Node 24.22.3 or newer, `DSH_RESEARCH_DATABASE` set to the database path and `DSH_RESEARCH_ARTIFACT_STORES` set to a JSON map from store ID to absolute directory.

```sh
export DSH_RESEARCH_OPERATOR_TOKEN="$(openssl rand -hex 32)"
export DSH_RESEARCH_WORKER_TOKEN="$(openssl rand -hex 32)"
export DSH_RESEARCH_WORKER_TOKENS="{\"codema\":\"${DSH_RESEARCH_WORKER_TOKEN}\"}"
export DSH_RESEARCH_ARTIFACT_ROOT=/srv/research-artifacts
docker compose up -d --build
curl -fsS http://127.0.0.1:8098/healthz
```

The Compose service binds its published port to loopback and keeps the database in the named `state` volume. Its read-only mount exposes the `runs` store. Give the container's `node` user read access to the mounted artifact files. Use private networking or SSH forwarding for other machines. Keep the operator token on the service and Mac Host. A project worker token can register tasks and report execution events for its project.

## Report an execution

Copy [manifest.example.json](manifest.example.json) and fill in the task ID, project, artifact root, and execution metadata. Use the same task ID and definition for retries. Dimensions are optional free-form labels. Each invocation creates a fresh attempt, exposes its artifact directory to the command as `DSH_RUN_OUTPUT`, and captures stdout and stderr in `run.log`. The `outputs` map names files your command writes relative to that directory. Use `artifacts` to reference existing files with `{ "store": "runs", "path": "project/file" }`. Attach configuration snapshots with secrets excluded.

```sh
export DSH_RESEARCH_URL=http://127.0.0.1:8098
node report-run.mjs manifest.json -- python run_experiment.py
```

The adapter returns the original command's exit code. It prints the log path at startup. If the service is unreachable, buffered reports stay in `reports.jsonl` beside the log. Replay the queue after connectivity returns with `node report-run.mjs --replay PATH_TO_REPORTS`.

## HTTP API v1

| Operation | Endpoint | Access |
| --- | --- | --- |
| Register a task | `POST /v1/tasks` | Operator or matching project |
| Report an execution event | `POST /v1/events` | Operator or matching project |
| List tasks | `GET /v1/tasks?project=codema&offset=0` | Operator |
| Read a task and its attempts | `GET /v1/tasks/{taskId}?offset=0` | Operator |
| Read a bounded text preview | `GET /v1/attempts/{attemptId}/artifacts/{name}` | Operator |

Task input is the manifest's `task` object. Events carry `taskId`, `attemptId`, `sequence`, and `kind` with an optional UTC `occurredAt`. Send `started` at sequence 1, then contiguous `heartbeat`, `progress`, and terminal `completed` or `failed` events. Retry with the same attempt ID and sequence. Use a new attempt ID for a new execution. Duplicate sequence numbers return success, a gap returns 409, and a terminal attempt stays terminal. A `started` event can carry `execution` and `artifacts`. A `progress` event carries a `message`. A `failed` event carries `failure.summary` with optional `stage` and `exitCode`. A `completed` event can report scalar `results` such as F2P and P2P counts. Progress and terminal events may update artifact references.

To import prior work, register the task, then send start and terminal events with their recorded timestamps and artifact references. To move a runner, point it at the existing service. If old artifact files move, mount their new location under the same store ID. To move the service, stop the original process before transferring the SQLite database and any accompanying WAL files, or use SQLite's online backup facility.

Run the service checks with `node --test services/research-state/tests/*.test.mjs` from the repository root. After building the fork and installing Playwright Chromium, run `node services/research-state/tests/web-smoke.mjs` to exercise the built Web profile with temporary task and artifact fixtures. See the [DSH panel instructions](../../packages/experimental/research-dashboard/README.md) for the Mac connection.
