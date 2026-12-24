/** The provider layer: the free-API catalog, keys, the streaming chat client, live model lists and the hub. */
export {
  baseCatalog,
  CATALOG_GENERATED,
  CATALOG_SOURCE,
  customProvider,
  DEFAULT_RANK,
  EXCLUDE_PATTERNS,
  isExcludedModel,
  mergeCatalog,
  NO_AUTO_WITHOUT_KEY,
  normalizeBaseUrl,
  RANK_TABLE,
  rankOf,
  sanitizeModel,
  sanitizeProvider,
} from './catalog';
export type { CustomProviderInput, DiscoveredModels } from './catalog';

export { createKeyStore, KeyError, keyProblem, KEYS_STORAGE_KEY, MAX_KEY_LENGTH } from './keys';
export type { KeyStorage, KeyStore } from './keys';

export { createChatClient, FIRST_BYTE_MS, FLAG_MAX_COMPLETION_TOKENS, FLAG_NO_STREAM_OPTIONS, IDLE_MS } from './client';
export type { ChatClientDeps, ClientCaps, ProxyRequest, ResolvedRoute } from './client';

export { createModelCache, DiscoverError, discoverModels, MODELS_STORAGE_KEY, MODELS_TTL_MS } from './discover';
export type { CachedModels, DiscoverFailure, DiscoverOptions, ModelCache } from './discover';

export { CAPS_STORAGE_KEY, createHub, ROUTER_STORAGE_KEY } from './hub';
export type { BridgeProxy, Hub, HubDeps, HubResult, HubSettings, ProviderState } from './hub';

export type { FetchFn } from './http';
