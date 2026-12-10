# M-Pesa Daraja B2C Platform

Backend-only Node.js and Express API for Safaricom Daraja B2C disbursements. PostgreSQL is the transaction and callback audit store. This repository is a sandbox/local integration project; it is **not production-ready until the manual checks in this document are complete**.

## Architecture

- Express API with API-key protected payment endpoints and separately protected operator actions.
- Daraja OAuth token cache and B2C, Account Balance, Transaction Status, and Reversal requests.
- PostgreSQL transactions, callback events, reconciliation attempts, operator action audit, and versioned SQL migrations.
- Public result and timeout callbacks, including Transaction Status callback routes.
- A single-process scheduled reconciliation worker protected by a PostgreSQL advisory lock. It never resubmits a B2C payment.

### Architecture diagram

```mermaid
flowchart LR
    Client[Payment client] -->|API key + idempotency key| API[Express API]
    Operator[Authorized operator] -->|Operator API key| API
    subgraph App[API container]
      API
      Worker[Scheduled reconciliation worker]
    end
    API -->|SQL transactions| DB[(PostgreSQL)]
    Worker -->|Read stale candidates and record attempts| DB
    API -->|B2C, Balance, Reversal, Status requests| Daraja[Safaricom Daraja]
    Worker -->|Status queries only; never resubmits payouts| Daraja
    Daraja -->|HTTPS result and timeout callbacks| Tunnel[Public HTTPS endpoint or Cloudflare Tunnel]
    Tunnel --> API
    DB --- Tx[(transactions)]
    DB --- Events[(callback_events)]
    DB --- Attempts[(reconciliation_attempts)]
    DB --- Actions[(operator_actions)]
```

### Payment and reconciliation flow

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as Express API
    participant D as Daraja
    participant P as PostgreSQL
    participant W as Reconciliation worker/operator

    C->>A: POST /payments with API key and Idempotency-Key
    A->>P: Validate and reserve transaction as PENDING_SUBMISSION
    A->>D: Obtain/cache OAuth token, submit B2C request
    D-->>A: Synchronous acknowledgement
    A->>P: Save conversation IDs and set SUBMITTED
    A-->>C: 202 Accepted (not proof of recipient payment)
    D->>A: Asynchronous result callback
    A->>P: Audit callback and set SUCCESS or FAILED
    A-->>D: Callback acknowledgement

    opt Request times out or outcome cannot be confirmed
        A->>P: Mark UNKNOWN; never automatically repeat the payout
        W->>P: Inspect stale reconciliation candidate
        opt M-Pesa transaction ID/receipt is available
            W->>D: Submit Transaction Status query
            D->>A: Status result or timeout callback
            A->>P: Audit attempt and update state if the result is conclusive
        end
        opt No M-Pesa transaction ID is available
            W->>P: Leave candidate for manual investigation
        end
    end
