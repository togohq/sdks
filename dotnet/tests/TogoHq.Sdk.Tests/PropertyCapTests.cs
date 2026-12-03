using System.Text.Json.Nodes;
using Xunit;
using static TogoHq.Sdk.Tests.Harness;

namespace TogoHq.Sdk.Tests;

/// <summary>
/// The property cap, ported from sdk-node: past 256 properties the platform's names and then the first in
/// UTF-16 order are kept, the event is kept, and the drop is reported once per event name and map.
/// </summary>
public sealed class PropertyCapTests
{
    private static IReadOnlyDictionary<string, object?> Wide(int count, string prefix = "k") =>
        Enumerable.Range(0, count).ToDictionary(i => $"{prefix}{i:D4}", i => (object?)i);

    public static TheoryData<string> FixtureCases()
    {
        var data = new TheoryData<string>();
        foreach (var c in Fixture()["cases"]!.AsArray()) data.Add(c!["name"]!.GetValue<string>());
        return data;
    }

    private static JsonNode Fixture() => JsonNode.Parse(File.ReadAllText(Path.GetFullPath(
        Path.Combine(VersionTests.SdkRoot(), "..", "scenarios", "fixtures", "property-cap.json"))))!;

    [Fact]
    public void The_shared_fixture_has_the_servers_cap_and_platform_names()
    {
        var fixture = Fixture();
        Assert.Equal(Envelope.MaxEnvelopePropertiesPerEvent, fixture["max"]!.GetValue<int>());
        Assert.Equal(Limits.PlatformPropertyNames, fixture["platform"]!.AsArray().Select(n => n!.GetValue<string>()));
        Assert.NotEmpty(FixtureCases());
    }

    [Theory]
    [MemberData(nameof(FixtureCases))]
    public void Keeps_exactly_the_keys_every_SDK_and_the_edge_keep(string name)
    {
        // ../scenarios/fixtures/property-cap.json: what the iOS and Android suites, and the
        // envelope contract against the server's keepProperties(), check their own sort against.
        var c = Fixture()["cases"]!.AsArray().Single(x => x!["name"]!.GetValue<string>() == name)!;
        var pad = c["pad"]!;
        var width = pad["width"]!.GetValue<int>();
        var keys = Enumerable.Range(0, pad["count"]!.GetValue<int>())
            .Select(i => pad["prefix"]!.GetValue<string>() + i.ToString().PadLeft(width, '0'))
            .Concat(c["keys"]!.AsArray().Select(k => k!.GetValue<string>()))
            .ToList();
        var cap = Limits.KeepProperties(keys);
        Assert.Equal(c["droppedCount"]!.GetValue<int>(), cap?.Dropped.Count ?? 0);
        Assert.Equal(c["droppedFirst"]!.AsArray().Select(k => k!.GetValue<string>()), (cap?.Dropped ?? []).Take(10));
    }

    [Fact]
    public async Task A_live_key_keeps_the_first_256_in_sort_order_sends_the_event_and_reports_once()
    {
        var errors = new List<TogoError>();
        await using var h = new Harness(o => o.OnError = e => { lock (errors) errors.Add(e); });
        var id = h.Client.Track("wide", Wide(300), TogoPerson.User("u1"));
        h.Client.Track("wide", Wide(300), TogoPerson.User("u1"));
        await h.Client.FlushAsync();

        var sent = h.Edge.PostedEvents[0].GetProperty("properties");
        Assert.Equal(256, sent.EnumerateObject().Count());
        Assert.True(sent.TryGetProperty("k0255", out _));
        Assert.False(sent.TryGetProperty("k0256", out _));
        TogoError drop;
        lock (errors) drop = Assert.Single(errors);
        Assert.Equal(TogoErrorCodes.EnvelopePropertiesTooMany, drop.Code);
        Assert.Equal([id!], drop.EventIds);
        Assert.Null(drop.Property);
        Assert.Equal(
            "\"wide\" has 300 properties: kept the first 256 in sort order and dropped k0256, k0257, k0258, k0259, " +
            "k0260, k0261, k0262, k0263, k0264, k0265 and 34 more (envelope_properties_too_many).",
            drop.Message);
    }

