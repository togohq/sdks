namespace TogoHq.Sdk;

/// <summary>
/// The wire format's numbers and reserved names, hand-duplicated from
/// the server's envelope schema like <c>../browser/src/envelope.ts</c> is, so this SDK
/// depends on no server code and builds on its own. A contract test on the server's side reads
/// these constants out of this file and fails the build the moment they disagree with the server. Keep each one a
/// single-line <c>public const</c> with a literal value: that is what the test parses.
/// </summary>
internal static class Envelope
{
    public const int EnvelopeVersion = 2;
    public const int MaxBatchSize = 500;
    public const int MaxBatchBytes = 5242880;
    public const int MaxEventBytes = 262144;
    public const int MaxEnvelopePropertyValueLength = 1024;
    public const int MaxEnvelopePropertiesPerEvent = 256;

    /// <summary>How many dropped names a property-count report lists before "and N more".</summary>
    public const int MaxReportedDroppedProperties = 10;
    public const int MaxEventNameLength = 255;

    /// <summary>The bound on each <c>app</c> string; the server drops one past it rather than refusing the batch.</summary>
    public const int MaxAppDeviceFieldLength = 64;

    /// <summary>The prefix the edge reads as a test key; every other prefix is live.</summary>
    public const string TestWriteKeyPrefix = "togo_pkt_";

    public const string ReservedEventPrefix = "$";
    public const string PersonPropertiesCarrierEvent = "$set_person_properties";
    public const string IdentifyEvent = "$identify";
    public const string SessionStartedEvent = "$session_started";
    public const string ExperimentEnteredEvent = "$experiment_entered";

    // The app lifecycle, sent by a mobile SDK (the iOS and Android SDKs). Never by this one: listed so a
    // hand-sent one is dropped, never stored as if a device had sent it.
    public const string AppInstalledEvent = "$app_installed";
    public const string AppUpdatedEvent = "$app_updated";
    public const string AppOpenedEvent = "$app_opened";

    // Web autocapture, sent by the browser SDK's autocapture. Listed for the same
    // reason as the app lifecycle above.
    public const string PageViewedEvent = "$page_viewed";
    public const string PageLeftEvent = "$page_left";

    /// <summary>The <c>$</c> names the server accepts: the control events and the reserved events.</summary>
    public static readonly string[] ReservedEventNames =
    [
        PersonPropertiesCarrierEvent,
        IdentifyEvent,
        SessionStartedEvent,
        ExperimentEnteredEvent,
        AppInstalledEvent,
        AppUpdatedEvent,
        AppOpenedEvent,
        PageViewedEvent,
        PageLeftEvent,
    ];

    /// <summary>
    /// The reserved person properties set through a typed member of <c>PersonPropertyUpdate</c>,
    /// never through a key, and written as their <c>$</c> names (<c>../browser/src/reserved.ts</c>
    /// <c>TYPED_PERSON_PROPERTIES</c>). A contract test on the server's side
    /// reads this line and holds it equal to the server's <c>PLATFORM_PERSON_PROPERTIES</c>.
    /// </summary>
    public static readonly string[] TypedPersonProperties = ["email", "name"];
}
