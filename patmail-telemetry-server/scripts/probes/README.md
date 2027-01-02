# Phase 15.0 Black-Box HTTP Probe

`phase15_0_blackbox_probe.py` is a standalone black-box HTTP client with **zero imports from `app.ocean_control` internals**.

## Checks

1. `BB01-auth-boundaries`: unauthenticated, dev headers, and ordinary telemetry installation tokens return `401`.
2. `BB02-cross-tenant-isolation`: cross-organization detail returns `403/404` and list `total == 0`.
3. `BB03-unverified-artifact-blocked`: unregistered artifact is downgraded to `client_reported_synthetic` and blocked (`422`) on approve.
4. `BB04-production-purpose-denied`: `ocean.authorization.production-execution.v1` returns `403`.
5. `BB05-tampered-jws-denied`: tampered ES256 JWS payload returns `403`.
6. `BB06-20-way-concurrent-redemption`: 20 concurrent redemptions for the same `grantId` produce **exactly 1** synthetic receipt (`executionOccurred=false`, `executorInvocations=0`) and **19** replays (`409`).

## Usage

```bash
python scripts/probes/phase15_0_blackbox_probe.py \
  --base-url http://127.0.0.1:<port> \
  --fixture-json /path/to/ephemeral-fixture.json
```

The script emits machine-readable JSON to stdout and exits `0` iff all checks pass. Never commit fixture files containing ephemeral session tokens.
