import { getAuth } from '@clerk/express'
import { Router, type ErrorRequestHandler, type Request, type Response } from 'express'
import { isNonOwnerProjectRole, isProjectOwner, projectId } from './projectAccess.js'
import { activityMemberFields, activityMemberName, recordProjectActivity } from './projectActivity.js'
import { getPrisma } from './prisma.js'

export const projectMemberRoutes = Router({ mergeParams: true })

function memberRequest(request: Request, response: Response) {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return null
  }
  const id = projectId(request.params.id)
  if (!id) {
    response.status(400).json({ error: 'Invalid project id' })
    return null
  }
  return { id, userId }
}

projectMemberRoutes.get('/', async (request, response) => {
  const access = memberRequest(request, response)
  if (!access) return

  const project = await getPrisma().project.findFirst({
    where: { id: access.id, memberships: { some: { userId: access.userId } } },
    select: { memberships: {
      orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
      select: { userId: true, role: true, user: { select: { firstName: true, lastName: true, primaryEmail: true } } },
    } },
  })
  if (!project) {
    response.status(404).json({ error: 'Project not found' })
    return
  }
  response.set('Cache-Control', 'no-store').json(project.memberships)
})

async function changeMember(request: Request, response: Response) {
  const access = memberRequest(request, response)
  if (!access) return

  const { id, userId: actorId } = access
  const userId = request.params.userId
  const deleting = request.method === 'DELETE'
  const role: unknown = request.body?.role
  const failure = await getPrisma().$transaction(async (tx) => {
    const [project] = await tx.$queryRaw<{ archivedAt: Date | null; title: string }[]>`
      SELECT "archivedAt", "title" FROM "Project" WHERE "id" = ${id} FOR NO KEY UPDATE
    `
    const caller = await tx.projectMembership.findUnique({
      where: { projectId_userId: { projectId: id, userId: actorId } },
    })
    if (!project || !caller) return { status: 404, error: 'Project not found' }
    if (project.archivedAt) return { status: 403, error: 'Archived projects are read-only' }
    if (!isProjectOwner(caller.role)) return { status: 403, error: 'Only project owners can manage members' }
    if (typeof userId !== 'string' || !userId.trim()) return { status: 400, error: 'Invalid member id' }
    if (!deleting && !isNonOwnerProjectRole(role)) return { status: 400, error: 'Choose Editor or Viewer' }

    const where = { projectId_userId: { projectId: id, userId } }
    const member = await tx.projectMembership.findUnique({
      where, include: { user: { select: activityMemberFields } },
    })
    if (!member) return { status: 404, error: 'Member not found' }
    if (isProjectOwner(member.role)) return { status: 409, error: 'Transfer ownership before changing or removing an owner' }
    const person = { memberId: userId, memberName: activityMemberName(member.user) }

    if (deleting) {
      await tx.projectMembership.delete({ where })
      await recordProjectActivity(tx, {
        projectId: id, actorId, type: 'member_removed', metadata: person,
      })
      await tx.notification.create({
        data: { projectId: id, actorId, recipientId: userId, type: 'project_removed', metadata: { projectTitle: project.title } },
      })
    } else if (isNonOwnerProjectRole(role) && role !== member.role) {
      await tx.projectMembership.update({ where, data: { role } })
      await recordProjectActivity(tx, {
        projectId: id, actorId, type: 'member_role_changed', metadata: { ...person, from: member.role, to: role },
      })
      await tx.notification.create({
        data: { projectId: id, actorId, recipientId: userId, type: 'role_changed', metadata: { role } },
      })
    }
    return null
  })
  if (failure) response.status(failure.status).json({ error: failure.error })
  else response.sendStatus(204)
}

projectMemberRoutes.patch('/:userId', changeMember)
projectMemberRoutes.delete('/:userId', changeMember)

const memberFailure: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null
  console.error('Project member request failed', code ?? 'unknown error')
  response.status(503).json({ error: 'Project members are unavailable' })
}

projectMemberRoutes.use(memberFailure)
