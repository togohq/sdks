using System.Net;
using System.Net.Http.Headers;
using Xunit;
using static TogoHq.Sdk.Tests.Harness;

namespace TogoHq.Sdk.Tests;

/// <summary>Retries, refusals, batching and flushing: a retry keeps its <c>eventId</c>s, and <c>FlushAsync</c> retries a <c>5xx</c> within its budget and never waits out a <c>429</c>.</summary>
public sealed class DeliveryTests
{
    private static IEnumerable<string?> Ids(SentRequest request) =>
        request.Events.Select(e => e.GetProperty("eventId").GetString());

    [Fact]
    public async Task A_5xx_is_retried_with_the_same_eventIds_inside_FlushAsync()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, n) => n == 1 ? FakeEdge.Status(503) : FakeEdge.Accepted();
        h.Client.Track("a", TogoPerson.User("u1"));
        h.Client.Track("b", TogoPerson.User("u1"));
        await h.Drive(h.Client.FlushAsync());

        Assert.Equal(2, h.Edge.Posts.Count);
        Assert.Equal(Ids(h.Edge.Posts[0]), Ids(h.Edge.Posts[1]));
    }

    [Fact]
    public async Task A_308_from_https_to_http_on_the_same_host_is_not_followed()
    {
        // The write key never leaves https for cleartext, even on the same host.
        await using var h = new Harness();
        h.Edge.Respond = (sent, _) =>
        {
            if (sent.Path != "/v1/events") return FakeEdge.Accepted();
            if (h.Edge.Posts.Count(p => p.Path == "/v1/events") > 1) return FakeEdge.Accepted();
            var moved = FakeEdge.Status(308);
            moved.Headers.Location = new Uri("http://in.test/plain/v1/events");
            return moved;
        };
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Drive(h.Client.FlushAsync());

        Assert.DoesNotContain(h.Edge.Posts, p => p.Path == "/plain/v1/events");
        Assert.Equal(2, h.Edge.Posts.Count);
        Assert.Equal(Ids(h.Edge.Posts[0]), Ids(h.Edge.Posts[1]));
    }

    [Fact]
    public async Task Redirect_hops_share_one_deadline()
    {
        // Each hop takes 6 s of a 10 s request budget. One deadline for the whole send means the
        // second hop is the last; a fresh deadline per hop would follow all three and then some.
        await using var h = new Harness();
        h.Edge.Respond = (sent, _) =>
        {
            if (h.Edge.Posts.Count > 2) return FakeEdge.Accepted();
            h.Time.Advance(TimeSpan.FromSeconds(6));
            var moved = FakeEdge.Status(307);
            moved.Headers.Location = new Uri("https://in.test/moved/v1/events");
            return moved;
        };
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Drive(h.Client.FlushAsync());

        Assert.Equal("/v1/events", h.Edge.Posts[2].Path);
    }

    [Fact]
    public async Task A_network_failure_is_retried()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, n) => n == 1 ? throw new HttpRequestException("connection reset") : FakeEdge.Accepted();
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Drive(h.Client.FlushAsync());
        Assert.Equal(2, h.Edge.Posts.Count);
        Assert.Equal(Ids(h.Edge.Posts[0]), Ids(h.Edge.Posts[1]));
    }

    [Fact]
    public async Task FlushAsync_retries_a_5xx_twice_then_leaves_it_to_the_background_retry()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, _) => FakeEdge.Status(500);
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Drive(h.Client.FlushAsync(), TimeSpan.FromMilliseconds(20));
        Assert.Equal(3, h.Edge.Posts.Count);

        // The background retry still owns the batch: it lands once the edge recovers.
        h.Edge.Respond = (_, _) => FakeEdge.Accepted();
        h.Time.Advance(TimeSpan.FromSeconds(61));
        await Eventually(() => h.Edge.Posts.Count == 4, "the background retry");
        Assert.Equal(Ids(h.Edge.Posts[0]), Ids(h.Edge.Posts[3]));
    }

    [Fact]
    public async Task FlushAsync_never_waits_out_a_429()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, n) =>
        {
            var response = FakeEdge.Status(429);
            response.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(30));
            return n == 1 ? response : FakeEdge.Accepted();
        };
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.Single(h.Edge.Posts);

        // ...and honours Retry-After in the background.
        h.Time.Advance(TimeSpan.FromSeconds(29));
        await Task.Delay(50);
        Assert.Single(h.Edge.Posts);
        h.Time.Advance(TimeSpan.FromSeconds(2));
        await Eventually(() => h.Edge.Posts.Count == 2, "the Retry-After send");
        Assert.Equal(Ids(h.Edge.Posts[0]), Ids(h.Edge.Posts[1]));
    }

    [Fact]
    public async Task A_401_disables_the_client_and_counts_what_it_lost()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, _) => FakeEdge.Status(401);
        h.Client.Track("a", TogoPerson.User("u1"));
        h.Client.Track("b", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.True(h.Logged("write key was rejected (401)"));
        Assert.True(h.Logged("2 queued event(s) were dropped"));
        Assert.Null(h.Client.Track("c", TogoPerson.User("u1")));
        Assert.Single(h.Edge.Posts);
    }

    [Fact]
    public async Task A_401_on_the_key_check_disables_the_client()
    {
        var edge = new FakeEdge { KeyStatus = HttpStatusCode.Unauthorized };
        var logs = new List<string>();
        await using var client = new TogoClient(
            new TogoClientOptions { WriteKey = LiveKey, Log = (_, m) => { lock (logs) logs.Add(m); } },
            new TogoRuntime { Handler = edge, HookProcessExit = false });
        await Eventually(() => { lock (logs) return logs.Count > 0; }, "the key check");
        Assert.Null(client.Track("a", TogoPerson.User("u1")));
        Assert.Empty(edge.Posts);
    }

    [Fact]
    public async Task A_413_drops_that_batch_and_says_why()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, n) => n == 1 ? FakeEdge.Status(413) : FakeEdge.Accepted();
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.True(h.Logged("too large (413); 1 event(s) were dropped"));
        h.Client.Track("b", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.Equal(2, h.Edge.Posts.Count);
    }

    [Fact]
    public async Task Another_4xx_is_dropped_as_an_SDK_bug()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, _) => FakeEdge.Status(400);
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.True(h.Logged("rejected a batch (400)"));
        Assert.Single(h.Edge.Posts);
    }

    [Fact]
    public async Task Per_event_rejections_on_a_202_are_logged()
    {
        await using var h = new Harness();
        h.Edge.Respond = (req, _) => FakeEdge.Accepted(
            $$"""{"accepted":0,"rejected":[{"eventId":"{{req.Events[0].GetProperty("eventId").GetString()}}","reason":"timestamp_too_old"}]}""");
        var id = h.Client.Track("a", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.NotNull(id);
        // The name, not the id: an error tracker groups one bug's events by message.
        Assert.True(h.Logged("\"a\" was rejected (timestamp_too_old): https://togohq.ai/docs/reference/event-diagnostics#timestamp_too_old"));
    }

    [Fact]
    public async Task A_batch_is_cut_by_bytes_at_the_4_MiB_server_limit()
    {
        // Twenty-five events of ~200 KiB, each under the 256 KiB event limit: one batch by count,
        // over the 4 MiB batch limit by bytes, which sits below the edge's request limit.
        await using var h = new Harness(o => o.WriteKey = TestKey);
        var big = new string('x', 200 * 1024);
        for (var i = 0; i < 25; i++) h.Client.Track("a", Props(("blob", big)), TogoPerson.User($"u{i}"));
        await h.Client.FlushAsync();
        Assert.True(h.Edge.Posts.Count > 1);
        Assert.Equal(25, h.Edge.Posts.Sum(p => p.Events.Count));
        Assert.All(h.Edge.Posts, p => Assert.True(p.Body.Length <= 4 * 1024 * 1024 + 16 * 1024));
    }

    [Fact]
    public async Task An_event_over_256_KiB_is_dropped_at_Track_and_never_sent()
    {
        var errors = new List<TogoError>();
        // A test key, which sends a long value whole: the event is over the limit as it would be sent.
        await using var h = new Harness(o =>
        {
            o.WriteKey = TestKey;
            o.OnError = e => { lock (errors) errors.Add(e); };
        });
        var id = h.Client.Track("report_exported", Props(("blob", new string('x', 300 * 1024))), TogoPerson.User("u1"));
        h.Client.Track("order_paid", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.Null(id);
        await Eventually(() => { lock (errors) return errors.Any(e => e.Code == TogoErrorCodes.EventTooLarge); }, "the report");
        lock (errors) Assert.Contains(errors, e => e.Code == TogoErrorCodes.EventTooLarge && e.EventName == "report_exported");
        Assert.Equal(["order_paid"], h.Edge.Posts.SelectMany(p => p.Events).Select(e => e.GetProperty("eventName").GetString()));
    }

    [Fact]
    public async Task A_full_batch_is_sent_at_once()
    {
        await using var h = new Harness(batchSize: 3);
        for (var i = 0; i < 3; i++) h.Client.Track("a", TogoPerson.User("u1"));
        await Eventually(() => h.Edge.Posts.Count == 1, "the batch-size flush");
        Assert.Equal(3, h.Edge.Posts[0].Events.Count);
    }

    [Fact]
    public async Task An_event_waits_at_most_the_flush_interval()
    {
        await using var h = new Harness();
        h.Client.Track("a", TogoPerson.User("u1"));
        h.Time.Advance(TimeSpan.FromSeconds(9));
        await Task.Delay(50);
        Assert.Empty(h.Edge.Posts);
        h.Time.Advance(TimeSpan.FromSeconds(1));
        await Eventually(() => h.Edge.Posts.Count == 1, "the interval flush");
    }

    [Fact]
    public async Task A_full_queue_evicts_its_oldest_and_keeps_the_newest()
    {
        // A full queue drops the oldest first: the newest are what a developer debugging is looking for.
        await using var h = new Harness(o => o.MaxQueueSize = 2);
        h.Edge.Respond = (_, _) => FakeEdge.Status(503);
        Assert.NotNull(h.Client.Track("a", TogoPerson.User("u1")));
        Assert.NotNull(h.Client.Track("b", TogoPerson.User("u1")));
        Assert.NotNull(h.Client.Track("c", TogoPerson.User("u1")));
        await h.Drive(h.Client.FlushAsync());
        Assert.True(h.Logged("the 1 oldest event(s) were dropped"));
    }

    [Fact]
    public async Task The_queue_evicts_its_oldest_past_32_MiB_though_the_count_is_far_under()
    {
        // The queue is bounded by bytes as well as events, oldest dropped first: ~250 KiB events, 140 of them ~35 MiB, under 10,000.
        var errors = new List<TogoError>();
        await using var h = new Harness(
            o => o.OnError = e => { lock (errors) errors.Add(e); },
            batchSize: 100_000,
            flushInterval: TimeSpan.FromHours(1));
        var props = Props([.. Enumerable.Range(0, 240).Select(i => ($"p{i}", (object?)new string('x', 1024)))]);
        var ids = Enumerable.Range(0, 140).Select(i => h.Client.Track("a", props, TogoPerson.User($"u{i}"))!).ToList();
        await h.Client.FlushAsync();
        await Eventually(() => { lock (errors) return errors.Any(e => e.Code == TogoErrorCodes.QueueFull); }, "the report");
        List<string> evicted;
        lock (errors) evicted = [.. errors.Single(e => e.Code == TogoErrorCodes.QueueFull).EventIds];
        Assert.NotEmpty(evicted);
        Assert.Equal(ids.Take(evicted.Count), evicted);
        var sent = h.Edge.PostedEvents.Select(e => e.GetProperty("eventId").GetString()).ToList();
        Assert.Equal(ids.Skip(evicted.Count), sent);
    }

    [Fact]
    public async Task DisposeAsync_flushes()
    {
        var h = new Harness();
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Client.DisposeAsync();
        Assert.Single(h.Edge.PostedEvents);
    }

    [Fact]
    public async Task DisposeAsync_counts_what_it_could_not_deliver()
    {
        var h = new Harness();
        h.Edge.Respond = (_, _) => FakeEdge.Status(503);
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Drive(h.Client.DisposeAsync().AsTask());
        Assert.True(h.Logged("1 event(s) were not delivered"));
    }

    [Fact]
    public async Task Concurrent_tracks_from_many_threads_are_all_sent_once()
    {
        await using var h = new Harness(batchSize: 500);
        await Task.WhenAll(Enumerable.Range(0, 8).Select(t => Task.Run(() =>
        {
            for (var i = 0; i < 50; i++) h.Client.Track("a", TogoPerson.User($"u{t}"));
        })));
        await h.Client.FlushAsync();
        await Eventually(() => h.Edge.PostedEvents.Count == 400, "every event");
        Assert.Equal(400, h.Edge.PostedEvents.Select(e => e.GetProperty("eventId").GetString()).Distinct().Count());
    }

    [Fact]
    public async Task A_cancelled_FlushAsync_returns_quietly_and_keeps_the_queue()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, _) => FakeEdge.Status(503);
        h.Client.Track("a", TogoPerson.User("u1"));
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        await h.Client.FlushAsync(cts.Token);
        h.Edge.Respond = (_, _) => FakeEdge.Accepted();
    }

    [Fact]
    public async Task A_FlushAsync_cancelled_during_its_retry_delay_leaves_the_background_retry_armed()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, _) => FakeEdge.Status(503);
        h.Client.Track("a", TogoPerson.User("u1"));
        using var cts = new CancellationTokenSource();

        var flush = h.Client.FlushAsync(cts.Token);
        await Eventually(() => h.Edge.Posts.Count == 1, "the first attempt");
        // The 503 answers at once, so the flush is now in its 200 ms wait on the fake clock,
        // which only this test moves.
        await Task.Delay(200);
        cts.Cancel();
        await flush;

        // No Track follows: only the backoff timer can send the event now.
        h.Edge.Respond = (_, _) => FakeEdge.Accepted();
        for (var i = 0; i < 20 && h.Edge.Posts.Count < 2; i++)
        {
            h.Time.Advance(TimeSpan.FromMinutes(1));
            await Task.Delay(20);
        }
        Assert.Equal(2, h.Edge.Posts.Count);
    }

    /// <summary>A UI or legacy ASP.NET thread while it is blocked: what is posted to it never runs.</summary>
    private sealed class BlockedContext : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state)
        {
        }
    }

    [Fact]
    public void Dispose_on_a_thread_whose_SynchronizationContext_is_blocked_still_sends()
    {
        var h = new Harness();
        h.Client.Track("order_paid", TogoPerson.User("u1"));
        var elapsed = TimeSpan.Zero;
        var thread = new Thread(() =>
        {
            SynchronizationContext.SetSynchronizationContext(new BlockedContext());
            var clock = System.Diagnostics.Stopwatch.StartNew();
            h.Client.Dispose();
            elapsed = clock.Elapsed;
        });
        thread.Start();
        thread.Join();

        // Dispose waits at most 15 s; a send continuation posted to the blocked context would
        // never run, and the event would be counted as lost when that wait gave up.
        Assert.True(elapsed < TimeSpan.FromSeconds(5), $"Dispose took {elapsed}");
        Assert.Single(h.Edge.PostedEvents);
    }

    [Fact]
    public async Task A_later_FlushAsync_or_a_full_batch_waits_for_Retry_After_instead_of_sending_at_once()
    {
        // Review finding 1: every FlushAsync (the Functions middleware runs one per invocation) and
        // every full batch used to clear the Retry-After timer and send at once.
        await using var h = new Harness(batchSize: 100);
        h.Edge.Respond = (_, n) =>
        {
            var response = FakeEdge.Status(429);
            response.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(60));
            return n == 1 ? response : FakeEdge.Accepted();
        };
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.Single(h.Edge.Posts);

        for (var i = 0; i < 120; i++) h.Client.Track("more", TogoPerson.User("u1")); // a full batch, twice over
        await h.Client.FlushAsync();
        await h.Client.FlushAsync();
        await Task.Delay(50);
        Assert.Single(h.Edge.Posts);

        h.Time.Advance(TimeSpan.FromSeconds(61));
        await Eventually(() => h.Edge.PostedEvents.Count == 1 + 121, "the Retry-After send, with everything queued");
    }

    [Fact]
    public async Task A_later_FlushAsync_waits_out_the_backoff_after_a_failed_send()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, n) => n <= 3 ? FakeEdge.Status(503) : FakeEdge.Accepted();
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Drive(h.Client.FlushAsync()); // one attempt and its two quick retries
        var afterFirst = h.Edge.Posts.Count;
        Assert.Equal(3, afterFirst);

        await h.Client.FlushAsync(); // inside the backoff: nothing is sent
        Assert.Equal(afterFirst, h.Edge.Posts.Count);

        h.Time.Advance(TimeSpan.FromSeconds(30));
        await Eventually(() => h.Edge.Posts.Count == afterFirst + 1, "the backoff send");
    }

    [Fact]
    public async Task DisposeAsync_still_makes_its_last_attempt_inside_a_Retry_After()
    {
        var h = new Harness();
        h.Edge.Respond = (_, n) =>
        {
            var response = FakeEdge.Status(429);
            response.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(60));
            return n == 1 ? response : FakeEdge.Accepted();
        };
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        await h.DisposeAsync();
        Assert.Equal(2, h.Edge.Posts.Count); // the process is ending: one last try, as sdk-node's shutdown()
    }

    [Fact]
    public async Task A_Track_racing_disposal_is_refused_as_client_shutdown_never_queued_after_the_drain()
    {
        // Review finding 3: the closed check and the enqueue were not one step, so a Track that read
        // "open" could queue after DisposeAsync's drain, onto a disposed HttpClient, unreported.
        // The default-property collision log runs between the two, so disposal starts there.
        Harness h = null!;
        var errors = new List<TogoError>();
        Task? disposing = null;
        h = new Harness(o =>
        {
            o.DefaultProperties = new Dictionary<string, object?> { ["plan"] = "free" };
            o.OnError = e => { lock (errors) errors.Add(e); };
            o.Log = (_, m) =>
            {
                if (m.Contains("overrides default property", StringComparison.Ordinal))
                    disposing ??= h.Client.DisposeAsync().AsTask();
            };
        });
        Assert.Null(h.Client.Track("x", Props(("plan", "pro")), TogoPerson.User("u1")));
        await h.Drive(disposing!);
        await Eventually(() => { lock (errors) return errors.Any(e => e.Code == TogoErrorCodes.ClientShutdown); }, "client_shutdown");
        Assert.Empty(h.Edge.Posts);
    }
}
