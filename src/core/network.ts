/** Node ignores HTTPS_PROXY by default. Loads a proxy-aware dispatcher only when a proxy is configured. */
export async function setupProxy(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy) || env.NODE_USE_ENV_PROXY === '1') return
  const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici')
  setGlobalDispatcher(new EnvHttpProxyAgent({ allowH2: false }))
}
