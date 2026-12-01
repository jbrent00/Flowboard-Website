import type { Prisma, ProjectActivityType } from './generated/prisma/client.js'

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
