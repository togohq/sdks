/**
 * The shape a generated binding returns, hand-written.
 *
 * This is the SECOND deliberate duplication in this package, and it works the
 * same way as the first. `envelope.ts` duplicates the wire format that the
 * server's own types also define; this file duplicates the `DefinedEvent`
 * interface that Togo's TypeScript code generator emits into the customer's
 * repository. Both exist so this package depends on nothing outside itself, and
 * both are held in agreement by a contract test on the server side.
 *
 * Do not "fix" this by importing from the generator's package. The generated file is
 * self-contained on purpose — it lands in a customer repository where
 * `@togohq/*` does not exist — so there is nothing to import even if the rule
 * allowed it.
 *
 * WHY THE SHAPES CAN DIFFER AND STILL WORK. The generated `PropertyValue` is
 * `string | number | boolean`; ours additionally allows `null`, because the wire
 * format does. The generated type is therefore a subtype of ours and a
 * `DefinedEvent` from any binding is assignable to `track()`. The asymmetry is
 * the right way round: widening here can never reject a binding, where
 * narrowing here would reject bindings that are already in customer
 * repositories.
 */

/** Event property values are primitives only — no nesting, so no free-form objects. */
export type DefinedPropertyValue = string | number | boolean | null;

/**
 * What a binding returns: the payload an SDK sends, already definition-shaped.
 *
 * It is a VALUE, not a client. A binding cannot be uninitialised, which is the
 * failure mode of the stateful-wrapper design Ampli generates — and it means a
 * second language generator has to know the contract and nothing at all about
 * client lifecycle.
 */
export interface DefinedEvent {
  eventName: string;
  eventVersion: number;
  properties: Record<string, DefinedPropertyValue>;
}