    [Fact]
    public async Task A_test_key_sends_the_map_whole_and_reports_the_drop_and_no_cut_on_a_dropped_key()
    {
        var errors = new List<TogoError>();
        await using var h = new Harness(o =>
        {
            o.WriteKey = TestKey;
            o.OnError = e => { lock (errors) errors.Add(e); };
        });
        var props = Wide(299).ToDictionary(p => p.Key, p => p.Value);
        props["zz_long"] = new string('x', 2000); // sorts last: the edge drops it before any cut
        h.Client.Track("wide", props, TogoPerson.User("u1"));
        await h.Client.FlushAsync();

        Assert.Equal(300, h.Edge.PostedEvents[0].GetProperty("properties").EnumerateObject().Count());
        lock (errors)
        {
            Assert.Single(errors);
            Assert.StartsWith("\"wide\" has 300 properties: sent whole for verify_tracking; Togo keeps the first 256 in sort order and drops", errors[0].Message);
        }
    }

    [Fact]
    public async Task A_profile_writes_maps_are_each_capped_and_reported_and_Email_and_Name_always_kept()
    {
        var errors = new List<TogoError>();
        await using var h = new Harness(o => o.OnError = e => { lock (errors) errors.Add(e); });
        h.Client.SetPersonProperties(new PersonPropertyUpdate
        {
            Email = "ada@example.com",
            Name = "Ada",
            // "$email" sorts before every letter, but it is kept by tier, not by sort.
            Set = Wide(300, "a").ToDictionary(p => p.Key, p => p.Value),
            SetOnce = Wide(257, "b").ToDictionary(p => p.Key, p => p.Value),
            Unset = [.. Enumerable.Range(0, 300).Select(i => $"c{i:D4}"), "c0000"],
        }, TogoPerson.User("u1"));
        await h.Client.FlushAsync();

        var ops = Assert.Single(h.Edge.PostedEvents).GetProperty("personProperties");
        var set = ops.GetProperty("set");
        Assert.Equal(256, set.EnumerateObject().Count());
        Assert.Equal("ada@example.com", set.GetProperty("$email").GetString());
        Assert.Equal("Ada", set.GetProperty("$name").GetString());
        Assert.Equal(256, ops.GetProperty("setOnce").EnumerateObject().Count());
        // 256 distinct names kept; the repeated "c0000" stays repeated, as sdk-node's filter leaves it.
        var unset = ops.GetProperty("unset").EnumerateArray().Select(e => e.GetString()).ToList();
        Assert.Equal(256, unset.Distinct().Count());
        Assert.Equal(2, unset.Count(n => n == "c0000"));
        lock (errors)
        {
            Assert.Equal(3, errors.Count(e => e.Code == TogoErrorCodes.EnvelopePropertiesTooMany));
            Assert.Contains(errors, e => e.Message.StartsWith("\"$set_person_properties\" set has 302 properties", StringComparison.Ordinal));
            Assert.Contains(errors, e => e.Message.StartsWith("\"$set_person_properties\" unset has 300 properties", StringComparison.Ordinal));
        }
    }

    [Fact]
    public void A_repeated_unset_name_counts_once()
    {
        List<string> keys = [.. Enumerable.Range(0, 256).Select(i => $"u{i}"), "u0", "u1"];
        Assert.Null(Limits.KeepProperties(keys));
    }

    [Fact]
    public void The_order_is_UTF16_code_units_never_the_culture()
    {
        // .NET's default string sort is culture-aware, which puts "_" first and "Zeta" after "m…";
        // JavaScript's sort() and the edge compare code units: "Zeta" (0x5A) < "_x" (0x5F) < "alpha".
        List<string> keys = [.. Enumerable.Range(0, 255).Select(i => $"m{i:D4}"), "alpha", "_x", "Zeta"];
        var cap = Limits.KeepProperties(keys)!.Value;
        Assert.Equal(["m0253", "m0254"], cap.Dropped);
        Assert.Contains("Zeta", cap.Kept);
    }

    [Fact]
    public void A_map_within_the_caps_costs_the_hot_path_no_allocation()
    {
        // Review finding 8: every event deduped and listed its keys twice, for nothing.
        List<KeyValuePair<string, object?>> values = [new("plan", "pro"), new("count", 3), new("ok", true)];
        List<string> unset = ["a", "b"];
        var cuts = new List<Cut>();
        void Run()
        {
            Limits.CapCount("x", values, test: false, cuts);
            Limits.CapCount("x", unset, test: false, cuts, "unset");
            Limits.CapValues("x", values, test: false, cuts);
        }
        Run(); // JIT and statics first
        var before = GC.GetAllocatedBytesForCurrentThread();
        for (var i = 0; i < 1000; i++) Run();
        Assert.Equal(0, GC.GetAllocatedBytesForCurrentThread() - before);
        Assert.Empty(cuts);
    }
}
