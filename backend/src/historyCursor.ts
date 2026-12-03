import { projectId } from './projectAccess.js'

export function parseHistoryCursor(value: unknown) {
  if (typeof value !== 'string') return null
  const [time, rawId, extra] = value.split(',')
  const id = projectId(rawId)
  const createdAt = new Date(time)
  if (!id || extra !== undefined || !Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== time) {
    return null
  }
  return { createdAt, id }
}
