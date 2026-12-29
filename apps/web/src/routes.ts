export type Route =
  | { kind: 'home' }
  | { kind: 'replay'; id: string; version: string }
  | { kind: 'not-found' }

export const homeHref = '#/'
export const demoHref = replayHref('synthetic-demo', '1')

export function replayHref(id: string, version: string): string {
  return `#/incidents/${encodeURIComponent(id)}?version=${encodeURIComponent(version)}`
}

export function parseRoute(hash: string): Route {
  if (hash === '' || hash === homeHref) return { kind: 'home' }
  if (hash.length > 256) return { kind: 'not-found' }

  const match = /^#\/incidents\/([a-z0-9]+(?:-[a-z0-9]+)*)\?version=([1-9][0-9]*)$/.exec(hash)
  if (!match) return { kind: 'not-found' }

  const [, id, version] = match
  return { kind: 'replay', id, version }
}
