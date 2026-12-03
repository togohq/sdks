using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace TogoHq.Sdk;

/// <summary>
/// The Togo server client: the server profile every Togo server SDK implements, ported call for
/// call from <c>@togohq/sdk-node</c>. One per process, shared by every request and
/// safe from any thread. Nothing on it throws: a problem is logged as <c>[togo] …</c> and the
/// event is dropped or retried.
/// </summary>
public sealed class TogoClient : ITogoClient, IDisposable
{
    /// <summary>The production ingest endpoint.</summary>
    public const string DefaultEndpoint = "https://in.togohq.ai";

    // A batch's byte budget: 4 MiB, every server SDK's batch limit, set on its own rather
    // than derived from the edge's 5 MiB MaxBatchBytes (a datacenter network, so the edge's
    // limit less headroom).
    private const int BatchByteBudget = 4 * 1024 * 1024;
    private static readonly TimeSpan MaxBackoff = TimeSpan.FromSeconds(60);

    // Every request gives up after this long, so one hung connection cannot hold the single
    // in-flight send, and DisposeAsync on shutdown, forever. A timeout is a network failure.
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(10);

    // The batching bounds only go UP from the defaults: every request costs a Worker
    // invocation and three Queue operations whatever it carries.
    private const int BatchSizeMin = 100;
    private const int BatchSizeMax = Envelope.MaxBatchSize;
    private static readonly TimeSpan FlushIntervalMin = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan FlushIntervalMax = TimeSpan.FromSeconds(60);

    // An explicit flush is the last chance in a serverless function, so a blip gets two quick
    // retries, within a budget no larger than a function's patience.
    private static readonly TimeSpan[] FlushRetryDelays = [TimeSpan.FromMilliseconds(200), TimeSpan.FromMilliseconds(800)];
    private static readonly TimeSpan FlushRetryBudget = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan ProcessExitFlushBudget = TimeSpan.FromSeconds(2);

    // How long FlushAsync and disposal wait for OnError calls still running, so a function about
    // to return still reports, and a hung error tracker cannot hold it.
    private static readonly TimeSpan DeliveryWait = TimeSpan.FromSeconds(2);

    private enum Outcome
    {
        Drained,
        Retrying,
        Throttled,
        Stopped,
    }

    private readonly record struct QueuedEvent(string EventId, string EventName, byte[] Json);

    private readonly object _gate = new();
    private readonly List<QueuedEvent> _queue = [];
    private readonly string _writeKey;
    private readonly Uri _eventsUri;
    // An answer that is not the edge's was logged once; the next ones are only retried.
    private int _warnedNotTheEdge;
    private readonly Uri _keyUri;
    private readonly int _batchSize;
    private readonly TimeSpan _flushInterval;
    private readonly int _maxQueueSize;
    private readonly List<KeyValuePair<string, object?>> _defaults;
    // Each default's position in _defaults, built once: WithDefaults finds a collision in O(1).
    private readonly Dictionary<string, int> _defaultIndex;
    private readonly AppInfo? _app;
    private readonly HashSet<string> _reportedCollisions = new(StringComparer.Ordinal);
    // Cuts and drops already reported, by their once-only key: this client's own (limits.ts reportCuts).
    private readonly HashSet<string> _reportedCuts = new(StringComparer.Ordinal);
    private readonly Action<TogoLogLevel, string> _log;
    private readonly Action<TogoError>? _onError;
    private readonly HashSet<Task> _deliveries = [];
    private readonly ReservedKeys _reservedKeys;
    private readonly HttpClient _http;
    private readonly TogoRuntime _runtime;
    private readonly TimeProvider _time;

    private ITimer? _timer;
    private int _attempt;
    // When the next send may go: set by a backoff or a 429's Retry-After, cleared by a send that is
    // answered. Before it, FlushAsync and a full batch leave the queue to the timer.
    private DateTimeOffset _holdUntil = DateTimeOffset.MinValue;
    private Task? _inFlight;
    private bool _disabled;
    private bool _closed;
    // The queue's bytes, kept as it changes so an enqueue never sums the backlog (D11).
    private long _queueBytes;
    // What a full queue evicted, reported together at the next send attempt (D7): the ids and
    // the first name only, never the events' JSON, which during an outage would hold every evicted
    // event in memory past the 32 MiB bound.
    private List<string> _evicted = [];
    private string? _evictedName;
    // The queue's byte bound beside its event count : 32 MiB, eight full
    // batches. The queue lives in the customer's process while the endpoint is unreachable, and a
    // count alone would let 10,000 events of 256 KiB hold 2.5 GiB of it.
    private const long MaxQueueBytes = 32L * 1024 * 1024;
    private Outcome _lastOutcome = Outcome.Drained;
    // The serverless warning, said when the SDK sees a serverless runtime and no flush: the variable
    // that says this process is a function the platform freezes, the interval timer's sends since
    // the last FlushAsync call, and whether it was said.
    private static readonly string[] ServerlessEnvironment =
        ["AWS_LAMBDA_FUNCTION_NAME", "FUNCTIONS_WORKER_RUNTIME", "VERCEL", "NETLIFY"];
    private readonly string? _serverless;
    private int _timerSends;
    private bool _warnedServerless;

    /// <summary>Build a client. Never throws: a malformed or secret key returns a client that sends nothing and says why once.</summary>
    /// <param name="options">The write key and the batching options.</param>
    public TogoClient(TogoClientOptions options)
        : this(options, new TogoRuntime())
    {
    }

