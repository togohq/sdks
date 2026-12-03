using Microsoft.Azure.Functions.Worker.Builder;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using TogoHq.Sdk;
using TogoHq.Sdk.Functions.Worker;

var builder = FunctionsApplication.CreateBuilder(args);

// Every invocation sends what it tracked before it returns.
builder.UseTogo();

builder.Services.AddTogo((services, options) =>
{
    var config = services.GetRequiredService<IConfiguration>();
    options.WriteKey = config["TOGO_WRITE_KEY"] ?? "";
    options.Endpoint = config["TOGO_ENDPOINT"] ?? TogoClient.DefaultEndpoint;
});

builder.Build().Run();
