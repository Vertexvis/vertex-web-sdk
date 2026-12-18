export interface PocConfig {
  streamKey?: string;
  env: 'platdev' | 'platstaging' | 'platprod';
  /** Optional host overrides, passed through to the viewer's `config` prop. */
  network?: {
    apiHost?: string;
    renderingHost?: string;
  };
}

/**
 * The stream key is given to `start.mjs` on the command line, which serves it
 * to this page from memory. No file holds it.
 */
export async function loadConfig(): Promise<PocConfig> {
  try {
    const res = await fetch('./runtime-config.json', { cache: 'no-store' });
    const type = res.headers.get('content-type') ?? '';
    if (res.ok && type.includes('json')) {
      const config = (await res.json()) as Partial<PocConfig>;
      return { ...config, env: config.env ?? 'platdev' };
    }
  } catch {
    // Served without start.mjs; the caller reports the missing key.
  }
  return { env: 'platdev' };
}
