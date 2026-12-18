export type TokenPrices = {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
};
// Standard USD prices per million tokens: https://developers.openai.com/api/docs/pricing
export const openaiPrices: Record<
  string,
  { short: TokenPrices; long: TokenPrices }
> = {
  "gpt-6.3-astra": {
    short: { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 },
    long: { input: 16, cachedInput: 0.8, cacheWrite: 20, output: 60 },
  },
  "gpt-6.1-sol": {
    short: { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
    long: { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 15 },
  },
  "gpt-6.1-terra": {
    short: { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 },
    long: { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 7.5 },
  },
  "gpt-6-sol": {
    short: { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 },
    long: { input: 4, cachedInput: 0.4, cacheWrite: 5, output: 15 },
  },
  "gpt-6-luna": {
    short: { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
    long: { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 0.75 },
  },
  "gpt-5.6-luna": {
    short: { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2 },
    long: { input: 0.4, cachedInput: 0.04, cacheWrite: 0.5, output: 1.8 },
  },
  "gpt-5.6-terra": {
    short: { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 12 },
    long: { input: 4, cachedInput: 0.4, cacheWrite: 5, output: 18 },
  },
};

// Standard USD prices per million tokens: https://platform.claude.com/docs/en/about-claude/pricing
const anthropicPrices: Record<string, TokenPrices & { long?: TokenPrices }> = {
  "claude-haiku-5-5": {
    input: 0.1,
    cachedInput: 0.01,
    cacheWrite: 0.125,
    output: 0.5,
    long: { input: 0.5, cachedInput: 0.05, cacheWrite: 0.625, output: 2.5 },
  },
  "claude-opus-5-5": { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 },
  "claude-sonnet-5-5": {
    input: 2,
    cachedInput: 0.2,
    cacheWrite: 2.5,
    output: 10,
  },
};

export function anthropicPrice(model: string, inputTokens: number) {
  const price = anthropicPrices[model];
  return inputTokens > 100_000 ? (price?.long ?? price) : price;
}

// Global USD per million tokens: https://cloud.google.com/model-garden/pricing
// Implicit caching charges ordinary input rates on cache misses.
export const googlePrices: Record<string, TokenPrices> = {
  // agy's optional flash and flash_lite delegation tiers.
  "gemini-3.8-flash":
    Date.now() < Date.parse("2027-01-01T00:00:00Z")
      ? { input: 0.75, cachedInput: 0.075, cacheWrite: 0.75, output: 3.75 }
      : { input: 1.5, cachedInput: 0.15, cacheWrite: 1.5, output: 7.5 },
  "gemini-3.1-flash-lite": {
    input: 0.25,
    cachedInput: 0.025,
    cacheWrite: 0.25,
    output: 1.5,
  },
  "gemini-4-neon": {
    input: 3,
    cachedInput: 0.15,
    cacheWrite: 3,
    output: 15,
  },
  "gemini-4-hydrogen": {
    input: 1.5,
    cachedInput: 0.075,
    cacheWrite: 1.5,
    output: 7.5,
  },
  "gemini-4-carbon": { input: 4, cachedInput: 0.2, cacheWrite: 4, output: 20 },
  "gemini-4-argon": { input: 4, cachedInput: 0.2, cacheWrite: 4, output: 20 },
};
