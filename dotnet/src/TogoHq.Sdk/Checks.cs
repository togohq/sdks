namespace TogoHq.Sdk;

// The SDK's own checks on what a caller passes: key classes, reserved names, property names and the
// profile write's shape. Kept out of Envelope.cs, which holds only the wire format's numbers and
// names, so that the release's check that the server already accepts a new wire format — it
// refuses a release whose Envelope.cs changed since the server was last released — fires on a wire
// change and nothing else.

/// <summary>Write-key classes, judged from the prefix alone (<c>../browser/src/keys.ts</c>).</summary>
internal static class WriteKeys
{
    public static readonly string[] WritePrefixes = ["togo_pkl_", "togo_pkt_", "pk_test_", "pk_live_"];

    /// <summary>Every <c>togo_sk…</c> key (read, admin, cli) and the generic <c>sk_</c>.</summary>
    public static readonly string[] SecretPrefixes = ["togo_sk", "sk_"];

    public enum KeyClass
    {
        Write,
        Secret,
        Unknown,
    }

    public static KeyClass Classify(string? key)
    {
        if (key is null) return KeyClass.Unknown;
        foreach (var prefix in WritePrefixes)
            if (key.StartsWith(prefix, StringComparison.Ordinal)) return KeyClass.Write;
        foreach (var prefix in SecretPrefixes)
            if (key.StartsWith(prefix, StringComparison.Ordinal)) return KeyClass.Secret;
        return KeyClass.Unknown;
    }

    public static bool IsTest(string key) => key.StartsWith(Envelope.TestWriteKeyPrefix, StringComparison.Ordinal);
}

/// <summary>
/// What <c>Track</c> does with a name starting with <c>$</c> (<c>../browser/src/reserved.ts</c>).
/// A test key sends it, so the edge's refusal reaches <c>verify_tracking</c>; a live key drops
/// it here. Every name the edge accepts is dropped under both: a hand-sent one would be read as
/// our own control signal or reserved event.
/// </summary>
internal static class ReservedNames
{
    public readonly record struct Verdict(bool Send, string Message);

    public static Verdict? Check(string eventName, string writeKey)
    {
        if (!eventName.StartsWith(Envelope.ReservedEventPrefix, StringComparison.Ordinal)) return null;
        var send = Array.IndexOf(Envelope.ReservedEventNames, eventName) < 0 && WriteKeys.IsTest(writeKey);
        return new Verdict(
            send,
            $"\"{eventName}\" {(send ? "is sent for verify_tracking to report, and refused" : "was not sent")}: " +
            "\"$\" names are reserved for Togo (event_name_reserved). If another tool forwards its " +
            "events to Togo, stop it; otherwise rename the event in snake_case without the \"$\" and define it.");
    }
}

/// <summary>
/// What happens to a customer's property key starting with <c>$</c>
/// (<c>../browser/src/reserved.ts</c> <c>checkReservedKeys</c>): in a <c>Track</c> call's
/// properties, the merged <c>DefaultProperties</c>, and a profile write's <c>Set</c>,
/// <c>SetOnce</c> and <c>Unset</c>. A live key drops the key, logs it and still sends the event:
/// losing a whole event for one property's name would be dropping data to enforce a naming rule.
/// A test key sends it unchanged, so the server's <c>property_reserved</c> or
/// <c>person_property_reserved</c> reaches <c>verify_tracking</c>.
/// </summary>
/// <remarks>
/// <c>log</c> receives the message, the code a drop is reported under (or <c>null</c> for a
/// line that reports nothing), the event's name when it is an event's key, and the key. Logged once per key and code for the life of the client, which is one per process: a <c>$</c> key in
/// <c>DefaultProperties</c> would otherwise log on every call. A map or list that was given stays
/// on the wire even when nothing in it is left, as it does in <c>sdk-node</c>.
/// </remarks>
internal sealed class ReservedKeys(string writeKey, Action<string, string?, string?, string?> log)
{
    private readonly bool _test = WriteKeys.IsTest(writeKey);
    private readonly HashSet<string> _logged = new(StringComparer.Ordinal);

    /// <summary>An event's properties, or a profile write's maps: the scope of a name's code.</summary>
    public const bool Event = false;

    /// <summary>A profile write's <c>Set</c>, <c>SetOnce</c> and <c>Unset</c>.</summary>
    public const bool Person = true;

    public List<KeyValuePair<string, object?>> Filter(
        List<KeyValuePair<string, object?>> map, bool person = Event, string? eventName = null, List<Action>? deferred = null) =>
        map.FindAll(pair => Keep(pair.Key, person, eventName, deferred));

    public List<string>? Filter(IList<string>? keys, bool person = Event, List<Action>? deferred = null) =>
        keys?.Where(key => Keep(key, person, null, deferred)).ToList();

