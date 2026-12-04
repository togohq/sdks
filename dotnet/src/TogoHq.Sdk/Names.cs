using System.Text.RegularExpressions;

namespace TogoHq.Sdk;

/// <summary>
/// The name rule every SDK applies alike: a customer's property name is the exact string sent —
/// stored, shown and queried as sent, with no derived slug — so the only names refused are the
/// ones the registry cannot hold — empty, over <see cref="MaxLength"/>, with a control character
/// or an email address. The server's <c>nameProblem()</c>, copied so this SDK depends on no server
/// code, and held equal to it by a contract test on the server's side, which reads this file:
/// keep each constant a single line.
/// </summary>
internal static class Names
{
    /// <summary>The longest name, in UTF-16 code units, as JavaScript's <c>.length</c> counts.</summary>
    public const int MaxLength = 255;

    /// <summary>
    /// <c>local@domain.tld</c>, unless what follows the <c>@</c> is one label and a file extension:
    /// <c>button@2x.png</c> is a file. Held to <c>fixtures/email-cases.json</c> in the shared
    /// scenarios, as every SDK's own version is.
    /// </summary>
    public const string EmailPattern =
        @"[^\s@<>()[\]"",;:]+@" +
        @"(?![^\s@<>()[\]"",;:.]+\.(?:png|jpg|jpeg|gif|webp|svg|mp3|mp4|wav|ogg|ttf|otf|json|xml|txt|html|css|js|lua|pdf)" +
        @"(?![a-z0-9-]|\.[a-z0-9]))" +
        @"[^\s@<>()[\]"",;:]+\.[a-z]{2,}";

    /// <summary>The longest part of a name a log line or a report shows: enough to search for.</summary>
    private const int ShownLength = 64;

    private static readonly Regex Email = new(EmailPattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    /// <summary>Whether the registry can hold this name: the server's <c>nameProblem() === undefined</c>.</summary>
    public static bool IsHoldable(string name)
    {
        if (name.Length == 0 || name.Length > MaxLength) return false;
        foreach (var c in name)
        {
            // C0, DEL and C1: the server's NAME_CONTROL_CHARACTER.
            if (c <= 0x1F || (c >= 0x7F && c <= 0x9F)) return false;
        }
        return !Email.IsMatch(name);
    }

    /// <summary>
    /// A name as a report shows it: an email address in it replaced, then its first 64 characters.
    /// In that order: cut first, an address crossing the 64th character no longer matches and its
    /// head (<c>john.smith@e</c>) would reach the log and the customer's error tracker (review
    /// finding 5). The JavaScript SDKs cut first; this SDK deliberately does not.
    /// </summary>
    public static string Shown(string name)
    {
        var redacted = Email.Replace(name, "<email>");
        return redacted.Length > ShownLength ? redacted[..ShownLength] : redacted;
    }
}
