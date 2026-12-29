import { createContext, useCallback, useContext, useMemo, useState } from 'react'

type Slots = {
  left: HTMLDivElement | null
  right: HTMLDivElement | null
  setLeft: (element: HTMLDivElement | null) => void
  setRight: (element: HTMLDivElement | null) => void
}

const ControlTowerHeaderContext = createContext<Slots | null>(null)

export const ControlTowerHeaderProvider = ControlTowerHeaderContext.Provider

/** The single Control Tower header hosts the existing global navigation and account controls. */
export function useControlTowerHeaderSlots(): Slots {
  const [left, setLeft] = useState<HTMLDivElement | null>(null)
  const [right, setRight] = useState<HTMLDivElement | null>(null)
  const attachLeft = useCallback((element: HTMLDivElement | null) => setLeft(element), [])
  const attachRight = useCallback((element: HTMLDivElement | null) => setRight(element), [])
  return useMemo(() => ({ left, right, setLeft: attachLeft, setRight: attachRight }), [left, right, attachLeft, attachRight])
}

export function useControlTowerHeader(): Slots | null {
  return useContext(ControlTowerHeaderContext)
}
