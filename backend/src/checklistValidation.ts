export function parseChecklistItems(value: unknown): Array<{ text: string }> | null {
  if (!Array.isArray(value) || value.length > 100) return null
  const items: Array<{ text: string }> = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const input = item as Record<string, unknown>
    if (Object.keys(input).length !== 1 || typeof input.text !== 'string') return null
    const text = input.text.trim()
    if (!text || text.length > 200) return null
    items.push({ text })
  }
  return items
}
