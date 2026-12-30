# OpenArc Web Push relay

Use this kit to prepare a single, dedicated Linux host for an operator-approved [Mozilla Autopush 1.86.0](https://github.com/mozilla-services/autopush-rs/releases/tag/1.86.0) relay. The renderer works offline. It creates configuration files without provisioning infrastructure, requesting certificates, starting containers or changing a browser build.

The design uses one public DNS name, NGINX on the host, a private Docker Compose network and managed Bigtable. The host is a single point of failure. Keep the public build disabled until the operator verifies staging, capacity, recovery and access controls. Operating the host and database can incur charges.

## Render offline

From the repository root, use Node 22 with the locked dependencies installed. Put the following five non-secret fields in a JSON object outside the checkout. The example is deliberately rejected until the placeholder domains and digests are replaced.

```json
{
  "host": "push.example.org",
  "project": "relay-project",
  "instance": "relay-instance",
  "autoconnect": "registry.example.org/relay/autoconnect@sha256:<64 lowercase hex digits>",
  "autoendpoint": "registry.example.org/relay/autoendpoint@sha256:<64 lowercase hex digits>"
}
```

Use a lowercase DNS name without a port or path. Both images must have distinct immutable digests and the indicated repository names. Use a new directory with an existing parent. Keep the input separate from the output.

```sh
node .agents/skills/openarc-browser-dev/scripts/push-deployment.cjs --startup
node deploy/push/render.cjs "$HOME/openarc-push-stage" < "$HOME/openarc-push-settings.json"
node deploy/push/render.cjs --check "$HOME/openarc-push-stage" < "$HOME/openarc-push-settings.json"
```

The first command uses synthetic inputs. It exercises both startup commands with shell input substituted in memory, checks the host against the rendered addresses and tests health responses from both daemons. The last command compares the exact directory contents against a fresh render. These checks cannot establish control of a domain, image provenance, database access or live delivery.

| File | Destination |
| --- | --- |
| `compose.json` | The operator’s relay host. Only `127.0.0.1:8080` and `127.0.0.1:8082` are published. The router on `8081` stays inside Compose. |
| `openarc-push.conf` | Include once in the dedicated NGINX `http` block. This file owns the default IPv4 TLS listener on port 443. |
| `browser.env` | Only these two public values belong in the [OpenArc build environment](../../docs/web-push.md#web-push). The browser connects to `wss://<host>/` and accepts endpoints from `https://<host>`. |

## Prepare the host

Use Docker Compose v2 or later and a maintained NGINX build with TLS, [handshake rejection](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_reject_handshake), the proxy module and request limits. Include the configuration once in a dedicated HTTP context. The [server name hash bucket](https://nginx.org/en/docs/http/server_names.html#optimization) accounts for long hostnames.

1. **Verify both images.** Use the [tagged Dockerfile](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/Dockerfile) from commit `60841760e34878715780bdc57309a31d1d33fd95` and its lockfile. Supply accurate `version.json` metadata in a clean upstream build context. For each daemon set both `CRATE` and `BINARY` to its name and `BUILD_ARGS` to `--no-default-features --features bigtable`. Verify provenance and scan the resulting images before recording their digests. The kit expects `/bin/sh`, system CA roots, UID/GID 10001 and `/app/bin/autoconnect` or `/app/bin/autoendpoint`. Keep debug logging and third-party telemetry off.
2. **Prepare Bigtable.** Use a dedicated instance and an `openarc` [app profile](https://docs.cloud.google.com/bigtable/docs/app-profiles) with single-cluster routing and single-row transactions enabled. Match the `autopush` table, four column families and garbage collection rules in [the tagged setup script](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/scripts/setup_bt.sh). Review the schema with an administrator before applying it to an empty table. Autopush [writes expiration timestamps](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autopush-common/src/db/bigtable/bigtable_client/mod.rs). Its one-second age rule applies to those timestamps. Verify expiry and stale router cleanup under load.
3. **Use a workload identity.** Attach a dedicated service account to the host. Grant only the [required table access](https://docs.cloud.google.com/bigtable/docs/access-control) for runtime reads and writes, separately from schema administration. Confirm both containers obtain [Application Default Credentials](https://docs.cloud.google.com/bigtable/docs/authentication) from the host metadata service. The [Bigtable client](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autopush-common/src/db/bigtable/pool.rs) uses TLS for `grpc://bigtable.googleapis.com:443`. The startup commands unset `BIGTABLE_EMULATOR_HOST` because its presence selects unauthenticated emulator transport.
4. **Limit network access.** Use a maintained Docker Engine release, version 28 or newer, with [loopback port publishing](https://docs.docker.com/engine/network/port-publishing/) and no direct routing into the container network. Allow only TCP 443 for public traffic. Point the chosen DNS A record at this host. Leave AAAA unset unless an equivalent IPv6 listener and firewall have been tested. Reserve the network for these two daemons. Their private router uses plaintext HTTP. Scaling out requires distinct, reachable router addresses per connection node and protected inter-node traffic.

## Provide runtime secrets

Use a secret manager to materialize the following files under `/run/openarc-push/` on the operator’s host before startup and after each reboot. Keep them outside the input, output, source and image build contexts. On reboot, restore these files before Docker restores the containers and before NGINX starts. If startup order is uncertain, recreate the containers and reload NGINX after restoring the files.

| Filename | Contents and access |
| --- | --- |
| `crypto_keys` | Shared Fernet key list, mounted read-only into both daemons. |
| `auth_keys` | Independent authentication key list, mounted read-only into Autoendpoint only. |
| `fullchain.pem` and `privkey.pem` | Publicly trusted certificate chain for the exact host and its matching private key. Restrict the private key to the NGINX master. Renew and reload before expiry. |

For the first two files, use the [upstream generator’s](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/scripts/autokey.py) `Fernet.generate_key()` method in the secret manager. Store one independent, padded, URL-safe 44-character value per line, with LF line endings. Omit variable names, quotes and brackets. Keep the current key first. Restrict host file access to the mapped daemon UID, for example mode `0400` for UID 10001 without user namespace remapping. [Compose file secrets](https://docs.docker.com/compose/how-tos/use-secrets/) rely on host permissions.

The startup commands reject empty, malformed or repeated entries and construct the [Autoconnect](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autoconnect/autoconnect-settings/src/app_state.rs) and [Autoendpoint](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autoendpoint/src/settings.rs) lists in the daemon processes. Treat process environments, crash reports and logs as sensitive. The website keeps its own VAPID private key. Never put it on the relay or in OpenArc.

## Stage and verify

Perform these checks on the authorized staging host with its own database, keys and DNS name. Review the rendered files before enabling traffic.

1. Validate with `docker compose -f compose.json config --quiet` and `nginx -t` after including the generated file. Start the pair with `docker compose -f compose.json up -d` and reload NGINX through the host service manager. Keep certificate validation enabled.
2. On the relay host, run `node deploy/push/preflight.cjs --health` from the checkout with the locked dependencies installed. The check reads only `/health` on the two published loopback ports. It requires HTTP 200, JSON status `OK`, version `1.86.0`, [Autoconnect’s connection count](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autoconnect/autoconnect-web/src/dockerflow.rs) and both [Autoendpoint table statuses](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autoendpoint/src/routes/health.rs). Monitor database errors, delivery latency, connection count, reconnects, queue growth and rejected requests. Keep diagnostics private and exclude endpoint paths, identifiers, request bodies and authorization headers from logs.
3. From an independent staging client, verify the trusted certificate chain and exact origin. Only [WebSocket upgrades](https://nginx.org/en/docs/http/websocket.html) at `GET /` and `POST /wpush/v2/<token>` should reach the daemons. Check that health, metrics, registration, legacy push paths and the router remain unavailable publicly. This deliberately excludes the optional [pending message cancellation route](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autoendpoint/src/server.rs#L294-L300). A sender cannot cancel a queued message with DELETE on its Location URL. Subscription retirement uses the browser connection. The proxy’s per-IP limits are starting values. Load-test shared networks, long-lived sockets and reconnect bursts, and apply upstream abuse controls before opening enrollment.
4. Complete the [relay delivery preflight](#relay-delivery-preflight) below. Pass just the reviewed `browser.env` values to a staging build that embeds Web Push. For a [manual DMG](../../docs/distribution.md#share-a-dmg), also set `OPENARC_DMG_PUSH=1` in the build environment to include the operator while leaving the update feed off. With an isolated regular profile and an operator-owned test site, verify a [VAPID-bound endpoint](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autopush-common/src/endpoint.rs), rejection of a wrong sender, encrypted and empty messages, delivery with the tab closed, a queued message across reconnect, Topic replacement, zero-TTL expiry and endpoint retirement after revocation. Repeat across a relay restart. Check native notification display and clicks separately. Record counts and status codes only.
5. Keep the last verified files and key versions for rollback. During rotation, let Autoendpoint accept both keys before Autoconnect issues new endpoints. Recreate containers after updating file mounts. Preserve prior keys while existing endpoints depend on them. Verify old and new subscriptions before retiring keys. Revert the image pair and proxy configuration together if delivery or recovery fails, retaining all keys needed by issued endpoints.

### Relay delivery preflight

Run the following from an independent staging client with Node 22 and the locked dependencies. Set `APPROVED_HOST` to the operator-approved staging hostname. The command creates a real disposable subscription and sends test traffic. Use only an authorized staging deployment with its own storage.

```sh
node deploy/push/preflight.cjs --staging "$APPROVED_HOST" < "$HOME/openarc-push-stage/browser.env"
```

The command checks the exact two rendered addresses before connecting. It uses verified TLS, generates a temporary sender and receiver in memory, registers one channel, and checks that the issued endpoint matches the host and proxy route. It verifies an encrypted message and an empty message, disconnects, queues a fresh encrypted message, resumes the same identity and checks the received bytes. It sends [Autopush acknowledgements](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/autoconnect/autoconnect-common/src/protocol.rs) and requires the retired endpoint to return [HTTP 404 or 410](https://mozilla-services.github.io/autopush-rs/http.html). HTTP 201 alone cannot establish delivery.

Keep TLS verification enabled and network debugging and key logging off. The tool reports stages and counts without printing payloads or endpoint paths. Treat any failure as a staging blocker. If cleanup is unconfirmed, check the disposable staging database before repeating the test. Passing this relay check still leaves the browser, worker, Notification Center and capacity checks above.

## Local comparison

For a loopback proxy test, follow [the test guide](../../.agents/skills/openarc-browser-dev/testing.md#running-a-local-autopush-comparison). `push-https.cjs` runs NGINX on an ephemeral port with synthetic WebSocket and HTTPS traffic. It uses a temporary certificate without installing it in the system trust store. Production still needs an independent public certificate and routing check.

Run `node .agents/skills/openarc-browser-dev/scripts/push-preflight.cjs "$(command -v openssl)"` with OpenSSL 3 to exercise the delivery preflight on loopback. A synthetic relay checks sender signatures, delivery and cleanup. The fixture also rejects an untrusted certificate, a changed endpoint or identity, cookies, redirects, unreadable payloads and an endpoint that remains active after retirement. Only the fixture’s client trusts its temporary certificate.

The [guarded browser fixture](../../.agents/skills/openarc-browser-dev/testing.md#running-a-local-autopush-comparison) uses loopback, disposable keys and the Bigtable emulator. Keep it separate from the hosted deployment. [Earlier local runs](../../BROWSER_JOURNEYS.md) observed repeated delivery on Redis. Mozilla identifies [Bigtable as its production backend](https://github.com/mozilla-services/autopush-rs/blob/1.86.0/docs/src/datastore.md). Emulator results do not establish hosted availability or delivery while OpenArc is fully quit.
