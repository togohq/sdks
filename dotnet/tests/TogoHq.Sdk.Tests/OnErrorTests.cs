using System.Collections.Concurrent;
using Xunit;
using static TogoHq.Sdk.Tests.Harness;

namespace TogoHq.Sdk.Tests;

/// <summary>
/// OnError reports every loss, in production too: one call per loss,
/// never for a warning or a pending retry, on the thread pool, and a callback that throws costs
/// nothing but a log line. Ported from ../node/src/client.test.ts.
/// </summary>
public sealed class OnErrorTests
{
    private sealed class Errors
    {
        public ConcurrentQueue<TogoError> All { get; } = new();

        public void Add(TogoError error) => All.Enqueue(error);

        // Delivered on the thread pool, so in no promised order: compared sorted.
        public IReadOnlyList<string> Codes => [.. All.Select(e => e.Code).Order(StringComparer.Ordinal)];

        public TogoError Only(string code) => Assert.Single(All, e => e.Code == code);
    }

    private static (Harness H, Errors Errors) Make(Action<TogoClientOptions>? configure = null, int? maxQueue = null)
    {
        var errors = new Errors();
        var h = new Harness(o =>
        {
            o.OnError = errors.Add;
            if (maxQueue is { } max) o.MaxQueueSize = max;
            configure?.Invoke(o);
        });
        return (h, errors);
    }

    private static TogoPerson U => TogoPerson.User("u1");

