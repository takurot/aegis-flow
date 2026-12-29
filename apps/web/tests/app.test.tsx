// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'

async function navigate(hash: string) {
  await act(async () => {
    window.history.replaceState(null, '', hash)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
  window.localStorage.clear()
})

describe('app shell', () => {
  it('offers Home and the fixed demo, and focuses main after navigation', async () => {
    render(<App />)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Replay lending decisions.')
    const demoLink = screen.getByRole('link', { name: 'Try demo' })
    expect(demoLink.getAttribute('href')).toBe('#/incidents/synthetic-demo?version=1')
    expect(screen.getByRole('link', { name: 'GitHub' }).getAttribute('href')).toBe('https://github.com/takurot/aegis-flow')

    fireEvent.click(screen.getByRole('link', { name: 'Skip to main content' }))
    const main = screen.getByRole('main')
    const scrollIntoView = vi.fn()
    Object.defineProperty(main, 'scrollIntoView', { value: scrollIntoView })
    expect(document.activeElement).toBe(main)

    demoLink.focus()
    expect(document.activeElement).toBe(demoLink)
    await navigate('#/incidents/synthetic-demo?version=1')
    expect(within(main).getByRole('heading', { name: 'Incident Replay' })).toBeTruthy()
    expect(within(main).getByText('synthetic-demo')).toBeTruthy()
    expect(document.title).toContain('Incident Replay')
    expect(document.activeElement).toBe(main)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })

    await navigate('#/')
    expect(within(main).getByRole('heading', { name: 'Replay lending decisions.' })).toBeTruthy()
    expect(document.title).toBe('Aegis Flow Lab')
  })

  it('gives invalid links a navigable recovery view', async () => {
    await navigate('#/incidents/synthetic-demo')
    render(<App />)
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Back to Home' }).getAttribute('href')).toBe('#/')
  })

  it('keeps the current route as a destination for a modified skip click', async () => {
    await navigate('#/incidents/synthetic-demo?version=2')
    render(<App />)
    const skip = screen.getByRole('link', { name: 'Skip to main content' })
    expect(skip.getAttribute('href')).toBe('#/incidents/synthetic-demo?version=2')
    expect(fireEvent.click(skip, { ctrlKey: true })).toBe(true)
    expect(document.activeElement).not.toBe(screen.getByRole('main'))
  })

  it('persists an explicit theme and falls back from an unknown value', () => {
    window.localStorage.setItem('aegis-lab-theme', 'unknown')
    const { unmount } = render(<App />)
    const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Theme' })
    expect(picker.value).toBe('system')
    fireEvent.change(picker, { target: { value: 'dark' } })
    expect(document.documentElement.dataset.theme).toBe('dark')
    unmount()
    render(<App />)
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Theme' }).value).toBe('dark')
  })

  it('can change theme with browser storage disabled', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage disabled', 'SecurityError')
    })
    render(<App />)
    const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Theme' })
    expect(picker.value).toBe('system')
    fireEvent.change(picker, { target: { value: 'light' } })
    expect(document.documentElement.dataset.theme).toBe('light')
  })
})
