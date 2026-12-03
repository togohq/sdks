using System.Collections.Concurrent;
using System.Net;
using System.Text.Json.Nodes;
using Xunit;
using static TogoHq.Sdk.Tests.Harness;

namespace TogoHq.Sdk.Tests;

/// <summary>
/// The shared response fixture, ../scenarios/fixtures/responses.json: every answer an upload can
/// get, and the outcome every SDK owes it. The browser, Node, iOS and Android suites loop over the
/// same file. This SDK's transport answers every redirect rather than following it, so a case's
/// redirect reaches it as the redirect, and it is the client that follows a same-host 307 or 308.
/// </summary>
public sealed class ResponseFixtureTests
{
    private const string Events = "/v1/events";
    private const string Moved = "/moved/v1/events";
    private const string Elsewhere = "/elsewhere/v1/events";
    private const string OtherPort = "/other-port/v1/events";

    private static JsonNode Fixture() => JsonNode.Parse(File.ReadAllText(Path.GetFullPath(
        Path.Combine(VersionTests.SdkRoot(), "..", "scenarios", "fixtures", "responses.json"))))!;

    public static TheoryData<string> Cases()
    {
        var data = new TheoryData<string>();
        foreach (var c in Fixture()["cases"]!.AsArray()) data.Add(c!["name"]!.GetValue<string>());
        return data;
    }

    [Fact]
    public void The_fixture_has_cases_to_loop_over()
    {
        // A moved or emptied file would otherwise make every case below vanish and pass.
        Assert.True(Cases().Count >= 15, "scenarios/fixtures/responses.json has fewer than 15 cases");
        Assert.Equal(3, Fixture()["maxRedirects"]!.GetValue<int>());
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public async Task Each_answer_gets_the_outcome_every_SDK_owes_it(string name)
    {
        var c = Fixture()["cases"]!.AsArray().Single(x => x!["name"]!.GetValue<string>() == name)!;
        var response = c["response"]!;
        var expected = c["expect"]!["byTransport"]?["refuses"] ?? c["expect"]!;
        var outcome = expected["outcome"]!.GetValue<string>();
        // Twice, so "warns once" is warning once over two such answers.
        var times = outcome == "retry" ? 2 : 1;

        var errors = new ConcurrentQueue<TogoError>();
        await using var h = new Harness(o => o.OnError = errors.Enqueue);
        h.Edge.Respond = (sent, _) => Answer(h, sent, response, times);

        var id = h.Client.Track("song_played", Props(("level", 3)), TogoPerson.User("u1"))!;
        await h.Drive(h.Client.FlushAsync());
        // A 429's Retry-After and the background retry run on the clock, so run it out.
        for (var i = 0; i < 4; i++)
        {
            h.Time.Advance(TimeSpan.FromSeconds(120));
            await h.Drive(h.Client.FlushAsync());
        }

        var attempts = h.Edge.Posts.Where(p => p.Path == Events).ToList();
        Assert.Equal([id], Ids(attempts[0]));
        switch (outcome)
        {
            case "delivered":
                Assert.Single(attempts);
                Assert.Empty(errors);
                break;
            case "retry":
                // The case's answer twice, then 202, and nothing after it.
                Assert.Equal(3, attempts.Count);
                Assert.Equal([id], Ids(attempts[2]));
                Assert.Empty(errors);
                if (expected["warns"]?.GetValue<bool>() == true)
                    Assert.Single(h.Logs, l => l.Message.Contains("not 202", StringComparison.Ordinal));
                break;
            case "drop":
                Assert.Single(attempts);
                var dropped = Assert.Single(errors);
                Assert.Equal(expected["error"]!.GetValue<string>(), dropped.Code);
                Assert.Equal([id], dropped.EventIds);
                break;
            case "disable":
                // Held in memory, never sent again by this process.
                Assert.Single(attempts);
                Assert.Equal(expected["error"]!.GetValue<string>(), Assert.Single(errors).Code);
                Assert.Null(h.Client.Track("after", TogoPerson.User("u1")));
                break;
            default:
                throw new InvalidOperationException($"no outcome for \"{name}\"");
        }
    }

    private static IEnumerable<string?> Ids(SentRequest request) =>
        request.Events.Select(e => e.GetProperty("eventId").GetString());

    /// <summary>
    /// The case's answer to the first <paramref name="times"/> uploads, then 202. A redirect's target
    /// is a path of its own, so a request that followed one is told apart from a fresh upload.
    /// </summary>
    private static HttpResponseMessage Answer(Harness h, SentRequest sent, JsonNode response, int times)
    {
        if (sent.Path == Moved)
            return response["loop"]?.GetValue<bool>() == true
                ? Redirect(307, "https://in.test" + Moved)
                : Status(response["then"]!.GetValue<int>());
        if (sent.Path == Elsewhere || sent.Path == OtherPort) return Status(response["then"]!.GetValue<int>());

        if (h.Edge.Posts.Count(p => p.Path == Events) > times) return FakeEdge.Accepted();
        if (response["thrown"]?.GetValue<bool>() == true) throw new HttpRequestException("connection reset");
        if (response["redirect"] is { } redirect)
        {
            var to = response["to"]!.GetValue<string>() switch
            {
                "same-host" => "https://in.test" + Moved,
                "same-host-other-port" => "https://in.test:8443" + OtherPort,
                _ => "https://elsewhere.example" + Elsewhere,
            };
            return Redirect(redirect.GetValue<int>(), to);
        }
        var status = Status(response["status"]!.GetValue<int>());
        if (response["retryAfter"] is { } seconds)
            status.Headers.RetryAfter = new System.Net.Http.Headers.RetryConditionHeaderValue(
                TimeSpan.FromSeconds(seconds.GetValue<int>()));
        return status;
    }

    private static HttpResponseMessage Status(int status) =>
        status == 202 ? FakeEdge.Accepted() : FakeEdge.Status(status);

    private static HttpResponseMessage Redirect(int status, string location)
    {
        var response = FakeEdge.Status(status);
        response.Headers.Location = new Uri(location);
        return response;
    }
}
