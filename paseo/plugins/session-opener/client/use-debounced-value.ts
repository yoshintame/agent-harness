import { useCallback, useEffect, useState } from 'react'

export function useDebouncedValue<Value>(value: Value, delayMs: number): readonly [Value, () => void] {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])

  const flush = useCallback(() => setDebounced(value), [value])

  return [debounced, flush] as const
}
