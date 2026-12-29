import { describe, expect, it } from 'vitest'
import { parseRoute, replayHref } from '../src/routes'

describe('fragment routes', () => {
  it.each(['', '#/'])('opens Home for %j', (hash) => {
    expect(parseRoute(hash)).toEqual({ kind: 'home' })
  })

  it.each(['1', '2', '9007199254740993'])('preserves the exact version %s', (version) => {
    const href = replayHref('synthetic-demo', version)
    expect(href).toBe(`#/incidents/synthetic-demo?version=${version}`)
    expect(parseRoute(href)).toEqual({ kind: 'replay', id: 'synthetic-demo', version })
  })

  it('accepts a 256-character fragment and rejects a 257-character fragment', () => {
    const id = 'a'.repeat(256 - '#/incidents/?version=1'.length)
    const maxFragment = replayHref(id, '1')
    expect(maxFragment).toHaveLength(256)
    expect(parseRoute(maxFragment)).toEqual({ kind: 'replay', id, version: '1' })
    const oversizedFragment = replayHref(`${id}a`, '1')
    expect(oversizedFragment).toHaveLength(257)
    expect(parseRoute(oversizedFragment)).toEqual({ kind: 'not-found' })
  })

  it.each([
    '#/incidents/synthetic-demo',
    '#/incidents/synthetic-demo?version=01',
    '#/incidents/synthetic-demo?version=1&version=2',
    '#/incidents/synthetic-demo?version=1&debug=on',
    '#/incidents/%2e%2e?version=1',
    '#/incidents/demo%2Fother?version=1',
    '#/incidents/invalid--slug?version=1',
    '#/unknown',
  ])('rejects an invalid or unversioned route %j', (hash) => {
    expect(parseRoute(hash)).toEqual({ kind: 'not-found' })
  })
})
