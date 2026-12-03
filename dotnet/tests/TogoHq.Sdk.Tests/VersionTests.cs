using System.Xml.Linq;
using Xunit;

namespace TogoHq.Sdk.Tests;

public sealed class VersionTests
{
    /// <summary>The directory holding Directory.Build.props: the SDK's root.</summary>
    internal static string SdkRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Directory.Build.props")))
            dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("Directory.Build.props not found above the test assembly");
    }

    [Fact]
    public void SdkInfo_Version_is_the_package_version()
    {
        // sdk.version on the wire must be the version NuGet serves, or a bug report names the
        // wrong release. `pnpm release:sdk:dotnet` writes both; this holds them together.
        var props = XDocument.Load(Path.Combine(SdkRoot(), "Directory.Build.props"));
        var version = props.Descendants("Version").Single().Value;
        Assert.Equal(SdkInfo.Version, version);
    }

    [Fact]
    public void The_wire_name_is_sdk_dotnet()
    {
        Assert.Equal("sdk-dotnet", SdkInfo.Name);
    }
}
