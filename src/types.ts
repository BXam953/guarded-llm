// The provider interface. Adapters (./providers/*) are the only files that touch a vendor SDK; everything else in
// the library, and everything in your app, works with these types.

/** How sensitive the data a task sends is. The client won't send it to a provider whose data policy doesn't allow it. */
export type DataClass = 'public' | 'personal' | 'sensitive';

/** What a vendor does with request data, per its terms for API traffic. You declare it; check the vendor's current terms. */
export type DataPolicy = {
  trainsOnData: boolean;
  /** Days the vendor keeps request data; null when unknown (treated as "too long" for sensitive data). */
  retentionDays: number | null;
  region: string;
};

/** USD per million tokens. */
export type ModelPrice = { inputPerMTok: number; outputPerMTok: number };

export type GenerateRequest = {
  model: string;
  system: string;
  input: string;
  /** JSON Schema the reply must match. Providers use it to constrain output; the client still validates the reply. */
  jsonSchema: Record<string, unknown>;
  maxOutputTokens: number;
};

/** `text` is the raw JSON text. Empty text (a refusal, a cut-off reply) is fine: the client's schema check rejects it. */
export type GenerateReply = { text: string; inputTokens: number; outputTokens: number };

export interface Provider {
  readonly id: string;
  readonly dataPolicy: DataPolicy;
  /** Models this provider serves, with prices. A route naming a model missing here is refused. */
  readonly prices: Readonly<Record<string, ModelPrice>>;
  /** Throws on transport or vendor errors; the client then tries the fallback route. */
  generate(req: GenerateRequest): Promise<GenerateReply>;
}

export type PolicyLimits = {
  /** Longest vendor retention accepted for sensitive data, in days. */
  maxSensitiveRetentionDays: number;
};

export const DEFAULT_POLICY_LIMITS: PolicyLimits = { maxSensitiveRetentionDays: 30 };

/** Whether a provider's data policy allows sending this class of data. */
export function policyAllows(policy: DataPolicy, dataClass: DataClass, limits: PolicyLimits = DEFAULT_POLICY_LIMITS): boolean {
  if (dataClass === 'public') return true;
  if (policy.trainsOnData) return false;
  if (dataClass === 'personal') return true;
  return policy.retentionDays !== null && policy.retentionDays <= limits.maxSensitiveRetentionDays;
}

export function costUsd(price: ModelPrice, inputTokens: number, outputTokens: number): number {
  return (inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) / 1_000_000;
}
