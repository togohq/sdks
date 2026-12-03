using System.Text.Json;
using Xunit;
using static TogoHq.Sdk.Tests.Harness;

namespace TogoHq.Sdk.Tests;

/// <summary>What the client accepts, drops and writes: identity per call, an event with no id, <c>$</c> event names and the clamped batching options.</summary>
public sealed class ClientTests
{
    [Fact]
    public async Task Interleaved_calls_naming_different_people_carry_their_own_ids()
    {
        await using var h = new Harness();
        h.Client.Track("order_paid", TogoPerson.User("alice"));
        h.Client.Track("order_paid", TogoPerson.User("bob"));
        h.Client.Track("order_paid", TogoPerson.User("alice"));
        await h.Client.FlushAsync();

        var users = h.Edge.PostedEvents.Select(e => e.GetProperty("userId").GetString());
        Assert.Equal(["alice", "bob", "alice"], users);
    }

    [Fact]
    public async Task An_event_naming_nobody_is_dropped_and_logged()
    {
        await using var h = new Harness();
        Assert.Null(h.Client.Track("order_paid", new TogoPerson()));
        Assert.Null(h.Client.Track("order_paid", new TogoPerson(UserId: "", AnonymousId: "")));
        await h.Client.FlushAsync();

        Assert.Empty(h.Edge.Posts);
        Assert.True(h.Logged("names no person"));
    }

    [Fact]
    public async Task Nothing_is_invented_and_no_device_or_session_mode_is_sent()
    {
        await using var h = new Harness();
        h.Client.Track("order_paid", TogoPerson.User("u1"));
        h.Client.Track("order_paid", TogoPerson.Anonymous("anon_1"));
        h.Client.Track("order_paid", new TogoPerson(UserId: "u1", SessionId: "s_1"));
        await h.Client.FlushAsync();

        var batch = Assert.Single(h.Edge.Posts).Json;
        Assert.False(batch.TryGetProperty("deviceIdMode", out _));
        Assert.False(batch.TryGetProperty("sessionIdMode", out _));
        var events = h.Edge.PostedEvents;
        Assert.False(events[0].TryGetProperty("anonymousId", out _));
        Assert.False(events[0].TryGetProperty("sessionId", out _));
        Assert.False(events[1].TryGetProperty("userId", out _));
        Assert.Equal("s_1", events[2].GetProperty("sessionId").GetString());
        foreach (var e in events)
        {
            Assert.False(e.TryGetProperty("deviceId", out _));
            Assert.False(e.TryGetProperty("timezone", out _));
            Assert.False(e.TryGetProperty("page", out _));
            Assert.Equal(SdkInfo.Name, e.GetProperty("sdk").GetProperty("name").GetString());
            Assert.Equal(SdkInfo.Version, e.GetProperty("sdk").GetProperty("version").GetString());
        }
    }

