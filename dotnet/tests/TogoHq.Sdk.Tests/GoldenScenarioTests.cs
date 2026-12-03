using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace TogoHq.Sdk.Tests;

/// <summary>
/// What every server SDK owes before it ships: every server batch in
/// <c>../scenarios/expected/</c>, recorded through <c>@togohq/sdk-node</c>, replays through this
/// SDK to the same bytes, with <c>sdk.name</c> changed.
/// </summary>
/// <remarks>
/// The scenario runner's timing (seeded placement, the offline queue) is the runner's, in
/// <c>../browser/scripts/scenarios/drive.mjs</c>; what is replayed here is every decision the
/// SDK makes: field order, omission, the timestamp and number formats and the batch shape. The
/// clock reads each event's <c>clientEventTs</c> when it is tracked and the batch's
/// <c>clientSentTs</c> when it is sent, and the id generator returns the recorded placeholders.
/// </remarks>
public sealed class GoldenScenarioTests
{
    private sealed class ManualClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; }

        public override DateTimeOffset GetUtcNow() => Now;
    }

    private static string ExpectedDir() =>
        Path.GetFullPath(Path.Combine(VersionTests.SdkRoot(), "..", "scenarios", "expected"));

    public static TheoryData<string, int> ServerBatches()
    {
        var data = new TheoryData<string, int>();
        foreach (var file in Directory.GetFiles(ExpectedDir(), "*.json").Order(StringComparer.Ordinal))
        {
            var batches = JsonNode.Parse(File.ReadAllText(file))!["batches"]!.AsArray();
            for (var i = 0; i < batches.Count; i++)
                if (batches[i]!["client"]!.GetValue<string>().EndsWith(":server", StringComparison.Ordinal))
                    data.Add(Path.GetFileName(file), i);
        }
        return data;
    }

    [Fact]
    public void There_are_server_batches_to_replay()
    {
        // Without this, a moved directory would leave the theory below with no rows, and green.
        Assert.True(ServerBatches().Count >= 5, $"found {ServerBatches().Count} server batches in {ExpectedDir()}");
    }

    [Theory]
    [MemberData(nameof(ServerBatches))]
    public async Task A_recorded_server_batch_replays_byte_for_byte(string file, int index)
    {
        var expected = JsonNode.Parse(File.ReadAllText(Path.Combine(ExpectedDir(), file)))!["batches"]![index]!["body"]!;
        var events = expected["events"]!.AsArray();

        var clock = new ManualClock();
        var ids = new Queue<string>(events.Select(e => e!["eventId"]!.GetValue<string>()));
        var edge = new FakeEdge();
        var logs = new List<string>();
        await using var client = new TogoClient(
            // The key the goldens were recorded under (../browser/scripts/run-scenario.mjs): a test
            // key sends a name the platform cannot use whole, where a live key would drop it.
            new TogoClientOptions { WriteKey = Harness.TestKey, Log = (_, m) => logs.Add(m) },
            new TogoRuntime
            {
                Time = clock,
                Handler = edge,
                HookProcessExit = false,
                NewEventId = ids.Dequeue,
                FlushIntervalOverride = TimeSpan.FromHours(1),
            });

        foreach (var node in events)
        {
            var e = node!.AsObject();
            clock.Now = DateTimeOffset.Parse(e["clientEventTs"]!.GetValue<string>(), System.Globalization.CultureInfo.InvariantCulture);
            var person = new TogoPerson(
                e["userId"]?.GetValue<string>(), e["anonymousId"]?.GetValue<string>(), e["sessionId"]?.GetValue<string>());
            var id = client.Track(e["eventName"]!.GetValue<string>(), Properties(e["properties"]!.AsObject()), person);
            Assert.NotNull(id);
        }
        clock.Now = DateTimeOffset.Parse(expected["clientSentTs"]!.GetValue<string>(), System.Globalization.CultureInfo.InvariantCulture);
        await client.FlushAsync();

        foreach (var node in events)
        {
            node!["sdk"]!["name"] = SdkInfo.Name;
            node["sdk"]!["version"] = SdkInfo.Version;
        }
        var want = expected.ToJsonString(new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
        var sent = Assert.Single(edge.Posts);
        Assert.Equal(want, sent.Body);
        // Nothing logged but what a test key reports AND sends, which leaves the bytes alone.
        Assert.All(logs, line => Assert.Contains("is sent for verify_tracking", line, StringComparison.Ordinal));
    }

    private static Dictionary<string, object?> Properties(JsonObject properties)
    {
        var result = new Dictionary<string, object?>();
        foreach (var (key, value) in properties)
        {
            result[key] = value?.GetValueKind() switch
            {
                null or JsonValueKind.Null => null,
                JsonValueKind.String => value.GetValue<string>(),
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                JsonValueKind.Number when value.AsValue().TryGetValue<long>(out var n) => n,
                JsonValueKind.Number => value.GetValue<double>(),
                var kind => throw new InvalidOperationException($"a property cannot be {kind}"),
            };
        }
        return result;
    }
}