```

## Requirements and setup

- Node.js 20 or later and npm.
- Docker Engine with Docker Compose, or PostgreSQL 16 for running the API directly on the host.
- A Safaricom Daraja app with sandbox Consumer Key and Consumer Secret.
- Public HTTPS callback URLs for callback tests. A Cloudflare Quick Tunnel is suitable for temporary development only.

Create local configuration and edit it with your Daraja sandbox values:

```bash
cp .env.example .env
# Edit .env. Set distinct random API_KEY and OPERATOR_API_KEY values.
```

Keep `.env` private. Do not commit Consumer Secrets, SecurityCredentials, API keys, OAuth tokens, or live callback data. If a key has been pasted into a chat, rotate it.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | `development` or `production`; production enforces a strong API key. |
| `PORT` | Express listen port inside the container (default 3000). |
| `DATABASE_URL` | PostgreSQL connection string. In Compose use `db:5432`; on host use `localhost:5433`. |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Required Compose database initialization values; choose a strong password and keep it in the ignored `.env` file. |
| `API_KEY` | Required for payment creation and transaction lookup/listing. |
| `OPERATOR_API_KEY` | Separate key required for reconciliation, Account Balance, and Reversal operations. |
| `MPESA_ENV` | `sandbox` or `production`; selects Safaricom base URL. |
| `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET` | Daraja OAuth app credentials. |
| `MPESA_SHORTCODE`, `MPESA_INITIATOR_NAME`, `MPESA_SECURITY_CREDENTIAL` | B2C initiator settings. Store only the encrypted SecurityCredential, never the raw password. |
| `MPESA_COMMAND_ID` | B2C command (defaults to `BusinessPayment`). |
| `MPESA_TIMEOUT_URL`, `MPESA_RESULT_URL` | Public B2C/account/reversal callback endpoints. |
| `MPESA_STATUS_TIMEOUT_URL`, `MPESA_STATUS_RESULT_URL` | Transaction Status callbacks; default to the general callback URLs if unset. |
| `MPESA_HTTP_TIMEOUT_MS` | Daraja request timeout (default 15000). A timeout is treated as an uncertain outcome. |
| `MPESA_ACCOUNT_BALANCE_IDENTIFIER_TYPE`, `MPESA_TRANSACTION_IDENTIFIER_TYPE` | Daraja identifier type values, default `4`; confirm values for the shortcode/API product in the Safaricom portal. |
| `PENDING_RECONCILIATION_MINUTES` | Minimum stale age before a transaction appears in reconciliation candidates (default 5). |
| `RECONCILIATION_INTERVAL_MS`, `RECONCILIATION_BATCH_SIZE` | Worker interval and batch size. |

`.env.example` contains placeholders only. Callback URLs must be reachable over HTTPS by Safaricom. Use the environment-specific Daraja certificate and shortcode/initiator configuration supplied for your app.

## Docker deployment

```bash
docker compose config
docker compose up --build -d
docker compose ps
docker compose logs --tail=100 api
curl -i http://localhost:3001/health
```

Compose publishes API port 3001 and PostgreSQL port 5433 on loopback only. On startup, the API applies unapplied SQL migrations before listening. PostgreSQL data is stored in `postgres_data`. `docker compose down -v` deletes that database volume and is destructive.

The API image runs as the non-root `node` user, uses `npm ci`, has a health check, and denies privilege escalation. The in-memory IP rate limiter is process-local; use a shared rate-limit store or an API gateway for multi-replica production deployment.

### Run the API on the host

If outbound TLS from the Docker network is blocked but host connectivity works, keep PostgreSQL in Compose and run the API on the host:

```bash
docker compose stop api
npm ci
set -a
. ./.env
set +a
POSTGRES_USER=${POSTGRES_USER:-mpesa}
POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}
POSTGRES_DB=${POSTGRES_DB:-mpesa_b2c}
export DATABASE_URL="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@localhost:5433/${POSTGRES_DB}"
export PORT=3001
npm run db:migrate
npm start
```

This uses the same local PostgreSQL credentials as Compose. Keep the terminal open. Do not use the development database password in production.

## API

Protected routes use `x-api-key`; operator routes require the separate `OPERATOR_API_KEY` in that header. The API does not support browser CORS origins. Requests are rate-limited and limited to 256 KiB JSON.

### Payments

`POST /api/v1/payments` requires `x-api-key` and a unique `Idempotency-Key` header. Kenyan numbers are normalized to `254…`; amount must be a positive integer KES value up to 250,000. Reusing a key with a different payment returns `409`.

```json
{
  "phoneNumber": "0712345678",
  "amount": 10,
  "remarks": "Sandbox test",
  "occasion": "Integration test"
}
```

An HTTP `202` means Daraja accepted the request for asynchronous processing, not that money was delivered. An uncertain network outcome is persisted as `UNKNOWN`; do not submit a second payment to work around it.

- `GET /api/v1/payments/:id` — retrieve one transaction (API key required).
- `GET /api/v1/payments?limit=20&offset=0` — list transactions (API key required).

### Operator actions

These require `OPERATOR_API_KEY` and are written to `operator_actions`:

- `GET /api/v1/reconciliation/pending?limit=100` — inspect stale candidates.
- `GET /api/v1/reconciliation/:id/attempts` — inspect status-query attempts and callbacks for a transaction.
- `GET /api/v1/reconciliation/actions/:id` — inspect an Account Balance or Reversal request and callback audit.
- `POST /api/v1/reconciliation/:id/reconcile` — submit a Transaction Status query. Body may contain `{ "transactionId": "M-Pesa receipt/transaction ID" }`. If omitted, a stored M-Pesa receipt is used. The internal UUID or Daraja originator ID is not a Transaction Status transaction identifier. No query is sent if an M-Pesa transaction identifier is unavailable.
- `POST /api/v1/reconciliation/account-balance` — request an asynchronous Account Balance callback.
- `POST /api/v1/reconciliation/reversal` — request a reversal. Requires `transactionId`, integer `amount`, `receiverParty`, and `receiverIdentifierType` (`1`, `2`, or `4`); `remarks` and `occasion` are optional. Reversal is financially consequential and should be exposed only to a tightly controlled operator.

Account Balance, Reversal, and Transaction Status requests return an acknowledgement only. Their eventual result is asynchronous. The scheduled worker only queries stale candidates when a stored M-Pesa receipt is available; it does not repeat payment submissions. Transactions without a receipt remain visible for manual investigation.

### Safaricom callbacks

- `POST /api/v1/mpesa/b2c/result`
- `POST /api/v1/mpesa/b2c/timeout`
- `POST /api/v1/mpesa/b2c/transaction-status/result`
- `POST /api/v1/mpesa/b2c/transaction-status/timeout`

Callbacks are not protected by the internal API key because Daraja does not provide this app's custom header. Payloads are shape-checked, correlated by conversation identifiers, persisted to `callback_events`, and handled idempotently for transaction state. Unmatched callbacks are retained for manual investigation. Configure callback authenticity controls with Safaricom before production; this application does not claim cryptographic callback verification or mandatory IP allowlisting.

### Cloudflare Quick Tunnel for local callback development

Install `cloudflared` using [Cloudflare's official Linux instructions](https://developers.cloudflare.com/tunnel/downloads/), then run:

```bash
cloudflared tunnel --url http://localhost:3001
```

Copy the generated HTTPS URL into both B2C callback URLs and the two Transaction Status callback URLs, appending the route paths shown above. Recreate the API container with `docker compose up -d --force-recreate api`. Keep the tunnel running. Quick Tunnel URLs are temporary and are not a production hosting setup.

## Database and migrations

SQL migrations in `db/migrations` are authoritative and tracked in `schema_migrations`. Compose applies them before API startup. For a host-run API, use `npm run db:migrate`. Migrations use a PostgreSQL advisory lock and database transactions. Back up before applying migrations to valuable data. `db/schema.sql` remains a backward-compatible initial bootstrap file; Compose applies versioned migrations whether the volume is new or pre-existing.

Main tables:

- `transactions` — payment intent, Daraja IDs, amounts, state, and redacted request/result payloads.
- `callback_events` — matched and unmatched asynchronous callbacks.
- `reconciliation_attempts` — each Transaction Status query and callback outcome.
- `operator_actions` — Account Balance and Reversal operator request audit.

Amounts use integer KES values stored as `NUMERIC(12,0)`. Transaction states are `PENDING_SUBMISSION`, `SUBMITTED`, `SUCCESS`, `FAILED`, `UNKNOWN`, and `REQUIRES_RECONCILIATION`. PostgreSQL prevents changes away from terminal `SUCCESS` and `FAILED` states.

## Tests

```bash
npm test
```

Tests use mocked Daraja HTTP calls and do not submit real payments. They cover phone normalization, OAuth token caching, B2C request construction, auxiliary Daraja request construction, and timeout classification. The PostgreSQL callback/migration integration test is skipped unless `TEST_DATABASE_URL` points at a disposable PostgreSQL database where the test role can create and drop schemas:

```bash
TEST_DATABASE_URL=postgres://test_user:test_password@localhost:5432/mpesa_test npm test
```

The integration test creates a temporary schema, applies every migration, checks callback idempotency and terminal-state enforcement, then drops the schema. Worker behavior and full Daraja sandbox callbacks still need a controlled environment test.

## Troubleshooting

- `401 Unauthorized`: the request's `x-api-key` must match `API_KEY` in the environment loaded by the running API. Operator routes need the separate `OPERATOR_API_KEY`.
- Port conflict: API host port is 3001; database host port is 5433. Change the host side of the Compose mapping if needed.
- Daraja OAuth timeout/reset from a container while host `curl` succeeds: compare DNS/TLS from the host and the API container. Some local firewall/NAT paths reset Node TLS from Docker. The host-run API option above works around that path when host Node TLS succeeds.
- `UNKNOWN` payment: inspect the payment row, Daraja portal, and callback events. Never blind-retry a payout.
- Callback unreachable: confirm the tunnel process is still running, use its current URL, and target `localhost:3001`.

## Production readiness boundary

Implemented locally: API-key auth, operator-key auth, idempotency reservation, integer amount validation, transaction persistence, callbacks, audit tables, migrations, mocked Daraja tests, Docker health checks, and reconciliation controls.

Not verified here: Docker build/start and PostgreSQL migrations against your daemon, live Daraja sandbox callbacks, account balance or reversal behavior, shortcode-specific limits/identifier types, production credentials/onboarding, callback authenticity requirements, high-availability scheduling, backup/restore, and production operational controls. The workspace cannot access the user's Docker daemon or Safaricom portal. Obtain Safaricom approval and run controlled sandbox verification before any production use; do not treat this project as production-ready from local unit-test success alone.

Before production, complete all of the following:

1. Obtain Safaricom production onboarding and confirm command permissions, shortcode limits, identifier types, request schemas, certificates, callback requirements, and reversal procedures.
2. Run end-to-end sandbox tests for B2C success/failure/timeout, status-query callbacks, Account Balance, and Reversal with real portal-generated test values.
3. Replace local secrets with a managed secret store; use distinct high-entropy API and operator keys, rotate any disclosed keys, and configure production-only callback hostnames with HTTPS.
4. Confirm callback authenticity protections with Safaricom, add edge controls and monitoring, and test duplicate, delayed, malformed, and unmatched callbacks.
5. Move PostgreSQL to a managed/private network, configure encrypted backups and restore drills, and run migrations through a controlled deployment step.
6. Replace the in-memory limiter for multi-instance deployment, configure trusted proxy behavior, add alerting for unknown/old payouts, and monitor reconciliation and callback lag.
7. Run isolated PostgreSQL integration and concurrent idempotency tests, review audit retention/access, and perform a financial/security review before enabling disbursements.

## Safaricom references

- [Daraja Developer Portal](https://developer.safaricom.co.ke/)
- [Business To Customer API](https://developer.safaricom.co.ke/apis/BusinessToCustomer)
- [Account Balance API](https://developer.safaricom.co.ke/apis/AccountBalance)
- [Daraja API catalog](https://developer.safaricom.co.ke/apis)

The portal is authoritative for app-specific request fields, command permissions, limits, callback behavior, and production onboarding. Portal pages are dynamically rendered, so confirm the exact Transaction Status and Reversal contracts from the logged-in API documentation and your own sandbox app before enabling those operator actions in production.
