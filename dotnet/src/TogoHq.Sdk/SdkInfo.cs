namespace TogoHq.Sdk;

/// <summary>What this SDK calls itself on the wire.</summary>
public static class SdkInfo
{
    /// <summary>
    /// The envelope's <c>sdk.name</c>. Wire format, and permanent once published: the
    /// curation job maps it to <c>event_source = 'server'</c>, and it lands on every row
    /// as <c>sdk_name</c>. One name everywhere: the <c>dotnet</c> directory, scope <c>sdk-dotnet</c>.
    /// </summary>
    public const string Name = "sdk-dotnet";

    /// <summary>
    /// This package's version, sent as <c>sdk.version</c>. Equal to
    /// <c>&lt;Version&gt;</c> in <c>Directory.Build.props</c> (a test holds them together),
    /// and written by <c>pnpm release:sdk:dotnet</c>.
    /// </summary>
    public const string Version = "1.0.1";
}
