import { useSyncExternalStore } from 'react'

export type HomeView = 'boards' | 'control-tower'
export const HOME_VIEW_KEY = 'woodstack-home-view'
const EVENT = 'woodstack-home-view-change'

export function readHomePreference(): HomeView {
  try {
    return window.localStorage.getItem(HOME_VIEW_KEY) === 'control-tower' ? 'control-tower' : 'boards'
  } catch {
    return 'boards'
  }
}

export function saveHomePreference(view: HomeView): boolean {
  try {
    window.localStorage.setItem(HOME_VIEW_KEY, view)
    window.dispatchEvent(new Event(EVENT))
    return true
  } catch {
    return false
  }
}

export function resolveHomeView(search: string, preference: HomeView = 'boards'): HomeView {
  const view = new URLSearchParams(search).get('view')
  if (view === 'control-tower') return 'control-tower'
  if (view === 'boards') return 'boards'
  return preference
}

function subscribe(callback: () => void) {
  window.addEventListener('popstate', callback)
  window.addEventListener('storage', callback)
  window.addEventListener(EVENT, callback)
  return () => {
    window.removeEventListener('popstate', callback)
    window.removeEventListener('storage', callback)
    window.removeEventListener(EVENT, callback)
  }
}

export function useHomePreference(): HomeView {
  return useSyncExternalStore(subscribe, readHomePreference, () => 'boards')
}

function currentHomeView(): HomeView {
  return resolveHomeView(window.location.search, readHomePreference())
}

export function useHomeView(): HomeView {
  return useSyncExternalStore(subscribe, currentHomeView, () => 'boards')
}
