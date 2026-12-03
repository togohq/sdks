using System.Net;
using Microsoft.Azure.Functions.Worker;
using Microsoft.Azure.Functions.Worker.Http;
using TogoHq.Sdk;

namespace TogoSample.Functions;

/// <summary>
/// What a payment webhook does: confirm the purchase on the server and record it about the
/// user the purchase belongs to. POST /api/purchase?userId=u_1&amp;plan=premium
/// </summary>
public sealed class PurchaseFunction(ITogoClient togo)
{
    [Function("purchase")]
    public async Task<HttpResponseData> Run(
        [HttpTrigger(AuthorizationLevel.Anonymous, "post", Route = "purchase")] HttpRequestData request)
    {
        var query = System.Web.HttpUtility.ParseQueryString(request.Url.Query);
        var userId = query["userId"];
        if (string.IsNullOrEmpty(userId))
        {
            var bad = request.CreateResponse(HttpStatusCode.BadRequest);
            await bad.WriteStringAsync("pass ?userId=");
            return bad;
        }

        var eventId = togo.Track(
            "subscription_started",
            new Dictionary<string, object?>
            {
                ["plan_id"] = query["plan"] ?? "premium",
                ["billing_period"] = "annual",
                ["amount_minor"] = 5999,
                ["currency"] = "USD",
                ["is_trial_conversion"] = false,
            },
            TogoPerson.User(userId));

        // No FlushAsync here: UseTogo()'s middleware sends it before the invocation returns.
        var response = request.CreateResponse(HttpStatusCode.OK);
        await response.WriteStringAsync(eventId is null ? "not queued; see the log" : $"queued {eventId}");
        return response;
    }
}
