/**
 * The compile-time half of the contract. **A runtime test cannot express any of
 * this**, which is why it is a file `tsc` reads rather than one `vitest` runs.
 *
 * Every `@ts-expect-error` below is an assertion: if the error stops happening,
 * `tsc` fails on the unused directive. That inversion is the whole trick, and it
 * means this file must never be "fixed" by deleting a directive that started
 * failing.
 *
 * Run by `npm run type-check:call-sites` from this package's own `npm test`, so
 * it runs wherever this package does, with no outer build. It is excluded from the
 * build, because it deliberately does not compile clean on its own terms.
 */
import { init, type AutocaptureOptions, type Client, type DefinedEvent } from './index.js';

const client: Client = init({ writeKey: 'pk_test_example' });

// --- What track() accepts ---------------------------------------------------

// A name, as sent — any spelling — with or without properties: nothing has to
// be defined first, and nothing on the client throws.
client.track('Sign Up', { plan: 'pro', seats: 5, trial: false, coupon: null });
client.track('checkout_started');

// A generated binding's payload — the optional defined-events tier.
const defined: DefinedEvent = {
  eventName: 'checkout_started',
  eventVersion: 1,
  properties: { plan_tier: 'pro', seats: 5, trial: false, coupon: null },
};
client.track(defined);

// --- What track() refuses ---------------------------------------------------

// Nested property values are refused by the type in both forms: primitives
// only, enforced by the compiler rather than by review.
// @ts-expect-error — property values are primitives only, never nested
client.track('Sign Up', { shipping: { country: 'JP' } });
// @ts-expect-error — property values are primitives only, never nested
client.track({ ...defined, properties: { shipping: { country: 'JP' } } });

// A hand-rolled object is not a DefinedEvent: the generated binding is what
// fills eventVersion. Use the string form instead.
// @ts-expect-error — missing eventVersion
client.track({ eventName: 'checkout_started', properties: {} });

// --- What init() refuses ----------------------------------------------------

// The SDK owns the session, so a session id means one thing: a visit the SDK
// cut. A developer's own id is an ordinary event property; in plain JavaScript
// the option is ignored.
// @ts-expect-error — removed in 2.0
init({ writeKey: 'togo_pkt_example', sessionId: 'x' });

// @ts-expect-error — internal, deliberately absent from the public Client
client.disable('x');

// There is no getPersonId(), on purpose and permanently. `person_id` is a
// conclusion the platform draws, not a value a client may hold: it changes
// when two people are merged, so a cached copy would go stale.
// @ts-expect-error — removed rather than implemented
client.getPersonId();

// --- What setPersonProperties() accepts and refuses -------------------------

// `email` and `name` are Togo's reserved person properties, set through typed
// parameters and written as `$email`/`$name` by the SDK.
client.setPersonProperties({ email: 'ada@example.com', name: 'Ada', set: { plan: 'pro' } });
client.setPersonProperties({ email: null, setOnce: { first_plan: 'free' }, unset: ['old'] });

// A coding agent writes `set: { email }` from habit; the server would drop it as
// `person_property_reserved`, so the type refuses it first, at no runtime cost.
// @ts-expect-error — email is the typed parameter, never a key in set
client.setPersonProperties({ set: { email: 'ada@example.com' } });
// @ts-expect-error — name is the typed parameter, never a key in set
client.setPersonProperties({ set: { name: 'Ada' } });
// @ts-expect-error — nor in setOnce
client.setPersonProperties({ setOnce: { email: 'ada@example.com' } });
// @ts-expect-error — the typed fields are strings, never another property value
client.setPersonProperties({ email: 42 });

// A typed autocapture config, imported from the package entry point (code-review on PR #238).
const autocapture: AutocaptureOptions = { pageLeft: false, scrollRoot: '#main' };
init({ writeKey: 'pk_test_example', autocapture });
