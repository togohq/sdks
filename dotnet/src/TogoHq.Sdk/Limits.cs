namespace TogoHq.Sdk;

/// <summary>
/// A cut or drop to report once the event has its id and was queued: its once-only key, the
/// property as the message shows it (null for a drop, which is about many), the message and its
/// code (<c>../browser/src/limits.ts</c> <c>Cut</c>).
/// </summary>
internal readonly record struct Cut(string Once, string? Property, string Message, string Code);

/// <summary>
/// The structural caps at the call, as the JavaScript SDKs apply them
/// (<c>../browser/src/limits.ts</c>): the edge's numbers, held equal by the envelope contract.
/// Never thrown — an analytics call must not take down the code it sits in.
/// </summary>
internal static class Limits
{
    /// <summary>What a test key's report says it did, shared by both reports.</summary>
    private const string SentWhole = "sent whole for verify_tracking; Togo keeps";

    /// <summary>
    /// The names the SDK writes into a map itself — a profile write's <c>$email</c> and
    /// <c>$name</c> — which the property count always keeps: the server's
    /// <c>PLATFORM_PROPERTY_NAMES</c>, derived from the typed members.
    /// </summary>
    public static readonly string[] PlatformPropertyNames =
        [.. Envelope.TypedPersonProperties.Select(field => Envelope.ReservedEventPrefix + field)];

    /// <summary>
    /// The keys that survive the property count and the ones dropped, or <c>null</c> within it:
    /// the server's <c>keepProperties()</c>. Distinct names only — an <c>Unset</c> list
    /// may repeat one. The platform's names first, then the rest in ascending UTF-16 code-unit
    /// order (<see cref="StringComparer.Ordinal"/>, as JavaScript's <c>sort()</c>), until 256 are
    /// kept. Never insertion order: every SDK and the edge must keep the same keys.
    /// </summary>
    public static (List<string> Kept, List<string> Dropped)? KeepProperties(IEnumerable<string> keys)
    {
        var unique = keys.Distinct(StringComparer.Ordinal).ToList();
        if (unique.Count <= Envelope.MaxEnvelopePropertiesPerEvent) return null;
        var platform = unique.Where(key => PlatformPropertyNames.Contains(key, StringComparer.Ordinal)).ToList();
        var rest = unique.Where(key => !PlatformPropertyNames.Contains(key, StringComparer.Ordinal)).ToList();
        rest.Sort(StringComparer.Ordinal);
        var room = Envelope.MaxEnvelopePropertiesPerEvent - platform.Count;
        return ([.. platform, .. rest.Take(room)], rest.Skip(room).ToList());
    }

    /// <summary>
    /// A map — or the <c>Unset</c> list — over 256 keys <b>keeps the first 256 in sort order and
    /// drops the rest; the event is kept</b>: the map that crosses it is usually an object spread
    /// into the properties that no test run shows, so refusing would lose real events. Counted on the map as it goes on the wire,
    /// before the reserved and unusable-name drops, because the edge does not make those: a test
    /// key's map must be cut exactly as a live key's. <paramref name="extra"/> names keys the SDK
    /// adds after this call (a profile write's <c>$email</c>, <c>$name</c>), counted too. Every key
    /// class reports it, once per event name and map; a live key drops here, a test key sends the
    /// map whole so the edge's identical drop reaches the inspector. Returns the input when within
    /// the cap.
    /// </summary>
    public static List<KeyValuePair<string, object?>> CapCount(
        string eventName,
        List<KeyValuePair<string, object?>> values,
        bool test,
        List<Cut> cuts,
        string map = "properties",
        IReadOnlyList<string>? extra = null)
    {
        // Within the cap even counted with every extra name: the usual case allocates nothing (finding 8).
        if (values.Count + (extra?.Count ?? 0) <= Envelope.MaxEnvelopePropertiesPerEvent) return values;
        return CapCountOver(eventName, values, test, cuts, map, extra);
    }

    // Apart from CapCount so the lambda's closure, which C# allocates on entry to the method that
    // declares what it captures, is never built on the early return above.
    private static List<KeyValuePair<string, object?>> CapCountOver(
        string eventName,
        List<KeyValuePair<string, object?>> values,
        bool test,
        List<Cut> cuts,
        string map,
        IReadOnlyList<string>? extra)
    {
        var kept = Drop(eventName, values.Select(pair => pair.Key).Concat(extra ?? []), test, cuts, map);
        return kept is null ? values : values.FindAll(pair => kept.Contains(pair.Key));
    }

