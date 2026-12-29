import { useEffect, useRef, useSyncExternalStore } from 'react'
import { demoHref, homeHref, parseRoute } from './routes'
import type { Route } from './routes'
import { ThemePicker } from './ThemePicker'

const repositoryHref = 'https://github.com/takurot/aegis-flow'
const titles = {
  home: 'Aegis Flow Lab',
  replay: 'Incident Replay · Aegis Flow Lab',
  'not-found': 'Page not found · Aegis Flow Lab',
}

function readHash() {
  return window.location.hash
}

function subscribe(callback: () => void) {
  window.addEventListener('hashchange', callback)
  return () => window.removeEventListener('hashchange', callback)
}

function Home() {
  return (
    <div className="home-grid">
      <div className="hero">
        <h1>Replay lending decisions.</h1>
        <p>Explore how a proposed borrowing control changes decisions in a fictional incident.</p>
        <a className="primary-link" href={demoHref}>Try demo</a>
      </div>
      <section className="comparison" aria-labelledby="comparison-heading">
        <h2 id="comparison-heading">Two ways to run the same scenario</h2>
        <dl>
          <div>
            <dt>Baseline</dt>
            <dd>Use the modeled market rules.</dd>
          </div>
          <div>
            <dt>Protected</dt>
            <dd>Apply the proposed borrowing control.</dd>
          </div>
        </dl>
        <p>Comparisons describe the models and their assumptions.</p>
      </section>
    </div>
  )
}

function RouteContent({ route }: { route: Route }) {
  if (route.kind === 'home') return <Home />

  return (
    <div className="route-content">
      <h1>{route.kind === 'replay' ? 'Incident Replay' : 'Page not found'}</h1>
      {route.kind === 'replay' ? (
        <>
          <p>Replay data is not available in this preview.</p>
          <dl className="route-details">
            <div><dt>Incident</dt><dd>{route.id}</dd></div>
            <div><dt>Version</dt><dd>{route.version}</dd></div>
          </dl>
        </>
      ) : <p>Check the incident ID and version in the link.</p>}
      <a className="back-link" href={homeHref}>Back to Home</a>
    </div>
  )
}

export function App() {
  const hash = useSyncExternalStore(subscribe, readHash)
  const route = parseRoute(hash)
  const main = useRef<HTMLElement>(null)
  const previousHash = useRef(hash)

  useEffect(() => {
    document.title = titles[route.kind]
    if (hash !== previousHash.current) {
      previousHash.current = hash
      const content = main.current
      content?.focus({ preventScroll: true })
      content?.scrollIntoView({ block: 'start' })
    }
  }, [hash, route.kind])

  return (
    <>
      <a className="skip-link" href={hash || homeHref} onClick={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        event.preventDefault()
        main.current?.focus()
      }}>Skip to main content</a>
      <header className="site-header">
        <div className="header-inner">
          <nav aria-label="Main navigation">
            <a className="wordmark" href={homeHref} aria-label="Aegis Flow Lab home">
              <span className="brand-mark" aria-hidden="true" />
              Aegis Flow Lab
            </a>
            <a className="source-link" href={repositoryHref}>GitHub</a>
          </nav>
          <ThemePicker />
        </div>
      </header>
      <main id="main-content" className="page-content" ref={main} tabIndex={-1}>
        <RouteContent route={route} />
      </main>
    </>
  )
}
