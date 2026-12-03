using Microsoft.Azure.Functions.Worker;
using Microsoft.Azure.Functions.Worker.Middleware;

namespace TogoHq.Sdk.Functions.Worker;

/// <summary>How <see cref="TogoFlushMiddleware"/> flushes. Set through <see cref="TogoFunctionsExtensions.UseTogo"/>.</summary>
public sealed class TogoFlushOptions
{
    /// <summary>The default <see cref="FlushTimeout"/>: 5 seconds.</summary>
    public static readonly TimeSpan DefaultFlushTimeout = TimeSpan.FromSeconds(5);

    /// <summary>
    /// The longest an invocation waits for its flush before it returns: 5 seconds by default.
    /// Past it the invocation's response goes out and the events stay queued for the background
    /// retry, so an ingest endpoint that hangs costs each invocation this long at most, never its
    /// own request timeout. A value of zero or less is read as the default.
    /// </summary>
    public TimeSpan FlushTimeout { get; set; } = DefaultFlushTimeout;
}

/// <summary>
/// Sends what an invocation tracked before the invocation returns. The Functions host may
/// freeze the process the moment a function returns, and a frozen process runs no timer, so
/// in a function the batch is the invocation: what a timer would have sent later may never be
/// sent at all. Added by
/// <see cref="TogoFunctionsExtensions.UseTogo"/>.
/// </summary>
public sealed class TogoFlushMiddleware : IFunctionsWorkerMiddleware
{
    private readonly ITogoClient _client;
    private readonly TimeSpan _flushTimeout;

    /// <summary>Created by the worker, with the client <c>AddTogo</c> registered and the options <c>UseTogo</c> did.</summary>
    /// <param name="client">The shared client.</param>
    /// <param name="options">How long an invocation waits for its flush.</param>
    public TogoFlushMiddleware(ITogoClient client, TogoFlushOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        _client = client;
        _flushTimeout = options.FlushTimeout > TimeSpan.Zero ? options.FlushTimeout : TogoFlushOptions.DefaultFlushTimeout;
    }

    /// <summary>
    /// Runs the function, then flushes in a <c>finally</c>: a function that throws still sends
    /// what it tracked, and its result or exception passes through unchanged. The flush never
    /// faults, and it waits at most <see cref="TogoFlushOptions.FlushTimeout"/>: the client is
    /// shared, so without a bound one invocation would wait out an unreachable endpoint's request
    /// timeout, or every send other invocations queued behind it. It does not take the
    /// invocation's cancellation token, because a cancelled invocation's events are still worth
    /// sending within that budget.
    /// </summary>
    /// <param name="context">The invocation.</param>
    /// <param name="next">The rest of the pipeline, ending in the function.</param>
    public async Task Invoke(FunctionContext context, FunctionExecutionDelegate next)
    {
        try
        {
            await next(context).ConfigureAwait(false);
        }
        finally
        {
            using var deadline = new CancellationTokenSource(_flushTimeout);
            await _client.FlushAsync(deadline.Token).ConfigureAwait(false);
        }
    }
}
