using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Time.Testing;

namespace TogoHq.Sdk.Tests;

/// <summary>One request the client made, with its body already read.</summary>
public sealed record SentRequest(HttpMethod Method, string Path, string? WriteKey, string Body)
{
    public JsonElement Json => JsonDocument.Parse(Body).RootElement;

    public IReadOnlyList<JsonElement> Events => [.. Json.GetProperty("events").EnumerateArray()];
}

/// <summary>
/// A fake ingest edge. <c>GET /v1/key</c> answers 200 unless told otherwise; every
/// <c>POST /v1/events</c> is answered by <see cref="Respond"/>, 202 by default.
/// </summary>
public sealed class FakeEdge : HttpMessageHandler
{
    private readonly ConcurrentQueue<SentRequest> _requests = new();

    public Func<SentRequest, int, HttpResponseMessage> Respond { get; set; } = (_, _) => Accepted();

    public HttpStatusCode KeyStatus { get; set; } = HttpStatusCode.OK;

    /// <summary>When set, every POST waits for it first: an endpoint that hangs.</summary>
    public Task? Hold { get; set; }

    public IReadOnlyList<SentRequest> All => [.. _requests];

    public IReadOnlyList<SentRequest> Posts => [.. _requests.Where(r => r.Method == HttpMethod.Post)];

    public IReadOnlyList<JsonElement> PostedEvents => [.. Posts.SelectMany(p => p.Events)];

    public static HttpResponseMessage Accepted(string body = "{\"accepted\":1}") =>
        new(HttpStatusCode.Accepted) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    public static HttpResponseMessage Status(int status) => new((HttpStatusCode)status);

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
        var key = request.Headers.TryGetValues("X-Write-Key", out var values) ? values.Single() : null;
        var sent = new SentRequest(request.Method, request.RequestUri!.AbsolutePath, key, body);
        _requests.Enqueue(sent);
        if (request.Method == HttpMethod.Get) return new HttpResponseMessage(KeyStatus);
        if (Hold is { } hold) await hold.WaitAsync(cancellationToken);
        return Respond(sent, Posts.Count);
    }
}

/// <summary>Builds a client wired to a <see cref="FakeEdge"/>, a fake clock and a captured log.</summary>
public sealed class Harness : IAsyncDisposable
{
    public const string LiveKey = "togo_pkl_live_key";
    public const string TestKey = "togo_pkt_test_key";

    public FakeEdge Edge { get; } = new();

    public FakeTimeProvider Time { get; } = new(new DateTimeOffset(2026, 11, 12, 12, 0, 0, TimeSpan.Zero));

    public ConcurrentQueue<(TogoLogLevel Level, string Message)> Logs { get; } = new();

    public TogoClient Client { get; }

    private int _ids;

    public Harness(Action<TogoClientOptions>? configure = null, int? batchSize = null, TimeSpan? flushInterval = null, IReadOnlyDictionary<string, string>? environment = null)
    {
        var options = new TogoClientOptions
        {
            WriteKey = LiveKey,
            Endpoint = "https://in.test",
            Log = (level, message) => Logs.Enqueue((level, message)),
        };
        configure?.Invoke(options);
        Client = new TogoClient(options, new TogoRuntime
        {
            Time = Time,
            Handler = Edge,
            HookProcessExit = false,
            Random = () => 1.0,
            NewEventId = () => $"00000000-0000-4000-8000-{Interlocked.Increment(ref _ids):D12}",
            BatchSizeOverride = batchSize,
            FlushIntervalOverride = flushInterval,
            // Never the machine's own: a test run inside a function host must not change what it asserts.
            Environment = name => environment?.GetValueOrDefault(name),
        });
    }

    public IReadOnlyList<string> Messages => [.. Logs.Select(l => l.Message)];

    public bool Logged(string fragment) => Logs.Any(l => l.Message.Contains(fragment, StringComparison.Ordinal));

    /// <summary>Run a task to completion while moving the fake clock, for code that waits on it.</summary>
    public async Task Drive(Task task, TimeSpan? step = null)
    {
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (!task.IsCompleted)
        {
            if (DateTime.UtcNow > deadline) throw new TimeoutException("the task never completed");
            Time.Advance(step ?? TimeSpan.FromMilliseconds(50));
            await Task.Delay(5);
        }
        await task;
    }

    /// <summary>Wait, in real time, for something a background send does.</summary>
    public static async Task Eventually(Func<bool> condition, string what)
    {
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (!condition())
        {
            if (DateTime.UtcNow > deadline) throw new TimeoutException($"never happened: {what}");
            await Task.Delay(5);
        }
    }

    public static IReadOnlyDictionary<string, object?> Props(params (string Key, object? Value)[] pairs) =>
        pairs.ToDictionary(p => p.Key, p => p.Value);

    /// <summary>Disposal flushes, and a flush may wait on the fake clock, so it is driven.</summary>
    public async ValueTask DisposeAsync() => await Drive(Client.DisposeAsync().AsTask());
}
