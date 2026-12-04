# TogoHq.Sdk

Server event SDK for [Togo](https://www.togohq.ai): product analytics with an AI analyst, for .NET 8
or later. The core package has no dependencies.

| Package                       | Use it for                                                            |
| ----------------------------- | --------------------------------------------------------------------- |
| `TogoHq.Sdk`                  | Any .NET 8+ process: a console app, a worker, an ASP.NET Core API     |
| `TogoHq.Sdk.Functions.Worker` | Azure Functions on the isolated worker: DI and a flush per invocation |

```bash
dotnet add package TogoHq.Sdk.Functions.Worker   # brings TogoHq.Sdk with it
```

## Azure Functions (isolated worker)

```csharp
using TogoHq.Sdk.Functions.Worker;

var builder = FunctionsApplication.CreateBuilder(args);
builder.UseTogo(); // every invocation sends what it tracked before it returns
builder.Services.AddTogo(o => o.WriteKey = Environment.GetEnvironmentVariable("TOGO_WRITE_KEY")!);
builder.Build().Run();
```

With the older `HostBuilder` template:

```csharp
new HostBuilder()
    .ConfigureFunctionsWorkerDefaults(worker => worker.UseTogo())
    .ConfigureServices(services => services.AddTogo(o => o.WriteKey = Environment.GetEnvironmentVariable("TOGO_WRITE_KEY")!))
    .Build()
    .Run();
```

Then take `ITogoClient` in a function's constructor:

```csharp
public sealed class PaymentWebhook(ITogoClient togo)
{
    [Function("payment-webhook")]
    public async Task<HttpResponseData> Run([HttpTrigger(AuthorizationLevel.Function, "post")] HttpRequestData request)
    {
        // ...confirm the payment, then name the person on the call:
        togo.Track("order_paid", new Dictionary<string, object?> { ["plan"] = "pro" }, TogoPerson.User(userId));
        return request.CreateResponse(HttpStatusCode.OK);
    }
}
```

**Why the middleware matters.** The Functions host may freeze the process the moment a function
returns, and a frozen process runs no timer, so events waiting for the next batch can be lost with
the instance. `UseTogo()` sends them before the invocation completes, including when the function
throws. It waits at most 5 seconds for the send, so an unreachable Togo never holds up
your response; `UseTogo(o => o.FlushTimeout = …)` changes the limit.

**Split charts by release.** Set `o.AppVersion = "2.4.0"` (and `o.AppBuild`) in `AddTogo`, and every
event carries your service's release as `$app_version`.

**See what was lost in production.** Every dropped event is logged; to send each one to your error
tracker too, set `OnError` in `AddTogo`: `o.OnError = e => SentrySdk.CaptureMessage(e.Message);`.
It receives a `TogoError` with a `Code` from `TogoErrorCodes`, and never throws into your function.

## Anywhere else

```csharp
using TogoHq.Sdk;

// One client per process, shared by every request.
await using var togo = new TogoClient(new TogoClientOptions { WriteKey = writeKey });

togo.Track("order_paid", new Dictionary<string, object?> { ["plan"] = "pro" }, TogoPerson.User(userId));
togo.SetPersonProperties(
    new PersonPropertyUpdate { Email = email, Set = new Dictionary<string, object?> { ["plan"] = "pro" } },
    TogoPerson.User(userId));

await togo.FlushAsync(); // before a short-lived process ends; DisposeAsync also flushes
```

## The person

A server serves many people, so the person is named on **every** call and nothing is remembered
between calls:

- `TogoPerson.User(userId)` uses your own id for the signed-in user. Use the **same** id the
  browser passes to `identify()`, or each user becomes two people.
- `TogoPerson.Anonymous(anonymousId)` uses the anonymous id the browser SDK sent up, before
  sign-in.
- `new TogoPerson(UserId: …, SessionId: …)` forwards the browser's `getSessionId()`, so a
  server-confirmed purchase joins the visit it belongs to.

The SDK never makes up an id and never sends a device id. An event that names neither a user id nor
an anonymous id is dropped and logged.

## Options

| `TogoClientOptions` | Default                | Meaning                                                         |
| ------------------- | ---------------------- | --------------------------------------------------------------- |
| `WriteKey`          | —                      | The project's write key (`togo_pkl_…` live, `togo_pkt_…` test)  |
| `Endpoint`          | `https://in.togohq.ai` | The ingest endpoint                                             |
| `BatchSize`         | `100`                  | Events per request, 100 to 500                                  |
| `FlushInterval`     | 10 seconds             | How long an event may wait before it is sent, 10 to 60 seconds  |
| `MaxQueueSize`      | `10000`                | Events held in memory while the endpoint is unreachable         |
| `DefaultProperties` | —                      | Stamped on every `Track` event; the event's own value wins      |
| `Log`               | standard error         | Where `[togo] …` lines go; the Functions package uses `ILogger` |

A property value is a string, a `bool`, a number or `null`, with nothing nested. Convert anything
else yourself, for example a `DateTime` to an ISO 8601 string: an event with any other type is
dropped and logged.

Define `DefaultProperties` like any other event property. They are on every `Track` event, so list each one in
every event's definition.

## Errors

Nothing on the client throws. A problem is logged as `[togo] …`, and the event is dropped or
retried: a network failure or a `5xx` is retried with the same event ids, a rejected write key
disables the client, and per-event refusals from the server are logged with their code.

More: [Send events for the right person](https://www.togohq.ai/docs/guides/server-events) ·
[Server events are missing](https://www.togohq.ai/docs/troubleshooting/server-events)

## License

Apache-2.0
