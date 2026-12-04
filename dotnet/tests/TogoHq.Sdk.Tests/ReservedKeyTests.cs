using Xunit;
using static TogoHq.Sdk.Tests.Harness;

namespace TogoHq.Sdk.Tests;

/// <summary>
/// Reserved properties, ported from <c>../node/src/client.test.ts</c>
/// ("reserved $ property keys and the typed person properties"): a customer's <c>$</c> key is
/// dropped with a log under a live key and sent under a test key, and <c>Email</c> and
/// <c>Name</c> are written as <c>$email</c> and <c>$name</c>.
/// </summary>
public sealed class ReservedKeyTests
{
    private static int ReservedLogs(Harness h) =>
        h.Messages.Count(m => m.Contains("property_reserved", StringComparison.Ordinal));

    private static List<string> PersonProperties(Harness h) =>
        [.. h.Edge.PostedEvents.Select(e => e.GetProperty("personProperties").GetRawText())];

    [Fact]
    public async Task A_dollar_key_in_Track_and_DefaultProperties_is_dropped_under_a_live_key_logged_and_the_event_still_sent()
    {
        await using var h = new Harness(o => o.DefaultProperties = new Dictionary<string, object?> { ["$country"] = "JP" });
        Assert.NotNull(h.Client.Track("x", Props(("$os", "y"), ("plan", "pro")), User("alice")));
        Assert.NotNull(h.Client.Track("x", Props(("$os", "y")), User("alice")));
        await h.Client.FlushAsync();

        Assert.Equal(["""{"plan":"pro"}""", "{}"], h.Edge.PostedEvents.Select(e => e.GetProperty("properties").GetRawText()));
        // Once per key for the life of the client, not once per call.
        Assert.Equal(2, ReservedLogs(h));
        Assert.True(h.Logged("\"$os\" was not sent: names starting with \"$\" are reserved for Togo (property_reserved)."));
    }

