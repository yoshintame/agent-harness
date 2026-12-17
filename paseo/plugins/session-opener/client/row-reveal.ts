import { match } from 'ts-pattern'

export interface RevealScrollOffsetInput {
  index: number
  rowHeight: number
  scrollOffset: number
  viewportHeight: number
}

export function revealScrollOffsetOf({ index, rowHeight, scrollOffset, viewportHeight }: RevealScrollOffsetInput): number | null {
  if (viewportHeight <= 0) return null

  const rowTop = index * rowHeight
  const rowBottom = rowTop + rowHeight

  return match({ cutAtTop: rowTop < scrollOffset, cutAtBottom: rowBottom > scrollOffset + viewportHeight })
    .with({ cutAtTop: true }, () => rowTop)
    .with({ cutAtBottom: true }, () => rowBottom - viewportHeight)
    .otherwise(() => null)
}
