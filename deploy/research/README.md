# Deploy the research dashboard

The deployment runs the state API and DSH Web on one Linux x86-64 server. The Web image contains the built Harness and research dashboard. Both HTTP listeners use loopback, and the Web Host reads the API through the host network. Connect a browser over SSH forwarding.

## Release

Push a release tag such as `dsh-research-v0.1.0` on a tested commit in the fork. GitHub Actions builds both images, verifies them with Compose and Chromium, and pushes the tested images to GHCR. Download `dsh-research-deploy-<tag>.tar.gz` from the GitHub Release. It contains Compose, a runtime environment template, and `release.env` with both image digests. Keep `release.env` with the deployment files for later redeployment.

## Start a server

Place the deployment files on a server with Docker Engine and Compose. For private GHCR packages, authenticate Docker on that server with an account that can read both packages. Copy the template to a private `runtime.env`. Set the artifact root to an existing directory containing the files referenced by the `runs` store. The container user needs read access to those files. Set a strong operator token and optionally a JSON map from project IDs to worker tokens.

```sh
install -m 600 runtime.env.example runtime.env
```

After editing `runtime.env`, start the services and wait for their health checks:

```sh
docker compose --env-file release.env --env-file runtime.env pull &&
docker compose --env-file release.env --env-file runtime.env up -d --no-build --wait
```

Read the login URL with `docker compose --env-file release.env --env-file runtime.env logs web`. From the browser machine, use `ssh -N -L 127.0.0.1:13080:127.0.0.1:13080 YOUR_SERVER` and open the full URL printed by Web. Forward the configured Web port if you change it.

Compose stores the API database in the `state` volume and the DSH profile in `web-home`. The image sets `DSH_DOCUMENTS_DIR=/dsh-home/documents` for DSH's first-use workspace metadata. To move existing history, restore a consistent backup of the state volume before starting the new API. Mount the files with their original paths relative to the `runs` store. For an upgrade, use the deployment artifact that matches the desired version and reuse your runtime environment and volumes.

## CLI inspection

The Web image includes Python and OpenSSH. Opening DSH starts read-only collection and refreshes every saved host's four CLI readers concurrently. Add a host in CLI sessions using an SSH account and password or private key. The remote account needs Python 3. Connection credentials and SSH host keys persist under `/dsh-home/host-cli` in `web-home`. The inspected account retains its original transcripts. See the [host API reference](../../packages/experimental/research-dashboard/README.md#host-inspection-api) for formats and bounds.

The built-in current Host reports the container's process visibility. To inspect the Linux server directly, include `compose.host.yaml` and set `DSH_HOST_HOME`, `DSH_HOST_UID`, and `DSH_HOST_GID` to the account that owns the CLI sessions. Its home is mounted read-only and the Web container shares the host PID namespace. That UID must also have write access to the existing `web-home` volume. Alternatively, add the server's account through the SSH form. Both paths use the same host inspection protocol.