    [Fact]
    public async Task Track_returns_the_eventId_it_sends()
    {
        await using var h = new Harness();
        var id = h.Client.Track("order_paid", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.Equal(id, Assert.Single(h.Edge.PostedEvents).GetProperty("eventId").GetString());
        Assert.Equal(LiveKey, h.Edge.Posts[0].WriteKey);
        Assert.Equal("/v1/events", h.Edge.Posts[0].Path);
    }

    [Fact]
    public async Task A_reserved_name_is_dropped_under_a_live_key()
    {
        await using var h = new Harness();
        Assert.Null(h.Client.Track("$order_paid", TogoPerson.User("u1")));
        await h.Client.FlushAsync();
        Assert.Empty(h.Edge.Posts);
        Assert.True(h.Logged("event_name_reserved"));
    }

    [Fact]
    public async Task A_reserved_name_is_sent_under_a_test_key_except_the_names_the_edge_accepts()
    {
        await using var h = new Harness(o => o.WriteKey = TestKey);
        Assert.NotNull(h.Client.Track("$order_paid", TogoPerson.User("u1")));
        foreach (var accepted in new[] { "$identify", "$set_person_properties", "$session_started", "$experiment_entered", "$app_installed", "$app_updated", "$app_opened" })
            Assert.Null(h.Client.Track(accepted, TogoPerson.User("u1")));
        await h.Client.FlushAsync();
        Assert.Equal("$order_paid", Assert.Single(h.Edge.PostedEvents).GetProperty("eventName").GetString());
    }

    [Fact]
    public async Task An_over_long_value_is_cut_under_a_live_key_and_reported_with_the_kept_event()
    {
        // Cut, never refused: an over-long value is usually a real visitor's long URL, and the event is kept.
        var errors = new List<TogoError>();
        await using var h = new Harness(o => o.OnError = e => { lock (errors) errors.Add(e); });
        var longValue = new string('x', 1500);
        var id = h.Client.Track("page_viewed", Props(("url", longValue), ("short", "ok")), TogoPerson.User("u1"));
        h.Client.Track("page_viewed", Props(("url", longValue)), TogoPerson.User("u1"));
        await h.Client.FlushAsync();

        var events = h.Edge.PostedEvents;
        Assert.All(events, e => Assert.Equal(new string('x', 1024), e.GetProperty("properties").GetProperty("url").GetString()));
        Assert.Equal("ok", events[0].GetProperty("properties").GetProperty("short").GetString());
        TogoError cut;
        lock (errors) cut = Assert.Single(errors); // once per event name and key
        Assert.Equal(TogoErrorCodes.EnvelopePropertyValueTooLong, cut.Code);
        Assert.Equal([id!], cut.EventIds);
        Assert.Equal("page_viewed", cut.EventName);
        Assert.Equal("url", cut.Property);
        Assert.Equal("\"page_viewed\" property \"url\" is 1500 characters: cut to its first 1024 (envelope_property_value_too_long).", cut.Message);
    }

    [Fact]
    public async Task An_over_long_value_is_sent_whole_under_a_test_key_and_still_reported()
    {
        var errors = new List<TogoError>();
        await using var h = new Harness(o =>
        {
            o.WriteKey = TestKey;
            o.OnError = e => { lock (errors) errors.Add(e); };
        });
        var longValue = new string('x', 1500);
        h.Client.Track("page_viewed", Props(("url", longValue)), TogoPerson.User("u1"));
        await h.Client.FlushAsync();

        Assert.Equal(longValue, Assert.Single(h.Edge.PostedEvents).GetProperty("properties").GetProperty("url").GetString());
        lock (errors)
            Assert.Equal("\"page_viewed\" property \"url\" is 1500 characters: sent whole for verify_tracking; Togo keeps its first 1024 (envelope_property_value_too_long).", Assert.Single(errors).Message);
    }

    [Fact]
    public async Task A_cut_never_splits_a_surrogate_pair_and_a_profile_writes_maps_are_cut_too()
    {
        await using var h = new Harness();
        var emoji = new string('a', 1023) + "😀tail"; // the pair straddles the 1,024th code unit
        h.Client.SetPersonProperties(new PersonPropertyUpdate
        {
            Set = new Dictionary<string, object?> { ["bio"] = emoji },
            SetOnce = new Dictionary<string, object?> { ["first_url"] = new string('u', 2000) },
        }, TogoPerson.User("u1"));
        await h.Client.FlushAsync();

        var ops = Assert.Single(h.Edge.PostedEvents).GetProperty("personProperties");
        Assert.Equal(new string('a', 1023), ops.GetProperty("set").GetProperty("bio").GetString());
        Assert.Equal(1024, ops.GetProperty("setOnce").GetProperty("first_url").GetString()!.Length);
        Assert.Equal(new string('a', 1023), Limits.TruncateValue(emoji));
        Assert.Equal("short", Limits.TruncateValue("short"));
    }

    [Fact]
    public async Task A_cut_is_reported_on_the_newest_event_a_full_queue_kept()
    {
        var errors = new List<TogoError>();
        await using var h = new Harness(o =>
        {
            o.MaxQueueSize = 1;
            o.OnError = e => { lock (errors) errors.Add(e); };
        });
        h.Edge.Respond = (_, _) => FakeEdge.Status(503);
        h.Client.Track("filler", TogoPerson.User("u1"));
        // A full queue drops the oldest first: the full queue evicts "filler" and keeps this one, so its cut is reported.
        Assert.NotNull(h.Client.Track("page_viewed", Props(("url", new string('x', 1500))), TogoPerson.User("u1")));
        await h.Drive(h.Client.FlushAsync());

        lock (errors)
        {
            Assert.Contains(errors, e => e.Code == TogoErrorCodes.QueueFull);
            Assert.Contains(errors, e => e.Code == TogoErrorCodes.EnvelopePropertyValueTooLong);
        }
    }

    [Fact]
    public async Task Too_many_properties_is_logged_and_sent()
    {
        await using var h = new Harness();
        var many = Enumerable.Range(0, 257).ToDictionary(i => $"p{i}", i => (object?)i);
        Assert.NotNull(h.Client.Track("order_paid", many, TogoPerson.User("u1")));
        Assert.True(h.Logged("envelope_properties_too_many"));
    }

    [Fact]
    public async Task An_unsupported_property_type_drops_that_event_alone()
    {
        await using var h = new Harness();
        Assert.Null(h.Client.Track("order_paid", Props(("at", DateTime.UtcNow)), TogoPerson.User("u1")));
        Assert.Null(h.Client.Track("order_paid", Props(("nested", new Dictionary<string, object?>())), TogoPerson.User("u1")));
        Assert.NotNull(h.Client.Track("order_paid", Props(("ok", 1)), TogoPerson.User("u1")));
        await h.Client.FlushAsync();
        Assert.Single(h.Edge.PostedEvents);
        Assert.True(h.Logged("\"at\" is a DateTime"));
    }

    [Fact]
    public async Task Every_supported_value_type_is_written_as_JSON()
    {
        await using var h = new Harness();
        h.Client.Track("typed", Props(
            ("s", "x"), ("b", true), ("i", 3), ("l", 4L), ("d", 1.5), ("f", 2.5f), ("m", 9.99m),
            ("n", null), ("nan", double.NaN)), TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        var p = Assert.Single(h.Edge.PostedEvents).GetProperty("properties");
        Assert.Equal("""{"s":"x","b":true,"i":3,"l":4,"d":1.5,"f":2.5,"m":9.99,"n":null,"nan":null}""", p.GetRawText());
    }

    [Theory]
    [InlineData(0)]
    [InlineData(256)]
    public async Task An_invalid_event_name_is_dropped(int length)
    {
        await using var h = new Harness();
        Assert.Null(h.Client.Track(new string('e', length), TogoPerson.User("u1")));
        Assert.True(h.Logged("not a valid event name (1 to 255 characters)"));
    }

    [Fact]
    public async Task An_event_name_of_255_characters_is_sent()
    {
        // The edge's limit since customer names became exact as sent (64 until 2026-11-21).
        await using var h = new Harness();
        Assert.NotNull(h.Client.Track(new string('e', 255), TogoPerson.User("u1")));
        await h.Client.FlushAsync();
        Assert.Single(h.Edge.PostedEvents);
    }

    [Fact]
    public async Task Default_properties_are_on_every_track_event_and_the_event_wins_a_collision_logged_once()
    {
        await using var h = new Harness(o => o.DefaultProperties = new Dictionary<string, object?>
        {
            ["source"] = "web_app",
            ["environment"] = "prod",
        });
        h.Client.Track("a", Props(("plan", "pro")), TogoPerson.User("u1"));
        h.Client.Track("b", Props(("source", "onboarding")), TogoPerson.User("u1"));
        h.Client.Track("c", Props(("source", "again")), TogoPerson.User("u1"));
        h.Client.SetPersonProperties(new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["plan"] = "pro" } }, TogoPerson.User("u1"));
        await h.Client.FlushAsync();

        var events = h.Edge.PostedEvents;
        Assert.Equal("""{"source":"web_app","environment":"prod","plan":"pro"}""", events[0].GetProperty("properties").GetRawText());
        Assert.Equal("""{"source":"onboarding","environment":"prod"}""", events[1].GetProperty("properties").GetRawText());
        Assert.Equal("{}", events[3].GetProperty("properties").GetRawText());
        Assert.Single(h.Messages, m => m.Contains("overrides default property \"source\"", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Person_properties_go_on_the_carrier_without_a_session()
    {
        await using var h = new Harness();
        var id = h.Client.SetPersonProperties(
            new PersonPropertyUpdate
            {
                Set = new Dictionary<string, object?> { ["plan"] = "pro" },
                SetOnce = new Dictionary<string, object?> { ["first_plan"] = "basic" },
                Unset = ["trial"],
            },
            new TogoPerson(UserId: "u1", SessionId: "s_1"));
        Assert.NotNull(id);
        Assert.Null(h.Client.SetPersonProperties(new PersonPropertyUpdate(), TogoPerson.User("u1")));
        await h.Client.FlushAsync();

        var e = Assert.Single(h.Edge.PostedEvents);
        Assert.Equal("$set_person_properties", e.GetProperty("eventName").GetString());
        Assert.False(e.TryGetProperty("sessionId", out _));
        Assert.Equal("""{"set":{"plan":"pro"},"setOnce":{"first_plan":"basic"},"unset":["trial"]}""",
            e.GetProperty("personProperties").GetRawText());
    }

    [Fact]
    public async Task Out_of_range_batching_options_are_clamped_and_logged()
    {
        await using var h = new Harness(o =>
        {
            o.BatchSize = 5;
            o.FlushInterval = TimeSpan.FromMilliseconds(500);
        });
        Assert.True(h.Logged("BatchSize 5 is outside 100–500; using 100."));
        Assert.True(h.Logged("FlushInterval 0.5s is outside 10–60 seconds; using 10s."));
        Assert.All(h.Logs, l => Assert.Equal(TogoLogLevel.Warning, l.Level));
    }

    [Fact]
    public async Task A_secret_key_sends_nothing_not_even_the_key_check()
    {
        await using var h = new Harness(o => o.WriteKey = "togo_sk_admin_123");
        Assert.Null(h.Client.Track("order_paid", TogoPerson.User("u1")));
        await h.Client.FlushAsync();
        Assert.Empty(h.Edge.All);
        Assert.True(h.Logged("SECRET key"));
    }

    [Fact]
    public async Task A_missing_key_disables_the_client()
    {
        await using var h = new Harness(o => o.WriteKey = null!);
        Assert.Null(h.Client.Track("order_paid", TogoPerson.User("u1")));
        Assert.True(h.Logged("not a write key"));
    }

    [Fact]
    public async Task Track_after_dispose_is_a_logged_no_op()
    {
        var h = new Harness();
        await h.Client.DisposeAsync();
        Assert.Null(h.Client.Track("order_paid", TogoPerson.User("u1")));
        Assert.True(h.Logged("after the client was disposed"));
    }

    [Fact]
    public async Task A_logger_that_throws_never_reaches_the_caller()
    {
        await using var h = new Harness(o => o.Log = (_, _) => throw new InvalidOperationException("boom"));
        Assert.Null(h.Client.Track("order_paid", new TogoPerson()));
        Assert.Null(h.Client.Track(null!, TogoPerson.User("u1")));
        Assert.Null(h.Client.SetPersonProperties(null!, TogoPerson.User("u1")));
        Assert.Null(h.Client.Track("order_paid", null, null!));
    }

    [Fact]
    public async Task Timestamps_are_UTC_with_milliseconds_and_a_Z()
    {
        await using var h = new Harness();
        h.Time.SetUtcNow(new DateTimeOffset(2026, 11, 12, 19, 30, 5, 7, TimeSpan.FromHours(5)));
        h.Client.Track("order_paid", TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        var e = Assert.Single(h.Edge.PostedEvents);
        Assert.Equal("2026-11-12T14:30:05.007Z", e.GetProperty("clientEventTs").GetString());
        Assert.Equal("2026-11-12T14:30:05.007Z", h.Edge.Posts[0].Json.GetProperty("clientSentTs").GetString());
        Assert.Equal(2, h.Edge.Posts[0].Json.GetProperty("envelopeVersion").GetInt32());
    }

    [Fact]
    public async Task Non_ASCII_is_written_as_JSON_stringify_writes_it()
    {
        await using var h = new Harness();
        h.Client.Track("order_paid", Props(("city", "Zürich+<1>")), TogoPerson.User("u1"));
        await h.Client.FlushAsync();
        Assert.Contains("\"city\":\"Zürich+<1>\"", h.Edge.Posts[0].Body, StringComparison.Ordinal);
        _ = JsonDocument.Parse(h.Edge.Posts[0].Body);
    }

    [Theory]
    [InlineData("in-stage.togohq.ai")]
    [InlineData("/v1")]
    [InlineData("ftp://in.togohq.ai")]
    public async Task An_Endpoint_that_is_not_an_http_URL_disables_the_client_and_never_falls_back_to_production(string endpoint)
    {
        await using var h = new Harness(o => o.Endpoint = endpoint);
        Assert.Null(h.Client.Track("order_paid", TogoPerson.User("u1")));
        await h.Client.FlushAsync();
        Assert.Empty(h.Edge.All);
        Assert.True(h.Logged($"Endpoint \"{endpoint}\" is not an http(s) URL"));
    }

    [Fact]
    public async Task A_lone_surrogate_is_sent_as_U_FFFD_instead_of_dropping_the_event()
    {
        // Utf8JsonWriter with the relaxed encoder writes a lone surrogate as U+FFFD rather than
        // throwing, so the event survives. JSON.stringify writes \ud83d instead: the one place
        // these bytes differ from sdk-node's. Pinned so an encoder change cannot drop events.
        await using var h = new Harness();
        // A value cut in the middle of an emoji, and a key with a stray low surrogate.
        var cut = "ok 😀"[..4];
        Assert.NotNull(h.Client.Track("order_paid", Props(("note", cut), ("k\uDE00", "v"), ("emoji", "😀")), TogoPerson.User("u\uD83D")));
        await h.Client.FlushAsync();

        var e = Assert.Single(h.Edge.PostedEvents);
        var properties = e.GetProperty("properties");
        Assert.Equal("ok \uFFFD", properties.GetProperty("note").GetString());
        Assert.Equal("v", properties.GetProperty("k\uFFFD").GetString());
        Assert.Equal("😀", properties.GetProperty("emoji").GetString()); // a whole pair is untouched
        Assert.Equal("u\uFFFD", e.GetProperty("userId").GetString());
    }

    // AppVersion and AppBuild, ported from sdk-node's "the batch" cases: sent once per batch as
    // `app`, never on an event, and a server SDK sends no `device`.

    [Fact]
    public async Task AppVersion_and_AppBuild_go_on_the_batch_once_never_on_an_event_and_never_a_device()
    {
        await using var h = new Harness(o =>
        {
            o.AppVersion = "2.4.0";
            o.AppBuild = "412";
        });
        h.Client.Track("order_paid", TogoPerson.User("u1"));
        h.Client.Track("order_refunded", TogoPerson.User("u2"));
        await h.Client.FlushAsync();

        var post = Assert.Single(h.Edge.Posts);
        // sdk-node's field order, so the bytes match: the app sits between clientSentTs and events.
        Assert.StartsWith("""{"envelopeVersion":2,"clientSentTs":""", post.Body);
        Assert.Contains("""Z","app":{"version":"2.4.0","build":"412"},"events":[""", post.Body);
        Assert.False(post.Json.TryGetProperty("device", out _));
        Assert.All(post.Events, e => Assert.False(e.TryGetProperty("app", out _)));
    }

    [Fact]
    public async Task No_app_is_sent_without_the_options_and_one_option_sends_only_itself()
    {
        await using var none = new Harness();
        none.Client.Track("a", TogoPerson.User("u1"));
        await none.Client.FlushAsync();
        Assert.False(Assert.Single(none.Edge.Posts).Json.TryGetProperty("app", out _));

        await using var one = new Harness(o => o.AppBuild = "412");
        one.Client.Track("a", TogoPerson.User("u1"));
        await one.Client.FlushAsync();
        Assert.Equal("""{"build":"412"}""", Assert.Single(one.Edge.Posts).Json.GetProperty("app").GetRawText());
    }

    [Fact]
    public async Task An_empty_or_over_long_app_value_is_left_out_with_one_error_and_the_events_still_go()
    {
        await using var h = new Harness(o =>
        {
            o.AppVersion = "";
            o.AppBuild = new string('b', 65);
        });
        Assert.NotNull(h.Client.Track("a", TogoPerson.User("u1")));
        await h.Client.FlushAsync();

        Assert.False(Assert.Single(h.Edge.Posts).Json.TryGetProperty("app", out _));
        Assert.True(h.Logged("AppVersion must be a string of 1–64 characters; not sent"));
        Assert.True(h.Logged("AppBuild must be a string of 1–64 characters; not sent"));

        await using var edge = new Harness(o => o.AppVersion = new string('v', 64)); // exactly the bound is kept
        edge.Client.Track("a", TogoPerson.User("u1"));
        await edge.Client.FlushAsync();
        Assert.Equal(64, Assert.Single(edge.Edge.Posts).Json.GetProperty("app").GetProperty("version").GetString()!.Length);
    }

    [Fact]
    public async Task Many_defaults_and_properties_keep_JavaScripts_order_and_each_collision_logs_once()
    {
        // Guards the O(n) rewrite of WithDefaults: a default keeps its position and
        // takes the event's value; the event's own keys follow in their order, as Object.assign does.
        var defaults = Enumerable.Range(0, 20).ToDictionary(i => $"d{i:D2}", i => (object?)$"default{i}");
        await using var h = new Harness(o => o.DefaultProperties = defaults);
        var props = new Dictionary<string, object?> { ["e0"] = 0, ["d05"] = "mine", ["e1"] = 1, ["d19"] = "also mine" };
        h.Client.Track("x", props, TogoPerson.User("u1"));
        h.Client.Track("x", props, TogoPerson.User("u1"));
        await h.Client.FlushAsync();

        var keys = h.Edge.PostedEvents[0].GetProperty("properties").EnumerateObject().Select(p => p.Name).ToList();
        Assert.Equal([.. defaults.Keys, "e0", "e1"], keys);
        var sent = h.Edge.PostedEvents[0].GetProperty("properties");
        Assert.Equal("mine", sent.GetProperty("d05").GetString());
        Assert.Equal("default6", sent.GetProperty("d06").GetString());
        Assert.Single(h.Messages, m => m.Contains("overrides default property \"d05\"", StringComparison.Ordinal));
        Assert.Single(h.Messages, m => m.Contains("overrides default property \"d19\"", StringComparison.Ordinal));
    }
}
