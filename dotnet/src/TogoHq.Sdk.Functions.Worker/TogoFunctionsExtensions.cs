using Microsoft.Azure.Functions.Worker;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace TogoHq.Sdk.Functions.Worker;

/// <summary>Registering Togo in an Azure Functions isolated-worker app.</summary>
public static class TogoFunctionsExtensions
{
    /// <summary>
    /// Add <see cref="TogoFlushMiddleware"/>, so every invocation sends what it tracked before it
    /// returns, waiting at most <see cref="TogoFlushOptions.FlushTimeout"/> (5 seconds) for it.
    /// Works with both host styles: <c>ConfigureFunctionsWorkerDefaults(w =&gt; w.UseTogo())</c>
    /// and <c>FunctionsApplication.CreateBuilder(args).UseTogo()</c>.
    /// </summary>
    /// <param name="builder">The worker application builder.</param>
    /// <param name="configure">Optional: changes the flush options, such as <c>o.FlushTimeout</c>.</param>
    /// <returns>The same builder.</returns>
    public static IFunctionsWorkerApplicationBuilder UseTogo(
        this IFunctionsWorkerApplicationBuilder builder,
        Action<TogoFlushOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        var options = new TogoFlushOptions();
        configure?.Invoke(options);
        builder.Services.TryAddSingleton(options);
        builder.UseMiddleware<TogoFlushMiddleware>();
        return builder;
    }

    /// <summary>
    /// Register one <see cref="TogoClient"/> as the singleton <see cref="ITogoClient"/>. The
    /// container disposes it on host shutdown, which flushes. Unless the options set
    /// <see cref="TogoClientOptions.Log"/>, the SDK logs through <c>ILogger</c> as
    /// <c>TogoHq.Sdk</c>.
    /// </summary>
    /// <param name="services">The app's services.</param>
    /// <param name="configure">Sets the write key and options.</param>
    /// <returns>The same services.</returns>
    public static IServiceCollection AddTogo(this IServiceCollection services, Action<TogoClientOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(configure);
        return services.AddTogo((_, options) => configure(options));
    }

    /// <summary>
    /// <see cref="AddTogo(IServiceCollection, Action{TogoClientOptions})"/>, with the service
    /// provider, to read the write key from configuration.
    /// </summary>
    /// <param name="services">The app's services.</param>
    /// <param name="configure">Sets the write key and options.</param>
    /// <returns>The same services.</returns>
    public static IServiceCollection AddTogo(
        this IServiceCollection services,
        Action<IServiceProvider, TogoClientOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(configure);
        services.TryAddSingleton<ITogoClient>(provider =>
        {
            var options = new TogoClientOptions();
            configure(provider, options);
            if (options.Log is null && provider.GetService<ILoggerFactory>() is { } factory)
            {
                var logger = factory.CreateLogger("TogoHq.Sdk");
                options.Log = (level, message) =>
                {
                    if (level == TogoLogLevel.Error) logger.LogError("[togo] {Message}", message);
                    else logger.LogWarning("[togo] {Message}", message);
                };
            }
            return new TogoClient(options);
        });
        return services;
    }
}
