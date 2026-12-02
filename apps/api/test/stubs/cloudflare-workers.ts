/** Lets tests import the Worker entry (its Durable Object classes) outside workerd. */
export class DurableObject<E = unknown> {
  constructor(
    readonly ctx: DurableObjectState,
    readonly env: E,
  ) {}
}
