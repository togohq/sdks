namespace TogoHq.Sdk;

/// <summary>
/// Who an event is about, named on EVERY call, because a server process serves many people
/// and must remember none of them between calls.
/// </summary>
/// <remarks>
/// At least one of <see cref="UserId"/> and <see cref="AnonymousId"/> is required. The SDK
/// never makes one up: <see cref="UserId"/> is yours, and <see cref="AnonymousId"/> is only
/// ever the browser SDK's, forwarded. There is no device id: a server is not the person's
/// device, so its events carry no device context at all.
/// </remarks>
/// <param name="UserId">Your own id for the signed-in user. Use the same id as the browser does.</param>
/// <param name="AnonymousId">The browser SDK's anonymous id, forwarded from the page.</param>
/// <param name="SessionId">
/// Only the browser SDK's <c>getSessionId()</c>, forwarded, so a server-confirmed purchase joins
/// the visit it belongs to. It defines nothing: a server has no sessions.
/// </param>
public sealed record TogoPerson(string? UserId = null, string? AnonymousId = null, string? SessionId = null)
{
    /// <summary>A person named by your own user id.</summary>
    public static TogoPerson User(string userId) => new(UserId: userId);

    /// <summary>A person named by the anonymous id the browser SDK sent up.</summary>
    public static TogoPerson Anonymous(string anonymousId) => new(AnonymousId: anonymousId);
}

/// <summary>
/// A profile write. <see cref="Email"/> and <see cref="Name"/> are Togo's reserved person
/// properties, written to the profile as <c>$email</c> and <c>$name</c>; <see cref="Set"/>,
/// <see cref="SetOnce"/> and <see cref="Unset"/> are your own keys. Sent on the
/// <c>$set_person_properties</c> carrier, which is applied to the person and never stored as an
/// event row.
/// </summary>
/// <remarks>
/// Set the email address and display name through <see cref="Email"/> and <see cref="Name"/>,
/// never as an <c>email</c> or <c>name</c> key in <see cref="Set"/>: the server drops those as
/// <c>person_property_reserved</c>, and <c>verify_tracking</c> reports it under a test key. The
/// client sends such a key unchanged and logs, once, which member to use instead.
/// A key of your own starting with <c>$</c>, in any of the three, is reserved for Togo: dropped
/// with a log under a live key, sent under a test key for <c>verify_tracking</c> to report.
/// </remarks>
public sealed class PersonPropertyUpdate
{
    private readonly string? _email;
    private readonly string? _name;

    /// <summary>
    /// The person's email address, replacing any current one. Assigning <c>null</c> removes it;
    /// leaving it unassigned leaves it as it is.
    /// </summary>
    public string? Email
    {
        get => _email;
        init
        {
            _email = value;
            HasEmail = true;
        }
    }

    /// <summary>
    /// The person's display name, replacing any current one. Assigning <c>null</c> removes it;
    /// leaving it unassigned leaves it as it is.
    /// </summary>
    public string? Name
    {
        get => _name;
        init
        {
            _name = value;
            HasName = true;
        }
    }

    /// <summary>Your properties to set, replacing any current value. A <c>null</c> value removes one.</summary>
    public IDictionary<string, object?>? Set { get; init; }

    /// <summary>Your properties to set only where the person has no value yet.</summary>
    public IDictionary<string, object?>? SetOnce { get; init; }

    /// <summary>Your property keys to remove from the person.</summary>
    public IList<string>? Unset { get; init; }

    // Whether Email and Name were assigned at all: null is a removal, absence is no change,
    // which is the difference JavaScript spells as null against undefined.
    internal bool HasEmail { get; private init; }

    internal bool HasName { get; private init; }
}

/// <summary>How serious an SDK log line is.</summary>
public enum TogoLogLevel
{
    /// <summary>An option was adjusted; nothing was lost.</summary>
    Warning,

    /// <summary>An event was dropped or refused, or the client was disabled.</summary>
    Error,
}

/// <summary>Options for <see cref="TogoClient"/>. Fixed once the client is built.</summary>
public sealed class TogoClientOptions
{
    /// <summary>The project's write key (<c>togo_pkl_…</c> or <c>togo_pkt_…</c>).</summary>
    public string WriteKey { get; set; } = "";

    /// <summary>The ingest endpoint. Defaults to <c>https://in.togohq.ai</c>.</summary>
    public string Endpoint { get; set; } = TogoClient.DefaultEndpoint;

    /// <summary>
    /// Events per request: 100 (the default) to 500. Only ever raised: a backfill sends fewer,
    /// fuller requests. To send at once, await <see cref="ITogoClient.FlushAsync"/>.
    /// </summary>
    public int? BatchSize { get; set; }

