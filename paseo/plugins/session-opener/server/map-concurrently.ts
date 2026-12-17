export interface MapConcurrentlyInput<Item, Result> {
  items: Item[]
  limit: number
  map: (item: Item) => Promise<Result>
}

export async function mapConcurrently<Item, Result>({ items, limit, map }: MapConcurrentlyInput<Item, Result>): Promise<Result[]> {
  const results = new Array<Result>(items.length)
  let next = 0
  const work = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await map(items[index] as Item)
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work))

  return results
}
