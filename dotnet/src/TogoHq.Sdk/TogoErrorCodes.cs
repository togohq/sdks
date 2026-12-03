namespace TogoHq.Sdk;

/// <summary>
/// One thing that will not be recorded, handed to <see cref="TogoClientOptions.OnError"/>
/// Every loss is reported, in production too: one call per loss.
/// </summary>
/// <param name="Code">
/// What went wrong, one of <see cref="TogoErrorCodes"/>. From the ingest endpoint this is its
/// rejection code, which may be one added after this SDK was built: treat an unknown code as a drop.
/// </param>
/// <param name="Message">What the log shows, without the <c>[togo] </c> prefix: the problem and the fix.</param>
/// <param name="EventIds">
/// The events this is about, by the id <c>Track</c> returned: the events lost, or the event that was
/// kept with a value cut or properties dropped. Empty when it is about the client.
/// </param>
/// <param name="EventName">The event name, when it concerns one event.</param>
/// <param name="Property">
/// The property's name as the message shows it — its first 64 characters, an email address in it
/// replaced — when the report concerns one property. Never its value.
/// </param>
public sealed record TogoError(
    string Code,
    string Message,
    IReadOnlyList<string> EventIds,
    string? EventName,
    string? Property = null);

/// <summary>
/// The codes <see cref="TogoError.Code"/> carries: snake_case, permanent once published, added to
/// and never renamed, because your code switches on them. A string rather than an enum, because
/// the ingest endpoint may send a code newer than this SDK.
/// </summary>
/// <remarks>
/// Hand-written, like every SDK's copy, so no SDK depends on server code.
/// A contract test on the server's side reads every <c>public const string</c>
/// in this file and holds the list to the one every SDK shares. Keep each a single line.
/// </remarks>
public static class TogoErrorCodes
{
    // ---- dropped by the SDK, under the code verify_tracking gives the same mistake ----

    /// <summary>A <c>$</c> event name: reserved for Togo. Dropped under a live key.</summary>
    public const string EventNameReserved = "event_name_reserved";

    /// <summary>An event name over 64 characters.</summary>
    public const string EventNameTooLong = "event_name_too_long";

    /// <summary>A <c>$</c> property key on an event, dropped from it under a live key.</summary>
    public const string PropertyReserved = "property_reserved";

    /// <summary>A <c>$</c> key in a profile write, dropped from it under a live key.</summary>
    public const string PersonPropertyReserved = "person_property_reserved";

    /// <summary>A property name the registry cannot hold — over 255 characters, a control character or an email address — dropped under a live key.</summary>
    public const string PropertyNameInvalid = "property_name_invalid";

    /// <summary>As <see cref="PropertyNameInvalid"/>, in a profile write.</summary>
    public const string PersonPropertyNameInvalid = "person_property_name_invalid";

    /// <summary>A call that names neither a <c>UserId</c> nor an <c>AnonymousId</c>.</summary>
    public const string IdentityMissing = "identity_missing";

    /// <summary>An event older than the ingest endpoint accepts.</summary>
    public const string TimestampTooOld = "timestamp_too_old";

    // ---- refused by the ingest endpoint, per event ----

    /// <summary>An event dated too far in the future: a server clock that is wrong.</summary>
    public const string TimestampTooFarFuture = "timestamp_too_far_future";

    /// <summary>A property value over 1,024 characters.</summary>
    public const string EnvelopePropertyValueTooLong = "envelope_property_value_too_long";

    /// <summary>More than 256 properties on one event.</summary>
    public const string EnvelopePropertiesTooMany = "envelope_properties_too_many";

    /// <summary>An event's experiment assignments over their limit.</summary>
    public const string EnvelopeExperimentsTooLarge = "envelope_experiments_too_large";

    /// <summary>An event whose JSON is over 256 KiB, dropped before it is sent.</summary>
    public const string EventTooLarge = "event_too_large";

    /// <summary>A forwarded <c>SessionId</c> the endpoint does not accept.</summary>
    public const string SessionIdInvalid = "session_id_invalid";

    // ---- what only an SDK can see ----

    /// <summary>An empty or null event name.</summary>
    public const string EventNameEmpty = "event_name_empty";

    /// <summary>The in-memory queue is full; reported once per overflow, naming the first event lost.</summary>
    public const string QueueFull = "queue_full";

    /// <summary>A call after the client was disposed.</summary>
    public const string ClientShutdown = "client_shutdown";

    /// <summary>What disposal could not deliver, lost with the process.</summary>
    public const string ShutdownFlushFailed = "shutdown_flush_failed";

    /// <summary>The <c>WriteKey</c> is not a write key; the client sends nothing.</summary>
    public const string WriteKeyInvalid = "write_key_invalid";

    /// <summary>The ingest endpoint rejected the write key (401); the client stops and drops its queue.</summary>
    public const string WriteKeyRejected = "write_key_rejected";

    /// <summary>A batch refused as too large (413): almost always one very large property value.</summary>
    public const string BatchTooLarge = "batch_too_large";

    /// <summary>A batch refused for another reason: a bug in this SDK.</summary>
    public const string BatchRejected = "batch_rejected";

    // ---- only the .NET SDK sends these ----

    /// <summary>A property value JSON cannot carry, such as a <c>DateTime</c>: the event is dropped.</summary>
    public const string PropertyValueInvalid = "property_value_invalid";

    /// <summary>An <c>Endpoint</c> that is not an http(s) URL, or such a <c>DefaultProperties</c> value: the client sends nothing.</summary>
    public const string ClientConfigInvalid = "client_config_invalid";
}