    /// <summary><see cref="CapCount(string, List{KeyValuePair{string, object}}, bool, List{Cut}, string, IReadOnlyList{string})"/> for the <c>Unset</c> list.</summary>
    public static List<string> CapCount(string eventName, List<string> keys, bool test, List<Cut> cuts, string map)
    {
        if (keys.Count <= Envelope.MaxEnvelopePropertiesPerEvent) return keys;
        var kept = Drop(eventName, keys, test, cuts, map);
        return kept is null ? keys : keys.FindAll(kept.Contains);
    }

    /// <summary>Reports a drop and returns the keys a live key keeps; <c>null</c> when nothing is dropped here.</summary>
    private static HashSet<string>? Drop(string eventName, IEnumerable<string> keys, bool test, List<Cut> cuts, string map)
    {
        if (KeepProperties(keys) is not { } cap) return null;
        var names = cap.Dropped.Take(Envelope.MaxReportedDroppedProperties).Select(Names.Shown).ToList();
        var more = cap.Dropped.Count - names.Count;
        cuts.Add(new Cut(
            "#" + eventName + "\n" + map,
            null,
            $"\"{eventName}\"{(map == "properties" ? "" : " " + map)} has {cap.Kept.Count + cap.Dropped.Count} properties: " +
            (test ? SentWhole : "kept") +
            $" the first {Envelope.MaxEnvelopePropertiesPerEvent} in sort order and {(test ? "drops" : "dropped")} " +
            string.Join(", ", names) +
            (more > 0 ? $" and {more} more" : "") +
            $" ({TogoErrorCodes.EnvelopePropertiesTooMany}).",
            TogoErrorCodes.EnvelopePropertiesTooMany));
        return test ? null : new HashSet<string>(cap.Kept, StringComparer.Ordinal);
    }

    /// <summary>
    /// <paramref name="value"/> cut to <see cref="Envelope.MaxEnvelopePropertyValueLength"/> UTF-16
    /// code units, never through a surrogate pair: the server's <c>truncatePropertyValue()</c>.
    /// </summary>
    public static string TruncateValue(string value)
    {
        const int end = Envelope.MaxEnvelopePropertyValueLength;
        if (value.Length <= end) return value;
        return value[..(char.IsHighSurrogate(value[end - 1]) ? end - 1 : end)];
    }

    /// <summary>
    /// A string value over 1,024 characters is <b>cut, never refused</b> — the value that crosses it is
    /// usually a real visitor's long URL that no test run shows, so refusing would lose real events: the edge cuts it
    /// to the same length and keeps the event. A live key cuts it here; a test key sends it whole, so
    /// the edge's identical cut reaches the test inspector. Every key class reports it, once per
    /// event name and key for the life of the client: collected into <paramref name="cuts"/> and
    /// reported by the caller once the event has its id and was queued. The message names the
    /// property and the value's length, never the value. Returns the map itself when nothing is over.
    /// </summary>
    public static List<KeyValuePair<string, object?>> CapValues(
        string eventName, List<KeyValuePair<string, object?>> values, bool test, List<Cut> cuts)
    {
        List<KeyValuePair<string, object?>>? output = null;
        // A map still over the property count is a test key's, sent whole: the edge drops these keys
        // before it cuts a value, so none of them is reported as cut — one loss, one report. Worked
        // out only once a long value is found, and only for a map over the cap (finding 8).
        HashSet<string>? dropped = null;
        var droppedKnown = values.Count <= Envelope.MaxEnvelopePropertiesPerEvent;
        for (var i = 0; i < values.Count; i++)
        {
            var (key, value) = values[i];
            if (value is not string s || s.Length <= Envelope.MaxEnvelopePropertyValueLength) continue;
            if (!droppedKnown)
            {
                dropped = KeepProperties(values.Select(pair => pair.Key))?.Dropped.ToHashSet(StringComparer.Ordinal);
                droppedKnown = true;
            }
            if (dropped?.Contains(key) == true) continue;
            var shown = Names.Shown(key);
            // '=' here and '#' on a drop: a cut's once-only key can never equal a drop's.
            cuts.Add(new Cut(
                "=" + eventName + "\n" + key,
                shown,
                $"\"{eventName}\" property \"{shown}\" is {s.Length} characters: " +
                (test ? SentWhole : "cut to") +
                $" its first {Envelope.MaxEnvelopePropertyValueLength} ({TogoErrorCodes.EnvelopePropertyValueTooLong}).",
                TogoErrorCodes.EnvelopePropertyValueTooLong));
            if (test) continue;
            output ??= [.. values];
            output[i] = new(key, TruncateValue(s));
        }
        return output ?? values;
    }
}