    [Fact]
    public async Task Every_drop_in_the_call_is_one_report_with_its_code_and_name()
    {
        var (h, errors) = Make();
        await using var _ = h;
        Assert.Null(h.Client.Track("order_paid", new TogoPerson()));
        Assert.Null(h.Client.Track(null!, U));
        Assert.Null(h.Client.Track("", U));
        Assert.Null(h.Client.Track(new string('x', 256), U));
        Assert.Null(h.Client.Track("$pageview", U));
        Assert.Null(h.Client.Track("paid", Props(("at", DateTime.UtcNow)), U));
        Assert.NotNull(h.Client.Track("x", Props(("$os", "y"), ("plan", "pro")), U));
        h.Client.SetPersonProperties(new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["$plan"] = "pro", ["plan"] = "pro" } }, U);
        await h.Client.FlushAsync();

        Assert.Equal(
            new[]
            {
                TogoErrorCodes.IdentityMissing, TogoErrorCodes.EventNameEmpty, TogoErrorCodes.EventNameEmpty,
                TogoErrorCodes.EventNameTooLong, TogoErrorCodes.EventNameReserved, TogoErrorCodes.PropertyValueInvalid,
                TogoErrorCodes.PropertyReserved, TogoErrorCodes.PersonPropertyReserved,
            }.Order(StringComparer.Ordinal),
            errors.Codes);
        var byCode = errors.All.ToLookup(e => e.Code);
        Assert.Equal("order_paid", byCode[TogoErrorCodes.IdentityMissing].Single().EventName);
        Assert.Equal("paid", byCode[TogoErrorCodes.PropertyValueInvalid].Single().EventName);
        Assert.Equal("x", byCode[TogoErrorCodes.PropertyReserved].Single().EventName);
        Assert.Null(byCode[TogoErrorCodes.PersonPropertyReserved].Single().EventName);
        // The property a report is about, by name, never by value.
        Assert.Equal("$os", byCode[TogoErrorCodes.PropertyReserved].Single().Property);
        Assert.Equal("$plan", byCode[TogoErrorCodes.PersonPropertyReserved].Single().Property);
        Assert.Null(byCode[TogoErrorCodes.IdentityMissing].Single().Property);
        Assert.All(errors.All, e => Assert.Empty(e.EventIds));
        Assert.All(errors.All, e => Assert.True(h.Logged(e.Message), e.Message));
    }

    [Fact]
    public async Task Nothing_is_reported_for_a_warning_a_test_key_send_an_over_cap_send_or_a_pending_retry()
    {
        var (h, errors) = Make(o =>
        {
            o.WriteKey = TestKey;
            o.BatchSize = 5; // clamped to 100: a warning
            o.DefaultProperties = new Dictionary<string, object?> { ["plan"] = "free" };
        });
        await using var _ = h;
        h.Edge.Respond = (_, n) => n == 1 ? FakeEdge.Status(503) : FakeEdge.Accepted();
        h.Client.Track("$pageview", U); // sent under a test key, for the edge to refuse
        h.Client.Track("x", Props(("plan", "pro")), U); // sent
        h.Client.SetPersonProperties(new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["email"] = "a@b.co" } }, U);
        await h.Drive(h.Client.FlushAsync()); // a 503, then a quick retry that lands

        Assert.Empty(errors.All);
        // Three events, sent twice: once into the 503, once in the retry that landed.
        Assert.Equal(3, h.Edge.PostedEvents.Select(e => e.GetProperty("eventId").GetString()).Distinct().Count());
        Assert.Equal(2, h.Edge.Posts.Count);
    }

    [Fact]
    public async Task A_batch_the_endpoint_refuses_reports_its_event_ids()
    {
        var (h, errors) = Make();
        await using var _ = h;
        h.Edge.Respond = (_, n) => FakeEdge.Status(n == 1 ? 413 : 400);
        var a = h.Client.Track("a", U)!;
        await h.Client.FlushAsync();
        var b = h.Client.Track("b", U)!;
        await h.Client.FlushAsync();

        Assert.Equal([a], errors.Only(TogoErrorCodes.BatchTooLarge).EventIds);
        Assert.Equal([b], errors.Only(TogoErrorCodes.BatchRejected).EventIds);
        Assert.Equal(2, errors.All.Count);
    }

    [Fact]
    public async Task A_per_event_rejection_reports_the_endpoints_code_the_id_and_the_name()
    {
        var (h, errors) = Make();
        await using var _ = h;
        h.Edge.Respond = (req, _) => FakeEdge.Accepted(
            $$"""{"accepted":1,"rejected":[{"eventId":"{{req.Events[1].GetProperty("eventId").GetString()}}","reason":"timestamp_too_far_future"}]}""");
        h.Client.Track("kept", U);
        var lost = h.Client.Track("lost", U)!;
        await h.Client.FlushAsync();

        var error = Assert.Single(errors.All);
        Assert.Equal(TogoErrorCodes.TimestampTooFarFuture, error.Code);
        Assert.Equal([lost], error.EventIds);
        Assert.Equal("lost", error.EventName);
    }

    [Fact]
    public async Task A_401_reports_write_key_rejected_once_with_the_queue_it_dropped()
    {
        var (h, errors) = Make();
        await using var _ = h;
        h.Edge.Respond = (_, _) => FakeEdge.Status(401);
        var a = h.Client.Track("a", U)!;
        var b = h.Client.Track("b", U)!;
        await h.Client.FlushAsync();
        Assert.Null(h.Client.Track("c", U)); // disabled: nothing more is reported

        var error = Assert.Single(errors.All);
        Assert.Equal(TogoErrorCodes.WriteKeyRejected, error.Code);
        Assert.Equal([a, b], error.EventIds);
    }

    [Theory]
    [InlineData("togo_sk_secret", null, TogoErrorCodes.WriteKeyInvalid)]
    [InlineData("nonsense", null, TogoErrorCodes.WriteKeyInvalid)]
    [InlineData(LiveKey, "in.togohq.ai", TogoErrorCodes.ClientConfigInvalid)]
    public async Task A_client_that_cannot_send_reports_why_once(string writeKey, string? endpoint, string code)
    {
        var (h, errors) = Make(o =>
        {
            o.WriteKey = writeKey;
            if (endpoint is not null) o.Endpoint = endpoint;
        });
        await using var _ = h;
        h.Client.Track("a", U);
        await h.Client.FlushAsync();

        var error = Assert.Single(errors.All);
        Assert.Equal(code, error.Code);
        Assert.Empty(error.EventIds);
    }

    [Fact]
    public async Task An_unsupported_DefaultProperties_value_reports_client_config_invalid()
    {
        var (h, errors) = Make(o => o.DefaultProperties = new Dictionary<string, object?> { ["at"] = DateTime.UtcNow });
        await using var _ = h;
        await h.Client.FlushAsync();
        Assert.Equal([TogoErrorCodes.ClientConfigInvalid], errors.Codes);
    }

    [Fact]
    public async Task A_full_queue_evicts_its_oldest_and_reports_every_id_together_at_the_next_send()
    {
        // A full queue drops the oldest first: every evicted id, one call per send attempt.
        var (h, errors) = Make(maxQueue: 2);
        await using var _ = h;
        h.Edge.Respond = (_, _) => FakeEdge.Status(503);
        var a = h.Client.Track("a", U);
        var b = h.Client.Track("b", U);
        Assert.NotNull(h.Client.Track("c", U));
        Assert.NotNull(h.Client.Track("d", U));
        await h.Drive(h.Client.FlushAsync());

        var error = Assert.Single(errors.All);
        Assert.Equal(TogoErrorCodes.QueueFull, error.Code);
        Assert.Equal("a", error.EventName);
        Assert.Equal([a!, b!], error.EventIds);
    }

    [Fact]
    public async Task Disposal_reports_what_it_could_not_deliver_and_a_later_call_as_client_shutdown()
    {
        var (h, errors) = Make();
        h.Edge.Respond = (_, _) => FakeEdge.Status(503);
        var a = h.Client.Track("a", U)!;
        await h.DisposeAsync();
        Assert.Null(h.Client.Track("late", U));
        await Eventually(() => errors.All.Count == 2, "both reports");

        Assert.Equal([a], errors.Only(TogoErrorCodes.ShutdownFlushFailed).EventIds);
        Assert.Equal("late", errors.Only(TogoErrorCodes.ClientShutdown).EventName);
    }

    [Fact]
    public async Task OnError_runs_after_Track_has_returned_on_another_thread()
    {
        var caller = Environment.CurrentManagedThreadId;
        var entered = new TaskCompletionSource<int>();
        var release = new ManualResetEventSlim();
        await using var h = new Harness(o => o.OnError = _ =>
        {
            entered.TrySetResult(Environment.CurrentManagedThreadId);
            release.Wait(TimeSpan.FromSeconds(5));
        });

        // Track returns while the callback is still blocked: it never runs inside the call.
        Assert.Null(h.Client.Track("a", new TogoPerson()));
        var thread = await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.NotEqual(caller, thread);
        release.Set();
    }

    [Fact]
    public async Task A_callback_that_throws_is_logged_and_the_client_keeps_sending()
    {
        await using var h = new Harness(o => o.OnError = _ => throw new InvalidOperationException("tracker down"));
        Assert.Null(h.Client.Track("a", new TogoPerson()));
        await h.Client.FlushAsync();
        Assert.True(h.Logged("OnError threw: InvalidOperationException: tracker down"));

        Assert.NotNull(h.Client.Track("b", U));
        await h.Client.FlushAsync();
        Assert.Single(h.Edge.PostedEvents);
    }

    [Fact]
    public async Task FlushAsync_waits_for_a_report_still_running_but_never_past_two_seconds()
    {
        var finished = 0;
        var hang = new ManualResetEventSlim();
        await using var h = new Harness(o => o.OnError = e =>
        {
            if (e.EventName == "slow") Thread.Sleep(100);
            else hang.Wait(TimeSpan.FromSeconds(30));
            Interlocked.Increment(ref finished);
        });

        h.Client.Track("slow", new TogoPerson());
        await h.Client.FlushAsync();
        Assert.Equal(1, Volatile.Read(ref finished)); // waited for it

        h.Client.Track("hung", new TogoPerson());
        await h.Drive(h.Client.FlushAsync(), TimeSpan.FromMilliseconds(500)); // the fake clock passes 2 s
        Assert.Equal(1, Volatile.Read(ref finished)); // did not wait for it
        hang.Set();
    }

    [Fact]
    public async Task A_name_on_an_event_dropped_for_another_reason_is_not_reported_and_stays_reportable()
    {
        // Review finding 2: the name report came first and used up its once-only key.
        var (h, errors) = Make();
        await using var _ = h;
        Assert.Null(h.Client.Track("x", Props(("$foo", 1), ("when", DateTime.UtcNow)), U));
        // Not left empty by the drop ("ok" stays), so it reaches the identity check, which drops it.
        h.Client.SetPersonProperties(new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["$bar"] = 1, ["ok"] = 1 } }, new TogoPerson());
        await h.Client.FlushAsync();
        Assert.Equal([TogoErrorCodes.IdentityMissing, TogoErrorCodes.PropertyValueInvalid], errors.Codes);

        // The same names on events that do go: reported now.
        h.Client.Track("x", Props(("$foo", 1)), U);
        h.Client.SetPersonProperties(new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["$bar"] = 1, ["ok"] = 1 } }, U);
        await h.Client.FlushAsync();
        Assert.Contains(errors.All, e => e.Code == TogoErrorCodes.PropertyReserved && e.Property == "$foo");
        Assert.Contains(errors.All, e => e.Code == TogoErrorCodes.PersonPropertyReserved && e.Property == "$bar");
    }

    [Fact]
    public async Task A_profile_write_left_empty_by_its_dropped_names_still_reports_them()
    {
        var (h, errors) = Make();
        await using var _ = h;
        Assert.Null(h.Client.SetPersonProperties(new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["$bar"] = 1 } }, U));
        await h.Client.FlushAsync();
        Assert.Equal([TogoErrorCodes.PersonPropertyReserved], errors.Codes);
    }

    [Fact]
    public async Task A_write_key_read_with_a_trailing_newline_is_trimmed_and_works()
    {
        // Review finding 6: a key from a secret file or Key Vault often ends in a newline, which went
        // into X-Write-Key raw, so every send threw and was retried until the queue filled.
        var (h, errors) = Make(o => o.WriteKey = "  togo_pkl_live_key\r\n");
        await using var _ = h;
        Assert.NotNull(h.Client.Track("a", U));
        await h.Client.FlushAsync();
        Assert.Equal("togo_pkl_live_key", Assert.Single(h.Edge.Posts).WriteKey);
        Assert.Empty(errors.All);
    }

    [Fact]
    public async Task A_write_key_with_whitespace_inside_is_write_key_invalid()
    {
        var (h, errors) = Make(o => o.WriteKey = "togo_pkl_live key");
        await using var _ = h;
        Assert.Null(h.Client.Track("a", U));
        await h.Client.FlushAsync();
        Assert.Equal([TogoErrorCodes.WriteKeyInvalid], errors.Codes);
        Assert.Empty(h.Edge.All);
    }

    [Fact]
    public async Task An_endpoint_that_redirects_away_keeps_the_batch_and_logs_the_target_once()
    {
        // Review finding 7: an http:// endpoint redirected to https turned the POST into a body-less
        // GET. A 301 is still never followed and never delivery, but it is not a loss either: the
        // batch is kept and retried, nothing reaches onError, and the log names where it points.
        var (h, errors) = Make();
        await using var _ = h;
        h.Edge.Respond = (_, _) =>
        {
            var moved = FakeEdge.Status(301);
            moved.Headers.Location = new Uri("https://in.togohq.ai/v1/events");
            return moved;
        };
        h.Client.Track("a", U);
        await h.Drive(h.Client.FlushAsync());

        Assert.Empty(errors.All);
        Assert.Single(h.Logs, l => l.Message.Contains("https://in.togohq.ai/v1/events", StringComparison.Ordinal));
        Assert.NotNull(h.Client.Track("b", U)); // not disabled
    }
}
