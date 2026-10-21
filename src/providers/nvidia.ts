import { OpenAICompatibleProvider, type OpenAICompatibleOptions } from './compatible.js';

export type NvidiaProviderOptions = Omit<OpenAICompatibleOptions, 'id' | 'name' | 'baseURL'> &
  Partial<Pick<OpenAICompatibleOptions, 'id' | 'name' | 'baseURL'>>;

/** NVIDIA NIM hosted inference, and self-hosted NIM containers. */
export class NvidiaProvider extends OpenAICompatibleProvider {
  constructor(options: NvidiaProviderOptions) {
    // Options first, defaults after: an explicit `undefined` must not erase a default.
    super({
      ...options,
      id: options.id ?? 'nvidia',
      name: options.name ?? 'NVIDIA NIM',
      baseURL: options.baseURL ?? 'https://integrate.api.nvidia.com/v1',
    });
  }
}