    internal TogoClient(TogoClientOptions? options, TogoRuntime runtime)
    {
        options ??= new TogoClientOptions();
        _runtime = runtime;
        _time = runtime.Time;
        _log = options.Log ?? DefaultLog;
        _onError = options.OnError;
        // Trimmed: a key read from a secret file or Key Vault often ends in a newline, which in a
        // header would fail every send. Whitespace inside is refused below.
        _writeKey = (options.WriteKey ?? "").Trim();
        _reservedKeys = new ReservedKeys(_writeKey, (message, code, eventName, property) =>
        {
            if (code is null) Log(TogoLogLevel.Error, message);
            else Report(code, message, eventName: eventName, property: property);
        });

        var endpoint = (string.IsNullOrWhiteSpace(options.Endpoint) ? DefaultEndpoint : options.Endpoint).TrimEnd('/');
        // Never a fallback to production — fail loudly, never silently: a stage or local endpoint mistyped
        // without its scheme would send that environment's events to prod. Disabled, loudly.
        var validEndpoint = Uri.TryCreate(endpoint, UriKind.Absolute, out var parsed)
                            && (parsed.Scheme == Uri.UriSchemeHttps || parsed.Scheme == Uri.UriSchemeHttp);
        // Never sent to when invalid: the client is disabled below.
        var baseUri = validEndpoint ? parsed! : new Uri(DefaultEndpoint);
        _eventsUri = new Uri(baseUri.ToString().TrimEnd('/') + "/v1/events");
        _keyUri = new Uri(baseUri.ToString().TrimEnd('/') + "/v1/key");

        _batchSize = runtime.BatchSizeOverride ?? Bounded("BatchSize", options.BatchSize, BatchSizeMin, BatchSizeMin, BatchSizeMax);
        _flushInterval = runtime.FlushIntervalOverride ?? BoundedInterval(options.FlushInterval);
        _maxQueueSize = Math.Max(1, options.MaxQueueSize ?? 10_000);
        _serverless = ServerlessVariable(runtime);
        _defaults = options.DefaultProperties is null ? [] : [.. options.DefaultProperties];
        _defaultIndex = new Dictionary<string, int>(_defaults.Count, StringComparer.Ordinal);
        for (var i = 0; i < _defaults.Count; i++) _defaultIndex[_defaults[i].Key] = i;
        _app = AppInfo.Read(options.AppVersion, options.AppBuild, message => Log(TogoLogLevel.Error, message));

        _http = runtime.Handler is null
            ? new HttpClient(new SocketsHttpHandler
            {
                PooledConnectionLifetime = TimeSpan.FromMinutes(5),
                // A followed 301/302 turns the POST into a body-less GET whose refusal reads as an SDK
                // bug, and an automatic follow would take the write key to any host. So every
                // redirect comes back as itself, and SendOnce follows only a 307 or 308 to the
                // same host, by hand.
                AllowAutoRedirect = false,
            })
            : new HttpClient(runtime.Handler, disposeHandler: false);
        _http.Timeout = Timeout.InfiniteTimeSpan; // each request carries its own deadline

        if (!validEndpoint)
        {
            Disable($"Endpoint \"{endpoint}\" is not an http(s) URL such as https://in.togohq.ai. Check for a " +
                    "missing https://. No events will be sent.", TogoErrorCodes.ClientConfigInvalid);
        }

        if (_writeKey.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
        {
            Disable("WriteKey has a space or control character inside it; a write key has none. Check " +
                    "how it is read. No events will be sent.", TogoErrorCodes.WriteKeyInvalid);
        }

        switch (WriteKeys.Classify(_writeKey))
        {
            case WriteKeys.KeyClass.Secret:
                Disable("WriteKey is a SECRET key, not a write key. Use the project's write key " +
                        "(togo_pkl_… or togo_pkt_…). No events will be sent.", TogoErrorCodes.WriteKeyInvalid);
                break;
            case WriteKeys.KeyClass.Unknown:
                Disable("WriteKey is not a write key (togo_pkl_… or togo_pkt_…). Check for an " +
                        "unset environment variable. No events will be sent.", TogoErrorCodes.WriteKeyInvalid);
                break;
        }

        foreach (var (key, value) in _defaults)
        {
            if (!EventWriter.IsSupportedValue(value))
            {
                Disable($"DefaultProperties \"{key}\" is a {value!.GetType().Name}; a property value must be a " +
                        "string, a bool, a number or null. No events will be sent.", TogoErrorCodes.ClientConfigInvalid);
                break;
            }
        }

        if (!_disabled)
        {
            if (runtime.HookProcessExit) AppDomain.CurrentDomain.ProcessExit += OnProcessExit;
            _ = VerifyCredentialAsync();
        }
    }

    /// <inheritdoc />
    public string? Track(string eventName, TogoPerson person) => Track(eventName, null, person);

    /// <inheritdoc />
    public string? Track(string eventName, IReadOnlyDictionary<string, object?>? properties, TogoPerson person)
    {
        try
        {
            return Submit(eventName, properties, person, personProperties: null, fromTrack: true);
        }
        catch (Exception ex)
        {
            Log(TogoLogLevel.Error, $"Track(\"{eventName}\") failed and was dropped: {ex.Message}");
            return null;
        }
    }

    /// <inheritdoc />
    public string? SetPersonProperties(PersonPropertyUpdate update, TogoPerson person)
    {
        try
        {
            if (update is null) return null;
            lock (_gate)
            {
                if (_disabled) return null;
            }
            // The property count first, on each map as sent — Set with the $email and $name added
            // below — before the name checks, so they see what the edge would. Then Email and Name become $email and $name,
            // and names are checked as in Track. An empty write sends nothing.
            var test = WriteKeys.IsTest(_writeKey);
            var cuts = new List<Cut>();
            const string carrier = Envelope.PersonPropertiesCarrierEvent;
            List<string> typed = [];
            if (update.HasEmail) typed.Add(Envelope.ReservedEventPrefix + Envelope.TypedPersonProperties[0]);
            if (update.HasName) typed.Add(Envelope.ReservedEventPrefix + Envelope.TypedPersonProperties[1]);
            // Name reports wait until the write has passed every check that could drop it (finding 2).
            var names = new List<Action>();
            var ops = _reservedKeys.ToPersonOps(
                update,
                update.Set is null ? null : Limits.CapCount(carrier, [.. update.Set], test, cuts, "set", typed),
                update.SetOnce is null ? null : Limits.CapCount(carrier, [.. update.SetOnce], test, cuts, "setOnce"),
                update.Unset is null ? null : Limits.CapCount(carrier, [.. update.Unset], test, cuts, "unset"),
                names);
            if (ops is null)
            {
                // Nothing left to send because its names were dropped: those names are the news.
                foreach (var report in names) report();
                return null;
            }
            var who = person is null ? null : person with { SessionId = null };
            return Submit(carrier, null, who, ops, fromTrack: false, cuts, names);
        }
        catch (Exception ex)
        {
            Log(TogoLogLevel.Error, $"SetPersonProperties failed and was dropped: {ex.Message}");
            return null;
        }
    }

    /// <inheritdoc />
    public async Task FlushAsync(CancellationToken cancellationToken = default)
    {
        // The code flushes — by hand or through UseTogo's middleware, whatever wraps this client: the
        // serverless warning's count starts again.
        lock (_gate) _timerSends = 0;
        try
        {
            await SendNow(cancellationToken, force: false).ConfigureAwait(false);
            // What the sends reported reaches OnError before a function that is about to end
            // returns: bounded, so a hung error tracker cannot hold it.
            await Delivered(cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // The caller stopped waiting; whatever is queued stays queued.
        }
        catch (Exception ex)
        {
            Log(TogoLogLevel.Error, $"flush failed: {ex.Message}");
        }
    }

    /// <summary>One attempt, then the quick retries, each only while the last attempt failed in a way worth retrying.</summary>
    private async Task SendNow(CancellationToken cancellationToken, bool force)
    {
        // Inside a backoff or a Retry-After the timer sends, not this call: a rate limiter that asked
        // for 60 s must not get a request per Functions invocation. Disposal forces its last try.
        if (!force && Held()) return;
        await FlushCore(RequestTimeout, quick: false, force).WaitAsync(cancellationToken).ConfigureAwait(false);
        var started = _time.GetTimestamp();
        foreach (var delay in FlushRetryDelays)
        {
            lock (_gate)
            {
                if (_disabled || _queue.Count == 0 || _lastOutcome != Outcome.Retrying) return;
            }
            var left = FlushRetryBudget - _time.GetElapsedTime(started) - delay;
            if (left <= TimeSpan.Zero) return;
            // The backoff timer stays armed through the wait: a caller that cancels here
            // leaves the background retry in place. The quick retry below replaces it.
            await Task.Delay(delay, _time, cancellationToken).ConfigureAwait(false);
            // A quick retry follows this call's own failure, so the backoff it just set does not apply.
            await FlushCore(left, quick: true, force: true).WaitAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    /// <summary>Send everything queued and stop. A <c>Track</c> after it is a logged no-op. Never faults.</summary>
    public async ValueTask DisposeAsync()
    {
        lock (_gate)
        {
            if (_closed) return;
            _closed = true;
        }
        if (_runtime.HookProcessExit) AppDomain.CurrentDomain.ProcessExit -= OnProcessExit;
        try
        {
            await SendNow(CancellationToken.None, force: true).ConfigureAwait(false);
            await Delivered(CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log(TogoLogLevel.Error, $"flush failed: {ex.Message}");
        }
        ReportEvicted();
        List<QueuedEvent> lost;
        lock (_gate)
        {
            ClearTimer();
            lost = _disabled ? [] : [.. _queue];
            _queue.Clear();
            _queueBytes = 0;
        }
        if (lost.Count > 0)
        {
            Report(TogoErrorCodes.ShutdownFlushFailed,
                "the client was disposed before it could reach the ingest endpoint; " +
                $"{lost.Count} event(s) were not delivered and are lost with this process.",
                lost.ConvertAll(e => e.EventId));
            await Delivered(CancellationToken.None).ConfigureAwait(false);
        }
        _http.Dispose();
    }

    /// <summary>
    /// <see cref="DisposeAsync"/>, waited for at most 15 seconds. For a container that disposes
    /// synchronously, which otherwise refuses a service that is only <see cref="IAsyncDisposable"/>.
    /// Prefer <c>await DisposeAsync()</c>.
    /// </summary>
    public void Dispose()
    {
        try
        {
            DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(15));
        }
        catch (Exception)
        {
            // Never throws.
        }
    }

    // ---- the one gate every event passes ------------------------------------------------

    private string? Submit(
        string eventName,
        IReadOnlyDictionary<string, object?>? properties,
        TogoPerson? person,
        PersonOps? personProperties,
        bool fromTrack,
        List<Cut>? cuts = null,
        List<Action>? names = null)
    {
        cuts ??= [];
        names ??= [];
        bool closed;
        lock (_gate)
        {
            if (_disabled) return null;
            closed = _closed;
        }
        if (closed)
        {
            Report(TogoErrorCodes.ClientShutdown,
                $"\"{eventName}\" was tracked after the client was disposed and was dropped.", eventName: eventName);
            return null;
        }
        if (eventName is null)
        {
            Report(TogoErrorCodes.EventNameEmpty, "an event name must not be null; the event was dropped.");
            return null;
        }
        var userId = NonEmpty(person?.UserId);
        var anonymousId = NonEmpty(person?.AnonymousId);
        if (userId is null && anonymousId is null)
        {
            Report(TogoErrorCodes.IdentityMissing,
                $"\"{eventName}\" names no person, so it was dropped. Pass TogoPerson.User(id), your own id " +
                "for the signed-in user, or TogoPerson.Anonymous(id) forwarded from the browser SDK. A server " +
                "never makes one up.", eventName: eventName);
            return null;
        }
        // An empty or over-long name fails the edge's schema for the WHOLE batch, which carries
        // other people's events, so it is refused here per event, as the browser SDK does.
        if (eventName.Length == 0 || eventName.Length > Envelope.MaxEventNameLength)
        {
            var named = eventName.Length > 0;
            Report(named ? TogoErrorCodes.EventNameTooLong : TogoErrorCodes.EventNameEmpty,
                $"\"{eventName}\" is not a valid event name (1 to {Envelope.MaxEventNameLength} characters); it was dropped.",
                eventName: named ? eventName : null);
            return null;
        }
        if (fromTrack)
        {
            var reserved = ReservedNames.Check(eventName, _writeKey);
            if (reserved is { } verdict)
            {
                // Sent under a test key: the edge's refusal reports it, never both.
                if (verdict.Send) Log(TogoLogLevel.Error, verdict.Message);
                else
                {
                    Report(TogoErrorCodes.EventNameReserved, verdict.Message, eventName: eventName);
                    return null;
                }
            }
        }

        // The property count first, on the merged map as sent, so the name checks see what the edge
        // would: past 256, the first 256 in sort order are kept under a live key and all are sent
        // under a test key. Then a $ name, or one the registry cannot hold, is reported
        // under every key, dropped under a live key and sent under a test key (ReservedKeys).
        var test = WriteKeys.IsTest(_writeKey);
        var merged = fromTrack
            ? _reservedKeys.Filter(
                Limits.CapCount(eventName, WithDefaults(eventName, properties), test, cuts),
                ReservedKeys.Event,
                eventName,
                names)
            : [];
        if (!AllSupported(eventName, "property", merged, eventName)) return null;
        if (personProperties is not null
            && (!AllSupported(eventName, "person property", personProperties.Set, null)
                || !AllSupported(eventName, "person property", personProperties.SetOnce, null)))
        {
            return null;
        }
        // The event passed every check that drops it: its names are reported now (finding 2).
        foreach (var report in names) report();
        // An over-long value: cut under a live key, sent whole under a test key for the inspector to
        // show the edge's cut, and reported below with the id of the event that was kept.
        merged = Limits.CapValues(eventName, merged, test, cuts);
        if (personProperties is not null)
        {
            personProperties = personProperties with
            {
                Set = personProperties.Set is null ? null : Limits.CapValues(eventName, personProperties.Set, test, cuts),
                SetOnce = personProperties.SetOnce is null ? null : Limits.CapValues(eventName, personProperties.SetOnce, test, cuts),
            };
        }

        var sessionId = NonEmpty(person?.SessionId);
        var eventId = _runtime.NewEventId();
        var json = EventWriter.WriteEvent(
            eventName, _time.GetUtcNow(), eventId, userId, anonymousId, sessionId, merged, personProperties);
        // Over 256 KiB as UTF-8 JSON, the event is dropped here and never sent, under every key
        // — the edge's limit too: an event that large is a payload, not a fact about what a person did.
        if (json.Length > Envelope.MaxEventBytes)
        {
            Report(TogoErrorCodes.EventTooLarge,
                $"\"{eventName}\" was not sent: its JSON is {json.Length} bytes, over the {Envelope.MaxEventBytes}-byte " +
                "limit. Send only the few values a chart needs, not a whole object.",
                [eventId], eventName);
            return null;
        }
        var queued = Enqueue(new QueuedEvent(eventId, eventName, json));
        // The queue always takes the newest event (a full one evicts its oldest), so a cut is
        // reported on the event that was kept.
        if (queued is not null) ReportCuts(cuts, eventId, eventName);
        return queued;
    }

    /// <summary>
    /// Reports each cut not yet reported and records it — at report time, never at cut time, so a cut
    /// on an event that was then not sent is never counted as told (limits.ts <c>reportCuts</c>).
    /// </summary>
    private void ReportCuts(List<Cut> cuts, string eventId, string eventName)
    {
        foreach (var cut in cuts)
        {
            bool first;
            lock (_reportedCuts) first = _reportedCuts.Add(cut.Once);
            if (first) Report(cut.Code, cut.Message, [eventId], eventName, cut.Property);
        }
    }

    private List<KeyValuePair<string, object?>> WithDefaults(string eventName, IReadOnlyDictionary<string, object?>? properties)
    {
        var merged = new List<KeyValuePair<string, object?>>(_defaults);
        if (properties is null) return merged;
        foreach (var (key, value) in properties)
        {
            // A dictionary's keys are distinct, so an event key can only collide with a default:
            // looked up, never searched for (it was O(defaults × properties)).
            if (_defaultIndex.TryGetValue(key, out var index))
            {
                lock (_reportedCollisions)
                {
                    if (_reportedCollisions.Add(key))
                        Log(TogoLogLevel.Error, $"\"{eventName}\" overrides default property \"{key}\".");
                }
                // The default keeps its position and takes the event's value, as a JavaScript
                // object assignment does — which is what keeps the bytes equal to sdk-node's.
                merged[index] = new(key, value);
            }
            else
            {
                merged.Add(new(key, value));
            }
        }
        return merged;
    }

    private bool AllSupported(
        string eventName, string what, IEnumerable<KeyValuePair<string, object?>>? map, string? reportedName)
    {
        if (map is null) return true;
        foreach (var (key, value) in map)
        {
            if (EventWriter.IsSupportedValue(value)) continue;
            Report(TogoErrorCodes.PropertyValueInvalid,
                $"\"{eventName}\" {what} \"{key}\" is a {value!.GetType().Name}; a value must be a string, a bool, " +
                "a number or null, with nothing nested. The event was dropped: the edge would refuse the whole " +
                "batch it travelled in. Convert it yourself, for example a DateTime to an ISO 8601 string.",
                eventName: reportedName);
            return false;
        }
        return true;
    }

    private string? Enqueue(QueuedEvent queued)
    {
        bool added, flushNow = false, closed;
        lock (_gate)
        {
            // Checked again here, in the same lock as the add: a Track that saw the client open
            // before DisposeAsync began must not queue after its drain.
            // A client disabled meanwhile (a 401) drops it silently, as Submit does: that loss was
            // reported once, with the rest of the queue.
            if (_disabled) return null;
            closed = _closed;
            added = !closed;
            if (added)
            {
                _queue.Add(queued);
                _queueBytes += queued.Json.Length;
                // Past either bound the OLDEST goes: the newest are the
                // ones a developer debugging is looking at, and an eviction by size would drop the
                // same kinds of event every time. Reported together at the next send attempt — one
                // onError call per retry during an outage, not one per event.
                while (_queue.Count > 1 && (_queue.Count > _maxQueueSize || _queueBytes > MaxQueueBytes))
                {
                    var oldest = _queue[0];
                    _queue.RemoveAt(0);
                    _queueBytes -= oldest.Json.Length;
                    _evictedName ??= oldest.EventName;
                    _evicted.Add(oldest.EventId);
                }
                flushNow = _queue.Count >= _batchSize;
                if (!flushNow) ScheduleFlush(_flushInterval, byInterval: true);
            }
        }
        if (closed)
        {
            Report(TogoErrorCodes.ClientShutdown,
                $"\"{queued.EventName}\" was tracked after the client was disposed and was dropped.",
                eventName: queued.EventName);
            return null;
        }
        if (flushNow) _ = FlushCore(RequestTimeout, quick: false);
        return queued.EventId;
    }

    // ---- sending ---------------------------------------------------------------------------

    /// <summary>One send of the queue; a second caller while one is in flight awaits that one.</summary>
    private Task FlushCore(TimeSpan timeout, bool quick, bool force = false)
    {
        lock (_gate)
        {
            // Held: the armed timer sends when the hold ends, so it is left alone.
            if (!force && _time.GetUtcNow() < _holdUntil) return _inFlight ?? Task.CompletedTask;
            ClearTimer();
            if (_inFlight is not null) return _inFlight;
            if (_disabled || _queue.Count == 0) return Task.CompletedTask;
            _inFlight = RunSend(timeout, quick);
            return _inFlight;
        }
    }

    private async Task RunSend(TimeSpan timeout, bool quick)
    {
        // Off the caller's lock and stack, so _inFlight is assigned before this can complete —
        // and onto the thread pool, never the caller's SynchronizationContext: Task.Yield posts
        // to that context, and a caller blocked in Dispose() would never let it run.
        await Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding);
        Outcome? outcome = null;
        try
        {
            outcome = await SendOnce(timeout).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log(TogoLogLevel.Error, $"sending events failed: {ex.Message}");
        }
        finally
        {
            // The send ends and what comes next is decided under ONE hold of the gate. With two, a
            // timer firing between them found this send still in flight, cleared itself and
            // returned, and the send then ended with no timer armed: an event tracked meanwhile
            // waited for the next Track or flush.
            lock (_gate)
            {
                _inFlight = null;
                if (outcome is { } o)
                {
                    _lastOutcome = o;
                    if (o is Outcome.Retrying or Outcome.Throttled)
                    {
                        // A quick retry inside FlushAsync does not count toward the backoff: two
                        // retries a second apart are one failure.
                        if (!quick) _attempt += 1;
                        var backoff = Backoff();
                        _holdUntil = _time.GetUtcNow() + backoff;
                        ScheduleFlush(backoff);
                    }
                    else if (o == Outcome.Drained && _queue.Count > 0)
                    {
                        ScheduleFlush(TimeSpan.Zero);
                    }
                }
            }
        }
    }

    /// <summary>Report what a full queue evicted since the last report, every id in one call (D7).</summary>
    private void ReportEvicted()
    {
        List<string> lost;
        string? name;
        lock (_gate)
        {
            if (_evicted.Count == 0) return;
            lost = _evicted;
            name = _evictedName;
            _evicted = [];
            _evictedName = null;
        }
        Report(TogoErrorCodes.QueueFull,
            $"the in-memory queue was full ({_maxQueueSize} events or {MaxQueueBytes / 1024 / 1024} MiB) while the " +
            $"ingest endpoint was unreachable; the {lost.Count} oldest event(s) were dropped.",
            lost, name);
    }

    private async Task<Outcome> SendOnce(TimeSpan timeout)
    {
        ReportEvicted();
        while (true)
        {
            List<QueuedEvent> events;
            lock (_gate)
            {
                if (_queue.Count == 0 || _disabled) return Outcome.Drained;
                events = TakeBatch();
            }

            var body = EventWriter.WriteBatch(_time.GetUtcNow(), events.ConvertAll(e => e.Json), _app);
            HttpResponseMessage response;
            try
            {
                // A 307 or 308 keeps the POST and its body, so it is followed, by hand, to the same
                // host only: the write key goes where the developer pointed it and nowhere else.
                // Every other redirect comes back as itself (AllowAutoRedirect is off) and is kept.
                // One deadline for every hop, so a redirect cannot stretch a send past its budget.
                var target = _eventsUri;
                using var deadline = new CancellationTokenSource(timeout, _time);
                for (var hops = 0; ; hops++)
                {
                    using var request = new HttpRequestMessage(HttpMethod.Post, target);
                    request.Headers.TryAddWithoutValidation("X-Write-Key", _writeKey);
                    request.Content = new ByteArrayContent(body);
                    request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
                    response = await _http.SendAsync(request, deadline.Token).ConfigureAwait(false);
                    bool stopped;
                    lock (_gate) stopped = _disabled;
                    if (hops == MaxRedirects || stopped || SameHostRedirect(target, response) is not { } next) break;
                    response.Dispose();
                    target = next;
                }
            }
            catch (Exception)
            {
                Requeue(events);
                return Outcome.Retrying;
            }

            using (response)
            {
                var status = (int)response.StatusCode;
                if (status != 202 && status < 400)
                {
                    // Not the edge's answer: it says only 202, 4xx or 5xx. Another success is a proxy
                    // answering for it, and a redirect not followed above is a 301, 302 or 303 (which
                    // would turn the POST into a body-less GET), another host, or one hop too many.
                    // Read as delivered the batch would be lost with no error, so it is kept and
                    // retried, and said once, naming where a redirect points.
                    Requeue(events);
                    if (Interlocked.Exchange(ref _warnedNotTheEdge, 1) == 0)
                    {
                        var to = status is >= 300 and < 400
                            ? $" (a redirect to {response.Headers.Location?.ToString() ?? "no address"})"
                            : "";
                        Log(TogoLogLevel.Warning,
                            $"the ingest endpoint answered {status}{to}, not 202; {events.Count} event(s) are kept " +
                            "and retried. Set Endpoint to the URL that answers, not one that redirects.");
                    }
                    return Outcome.Retrying;
                }
                if (status == 429 || status >= 500)
                {
                    Requeue(events);
                    var retryAfter = RetryAfter(response.Headers.RetryAfter);
                    if (status == 429 && retryAfter is { } wait)
                    {
                        lock (_gate)
                        {
                            _attempt += 1;
                            _holdUntil = _time.GetUtcNow() + wait;
                            ClearTimer();
                            ScheduleFlush(wait);
                        }
                        return Outcome.Stopped;
                    }
                    return status == 429 ? Outcome.Throttled : Outcome.Retrying;
                }

                lock (_gate)
                {
                    _attempt = 0;
                    _holdUntil = DateTimeOffset.MinValue;
                }
                if (response.StatusCode == HttpStatusCode.Unauthorized)
                {
                    Requeue(events);
                    Disable("the write key was rejected (401). No more events will be sent. Check the key.",
                        TogoErrorCodes.WriteKeyRejected);
                    return Outcome.Stopped;
                }
                if (response.StatusCode == HttpStatusCode.RequestEntityTooLarge)
                {
                    Report(TogoErrorCodes.BatchTooLarge,
                        $"the ingest endpoint refused a batch as too large (413); {events.Count} event(s) were " +
                        "dropped. This is almost always one event with a very large property value.",
                        events.ConvertAll(e => e.EventId));
                    continue;
                }
                if (status >= 400)
                {
                    Report(TogoErrorCodes.BatchRejected,
                        $"the ingest endpoint rejected a batch ({status}); {events.Count} event(s) were dropped. " +
                        "This is a bug in TogoHq.Sdk, not in your integration.",
                        events.ConvertAll(e => e.EventId));
                    continue;
                }
                await SurfaceRejections(response, events).ConfigureAwait(false);
            }
        }
    }

    /// <summary>How many 307 or 308 redirects one upload follows before keeping the batch instead.</summary>
    private const int MaxRedirects = 3;

    /// <summary>
    /// Where a 307 or 308 points, when that is the same place: the same host and port, <c>http</c> to
    /// <c>https</c> on the default ports included, <c>https</c> to <c>http</c> never. Anything else is
    /// not followed.
    /// </summary>
    private static Uri? SameHostRedirect(Uri from, HttpResponseMessage response)
    {
        if (response.StatusCode is not (HttpStatusCode.TemporaryRedirect or HttpStatusCode.PermanentRedirect)) return null;
        if (response.Headers.Location is not { } location) return null;
        var to = location.IsAbsoluteUri ? location : new Uri(from, location);
        if (to.Scheme != Uri.UriSchemeHttps && to.Scheme != Uri.UriSchemeHttp) return null;
        if (from.Scheme == Uri.UriSchemeHttps && to.Scheme != Uri.UriSchemeHttps) return null;
        if (!string.Equals(to.Host, from.Host, StringComparison.OrdinalIgnoreCase)) return null;
        var upgrade = from.Scheme == Uri.UriSchemeHttp && from.Port == 80 && to.Scheme == Uri.UriSchemeHttps && to.Port == 443;
        return to.Port == from.Port || upgrade ? to : null;
    }

    /// <summary>
    /// Up to the batch size from the front of the queue whose JSON fits the byte budget, and
    /// always at least one, so an event too large to send alone is the only thing a 413 costs.
    /// </summary>
    private List<QueuedEvent> TakeBatch()
    {
        var bytes = 0;
        var count = 0;
        while (count < _queue.Count && count < _batchSize)
        {
            var size = _queue[count].Json.Length + 1;
            if (count > 0 && bytes + size > BatchByteBudget) break;
            bytes += size;
            count += 1;
        }
        var batch = _queue.GetRange(0, count);
        _queue.RemoveRange(0, count);
        foreach (var e in batch) _queueBytes -= e.Json.Length;
        return batch;
    }

    private void Requeue(List<QueuedEvent> events)
    {
        lock (_gate)
        {
            if (_disabled) return;
            _queue.InsertRange(0, events);
            foreach (var e in events) _queueBytes += e.Json.Length;
        }
    }

    /// <summary>Per-event refusals on a 202: those events are gone, and this log is the only notice.</summary>
    private async Task SurfaceRejections(HttpResponseMessage response, List<QueuedEvent> sent)
    {
        try
        {
            var text = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            if (string.IsNullOrEmpty(text)) return;
            using var document = JsonDocument.Parse(text);
            if (!document.RootElement.TryGetProperty("rejected", out var rejected)
                || rejected.ValueKind != JsonValueKind.Array) return;
            foreach (var refusal in rejected.EnumerateArray())
            {
                var id = refusal.TryGetProperty("eventId", out var e) ? e.GetString() : null;
                var reason = refusal.TryGetProperty("reason", out var r) ? r.GetString() : null;
                if (id is null || reason is null) continue;
                // The name, not the id, in the message, so an error tracker groups one bug's
                // events together; the id is in EventIds.
                var eventName = sent.Find(q => q.EventId == id).EventName;
                Report(reason,
                    $"\"{eventName}\" was rejected ({reason}): https://togohq.ai/docs/reference/event-diagnostics#{reason}",
                    [id], eventName);
            }
        }
        catch (Exception)
        {
            // A 202 with an unreadable body is not worth surfacing anything about.
        }
    }

    private static TimeSpan? RetryAfter(RetryConditionHeaderValue? header)
    {
        if (header?.Delta is { } delta && delta > TimeSpan.Zero) return delta;
        return null;
    }

    /// <summary>
    /// Ask the edge whether this key is live, once. A 401 disables the client; an unreachable
    /// edge disables nothing, because an outage is not a wrong key.
    /// </summary>
    private async Task VerifyCredentialAsync()
    {
        try
        {
            await Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding); // never the caller's context
            using var request = new HttpRequestMessage(HttpMethod.Get, _keyUri);
            request.Headers.TryAddWithoutValidation("X-Write-Key", _writeKey);
            using var deadline = new CancellationTokenSource(RequestTimeout, _time);
            using var response = await _http.SendAsync(request, deadline.Token).ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.Unauthorized)
            {
                Disable("the write key was rejected (401). No events will be sent. Check that it is this " +
                        "project's current write key.", TogoErrorCodes.WriteKeyRejected);
            }
        }
        catch (Exception)
        {
            // Unreachable at start-up: keep queueing, and let the sends retry.
        }
    }

    // ---- timers, state, logging ------------------------------------------------------------

    private void ScheduleFlush(TimeSpan delay, bool byInterval = false)
    {
        // Caller holds _gate.
        if (_timer is not null || _disabled) return;
        // FlushCore clears this timer itself, so the callback does nothing else.
        _timer = _time.CreateTimer(
            _ =>
            {
                if (byInterval) WarnIfServerless();
                _ = FlushCore(RequestTimeout, quick: false, force: true);
            },
            null,
            delay,
            Timeout.InfiniteTimeSpan);
    }

    /// <summary>
    /// The interval timer is about to send events no FlushAsync sent. ONE such send is normal: a
    /// function that runs past the interval and then flushes — in a finally, or through UseTogo's
    /// middleware — lets the timer fire once first. TWO in a row with no FlushAsync call between them
    /// is code that never flushes: a function returning with its events still queued, which here the
    /// process happened to survive (a local emulator, a warm instance thawed for the next call) and
    /// next time may not. Said once per client, as a log line and never through OnError, because
    /// nothing is lost yet.
    /// </summary>
    private void WarnIfServerless()
    {
        if (_serverless is null) return;
        lock (_gate)
        {
            if (_queue.Count == 0) return;
            _timerSends += 1;
            if (_warnedServerless || _timerSends < 2) return;
            _warnedServerless = true;
        }
        Log(TogoLogLevel.Warning,
            $"events were sent twice by the {_flushInterval.TotalSeconds}-second timer with no FlushAsync() " +
            $"between, in a serverless function ({_serverless} is set). The platform can freeze the function " +
            "once a handler returns, and events still queued then are lost. On Azure Functions, call UseTogo() " +
            "on the worker; anywhere else, await FlushAsync() in a finally before the handler returns.");
    }

    /// <summary>Whether a backoff or a Retry-After is still holding sends back.</summary>
    private bool Held()
    {
        lock (_gate) return _time.GetUtcNow() < _holdUntil;
    }

    private void ClearTimer()
    {
        // Caller holds _gate.
        _timer?.Dispose();
        _timer = null;
    }

    /// <summary>Exponential, capped, with jitter, so a fleet recovering from one outage does not retry in step.</summary>
    private TimeSpan Backoff()
    {
        var baseMs = Math.Max(_flushInterval.TotalMilliseconds, 1_000);
        var exponential = Math.Min(baseMs * Math.Pow(2, _attempt), MaxBackoff.TotalMilliseconds);
        return TimeSpan.FromMilliseconds(Math.Round(exponential * (0.5 + _runtime.Random() / 2)));
    }

    private void Disable(string message, string code)
    {
        List<string> lost;
        lock (_gate)
        {
            if (_disabled) return;
            _disabled = true;
            ClearTimer();
            lost = _queue.ConvertAll(e => e.EventId);
            _queue.Clear();
            _queueBytes = 0;
        }
        Report(code, lost.Count > 0 ? $"{message} {lost.Count} queued event(s) were dropped." : message, lost);
    }

    /// <summary>
    /// Log a loss, then hand it to <see cref="TogoClientOptions.OnError"/> on the thread pool,
    /// never inside the caller's <c>Track</c>. Whatever it throws is logged, never rethrown, so a
    /// broken error tracker can neither take down the caller nor stop a send.
    /// <see cref="Delivered"/> waits for calls still running.
    /// </summary>
    private void Report(
        string code,
        string message,
        IReadOnlyList<string>? eventIds = null,
        string? eventName = null,
        string? property = null)
    {
        Log(TogoLogLevel.Error, message);
        var onError = _onError;
        if (onError is null) return;
        var error = new TogoError(code, message, eventIds ?? [], eventName, property);
        var delivery = Task.Run(() =>
        {
            try
            {
                onError(error);
            }
            catch (Exception ex)
            {
                Log(TogoLogLevel.Error, $"OnError threw: {ex.GetType().Name}: {ex.Message}");
            }
        });
        lock (_deliveries) _deliveries.Add(delivery);
        // Registered after the Add, so a delivery that already finished is still removed.
        _ = delivery.ContinueWith(
            done =>
            {
                lock (_deliveries) _deliveries.Remove(done);
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }

    /// <summary>OnError calls settled, <see cref="DeliveryWait"/> passed, or the caller stopped waiting.</summary>
    private async Task Delivered(CancellationToken cancellationToken)
    {
        Task[] pending;
        lock (_deliveries) pending = [.. _deliveries];
        if (pending.Length == 0) return;
        try
        {
            await Task.WhenAll(pending).WaitAsync(DeliveryWait, _time, cancellationToken).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            // A hung error tracker: the calls keep running, and nobody waits for them.
        }
    }

    /// <summary>
    /// Where a host disposes nothing, the process gets one bounded flush on its way out. A host
    /// that disposes the client (the Functions package's container does) unregisters this first.
    /// </summary>
    private void OnProcessExit(object? sender, EventArgs e)
    {
        try
        {
            bool pending;
            lock (_gate) pending = _queue.Count > 0 && !_disabled;
            if (pending) FlushCore(RequestTimeout, quick: false, force: true).Wait(ProcessExitFlushBudget);
        }
        catch (Exception)
        {
            // The process is ending; there is nobody left to tell.
        }
    }

    private int Bounded(string name, int? value, int fallback, int min, int max)
    {
        if (value is null) return fallback;
        var clamped = Math.Clamp(value.Value, min, max);
        if (clamped != value.Value)
        {
            Log(TogoLogLevel.Warning,
                $"{name} {value} is outside {min}–{max}; using {clamped}." +
                (value < min ? " To send events at once, await FlushAsync()." : ""));
        }
        return clamped;
    }

    private TimeSpan BoundedInterval(TimeSpan? value)
    {
        if (value is null) return FlushIntervalMin;
        var clamped = value.Value < FlushIntervalMin ? FlushIntervalMin
            : value.Value > FlushIntervalMax ? FlushIntervalMax
            : value.Value;
        if (clamped != value.Value)
        {
            Log(TogoLogLevel.Warning,
                $"FlushInterval {value.Value.TotalSeconds}s is outside 10–60 seconds; using {clamped.TotalSeconds}s." +
                (value.Value < FlushIntervalMin ? " To send events at once, await FlushAsync()." : ""));
        }
        return clamped;
    }

    private void Log(TogoLogLevel level, string message)
    {
        try
        {
            _log(level, message);
        }
        catch (Exception)
        {
            // A logger that throws must not turn an analytics call into an exception.
        }
    }

    private static void DefaultLog(TogoLogLevel level, string message) => Console.Error.WriteLine($"[togo] {message}");

    /// <summary>
    /// The first serverless platform variable set, if any. Never throws, because the constructor does
    /// not: a host that refuses to read its environment gets a client without the warning.
    /// </summary>
    private static string? ServerlessVariable(TogoRuntime runtime)
    {
        try
        {
            return Array.Find(ServerlessEnvironment, name => !string.IsNullOrEmpty(runtime.Environment(name)));
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static string? NonEmpty(string? value) => string.IsNullOrEmpty(value) ? null : value;
}

/// <summary>
/// The seams tests replace: the clock and timers, the id generator, the HTTP handler and the
/// batching tuning. Internal, absent from every public type and document, and not a security
/// boundary — like <c>Symbol.for('togo.tuning')</c> in the JavaScript SDKs.
/// </summary>
internal sealed class TogoRuntime
{
    public TimeProvider Time { get; init; } = TimeProvider.System;
    public Func<string> NewEventId { get; init; } = () => Guid.NewGuid().ToString();
    public HttpMessageHandler? Handler { get; init; }
    public Func<double> Random { get; init; } = System.Random.Shared.NextDouble;
    public bool HookProcessExit { get; init; } = true;
    public int? BatchSizeOverride { get; init; }
    public TimeSpan? FlushIntervalOverride { get; init; }
    public Func<string, string?> Environment { get; init; } = System.Environment.GetEnvironmentVariable;
}