    [Fact]
    public async Task A_dollar_key_is_sent_unchanged_under_a_test_key_and_still_reported()
    {
        await using var h = new Harness(o => o.WriteKey = TestKey);
        h.Client.Track("x", Props(("$os", "y"), ("plan", "pro")), User("alice"));
        h.Client.SetPersonProperties(
            new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["$email"] = "a@b.co" } }, User("alice"));
        await h.Client.FlushAsync();

        var events = h.Edge.PostedEvents;
        Assert.Equal("""{"$os":"y","plan":"pro"}""", events[0].GetProperty("properties").GetRawText());
        Assert.Equal("""{"set":{"$email":"a@b.co"}}""", events[1].GetProperty("personProperties").GetRawText());
        // Reported under every key: a test run is where a developer is watching.
        Assert.True(h.Logged("\"$os\" is sent for verify_tracking to report: names starting with \"$\" are reserved for Togo (property_reserved)."));
        Assert.True(h.Logged("(person_property_reserved)."));
        Assert.Equal(2, ReservedLogs(h));
    }

    [Fact]
    public async Task Email_and_Name_are_written_as_dollar_email_and_dollar_name_and_null_removes()
    {
        await using var h = new Harness();
        h.Client.SetPersonProperties(new PersonPropertyUpdate { Email = "a@b.co", Name = "Ada" }, User("alice"));
        h.Client.SetPersonProperties(new PersonPropertyUpdate { Name = null }, User("alice"));
        await h.Client.FlushAsync();

        Assert.Equal(
            ["""{"set":{"$email":"a@b.co","$name":"Ada"}}""", """{"set":{"$name":null}}"""],
            PersonProperties(h));
    }

    [Fact]
    public async Task The_typed_members_follow_the_customers_own_set_keys_and_survive_the_live_key_drop()
    {
        await using var h = new Harness();
        h.Client.SetPersonProperties(
            new PersonPropertyUpdate
            {
                Name = "Ada",
                Set = new Dictionary<string, object?> { ["plan"] = "pro", ["$name"] = "hand-typed" },
            },
            User("alice"));
        await h.Client.FlushAsync();

        Assert.Equal(["""{"set":{"plan":"pro","$name":"Ada"}}"""], PersonProperties(h));
        Assert.Equal(1, ReservedLogs(h));
    }

    [Fact]
    public async Task A_hand_typed_dollar_person_key_is_dropped_under_a_live_key_and_nothing_left_sends_nothing()
    {
        await using var h = new Harness();
        Assert.Null(h.Client.SetPersonProperties(
            new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["$email"] = "a@b.co" } }, User("alice")));
        h.Client.SetPersonProperties(
            new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["plan"] = "pro" }, Unset = ["$name"] },
            User("alice"));
        await h.Client.FlushAsync();

        // The given Unset stays on the wire, empty, exactly as sdk-node sends it.
        Assert.Equal(["""{"set":{"plan":"pro"},"unset":[]}"""], PersonProperties(h));
        Assert.Equal(2, ReservedLogs(h));
        // A profile's key is reported as the profile's, as verify_tracking names it under a test key.
        Assert.Equal(2, h.Messages.Count(m => m.Contains("(person_property_reserved).", StringComparison.Ordinal)));
    }

    [Fact]
    public async Task An_unassigned_Email_or_Name_is_no_change_and_an_assigned_null_is_a_removal()
    {
        // null against absent is the whole difference between "remove" and "leave alone". Through
        // SetPersonProperties, the path that also caps the property count.
        await using var h = new Harness();
        Assert.Null(h.Client.SetPersonProperties(new PersonPropertyUpdate(), User("alice")));
        Assert.NotNull(h.Client.SetPersonProperties(new PersonPropertyUpdate { Email = null }, User("alice")));
        await h.Client.FlushAsync();
        Assert.Equal(["""{"set":{"$email":null}}"""], PersonProperties(h));
    }

    [Fact]
    public async Task The_same_dollar_key_on_an_event_and_on_a_profile_is_logged_once_under_each_code()
    {
        await using var h = new Harness();
        h.Client.Track("x", Props(("$plan", "pro")), User("alice"));
        h.Client.SetPersonProperties(
            new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["$plan"] = "pro", ["plan"] = "pro" } }, User("alice"));
        await h.Client.FlushAsync();

        Assert.Single(h.Messages, m => m.Contains("(property_reserved).", StringComparison.Ordinal));
        Assert.Single(h.Messages, m => m.Contains("(person_property_reserved).", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_disabled_client_logs_nothing_about_dollar_keys()
    {
        await using var h = new Harness(o => o.WriteKey = "togo_sk_secret");
        Assert.Null(h.Client.SetPersonProperties(
            new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["$email"] = "a@b.co" } }, User("alice")));
        Assert.Equal(0, ReservedLogs(h));
    }

    [Fact]
    public async Task A_plain_email_key_in_Set_is_sent_unchanged_and_points_at_the_typed_member_once()
    {
        // TypeScript refuses Set = { email } at compile time; C# cannot, so the client says so.
        await using var h = new Harness();
        for (var i = 0; i < 2; i++)
        {
            h.Client.SetPersonProperties(
                new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["email"] = "a@b.co" } }, User("alice"));
        }
        await h.Client.FlushAsync();

        Assert.Equal(2, h.Edge.PostedEvents.Count);
        Assert.Equal("""{"set":{"email":"a@b.co"}}""", PersonProperties(h)[0]);
        Assert.Single(h.Messages, m => m.Contains("set it with PersonPropertyUpdate.Email", StringComparison.Ordinal));
    }

    private static TogoPerson User(string id) => TogoPerson.User(id);

    // Names the SDK will not send, under every key: the names the registry cannot hold.

    public static TheoryData<string, bool> ServerCorpus() => new()
    {
        // The server-side name-rules contract test's corpus, with the server's verdict.
        { "Plan Type", true },
        { "plan_type", true },
        { "planType", true },
        { "a", true },
        { "", false },
        { new string('p', 64), true },
        { new string('p', 255), true },
        { new string('p', 256), false },
        { string.Concat(Enumerable.Repeat("🙂", 127)), true },
        { string.Concat(Enumerable.Repeat("🙂", 128)), false },
        { "tab\there", false },
        { "new\nline", false },
        { "del\u007f", false },
        { "c1\u0085", false },
        { "nbsp\u00a0ok", true },
        { "ada@customer.io", false },
        { "Contact ADA@CUSTOMER.IO now", false },
        { "user@localhost", true },
        { "a@b.c", true },
        { "price@2x", true },
    };

    [Theory]
    [MemberData(nameof(ServerCorpus))]
    public void A_name_is_holdable_exactly_where_the_server_says_so(string name, bool holdable) =>
        Assert.Equal(holdable, Names.IsHoldable(name));

    [Theory]
    [InlineData("emails", false)]
    [InlineData("notEmails", true)]
    public void The_email_check_answers_the_shared_cases(string key, bool holdable)
    {
        var fixture = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(Path.GetFullPath(
            Path.Combine(VersionTests.SdkRoot(), "..", "scenarios", "fixtures", "email-cases.json"))))!;
        var texts = fixture[key]!.AsArray().Select(t => t!.GetValue<string>()).ToList();
        Assert.NotEmpty(texts);
        Assert.All(texts, text => Assert.Equal(holdable, Names.IsHoldable(text)));
    }

    [Fact]
    public async Task An_unusable_property_name_is_dropped_under_a_live_key_reported_and_the_event_still_sent()
    {
        var errors = new List<TogoError>();
        await using var h = new Harness(o => o.OnError = e => { lock (errors) errors.Add(e); });
        var longName = new string('p', 256);
        Assert.NotNull(h.Client.Track("x", Props(("plan", "pro"), ("Plan\tType", 1), ("owner ada@example.com", 2), (longName, 3)), User("alice")));
        h.Client.SetPersonProperties(
            new PersonPropertyUpdate { Set = new Dictionary<string, object?> { ["ok"] = 1, ["Plan\tType"] = 2 } }, User("alice"));
        await h.Client.FlushAsync();

        Assert.Equal("""{"plan":"pro"}""", h.Edge.PostedEvents[0].GetProperty("properties").GetRawText());
        Assert.Equal("""{"set":{"ok":1}}""", h.Edge.PostedEvents[1].GetProperty("personProperties").GetRawText());
        lock (errors)
        {
            Assert.Equal(3, errors.Count(e => e.Code == TogoErrorCodes.PropertyNameInvalid));
            Assert.Single(errors, e => e.Code == TogoErrorCodes.PersonPropertyNameInvalid);
            // The name as it can be found in code: 64 characters at most, never an address.
            Assert.Contains(errors, e => e.Property == "owner <email>");
            Assert.Contains(errors, e => e.Property == new string('p', 64));
            Assert.DoesNotContain(errors, e => e.Message.Contains("ada@example.com", StringComparison.Ordinal));
        }
        Assert.True(h.Logged("\"Plan\tType\" was not sent: a property name is 1 to 255 characters, with no control character or email address (property_name_invalid)."));
    }

    [Fact]
    public async Task An_unusable_property_name_is_sent_whole_under_a_test_key_and_still_reported()
    {
        var errors = new List<TogoError>();
        await using var h = new Harness(o =>
        {
            o.WriteKey = TestKey;
            o.OnError = e => { lock (errors) errors.Add(e); };
        });
        h.Client.Track("x", Props(("Plan\tType", 1)), User("alice"));
        h.Client.Track("x", Props(("Plan\tType", 1)), User("alice"));
        await h.Client.FlushAsync();

        Assert.All(h.Edge.PostedEvents, e => Assert.Equal("""{"Plan\tType":1}""", e.GetProperty("properties").GetRawText()));
        lock (errors) Assert.Single(errors, e => e.Code == TogoErrorCodes.PropertyNameInvalid); // once per name
        Assert.True(h.Logged("is sent for verify_tracking to report: a property name is 1 to 255 characters"));
    }

    [Fact]
    public void A_shown_name_never_holds_part_of_an_email_address_cut_at_64_characters()
    {
        // Review finding 5: cut first, the address no longer matched and "john.smith@e" leaked.
        var name = new string('n', 51) + " john.smith@example.com"; // the address crosses character 64
        var shown = Names.Shown(name);
        Assert.DoesNotContain("john.smith", shown, StringComparison.Ordinal);
        Assert.DoesNotContain("@", shown, StringComparison.Ordinal);
        Assert.True(shown.Length <= 64);
        Assert.Equal(new string('n', 51) + " <email>", shown);
        Assert.Equal(new string('p', 64), Names.Shown(new string('p', 300)));
    }
}
