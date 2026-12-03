using Xunit;
using static TogoHq.Sdk.Tests.Harness;

namespace TogoHq.Sdk.Tests;

/// <summary>
/// The serverless warning: the SDK warns when it sees a serverless runtime and no
/// flush. A local run never freezes, so a function that forgets to flush still has its events sent
/// by the timer and every test-key check passes. The interval timer sending twice with no FlushAsync
/// between is the one signal: once is a function running past the interval before it flushes.
/// </summary>
public sealed class ServerlessWarningTests
{
    private static readonly Dictionary<string, string> Lambda = new() { ["AWS_LAMBDA_FUNCTION_NAME"] = "checkout" };

    private static int Warnings(Harness h) =>
        h.Logs.Count(l => l.Level == TogoLogLevel.Warning && l.Message.Contains("serverless function", StringComparison.Ordinal));

    /// <summary>Track, then let the interval timer send it.</summary>
    private static async Task TimerSend(Harness h, string user)
    {
        var before = h.Edge.Posts.Count;
        h.Client.Track("order_paid", TogoPerson.User(user));
        h.Time.Advance(TimeSpan.FromSeconds(10));
        await Eventually(() => h.Edge.Posts.Count == before + 1, "the timer's send");
    }

    [Fact]
    public async Task Two_timer_sends_with_no_flush_between_warn_once_naming_the_variable_and_the_fix()
    {
        await using var h = new Harness(environment: Lambda);
        await TimerSend(h, "u1");
        Assert.Equal(0, Warnings(h));
        await TimerSend(h, "u2");
        await TimerSend(h, "u3");

        Assert.Equal(1, Warnings(h));
        var line = h.Logs.Single(l => l.Message.Contains("serverless function", StringComparison.Ordinal)).Message;
        Assert.Contains("twice by the 10-second timer with no FlushAsync()", line, StringComparison.Ordinal);
        Assert.Contains("AWS_LAMBDA_FUNCTION_NAME is set", line, StringComparison.Ordinal);
        Assert.Contains("UseTogo()", line, StringComparison.Ordinal);
        Assert.Contains("FlushAsync() in a finally", line, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("FUNCTIONS_WORKER_RUNTIME")]
    [InlineData("VERCEL")]
    [InlineData("NETLIFY")]
    public async Task Each_platform_variable_reads_as_serverless(string name)
    {
        await using var h = new Harness(environment: new Dictionary<string, string> { [name] = "1" });
        await TimerSend(h, "u1");
        await TimerSend(h, "u2");
        Assert.Equal(1, Warnings(h));
    }

    [Fact]
    public async Task A_function_that_runs_past_the_interval_and_then_flushes_is_never_warned_about()
    {
        // The timer fires once inside each long invocation; the FlushAsync at its end — the finally
        // in /docs/dotnet's Lambda sample, or UseTogo's middleware through whatever wraps the client —
        // starts the count again.
        await using var h = new Harness(environment: Lambda);
        for (var i = 0; i < 3; i++)
        {
            await TimerSend(h, $"u{i}");
            await h.Drive(h.Client.FlushAsync());
        }
        Assert.Equal(0, Warnings(h));
    }

    [Fact]
    public async Task The_backoff_retry_after_a_failed_flush_is_never_warned_about()
    {
        // The function did flush; an outage is not the missing-flush bug.
        await using var h = new Harness(environment: Lambda);
        // The outage ends after FlushAsync's three tries, by count and not by when the test says
        // so: Drive moves the clock until FlushAsync returns, and on a busy machine it can move it
        // past the backoff, so the background retry may already have run — and, answered 500,
        // held the next event behind a longer backoff than this test waits.
        h.Edge.Respond = (_, n) => n <= 3 ? FakeEdge.Status(500) : FakeEdge.Accepted();
        h.Client.Track("a", TogoPerson.User("u1"));
        await h.Drive(h.Client.FlushAsync(), TimeSpan.FromMilliseconds(20));
        h.Time.Advance(TimeSpan.FromSeconds(61));
        await Eventually(() => h.Edge.Posts.Count == 4, "the background retry");
        await TimerSend(h, "u2");
        Assert.Equal(0, Warnings(h));
    }

    [Fact]
    public async Task An_environment_that_throws_builds_a_client_without_the_warning()
    {
        // "Build a client. Never throws" — reading the environment included.
        var client = new TogoClient(
            new TogoClientOptions { WriteKey = LiveKey, Endpoint = "https://in.test" },
            new TogoRuntime { HookProcessExit = false, Environment = _ => throw new System.Security.SecurityException("no") });
        Assert.NotNull(client.Track("a", TogoPerson.User("u1")));
        await client.DisposeAsync();
    }

    [Fact]
    public async Task A_long_running_server_is_never_warned_about()
    {
        await using var h = new Harness();
        await TimerSend(h, "u1");
        await TimerSend(h, "u2");
        Assert.Equal(0, Warnings(h));
    }

    [Fact]
    public async Task The_warning_never_reaches_OnError_which_is_for_events_lost()
    {
        var errors = new List<TogoError>();
        await using var h = new Harness(o => o.OnError = errors.Add, environment: Lambda);
        await TimerSend(h, "u1");
        await TimerSend(h, "u2");
        Assert.Equal(1, Warnings(h));
        Assert.Empty(errors);
    }
}
