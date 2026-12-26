import type { AgentConfig, PricingConfig } from '../config/schema.js';
import type { Usage } from '../providers/provider.js';

export class BudgetExceeded extends Error {}

/** One shared reservation ledger for every model attempt made for a user task. */
export class TaskBudget {
  private tokens = 0;
  private requests = 0;
  private cost = 0;
  readonly deadline?: number;
  constructor(private limits: AgentConfig['taskBudget'], private prices: PricingConfig) {
    if (limits?.durationMs) this.deadline = Date.now() + limits.durationMs;
  }

  reserve(provider: string, model: string, input: number, output: number) {
    const limits = this.limits;
    const price = this.prices[provider + ':' + model] ?? this.prices[model];
    if (limits?.requests && this.requests >= limits.requests) throw new BudgetExceeded('Task request limit reached.');
    if (limits?.tokens) output = Math.min(output, limits.tokens - this.tokens - input);
    if (limits?.cost) {
      if (!price || price.currency !== limits.currency) throw new BudgetExceeded('No matching model price for this task budget.');
      const available = (limits.cost - this.cost) * 1e6 - input * price.inputPerMillion;
      if (available < 0) throw new BudgetExceeded('Task cost limit reached.');
      if (price.outputPerMillion) output = Math.min(output, Math.floor(available / price.outputPerMillion));
    }
    if (output < 1) throw new BudgetExceeded('Insufficient task budget for another request.');
    const amount = (p: number, c: number) => price ? (p * price.inputPerMillion + c * price.outputPerMillion) / 1e6 : 0;
    this.requests++;
    this.tokens += input + output;
    this.cost += amount(input, output);
    return {
      output,
      settle: (usage?: Usage) => {
        // Missing usage (including interrupted streams) retains the reservation.
        if (!usage) return;
        this.tokens += usage.totalTokens - input - output;
        this.cost += amount(usage.promptTokens, usage.completionTokens) - amount(input, output);
      },
    };
  }
}
