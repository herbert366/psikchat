// Active OpenRouter policy: rolled back by restoring the previous reviewed release.
export const ACTIVE_TEXT_MODEL = Object.freeze({
  id: 'deepseek/deepseek-v4.1-flash-1214',
  providers: Object.freeze(['relace']),
  maxPrice: Object.freeze({ prompt: 0.12, completion: 1.10 }),
  maxTokens: 1200,
})

export function activeProviderSettings(policy) {
  return {
    only: [...policy.providers], zdr: true, data_collection: 'deny',
    allow_fallbacks: false, require_parameters: true,
    max_price: { ...policy.maxPrice, request: 0 },
  }
}