    /// <summary>
    /// A <c>$</c> name, or one the registry cannot hold (<see cref="Names"/>), is reported under every
    /// key class — a test run is where a developer is watching — dropped under a live key and sent
    /// under a test key, so <c>verify_tracking</c> reports the same code with its fix
    /// — every SDK reports these names alike, under every key. Reported once per name and code.
    /// </summary>
    /// <remarks>
    /// With <paramref name="deferred"/>, the report is queued there instead of made, and its
    /// once-only key is taken only when it runs: the caller runs them once the event has passed
    /// every check that could drop it, so a name on an event that never went is neither reported
    /// nor used up.
    /// </remarks>
    private bool Keep(string key, bool person, string? eventName, List<Action>? deferred = null)
    {
        var reserved = key.StartsWith(Envelope.ReservedEventPrefix, StringComparison.Ordinal);
        if (!reserved && Names.IsHoldable(key)) return true;
        var code = (person ? "person_property_" : "property_") + (reserved ? "reserved" : "name_invalid");
        var shown = Names.Shown(key);
        void Report()
        {
            bool first;
            lock (_logged) first = _logged.Add(code + key);
            if (!first) return;
            log($"\"{shown}\" {(_test ? "is sent for verify_tracking to report" : "was not sent")}: " +
                (reserved
                    ? "names starting with \"$\" are reserved for Togo"
                    : $"a property name is 1 to {Names.MaxLength} characters, with no control character or email address") +
                $" ({code}).",
                code, eventName, shown);
        }
        if (deferred is null) Report();
        else deferred.Add(Report);
        return _test;
    }

    /// <summary>
    /// The wire's <c>personProperties</c> (<c>toPersonOps</c>), over maps the property count has
    /// already capped at 256 properties: names checked on what is left, as sdk-node's are, then the typed
    /// members written as their <c>$</c> names, after the check so the SDK's own are never dropped —
    /// replacing a same-named key in place, else appended, as a JavaScript spread does. <c>null</c>
    /// when nothing is left to send.
    /// </summary>
    public PersonOps? ToPersonOps(
        PersonPropertyUpdate update,
        List<KeyValuePair<string, object?>>? capSet,
        List<KeyValuePair<string, object?>>? capSetOnce,
        List<string>? capUnset,
        List<Action>? deferred = null)
    {
        PlainTypedKey(update.Set, "Set");
        PlainTypedKey(update.SetOnce, "SetOnce");
        var set = capSet is null ? null : Filter(capSet, Person, null, deferred);
        if (update.HasEmail) set = With(set, Envelope.TypedPersonProperties[0], update.Email);
        if (update.HasName) set = With(set, Envelope.TypedPersonProperties[1], update.Name);
        var ops = new PersonOps(
            set,
            capSetOnce is null ? null : Filter(capSetOnce, Person, null, deferred),
            Filter(capUnset, Person, deferred));
        // An empty write sends nothing, rather than a carrier with nothing on it.
        return ops.Set is { Count: > 0 } || ops.SetOnce is { Count: > 0 } || ops.Unset is { Count: > 0 }
            ? ops
            : null;
    }

    /// <summary>
    /// <c>Set = { ["email"] = … }</c> is what a coding agent writes from habit, and the server drops
    /// it as <c>person_property_reserved</c>. TypeScript refuses it at compile time; a C#
    /// dictionary cannot, so this says so once per key and sends it unchanged, leaving the
    /// verdict to the server as the TypeScript SDKs do at run time.
    /// </summary>
    private void PlainTypedKey(IDictionary<string, object?>? map, string member)
    {
        if (map is null) return;
        foreach (var field in Envelope.TypedPersonProperties)
        {
            if (!map.ContainsKey(field)) continue;
            bool first;
            lock (_logged) first = _logged.Add(member + "." + field);
            if (first)
                log($"\"{field}\" in {member} is dropped by the server (person_property_reserved): " +
                    $"set it with PersonPropertyUpdate.{char.ToUpperInvariant(field[0])}{field[1..]}", null, null, null); // sent, not dropped: a log line only
        }
    }

    private static List<KeyValuePair<string, object?>> With(
        List<KeyValuePair<string, object?>>? set, string field, string? value)
    {
        set ??= [];
        var key = Envelope.ReservedEventPrefix + field;
        var index = set.FindIndex(pair => pair.Key == key);
        if (index >= 0) set[index] = new(key, value);
        else set.Add(new(key, value));
        return set;
    }
}

/// <summary>A profile write as it goes on the wire, every map in the order it is written.</summary>
internal sealed record PersonOps(
    List<KeyValuePair<string, object?>>? Set,
    List<KeyValuePair<string, object?>>? SetOnce,
    List<string>? Unset);
