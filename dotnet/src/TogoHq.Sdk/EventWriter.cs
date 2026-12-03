using System.Globalization;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace TogoHq.Sdk;

/// <summary>
/// The envelope, written by hand with <see cref="Utf8JsonWriter"/>. Reflection-based
/// serialisation of <c>object?</c> values breaks under trimming and Native AOT, and gives no
/// control over key order or omission. The order here is <c>sdk-node</c>'s, and an absent id is
/// left out rather than written as <c>null</c>: <c>GoldenScenarioTests</c> holds the bytes to
/// <c>../scenarios/expected/</c>.
/// </summary>
internal static class EventWriter
{
    // Relaxed: JSON.stringify writes non-ASCII and '+' as-is, and this payload is never
    // embedded in HTML, which is the only thing the default encoder's escaping is for.
    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    /// <summary><c>Date.prototype.toISOString()</c>: UTC, milliseconds, <c>Z</c>.</summary>
    public static string FormatTimestamp(DateTimeOffset value) =>
        value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    /// <summary>
    /// Whether the envelope can carry this value: a string, a boolean, a number or null. Anything
    /// else fails the edge's schema for the WHOLE batch, which carries other people's events.
    /// </summary>
    public static bool IsSupportedValue(object? value) => value switch
    {
        null or string or bool => true,
        byte or sbyte or short or ushort or int or uint or long or ulong => true,
        float or double or decimal => true,
        _ => false,
    };

    public static byte[] WriteEvent(
        string eventName,
        DateTimeOffset clientEventTs,
        string eventId,
        string? userId,
        string? anonymousId,
        string? sessionId,
        IReadOnlyList<KeyValuePair<string, object?>> properties,
        PersonOps? personProperties)
    {
        using var buffer = new MemoryStream();
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        {
            writer.WriteStartObject();
            writer.WriteString("eventName", eventName);
            writer.WriteString("clientEventTs", FormatTimestamp(clientEventTs));
            writer.WriteString("eventId", eventId);
            if (userId is not null) writer.WriteString("userId", userId);
            if (anonymousId is not null) writer.WriteString("anonymousId", anonymousId);
            if (sessionId is not null) writer.WriteString("sessionId", sessionId);
            writer.WritePropertyName("properties");
            WriteMap(writer, properties);
            writer.WriteStartObject("sdk");
            writer.WriteString("name", SdkInfo.Name);
            writer.WriteString("version", SdkInfo.Version);
            writer.WriteEndObject();
            if (personProperties is not null)
            {
                writer.WriteStartObject("personProperties");
                if (personProperties.Set is not null)
                {
                    writer.WritePropertyName("set");
                    WriteMap(writer, [.. personProperties.Set]);
                }
                if (personProperties.SetOnce is not null)
                {
                    writer.WritePropertyName("setOnce");
                    WriteMap(writer, [.. personProperties.SetOnce]);
                }
                if (personProperties.Unset is not null)
                {
                    writer.WriteStartArray("unset");
                    foreach (var key in personProperties.Unset) writer.WriteStringValue(key);
                    writer.WriteEndArray();
                }
                writer.WriteEndObject();
            }
            writer.WriteEndObject();
        }
        return buffer.ToArray();
    }

    /// <summary>A batch around events already written by <see cref="WriteEvent"/>.</summary>
    public static byte[] WriteBatch(DateTimeOffset clientSentTs, IReadOnlyList<byte[]> events, AppInfo? app = null)
    {
        using var buffer = new MemoryStream();
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        {
            // No deviceIdMode: there is no device. No sessionIdMode: the SDK has no sessions,
            // and a forwarded id's provenance is the browser's. No device either, for the first
            // reason; app only when it was given, in sdk-node's position.
            writer.WriteStartObject();
            writer.WriteNumber("envelopeVersion", Envelope.EnvelopeVersion);
            writer.WriteString("clientSentTs", FormatTimestamp(clientSentTs));
            if (app is { } given)
            {
                writer.WriteStartObject("app");
                if (given.Version is not null) writer.WriteString("version", given.Version);
                if (given.Build is not null) writer.WriteString("build", given.Build);
                writer.WriteEndObject();
            }
            writer.WriteStartArray("events");
            foreach (var json in events) writer.WriteRawValue(json, skipInputValidation: true);
            writer.WriteEndArray();
            writer.WriteEndObject();
        }
        return buffer.ToArray();
    }

    private static void WriteMap(Utf8JsonWriter writer, IReadOnlyList<KeyValuePair<string, object?>> map)
    {
        writer.WriteStartObject();
        foreach (var (key, value) in map)
        {
            writer.WritePropertyName(key);
            WriteValue(writer, value);
        }
        writer.WriteEndObject();
    }

    private static void WriteValue(Utf8JsonWriter writer, object? value)
    {
        switch (value)
        {
            case null: writer.WriteNullValue(); break;
            case string s: writer.WriteStringValue(s); break;
            case bool b: writer.WriteBooleanValue(b); break;
            case byte n: writer.WriteNumberValue(n); break;
            case sbyte n: writer.WriteNumberValue(n); break;
            case short n: writer.WriteNumberValue(n); break;
            case ushort n: writer.WriteNumberValue(n); break;
            case int n: writer.WriteNumberValue(n); break;
            case uint n: writer.WriteNumberValue(n); break;
            case long n: writer.WriteNumberValue(n); break;
            case ulong n: writer.WriteNumberValue(n); break;
            case decimal n: writer.WriteNumberValue(n); break;
            // JSON has no NaN or Infinity; JSON.stringify writes null for both, and so does this.
            case float n when !float.IsFinite(n): writer.WriteNullValue(); break;
            case float n: writer.WriteNumberValue(n); break;
            case double n when !double.IsFinite(n): writer.WriteNullValue(); break;
            case double n: writer.WriteNumberValue(n); break;
            default: writer.WriteNullValue(); break; // unreachable: IsSupportedValue gates every value
        }
    }
}

/// <summary>The batch's <c>app</c>: the customer's own release, as they passed it (../browser/src/app.ts).</summary>
internal sealed record AppInfo(string? Version, string? Build)
{
    /// <summary>
    /// The two options, each kept only when it is 1 to 64 characters, with one error for each that
    /// is not; <c>null</c> when nothing is left, so the batch carries no <c>app</c> at all.
    /// </summary>
    public static AppInfo? Read(string? version, string? build, Action<string> log)
    {
        string? Keep(string name, string? value)
        {
            if (value is null) return null;
            if (value.Length > 0 && value.Length <= Envelope.MaxAppDeviceFieldLength) return value;
            log($"{name} must be a string of 1–{Envelope.MaxAppDeviceFieldLength} characters; not sent");
            return null;
        }
        var kept = new AppInfo(Keep("AppVersion", version), Keep("AppBuild", build));
        return kept.Version is null && kept.Build is null ? null : kept;
    }
}
