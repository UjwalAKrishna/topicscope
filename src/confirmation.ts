import { randomBytes } from "node:crypto";

const VALID_MS = 5 * 60_000;

/**
 * The gate in front of everything that publishes. A plan is made first and gets a token. It is
 * carried out only if the token comes back in time, once, with the broker's name typed by the user.
 */
export class Confirmation<Plan> {
  #pending: {
    token: string;
    expires: number;
    phrase: string;
    plan: Plan;
  } | null = null;

  /** Replaces the plan before it: only the last one the user saw can be confirmed. */
  offer(plan: Plan, phrase: string): string {
    const token = randomBytes(16).toString("hex");
    this.#pending = { token, expires: Date.now() + VALID_MS, phrase, plan };
    return token;
  }

  /** A wrong name keeps the plan, so that a typing error can be corrected. */
  accept(token: unknown, typed: unknown): Plan {
    const pending = this.#pending;
    if (!pending || pending.token !== token || Date.now() > pending.expires) {
      throw new Error("this plan is no longer valid; make a new one");
    }
    if (
      typeof typed !== "string" ||
      typed.trim().toLowerCase() !== pending.phrase.toLowerCase()
    ) {
      throw new Error(`type ${pending.phrase} to confirm`);
    }
    this.#pending = null;
    return pending.plan;
  }

  cancel(): void {
    this.#pending = null;
  }
}
