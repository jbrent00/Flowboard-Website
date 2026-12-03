import { getAuth } from '@clerk/express'
import type { Request, Response } from 'express'
import type { Prisma } from './generated/prisma/client.js'
import { parseHistoryCursor } from './historyCursor.js'
import { activityMemberFields } from './projectActivity.js'
import { isNonOwnerProjectRole, projectId as parseNumericId } from './projectAccess.js'
import { getPrisma } from './prisma.js'

const pageSize = 30

function visibleNotifications(userId: string): Prisma.NotificationWhereInput {
  return {
    recipientId: userId,
    OR: [
      { type: 'project_removed' },
      { project: { memberships: { some: { userId } } } },
    ],
  }
}

export async function listNotifications(request: Request, response: Response) {
  response.set('Cache-Control', 'no-store')
  const { userId } = getAuth(request)
  if (!userId) return void response.status(401).json({ error: 'Unauthorized' })

  const cursor = parseHistoryCursor(request.query.before)
  if (request.query.before !== undefined && !cursor) {
    return void response.status(400).json({ error: 'Invalid notification cursor' })
  }

  const where = visibleNotifications(userId)
  if (cursor) {
    where.AND = { OR: [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ] }
  }

  try {
    const rows = await getPrisma().notification.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: pageSize + 1,
      select: {
        id: true, type: true, createdAt: true, readAt: true, metadata: true,
        actor: { select: activityMemberFields },
        project: { select: { id: true, title: true } },
        task: { select: { title: true } },
      },
    })
    const items = rows.slice(0, pageSize).map(({ metadata, ...notification }) => {
      if (notification.type === 'project_removed') {
        const projectTitle = metadata && typeof metadata === 'object' && 'projectTitle' in metadata &&
          typeof metadata.projectTitle === 'string' ? metadata.projectTitle : 'a project'
        return { ...notification, project: null, task: null, projectTitle, role: null }
      }
      const role = notification.type === 'role_changed' && metadata && typeof metadata === 'object' &&
        'role' in metadata && isNonOwnerProjectRole(metadata.role) ? metadata.role : null
      return { ...notification, role }
    })
    const last = items.at(-1)
    const nextCursor = last && rows.length > pageSize ? `${last.createdAt.toISOString()},${last.id}` : null
    response.json({ items, nextCursor })
  } catch (error) {
    console.error('Could not load notifications', error)
    response.status(503).json({ error: 'Notifications could not be loaded' })
  }
}

export async function markNotificationsRead(request: Request, response: Response) {
  response.set('Cache-Control', 'no-store')
  const { userId } = getAuth(request)
  if (!userId) return void response.status(401).json({ error: 'Unauthorized' })
  const id = parseNumericId(request.params.id)
  if (request.params.id !== undefined && id === null) {
    return void response.status(400).json({ error: 'Invalid notification id' })
  }

  const readAt = new Date()
  try {
    await getPrisma().notification.updateMany({
      where: { ...visibleNotifications(userId), ...(id === null ? {} : { id }), readAt: null },
      data: { readAt },
    })
    response.json({ readAt })
  } catch (error) {
    console.error('Could not mark notifications read', error)
    response.status(503).json({ error: 'Notifications could not be marked as read' })
  }
}
