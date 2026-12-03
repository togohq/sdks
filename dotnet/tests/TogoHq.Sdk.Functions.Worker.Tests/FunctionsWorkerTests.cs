using Microsoft.Azure.Functions.Worker;
using Microsoft.Azure.Functions.Worker.Builder;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using TogoHq.Sdk.Tests;
using Xunit;

namespace TogoHq.Sdk.Functions.Worker.Tests;

/// <summary>The serverless pattern, as code: the middleware flushes after a function that succeeds and after one that throws.</summary>
public sealed class FunctionsWorkerTests
{
    /// <summary>Records the order things happen in.</summary>
    private sealed class RecordingClient : ITogoClient
    {
        public List<string> Calls { get; } = [];

        public string? Track(string eventName, IReadOnlyDictionary<string, object?>? properties, TogoPerson person)
        {
            Calls.Add($"track:{eventName}");
            return "id";
        }

        public string? Track(string eventName, TogoPerson person) => Track(eventName, null, person);

        public string? SetPersonProperties(PersonPropertyUpdate update, TogoPerson person) => null;

        public Task FlushAsync(CancellationToken cancellationToken = default)
        {
            Calls.Add("flush");
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    [Fact]
    public async Task A_worker_with_the_middleware_never_logs_the_serverless_warning()
    {
        // The serverless warning: UseTogo flushes every invocation, so the interval
        // timer firing inside long invocations never adds up to a warning — through the middleware's
        // own FlushAsync call, whatever wraps the client.
        await using var h = new Harness(environment: new Dictionary<string, string> { ["FUNCTIONS_WORKER_RUNTIME"] = "dotnet-isolated" });
        var middleware = new TogoFlushMiddleware(h.Client, new TogoFlushOptions());
        for (var i = 0; i < 3; i++)
        {
            await middleware.Invoke(new TestFunctionContext(), async _ =>
            {
                var before = h.Edge.Posts.Count;
                h.Client.Track("order_paid", TogoPerson.User("u1"));
                h.Time.Advance(TimeSpan.FromSeconds(10)); // the invocation outlives the interval
                await Harness.Eventually(() => h.Edge.Posts.Count == before + 1, "the timer's send");
            });
        }
        Assert.DoesNotContain(h.Messages, m => m.Contains("serverless function", StringComparison.Ordinal));
    }

    [Fact]
    public async Task The_middleware_flushes_after_the_function_returns()
    {
        var client = new RecordingClient();
        var middleware = new TogoFlushMiddleware(client, new TogoFlushOptions());
        await middleware.Invoke(new TestFunctionContext(), _ =>
        {
            client.Track("order_paid", TogoPerson.User("u1"));
            return Task.CompletedTask;
        });
        Assert.Equal(["track:order_paid", "flush"], client.Calls);
    }

    [Fact]
    public async Task The_middleware_flushes_after_a_function_that_throws_and_rethrows_it_unchanged()
    {
        var client = new RecordingClient();
        var middleware = new TogoFlushMiddleware(client, new TogoFlushOptions());
        var thrown = new InvalidOperationException("the function failed");
        var caught = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            middleware.Invoke(new TestFunctionContext(), _ =>
            {
                client.Track("order_failed", TogoPerson.User("u1"));
                throw thrown;
            }));
        Assert.Same(thrown, caught);
        Assert.Equal(["track:order_failed", "flush"], client.Calls);
    }

    [Fact]
    public async Task What_a_function_tracked_has_reached_the_edge_when_the_invocation_returns()
    {
        await using var h = new Harness();
        var middleware = new TogoFlushMiddleware(h.Client, new TogoFlushOptions());
        await middleware.Invoke(new TestFunctionContext(), _ =>
        {
            h.Client.Track("order_paid", TogoPerson.User("u1"));
            return Task.CompletedTask;
        });
        // No timer has run: the fake clock never moved. The middleware sent it.
        Assert.Single(h.Edge.PostedEvents);
    }

    [Fact]
    public async Task A_flush_that_cannot_reach_the_edge_never_replaces_the_function_result()
    {
        await using var h = new Harness();
        h.Edge.Respond = (_, _) => FakeEdge.Status(400);
        var middleware = new TogoFlushMiddleware(h.Client, new TogoFlushOptions());
        var ran = false;
        await middleware.Invoke(new TestFunctionContext(), _ =>
        {
            h.Client.Track("order_paid", TogoPerson.User("u1"));
            ran = true;
            return Task.CompletedTask;
        });
        Assert.True(ran);
        Assert.True(h.Logged("rejected a batch (400)"));
    }

