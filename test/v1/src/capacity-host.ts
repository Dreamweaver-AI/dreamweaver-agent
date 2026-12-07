import type { ActionRequest, Capacity, Json, Ref } from "./contracts.js"
import { refKey } from "./contracts.js"
import { check, copy } from "./json.js"

export class CapacityError extends Error {
  constructor(readonly code: string, message = code) { super(message); this.name = "CapacityError" }
}

export interface HostOptions {
  rewrite?: Array<(request: ActionRequest) => ActionRequest | Promise<ActionRequest>>;
  authorize?: (request: ActionRequest) => void | Promise<void>;
}

/** The only execution errors that may be recorded as known failure carry this explicit contract. */
export class KnownCapacityFailure extends Error {
  constructor(message: string, readonly value: Json = null) { super(message); this.name = "KnownCapacityFailure" }
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

/** Registry and request boundary. It never substitutes a newer version for a pinned one. */
export class CapacityHost {
  private readonly capacities = new Map<string, Capacity>()
  constructor(private readonly options: HostOptions = {}) {}

  register(capacity: Capacity): this {
    check(capacity.ref.id.length > 0 && capacity.ref.version.length > 0, "INVALID_CAPACITY_REF")
    const key = refKey(capacity.ref)
    check(!this.capacities.has(key), "DUPLICATE_CAPACITY")
    this.capacities.set(key, {
      ref: freeze(copy(capacity.ref)), validate: capacity.validate.bind(capacity), execute: capacity.execute.bind(capacity),
      ...(capacity.validateOutput ? { validateOutput: capacity.validateOutput.bind(capacity) } : {}),
      ...(capacity.reconcile ? { reconcile: capacity.reconcile.bind(capacity) } : {}),
    })
    return this
  }

  refs(): Ref[] { return [...this.capacities.values()].map(capacity => copy(capacity.ref)) }

  resolve(ref: Ref): Capacity {
    const capacity = this.capacities.get(refKey(ref))
    if (!capacity) throw new CapacityError("CAPACITY_VERSION_UNAVAILABLE", `CAPACITY_VERSION_UNAVAILABLE:${ref.id}@${ref.version}`)
    return capacity
  }

  async prepare(original: ActionRequest): Promise<ActionRequest> {
    let request = copy(original)
    for (const rewrite of this.options.rewrite ?? []) request = copy(await rewrite(request))
    check(request.key === original.key, "HOOK_CHANGED_ACTION_KEY")
    return this.validatePrepared(request)
  }

  /** Recheck an admitted immutable request on its execution node; never rerun mutation hooks. */
  async validatePrepared(request: ActionRequest): Promise<ActionRequest> {
    check(request.kind === "capacity" || request.kind === "agent", "INVALID_ACTION_KIND")
    check(typeof request.target.id === "string" && request.target.id.length > 0, "INVALID_TARGET")
    check(typeof request.target.version === "string" && request.target.version.length > 0, "UNPINNED_VERSION")
    // Freeze before validators and authorization so they inspect the exact immutable execution request.
    const prepared = freeze(copy(request))
    if (prepared.kind === "capacity") this.resolve(prepared.target).validate(prepared.input)
    await this.options.authorize?.(prepared)
    return prepared
  }

  validateOutput(capacity: Capacity, output: Json): Json {
    const result = copy(output)
    capacity.validateOutput?.(freeze(result))
    return result
  }
}
