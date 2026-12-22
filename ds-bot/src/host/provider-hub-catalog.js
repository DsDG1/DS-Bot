// Curated starting points for the DS Bot-owned provider hub. The hub never
// pre-configures anything: every entry is only a template the user chooses.
import {
  builtinPresets,
  directoryMetaOf,
  presetCompat,
  presetModelCompat,
  presetOf,
} from './provider-presets.js'

const EFFORTS_STANDARD = Object.freeze({ low: 'low', medium: 'medium', high: 'high' })

const PRESET_IDS = [
  'modelgo',
  'stepfun',
  'stepfun-cn',
  'stepfun-plan',
  'stepfun-plan-cn',
  'minimax-token-plan',
  'minimax-token-plan-cn',
  'zai-api',
  'zai-api-cn',
  'kimi-coding-global',
  'qwen',
  'qwen-cn',
  'volcengine-cn',
  'volcengine-coding-cn',
  'byteplus',
  'byteplus-coding',
  'siliconflow',
  'siliconflow-cn',
]

const CORE_PROVIDERS = [
  {
    id: 'openai',
    name: 'OpenAI',
    description: 'Official OpenAI API key',
    protocols: {
      'openai-responses': 'https://api.openai.com/v1',
      'openai-completions': 'https://api.openai.com/v1',
    },
    defaultProtocol: 'openai-responses',
    keyUrl: 'https://platform.openai.com/api-keys',
    models: [
      { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 400000, maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
      { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 400000, maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
      { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', contextWindow: 400000, maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    description: 'Claude API key',
    protocols: {
      'anthropic-messages': 'https://api.anthropic.com',
    },
    defaultProtocol: 'anthropic-messages',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    models: [
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200000, maxTokens: 32000, input: ['text', 'image'] },
    ],
  },
  {
    id: 'google',
    name: 'Google Gemini',
    description: 'Gemini API key from Google AI Studio',
    protocols: {
      'google-generative-ai': 'https://generativelanguage.googleapis.com/v1beta',
    },
    defaultProtocol: 'google-generative-ai',
    keyUrl: 'https://aistudio.google.com/apikey',
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek API',
    description: 'Official DeepSeek API key (optional, never pre-configured)',
    protocols: {
      'openai-completions': 'https://api.deepseek.com/v1',
      'anthropic-messages': 'https://api.deepseek.com/anthropic',
    },
    defaultProtocol: 'openai-completions',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 128000, maxTokens: 16384, input: ['text'], reasoningEfforts: EFFORTS_STANDARD },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 128000, maxTokens: 16384, input: ['text'], reasoningEfforts: EFFORTS_STANDARD },
    ],
  },
  {
    id: 'xai',
    name: 'SpaceXSI API',
    description: 'API key from the SpaceXSI console',
    protocols: {
      'openai-responses': 'https://api.x.ai/v1',
      'openai-completions': 'https://api.x.ai/v1',
    },
    defaultProtocol: 'openai-responses',
    keyUrl: 'https://console.x.ai',
    models: [
      { id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 256000, maxTokens: 32768, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
      { id: 'grok-4.3', name: 'Grok 4.3', contextWindow: 256000, maxTokens: 32768, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    description: 'One key for many model vendors',
    protocols: {
      'openai-completions': 'https://openrouter.ai/api/v1',
    },
    defaultProtocol: 'openai-completions',
    keyUrl: 'https://openrouter.ai/keys',
    models: [],
  },
  {
    id: 'groq',
    name: 'Groq',
    description: 'Fast hosted inference API',
    protocols: {
      'openai-completions': 'https://api.groq.com/openai/v1',
    },
    defaultProtocol: 'openai-completions',
    keyUrl: 'https://console.groq.com/keys',
    models: [],
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    description: 'Mistral platform API key',
    protocols: {
      'openai-completions': 'https://api.mistral.ai/v1',
    },
    defaultProtocol: 'openai-completions',
    keyUrl: 'https://console.mistral.ai/api-keys',
    models: [],
  },
  {
    id: 'together',
    name: 'Together AI',
    description: 'Hosted open model API',
    protocols: {
      'openai-completions': 'https://api.together.xyz/v1',
    },
    defaultProtocol: 'openai-completions',
    keyUrl: 'https://api.together.ai/settings/api-keys',
    models: [],
  },
  {
    id: 'moonshotai',
    name: 'Moonshot (Kimi)',
    description: 'Kimi API key',
    protocols: {
      'openai-completions': 'https://api.moonshot.ai/v1',
    },
    defaultProtocol: 'openai-completions',
    keyUrl: 'https://platform.moonshot.ai/console/api-keys',
    models: [
      { id: 'kimi-k3', name: 'Kimi K3', contextWindow: 262144, maxTokens: 32768, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
    ],
  },
]

function plainModel(model) {
  return {
    id: model.id,
    ...(model.name ? { name: model.name } : {}),
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
    ...(Array.isArray(model.input) ? { input: [...model.input] } : {}),
    ...(model.reasoningEfforts && typeof model.reasoningEfforts === 'object'
      ? { reasoningEfforts: { ...model.reasoningEfforts } }
      : {}),
  }
}

function fromPreset(preset) {
  const meta = directoryMetaOf(preset.id)
  const billing = meta?.billing === 'token-plan' ? 'token-plan' : meta?.billing === 'subscription' ? 'subscription' : 'api'
  const protocols = { [preset.api]: preset.baseURL }
  if (preset.baseURLs && typeof preset.baseURLs === 'object') {
    for (const [protocol, baseURL] of Object.entries(preset.baseURLs)) {
      if (typeof baseURL === 'string' && baseURL !== '') protocols[protocol] = baseURL
    }
  }
  return {
    id: preset.id,
    name: preset.name,
    description: meta?.planLabel === 'coding-plan'
      ? 'Coding plan subscription key'
      : billing === 'token-plan' ? 'Token plan subscription key' : 'API key provider',
    kind: billing === 'api' ? 'api' : 'subscription',
    billing,
    ...(meta?.planLabel ? { planLabel: meta.planLabel } : {}),
    protocols,
    defaultProtocol: preset.api,
    ...(preset.keyUrl ? { keyUrl: preset.keyUrl } : {}),
    ...(meta?.region ? { region: meta.region } : {}),
    models: Array.isArray(preset.models) ? preset.models.map(plainModel) : [],
  }
}

function buildCatalog() {
  const presetIds = new Set(PRESET_IDS)
  const fromPresets = builtinPresets().filter(preset => presetIds.has(preset.id)).map(fromPreset)
  const cores = CORE_PROVIDERS.map(entry => ({
    ...entry,
    kind: 'api',
    billing: 'api',
    models: entry.models.map(plainModel),
  }))
  const rank = new Map([
    ...cores.map((entry, index) => [entry.id, index]),
    ...fromPresets.map((entry, index) => [entry.id, cores.length + index]),
  ])
  return [...cores, ...fromPresets].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0))
}

const builtCatalog = buildCatalog()
const catalogById = new Map(builtCatalog.map(entry => [entry.id, entry]))

export const HUB_CATALOG = Object.freeze(builtCatalog.map(entry => Object.freeze({
  ...entry,
  protocols: Object.freeze({ ...entry.protocols }),
  models: Object.freeze(entry.models.map(model => Object.freeze({
    ...model,
    ...(model.input ? { input: Object.freeze([...model.input]) } : {}),
    ...(model.reasoningEfforts ? { reasoningEfforts: Object.freeze({ ...model.reasoningEfforts }) } : {}),
  }))),
})))

export const HUB_OAUTH_PLANS = Object.freeze([
  Object.freeze({
    id: 'chatgpt-plan',
    name: 'ChatGPT Plan',
    kind: 'oauth',
    billing: 'subscription',
    planLabel: 'subscription',
    description: 'Sign in with your ChatGPT account through the desktop relay.',
  }),
  Object.freeze({
    id: 'xai-plan',
    name: 'SpaceXSI Plan',
    kind: 'oauth',
    billing: 'subscription',
    planLabel: 'subscription',
    description: 'Sign in with your SpaceXSI account through OAuth.',
  }),
])

export function hubCatalogEntry(id) {
  if (typeof id !== 'string') return undefined
  const entry = catalogById.get(id)
  return entry ? HUB_CATALOG.find(item => item.id === entry.id) : undefined
}

const PROTOCOL_DEFAULT_COMPAT = Object.freeze({
  'openai-completions': Object.freeze({
    supportsDeveloperRole: false,
    supportsStore: false,
    maxTokensField: 'max_tokens',
    requiresReasoningContentOnAssistantMessages: true,
  }),
  'openai-responses': Object.freeze({
    supportsDeveloperRole: false,
  }),
})

export function hubRouteCompat(presetId, protocol, { official = false } = {}) {
  const preset = presetOf(presetId)
  const starter = official && preset ? presetCompat(preset, protocol) : undefined
  const defaults = official && (preset !== undefined || presetId === 'openai') ? undefined : PROTOCOL_DEFAULT_COMPAT[protocol]
  const merged = { ...defaults, ...starter }
  return Object.keys(merged).length > 0 ? merged : undefined
}

export function hubModelCompat(presetId, modelId, protocol, { official = true } = {}) {
  if (!official) return undefined
  const preset = presetOf(presetId)
  if (!preset || !Array.isArray(preset.models)) return undefined
  const starter = preset.models.find(model => model.id === modelId)
  const compat = starter ? presetModelCompat(starter, protocol) : undefined
  return compat && Object.keys(compat).length > 0 ? { ...compat } : undefined
}