    /// <summary>How long an event may wait before it is sent: 10 seconds (the default) to 60.</summary>
    public TimeSpan? FlushInterval { get; set; }

    /// <summary>
    /// Events held in memory while the endpoint is unreachable. Default 10,000. Past it, new
    /// events are dropped, with an error, never silently.
    /// </summary>
    public int? MaxQueueSize { get; set; }

    /// <summary>
    /// Properties stamped on every <c>Track</c> event, such as <c>service = "billing"</c>. An
    /// event's own value for the same key wins, and the collision is logged once. Define each one
    /// like any other event property: list it in every event's definition.
    /// </summary>
    public IDictionary<string, object?>? DefaultProperties { get; set; }

    /// <summary>
    /// Your service's version, such as <c>"2.4.0"</c>: sent once per batch as the envelope's
    /// <c>app</c> and read as <c>$app_version</c>. 1 to 64 characters; any other value is left out
    /// with one error. Nothing is sent when it is not set: a server SDK never guesses it.
    /// </summary>
    public string? AppVersion { get; set; }

    /// <summary>Your service's build, such as <c>"412"</c>, read as <c>$app_build</c>. As <see cref="AppVersion"/>.</summary>
    public string? AppBuild { get; set; }

    /// <summary>
    /// Called once for every event, or value dropped from one, that will not be recorded, and once
    /// when the client stops sending: <c>OnError = e =&gt; logger.LogWarning("{Code}: {Message}", e.Code, e.Message)</c>.
    /// Never for a warning, and never for a retry still pending. It runs on the thread pool after
    /// the call that caused it has returned, and an exception it throws is logged, never rethrown.
    /// <c>FlushAsync</c> and disposal wait up to 2 seconds for calls still running. The log line is
    /// written either way.
    /// </summary>
    public Action<TogoError>? OnError { get; set; }

    /// <summary>
    /// Where the SDK's log lines go. Defaults to standard error, prefixed <c>[togo]</c>. The
    /// Azure Functions package routes it to <c>ILogger</c>.
    /// </summary>
    public Action<TogoLogLevel, string>? Log { get; set; }
}

/// <summary>
/// The Togo client. One per process, shared by every request: register it as a singleton.
/// No member throws: an analytics call must never take down the code it sits in.
/// </summary>
public interface ITogoClient : IAsyncDisposable
{
    /// <summary>
    /// Record an event about <paramref name="person"/>. Returns the <c>eventId</c> it queued, or
    /// <c>null</c> when nothing was queued: no person, a reserved <c>$</c> name under a live key,
    /// an invalid name or property type, after disposal, a disabled client or a full queue. An
    /// id means queued, not arrived. A property key starting with <c>$</c>, here or in
    /// <c>DefaultProperties</c>, is reserved for Togo: dropped with a log under a live key, the
    /// event still sent; sent under a test key, so <c>verify_tracking</c> reports
    /// <c>property_reserved</c>.
    /// </summary>
    /// <param name="eventName">The event name, in lowercase <c>snake_case</c>.</param>
    /// <param name="properties">
    /// Values that are strings, booleans, numbers or <c>null</c>. Nothing nested.
    /// </param>
    /// <param name="person">Who the event is about.</param>
    string? Track(string eventName, IReadOnlyDictionary<string, object?>? properties, TogoPerson person);

    /// <summary>Record an event with no properties about <paramref name="person"/>.</summary>
    /// <param name="eventName">The event name, in lowercase <c>snake_case</c>.</param>
    /// <param name="person">Who the event is about.</param>
    string? Track(string eventName, TogoPerson person);

    /// <summary>
    /// Update <paramref name="person"/>'s profile:
    /// <c>SetPersonProperties(new() { Email = "ada@example.com", Name = "Ada", Set = new Dictionary&lt;string, object?&gt; { ["plan"] = "pro" } }, person)</c>.
    /// Returns the <c>eventId</c> of the profile write it queued, or <c>null</c> when it sent
    /// nothing: an empty update, one left empty once its <c>$</c> keys were dropped, or the cases
    /// <c>Track</c> lists.
    /// </summary>
    /// <param name="update">What to change.</param>
    /// <param name="person">Whose profile. A <c>SessionId</c> on it is ignored.</param>
    string? SetPersonProperties(PersonPropertyUpdate update, TogoPerson person);

    /// <summary>
    /// Send everything queued now. A network failure or 5xx is retried twice within about two
    /// seconds before the task completes, then left to the background retry. Never faults.
    /// </summary>
    /// <param name="cancellationToken">Stops waiting; queued events stay queued.</param>
    Task FlushAsync(CancellationToken cancellationToken = default);
}
