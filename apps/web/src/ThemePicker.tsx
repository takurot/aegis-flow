import { useLayoutEffect, useState } from 'react'

const themeKey = 'aegis-lab-theme'
const themes = { system: 'System', light: 'Light', dark: 'Dark' } as const
type Theme = keyof typeof themes

function isTheme(value: string | null): value is Theme {
  return value !== null && Object.hasOwn(themes, value)
}

function readTheme(): Theme {
  try {
    const stored = window.localStorage.getItem(themeKey)
    return isTheme(stored) ? stored : 'system'
  } catch {
    return 'system'
  }
}

export function ThemePicker() {
  const [theme, setTheme] = useState(readTheme)

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  function updateTheme(value: string) {
    if (!isTheme(value)) return

    setTheme(value)
    try {
      window.localStorage.setItem(themeKey, value)
    } catch {
      // The current selection still works when storage is blocked.
    }
  }

  return (
    <label className="theme-picker">
      <span>Theme</span>
      <select value={theme} onChange={(event) => updateTheme(event.currentTarget.value)}>
        {Object.entries(themes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
  )
}
