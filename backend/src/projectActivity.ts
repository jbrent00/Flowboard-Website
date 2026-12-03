import { getAuth } from '@clerk/express'
import type { Request, Response } from 'express'
import type { Prisma, ProjectActivityType } from './generated/prisma/client.js'
import { projectId } from './projectAccess.js'
import { getPrisma } from './prisma.js'

type Activity = {
  projectId: number
  taskId?: number
  actorId: string
  type: ProjectActivityType
  metadata: Prisma.InputJsonObject
}

export function recordProjectActivity(tx: Prisma.TransactionClient, activity: Activity) {
  return tx.projectActivity.create({ data: activity })
}

export const activityMemberFields = { firstName: true, lastName: true } as const

export function activityMemberName(user?: { firstName: string | null; lastName: string | null }) {
  if (!user) return 'Member'
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || 'Member'
}

const pageSize = 30

function parseCursor(value: unknown) {
  if (typeof value !== 'string') return null
  const [time, rawId, extra] = value.split(',')
  const id = projectId(rawId)
  const createdAt = new Date(time)
  if (!id || extra !== undefined || !Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== time) {
    return null
  }
  return { createdAt, id }
}

export async function listProjectActivity(request: Request, response: Response) {
  const { userId } = getAuth(request)
  if (!userId) return void response.status(401).json({ error: 'Unauthorized' })

  const id = projectId(request.params.id)
  const rawTaskId = request.params.taskId
  const taskId = projectId(rawTaskId)
  if (!id || (rawTaskId !== undefined && !taskId)) {
    return void response.status(400).json({ error: 'Invalid project or task id' })
  }

  const cursor = parseCursor(request.query.before)
  if (request.query.before !== undefined && !cursor) {
    return void response.status(400).json({ error: 'Invalid activity cursor' })
  }

  const where: Prisma.ProjectActivityWhereInput = { projectId: id }
  if (cursor) {
    where.OR = [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ]
  }
  const select = {
    activity: {
      where,
      orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
      take: pageSize + 1,
      select: { id: true, type: true, metadata: true, createdAt: true, actor: { select: activityMemberFields } },
    },
  }

  try {
    const prisma = getPrisma()
    const project = { memberships: { some: { userId } } }
    const result = taskId
      ? await prisma.projectTask.findFirst({ where: { id: taskId, projectId: id, project }, select })
      : await prisma.project.findFirst({ where: { id, ...project }, select })

    if (!result) return void response.status(404).json({ error: 'Activity not found' })
    const items = result.activity.slice(0, pageSize)
    const last = items.at(-1)
    const nextCursor = last && result.activity.length > pageSize ? `${last.createdAt.toISOString()},${last.id}` : null
    response.set('Cache-Control', 'no-store').json({ items, nextCursor })
  } catch (error) {
    console.error('Could not load project activity', error)
    response.status(503).json({ error: 'Activity could not be loaded' })
  }
}
