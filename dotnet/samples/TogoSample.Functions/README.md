# TogoSample.Functions

An isolated-worker Azure Functions app that sends through `TogoHq.Sdk.Functions.Worker`, the way a
payment webhook would. It is the SDK's live check: built with the solution so it cannot rot, never
packed or published. The unit and host tests use fakes; this app is the one layer that sends
through a real edge.

It needs the [Azure Functions Core Tools](https://learn.microsoft.com/azure/azure-functions/functions-run-local)
(`func`) to run.

## Against the local stack (inside the Togo monorepo)

1. From the repository root: `pnpm db:up && pnpm db:migrate`, `pnpm dev`, then
   `pnpm seed:accounts`. The seeded projects' write keys are in `devdata/dev/accounts.json`.
2. `node scripts/dev-ports.mjs` prints this worktree's `ingest` port.
3. Copy `local.settings.json.example` to `local.settings.json` (git-ignored) and set
   `TOGO_WRITE_KEY` to a project's **test** key (`togo_pkt_…`) and `TOGO_ENDPOINT` to
   `http://127.0.0.1:<ingest port>`.
4. `func start`, then:

   ```bash
   curl -X POST "http://localhost:7071/api/purchase?userId=u_sample_1&plan=premium"
   ```

   The response names the queued `eventId`, and the middleware has already sent it. Under a test
   key, it is in the project's test inspector (`verify_tracking` over MCP, by `eventIds`). Under a
   live key, `pnpm dev:curation` writes it to the local lake with `sdk_name = 'sdk-dotnet'` and
   `event_source = 'server'`.

## Against stage

The same, with stage's test key and `TOGO_ENDPOINT=https://in-stage.togohq.ai`.