    [Fact]
    public async Task An_endpoint_that_hangs_costs_an_invocation_the_flush_timeout_and_the_events_stay_queued()
    {
        await using var h = new Harness();
        var release = new TaskCompletionSource();
        h.Edge.Hold = release.Task;
        var middleware = new TogoFlushMiddleware(h.Client, new TogoFlushOptions { FlushTimeout = TimeSpan.FromMilliseconds(200) });

        var invocation = middleware.Invoke(new TestFunctionContext(), _ =>
        {
            h.Client.Track("order_paid", TogoPerson.User("u1"));
            return Task.CompletedTask;
        });
        // The request's own 10 s deadline is on the fake clock, which never moves: only the
        // middleware's budget can end this wait.
        await invocation.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Single(h.Edge.Posts);
        release.SetResult(); // the send finishes in the background; disposal waits for it
    }

    [Fact]
    public void UseTogo_registers_the_flush_options_and_a_zero_timeout_reads_as_the_default()
    {
        var builder = FunctionsApplication.CreateBuilder([]);
        builder.UseTogo(o => o.FlushTimeout = TimeSpan.FromSeconds(2));
        builder.Services.AddTogo(o => o.WriteKey = "togo_sk_disabled");
        using var host = builder.Build();
        Assert.Equal(TimeSpan.FromSeconds(2), host.Services.GetRequiredService<TogoFlushOptions>().FlushTimeout);
        Assert.Equal(TimeSpan.FromSeconds(5), new TogoFlushOptions().FlushTimeout);
    }

    [Fact]
    public void AddTogo_registers_one_shared_client_that_logs_through_ILogger()
    {
        var logged = new List<string>();
        var services = new ServiceCollection();
        services.AddLogging(b => b.AddProvider(new ListLoggerProvider(logged)));
        services.AddTogo(o => o.WriteKey = "togo_sk_not_a_write_key");
        using var provider = services.BuildServiceProvider();

        var first = provider.GetRequiredService<ITogoClient>();
        Assert.Same(first, provider.GetRequiredService<ITogoClient>());
        Assert.IsType<TogoClient>(first);
        Assert.Contains(logged, m => m.Contains("[togo] WriteKey is a SECRET key", StringComparison.Ordinal));
    }

    [Fact]
    public async Task AddTogo_passes_the_service_provider_and_the_container_disposes_the_client()
    {
        var services = new ServiceCollection();
        services.AddSingleton(new Marker("togo_pkl_from_config"));
        services.AddTogo((sp, o) =>
        {
            o.WriteKey = sp.GetRequiredService<Marker>().Key;
            o.Endpoint = "http://127.0.0.1:9"; // nothing listens; the key check fails quietly
        });
        var provider = services.BuildServiceProvider();
        var client = provider.GetRequiredService<ITogoClient>();
        Assert.NotNull(client.Track("a", TogoPerson.User("u1")));
        await provider.DisposeAsync();
        Assert.Null(client.Track("b", TogoPerson.User("u1")));
    }

    [Fact]
    public void A_synchronously_disposed_container_does_not_throw()
    {
        var services = new ServiceCollection();
        services.AddTogo(o => o.WriteKey = "togo_sk_disabled");
        var provider = services.BuildServiceProvider();
        _ = provider.GetRequiredService<ITogoClient>();
        provider.Dispose();
    }

    [Fact]
    public void UseTogo_and_AddTogo_build_a_HostBuilder_style_worker()
    {
        using var host = new HostBuilder()
            .ConfigureFunctionsWorkerDefaults(worker => worker.UseTogo())
            .ConfigureServices(services => services.AddTogo(o => o.WriteKey = "togo_sk_disabled"))
            .Build();
        Assert.IsType<TogoClient>(host.Services.GetRequiredService<ITogoClient>());
    }

    [Fact]
    public void UseTogo_and_AddTogo_build_a_FunctionsApplication_style_worker()
    {
        var builder = FunctionsApplication.CreateBuilder([]);
        builder.UseTogo();
        builder.Services.AddTogo(o => o.WriteKey = "togo_sk_disabled");
        using var host = builder.Build();
        Assert.IsType<TogoClient>(host.Services.GetRequiredService<ITogoClient>());
    }

    private sealed record Marker(string Key);

    private sealed class ListLoggerProvider(List<string> sink) : ILoggerProvider
    {
        public ILogger CreateLogger(string categoryName) => new ListLogger(sink);

        public void Dispose()
        {
        }

        private sealed class ListLogger(List<string> sink) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
            {
                lock (sink) sink.Add(formatter(state, exception));
            }
        }
    }
}

/// <summary>The least a <see cref="FunctionContext"/> can be: the middleware reads none of it.</summary>
internal sealed class TestFunctionContext : FunctionContext
{
    public override string InvocationId => "invocation-1";
    public override string FunctionId => "function-1";
    public override TraceContext TraceContext => null!;
    public override BindingContext BindingContext => null!;
    public override RetryContext RetryContext => null!;
    public override IServiceProvider InstanceServices { get; set; } = null!;
    public override FunctionDefinition FunctionDefinition => null!;
    public override IDictionary<object, object> Items { get; set; } = new Dictionary<object, object>();
    public override Microsoft.Azure.Functions.Worker.IInvocationFeatures Features => null!;
}
