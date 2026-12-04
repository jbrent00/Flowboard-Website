import { getAuth } from '@clerk/express'
import { Router, type Request, type Response } from 'express'
import type { Prisma, ProjectRole, ProjectTask, ProjectTaskChecklistItem } from './generated/prisma/client.js'
import { getPrisma } from './prisma.js'
import { canChangeProjectTaskAssignees, canCommentOnProjectTask, canCreateProjectTask, canEditProjectTask, canWriteProjectContent,
  isProjectOwner, projectId, projectRole, type AssignmentPolicy } from './projectAccess.js'
import { projectInvitationRoutes } from './projectInvitations.js'
import { projectMemberRoutes } from './projectMembers.js'
import { projectLifecycleRoutes } from './projectLifecycle.js'
import { projectTagRoutes } from './projectTags.js'
import { parseTagIds } from './tagValidation.js'
import { parseChecklistItems } from './checklistValidation.js'
import { validateCommentMentions } from './commentMentions.js'
import { activityMemberFields, activityMemberName, listProjectActivity, recordProjectActivity } from './projectActivity.js'

export const projectRoutes = Router()
projectRoutes.patch('/:id/archive', async (request, response) => {
  const { userId } = getAuth(request)
  const id = projectId(request.params.id)
  const archived: unknown = request.body?.archived
  if (!userId) return void response.status(401).json({ error: 'Unauthorized' })
  if (!id || typeof archived !== 'boolean') return void response.status(400).json({ error: 'Invalid archive request' })

  try {
    const project = await writeProject(id, userId, async (tx, access) => {
      if (!isProjectOwner(access.role)) throw new ProjectWriteError(403, 'Only the owner can archive or restore this project')
      if (Boolean(access.archivedAt) === archived) return tx.project.findUniqueOrThrow({ where: { id } })
      const saved = await tx.project.update({ where: { id }, data: { archivedAt: archived ? new Date() : null } })
      await recordProjectActivity(tx, {
        projectId: id, actorId: userId, type: archived ? 'project_archived' : 'project_restored',
        metadata: { projectTitle: saved.title },
      })
      return saved
    }, { allowArchived: true })
    response.json(project)
  } catch (error) {
    if (error instanceof ProjectWriteError) return void response.status(error.status).json({ error: error.message })
    if (missingProject(error)) return void response.status(404).json({ error: 'Project not found' })
    console.error('Could not change project archive state', error)
    response.status(503).json({ error: 'Project archive state could not be saved' })
  }
})

// Deletion is also available to owners of archived projects.
projectRoutes.use('/:id', projectLifecycleRoutes)

projectRoutes.use('/:id', async (request, response, next) => {
  if (request.method === 'GET' || request.method === 'HEAD') return next()
  const { userId } = getAuth(request)
  const id = projectId(request.params.id)
  if (!userId || !id) return next()
  try {
    const project = await getPrisma().project.findFirst({
      where: { id, memberships: { some: { userId } } },
      select: { archivedAt: true },
    })
    if (project?.archivedAt) return void response.status(403).json({ error: 'Archived projects are read-only' })
    next()
  } catch (error) {
    console.error('Could not check project archive state', error)
    response.status(503).json({ error: 'Project is unavailable' })
  }
})

projectRoutes.use('/:id/invitations', projectInvitationRoutes)
projectRoutes.use('/:id/members', projectMemberRoutes)
projectRoutes.use('/:id/tags', projectTagRoutes)
projectRoutes.get(['/:id/activity', '/:id/tasks/:taskId/activity'], listProjectActivity)

const projectTaskInclude = {
  taskTags: { select: { tagId: true } },
  assignments: { select: { userId: true }, orderBy: { userId: 'asc' } },
  checklistItems: { orderBy: { orderIndex: 'asc' } },
} as const

function projectTaskResponse(task: ProjectTask & {
  taskTags: { tagId: number }[]
  assignments: { userId: string }[]
  checklistItems: ProjectTaskChecklistItem[]
}) {
  const { taskTags, assignments, ...fields } = task
  return { ...fields, tagIds: taskTags.map(({ tagId }) => tagId), assigneeIds: assignments.map(({ userId }) => userId) }
}

const maxProjectTaskAssignees = 100

function parseAssigneeIds(value: unknown) {
  if (!Array.isArray(value) || value.length > maxProjectTaskAssignees) return null
  const ids: string[] = []
  for (const id of value) {
    if (typeof id !== 'string' || !id || id.trim() !== id || ids.includes(id)) return null
    ids.push(id)
  }
  return ids
}

async function validateProjectAssignmentChanges(
  tx: Prisma.TransactionClient, id: number, access: ProjectWriteAccess, userId: string,
  nextIds: string[] | undefined, currentIds: string[] = [],
) {
  if (!nextIds) return
  const added = nextIds.filter((id) => !currentIds.includes(id))
  const removed = currentIds.filter((id) => !nextIds.includes(id))
  if (added.length === 0 && removed.length === 0) return
  if (!canChangeProjectTaskAssignees(access, userId, added, removed)) {
    throw new ProjectWriteError(403, 'You cannot change one or more of these assignees')
  }
  if (added.length > 0) {
    const count = await tx.projectMembership.count({ where: { projectId: id, userId: { in: added } } })
    if (count !== added.length) throw new ProjectWriteError(400, 'Assignees must be members of this project')
  }
  return { added, removed }
}

async function recordAssignmentChanges(
  tx: Prisma.TransactionClient, task: ProjectTask, actorId: string, changes: { added: string[]; removed: string[] },
) {
  const people = await tx.user.findMany({
    where: { id: { in: [...changes.added, ...changes.removed] } },
    select: { id: true, ...activityMemberFields },
  })
  const names = new Map(people.map((person) => [person.id, activityMemberName(person)]))
  const describe = (userId: string) => ({ userId, name: names.get(userId) ?? 'Member' })
  await recordProjectActivity(tx, {
    projectId: task.projectId, taskId: task.id, actorId, type: 'task_assignees_changed',
    metadata: { taskTitle: task.title, added: changes.added.map(describe), removed: changes.removed.map(describe) },
  })

  const target = { projectId: task.projectId, taskId: task.id, actorId }
  const notifications = [
    ...changes.added.map((recipientId) => ({ ...target, recipientId, type: 'task_assigned' as const })),
    ...changes.removed.map((recipientId) => ({ ...target, recipientId, type: 'task_unassigned' as const })),
  ].filter(({ recipientId }) => recipientId !== actorId)
  if (notifications.length > 0) await tx.notification.createMany({ data: notifications })
}

async function projectOwnsTags(tx: Prisma.TransactionClient, id: number, tagIds: number[]) {
  if (tagIds.length === 0) return true
  return await tx.projectTag.count({ where: { projectId: id, id: { in: tagIds } } }) === tagIds.length
}

const projectPolicyKeys = [
  'editorsCanCreateTasks', 'editorsCanEditAllTasks', 'editorsCanAssignOthers',
  'editorsCanJoinTasks', 'editorsCanLeaveTasks',
  'viewersCanComment',
] as const
const projectSettingsKeys = ['title', 'description', ...projectPolicyKeys] as const

function projectInput(body: unknown, partial: boolean) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const input = body as Record<string, unknown>
  const keys = Object.keys(input)
  const allowedKeys: readonly string[] = partial ? projectSettingsKeys : ['title', 'description']
  if (keys.some((key) => !allowedKeys.includes(key)) ||
      (partial && keys.length === 0) || (!partial && !('title' in input))) return null

  const changes: {
    title?: string
    description?: string | null
    editorsCanCreateTasks?: boolean
    editorsCanEditAllTasks?: boolean
    editorsCanAssignOthers?: boolean
    editorsCanJoinTasks?: boolean
    editorsCanLeaveTasks?: boolean
    viewersCanComment?: boolean
  } = {}
  for (const key of projectPolicyKeys) {
    if (!(key in input)) continue
    if (typeof input[key] !== 'boolean') return null
    changes[key] = input[key]
  }
  if ('title' in input) {
    if (typeof input.title !== 'string') return null
    const title = input.title.trim()
    if (!title || title.length > 100) return null
    changes.title = title
  }
  if ('description' in input) {
    if (input.description !== null && typeof input.description !== 'string') return null
    const description = input.description?.trim()
    if (description && description.length > 500) return null
    changes.description = description || null
  }
  return changes
}

function missingProject(error: unknown) {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'P2025'
}

class ProjectWriteError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) {
    super(message)
  }
}

type ProjectPolicy = AssignmentPolicy & {
  editorsCanCreateTasks: boolean
  editorsCanEditAllTasks: boolean
  viewersCanComment: boolean
}
type LockedProject = ProjectPolicy & { archivedAt: Date | null; title: string; description: string | null }
type ProjectWriteAccess = LockedProject & { role: ProjectRole }

function writeProject<T>(
  id: number, userId: string, write: (tx: Prisma.TransactionClient, access: ProjectWriteAccess) => Promise<T>,
  { allowArchived = false } = {},
) {
  return getPrisma().$transaction(async (tx) => {
    // Read project policy and state after taking the project write lock.
    const [project] = await tx.$queryRaw<LockedProject[]>`
      SELECT "title", "description", "archivedAt", "editorsCanCreateTasks", "editorsCanEditAllTasks", "editorsCanAssignOthers",
        "editorsCanJoinTasks", "editorsCanLeaveTasks", "viewersCanComment"
      FROM "Project" WHERE "id" = ${id} FOR NO KEY UPDATE
    `
    if (!project) throw new ProjectWriteError(404, 'Project not found')
    const [member] = await tx.$queryRaw<{ role: ProjectRole }[]>`
      SELECT "role" FROM "ProjectMembership" WHERE "projectId" = ${id} AND "userId" = ${userId} FOR SHARE
    `
    if (!member) throw new ProjectWriteError(404, 'Project not found')
    if (project.archivedAt && !allowArchived) throw new ProjectWriteError(403, 'Archived projects are read-only')
    return write(tx, { ...project, role: member.role })
  })
}

async function editableProjectTask(tx: Prisma.TransactionClient, id: number, taskId: number, userId: string, access: ProjectWriteAccess) {
  if (!canWriteProjectContent(access.role)) throw new ProjectWriteError(403, 'Viewers cannot change tasks')
  const task = await tx.projectTask.findUniqueOrThrow({
    where: { id: taskId, projectId: id }, include: { assignments: projectTaskInclude.assignments },
  })
  if (canEditProjectTask(access.role, access.editorsCanEditAllTasks, task, userId)) return task
  throw new ProjectWriteError(403, 'You cannot change this project task')
}

function handleTaskWriteError(response: Response, error: unknown) {
  if (error instanceof ProjectWriteError) {
    response.status(error.status).json({ error: error.message })
    return true
  }
  if (!missingProject(error)) return false
  response.status(404).json({ error: 'Task not found' })
  return true
}

function projectTaskChanges(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const input = body as Record<string, unknown>
  const keys = Object.keys(input)
  if (!keys.length || keys.some((key) => !['title', 'description', 'status', 'priority', 'dueDate', 'tagIds', 'assigneeIds'].includes(key))) return null
  const tagIds = 'tagIds' in input ? parseTagIds(input.tagIds) : undefined
  const assigneeIds = 'assigneeIds' in input ? parseAssigneeIds(input.assigneeIds) : undefined
  if (tagIds === null || assigneeIds === null) return null

  const changes: {
    title?: string
    description?: string | null
    status?: 'todo' | 'in_progress' | 'completed'
    priority?: 'low' | 'medium' | 'high'
    dueDate?: Date | null
    completedAt?: Date | null
    orderIndex?: number
  } = {}
  if ('title' in input) {
    if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 100) return null
    changes.title = input.title.trim()
  }
  if ('description' in input) {
    if (input.description !== null && typeof input.description !== 'string') return null
    const description = input.description
    if (typeof description === 'string' && description.trim().length > 500) return null
    changes.description = typeof description === 'string' ? description.trim() || null : null
  }
  if ('status' in input) {
    if (input.status !== 'todo' && input.status !== 'in_progress' && input.status !== 'completed') return null
    changes.status = input.status
  }
  if ('priority' in input) {
    if (input.priority !== 'low' && input.priority !== 'medium' && input.priority !== 'high') return null
    changes.priority = input.priority
  }
  if ('dueDate' in input) {
    if (input.dueDate !== null) {
      if (typeof input.dueDate !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input.dueDate)) return null
      const date = new Date(input.dueDate)
      if (!Number.isFinite(date.getTime())) return null
      changes.dueDate = date
    } else {
      changes.dueDate = null
    }
  }
  return { changes, tagIds, assigneeIds }
}

projectRoutes.get('/', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return
  }
  try {
    const projects = await getPrisma().project.findMany({
      where: { memberships: { some: { userId } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    response.set('Cache-Control', 'no-store').json(projects)
  } catch (error) {
    console.error('Could not load projects', error)
    response.status(503).json({ error: 'Projects could not be loaded' })
  }
})

projectRoutes.post('/', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return
  }
  const input = projectInput(request.body, false)
  if (!input?.title) {
    response.status(400).json({ error: 'Invalid project details' })
    return
  }
  try {
    const project = await getPrisma().project.create({
      data: {
        title: input.title,
        description: input.description ?? null,
        memberships: { create: {
          role: 'owner',
          user: { connectOrCreate: { where: { id: userId }, create: { id: userId } } },
        } },
      },
    })
    response.status(201).json(project)
  } catch (error) {
    console.error('Could not create project', error)
    response.status(503).json({ error: 'Project could not be saved' })
  }
})

projectRoutes.get('/:id', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return
  }
  const id = projectId(request.params.id)
  if (!id) {
    response.status(400).json({ error: 'Invalid project id' })
    return
  }
  try {
    const membership = await getPrisma().projectMembership.findUnique({
      where: { projectId_userId: { projectId: id, userId } },
      select: { project: true, role: true },
    })
    if (!membership) {
      response.status(404).json({ error: 'Project not found' })
      return
    }
    response.set('Cache-Control', 'no-store').json({ ...membership.project, role: membership.role })
  } catch (error) {
    console.error('Could not load project', error)
    response.status(503).json({ error: 'Project could not be loaded' })
  }
})

projectRoutes.get('/:id/tasks', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return
  }
  const id = projectId(request.params.id)
  if (!id) {
    response.status(400).json({ error: 'Invalid project id' })
    return
  }
  try {
    if (!await projectRole(id, userId)) {
      response.status(404).json({ error: 'Project not found' })
      return
    }
    const tasks = await getPrisma().projectTask.findMany({
      where: { projectId: id },
      orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
      include: projectTaskInclude,
    })
    response.set('Cache-Control', 'no-store').json(tasks.map(projectTaskResponse))
  } catch (error) {
    console.error('Could not load project tasks', error)
    response.status(503).json({ error: 'Project tasks could not be loaded' })
  }
})

projectRoutes.post('/:id/tasks', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return
  }
  const id = projectId(request.params.id)
  if (!id) {
    response.status(400).json({ error: 'Invalid project id' })
    return
  }
  const body: unknown = request.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    response.status(400).json({ error: 'Invalid task details' })
    return
  }
  const input = body as Record<string, unknown>
  const title = input.title
  const description = input.description ?? null
  const tagIds = 'tagIds' in input ? parseTagIds(input.tagIds) : []
  const assigneeIds = 'assigneeIds' in input ? parseAssigneeIds(input.assigneeIds) : undefined
  const checklistItems = 'checklistItems' in input ? parseChecklistItems(input.checklistItems) : []
  if (Object.keys(input).some((key) => !['title', 'description', 'tagIds', 'assigneeIds', 'checklistItems'].includes(key)) ||
      tagIds === null || assigneeIds === null || checklistItems === null ||
      typeof title !== 'string' || !title.trim() || title.trim().length > 100 ||
      (description !== null && (typeof description !== 'string' || description.trim().length > 500))) {
    response.status(400).json({ error: 'Invalid task details' })
    return
  }
  await writeProject(id, userId, async (tx, access) => {
    if (!canCreateProjectTask(access.role, access.editorsCanCreateTasks)) {
      throw new ProjectWriteError(403, 'You cannot create tasks in this project')
    }
    const assignments = await validateProjectAssignmentChanges(tx, id, access, userId, assigneeIds)
    if (!await projectOwnsTags(tx, id, tagIds)) throw new ProjectWriteError(400, 'Tags must belong to this project')
    const latest = await tx.projectTask.aggregate({
      where: { projectId: id, status: 'todo' },
      _max: { orderIndex: true },
    })
    const task = await tx.projectTask.create({
      data: {
        title: title.trim(),
        description: typeof description === 'string' ? description.trim() || null : null,
        projectId: id,
        createdById: userId,
        orderIndex: (latest._max.orderIndex ?? -1) + 1,
        taskTags: { create: tagIds.map((tagId) => ({ tagId })) },
        assignments: { create: (assignments?.added ?? []).map((userId) => ({ userId })) },
        checklistItems: { create: checklistItems.map(({ text }, orderIndex) => ({ text, orderIndex })) },
      },
      include: projectTaskInclude,
    })
    await recordProjectActivity(tx, {
      projectId: id, taskId: task.id, actorId: userId, type: 'task_created',
      metadata: { taskTitle: task.title },
    })
    if (assignments) await recordAssignmentChanges(tx, task, userId, assignments)
    return task
  }).then((task) => {
    response.status(201).json(projectTaskResponse(task))
  }).catch((error: unknown) => {
    if (handleTaskWriteError(response, error)) return
    console.error('Could not create project task', error)
    response.status(503).json({ error: 'Project task could not be saved' })
  })
})

projectRoutes.patch('/:id/tasks/:taskId', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return
  }
  const id = projectId(request.params.id)
  const taskId = projectId(request.params.taskId)
  const input = projectTaskChanges(request.body)
  if (!id || !taskId || !input) {
    response.status(400).json({ error: 'Invalid task details' })
    return
  }
  const { changes, tagIds, assigneeIds } = input
  await writeProject(id, userId, async (tx, access) => {
    const current = await editableProjectTask(tx, id, taskId, userId, access)
    const assignments = await validateProjectAssignmentChanges(
      tx, id, access, userId, assigneeIds, current.assignments.map((assignment) => assignment.userId),
    )
    if (tagIds && !await projectOwnsTags(tx, id, tagIds)) throw new ProjectWriteError(400, 'Tags must belong to this project')
    if (changes.status && changes.status !== current.status) {
      const latest = await tx.projectTask.aggregate({
        where: { projectId: id, status: changes.status },
        _max: { orderIndex: true },
      })
      changes.orderIndex = (latest._max.orderIndex ?? -1) + 1
      changes.completedAt = changes.status === 'completed' ? new Date() : null
    }
    const task = await tx.projectTask.update({
      where: { id: taskId, projectId: id },
      data: {
        ...changes,
        ...(tagIds ? { taskTags: { deleteMany: {}, create: tagIds.map((tagId) => ({ tagId })) } } : {}),
        assignments: assignments ? {
          deleteMany: { userId: { in: assignments.removed } },
          create: assignments.added.map((userId) => ({ userId })),
        } : undefined,
      },
      include: projectTaskInclude,
    })
    if (task.status !== current.status) {
      await recordProjectActivity(tx, {
        projectId: id, taskId, actorId: userId, type: 'task_status_changed',
        metadata: { taskTitle: task.title, from: current.status, to: task.status },
      })
    }
    if (assignments) await recordAssignmentChanges(tx, task, userId, assignments)
    return task
  }).then((task) => {
    response.json(projectTaskResponse(task))
  }).catch((error: unknown) => {
    if (handleTaskWriteError(response, error)) return
    console.error('Could not edit project task', error)
    response.status(503).json({ error: 'Project task could not be updated' })
  })
})

for (const action of ['join', 'leave'] as const) {
  projectRoutes.post(`/:id/tasks/:taskId/${action}`, async (request, response) => {
    const { userId } = getAuth(request)
    if (!userId) return void response.status(401).json({ error: 'Unauthorized' })
    const id = projectId(request.params.id)
    const taskId = projectId(request.params.taskId)
    if (!id || !taskId) return void response.status(400).json({ error: 'Invalid task id' })

    const joining = action === 'join'
    try {
      const task = await writeProject(id, userId, async (tx, access) => {
        const added = joining ? [userId] : []
        const removed = joining ? [] : [userId]
        if (!canChangeProjectTaskAssignees(access, userId, added, removed)) {
          throw new ProjectWriteError(403, `You cannot ${action} this task`)
        }
        const current = await tx.projectTask.findUniqueOrThrow({
          where: { id: taskId, projectId: id }, include: { assignments: projectTaskInclude.assignments },
        })
        const assigned = current.assignments.some((assignment) => assignment.userId === userId)
        if (assigned === joining) {
          throw new ProjectWriteError(409, joining ? 'You have already joined this task' : 'You are not assigned to this task')
        }
        if (joining && current.assignments.length >= maxProjectTaskAssignees) {
          throw new ProjectWriteError(409, 'This task has reached its assignee limit')
        }
        const saved = await tx.projectTask.update({
          where: { id: taskId, projectId: id },
          data: { assignments: joining ? { create: { userId } } : { deleteMany: { userId } } },
          include: projectTaskInclude,
        })
        await recordAssignmentChanges(tx, saved, userId, { added, removed })
        return saved
      })
      response.json(projectTaskResponse(task))
    } catch (error) {
      if (handleTaskWriteError(response, error)) return
      console.error(`Could not ${action} project task`, error)
      response.status(503).json({ error: `Could not ${action} project task` })
    }
  })
}

const commentInclude = {
  author: { select: { firstName: true, lastName: true } },
  mentions: { orderBy: { start: 'asc' }, select: { userId: true, start: true, end: true } },
} as const
const commentWithTask = { ...commentInclude, task: { select: { title: true } } } as const
const singleCommentPath = '/:id/tasks/:taskId/comments/:commentId'

function validCommentBody(body: unknown): body is string {
  return typeof body === 'string' && body.trim().length > 0 && body.length <= 2000
}

async function recordDiscussionNotifications(
  tx: Prisma.TransactionClient,
  { projectId, taskId, actorId, commentId }: { projectId: number; taskId: number; actorId: string; commentId: number },
  mentionedIds: string[], assigneeIds: string[] = [],
) {
  const mentioned = new Set(mentionedIds)
  const recipients = new Set([...assigneeIds, ...mentioned])
  recipients.delete(actorId)
  if (recipients.size === 0) return

  const notifications: Prisma.NotificationCreateManyInput[] = [...recipients].map((recipientId) => ({
    projectId, taskId, actorId, recipientId,
    type: mentioned.has(recipientId) ? 'comment_mentioned' : 'task_commented',
    metadata: { commentId },
  }))
  await tx.notification.createMany({ data: notifications })
}

projectRoutes.get('/:id/tasks/:taskId/comments', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) return void response.status(401).json({ error: 'Unauthorized' })
  const id = projectId(request.params.id)
  const taskId = projectId(request.params.taskId)
  if (!id || !taskId) return void response.status(400).json({ error: 'Invalid task id' })

  try {
    const task = await getPrisma().projectTask.findFirst({
      where: { id: taskId, projectId: id, project: { memberships: { some: { userId } } } },
      select: { comments: { orderBy: { id: 'asc' }, include: commentInclude } },
    })
    if (!task) return void response.status(404).json({ error: 'Task not found' })
    response.set('Cache-Control', 'no-store').json(task.comments)
  } catch (error) {
    console.error('Could not load project task comments', error)
    response.status(503).json({ error: 'Comments could not be loaded' })
  }
})

projectRoutes.post('/:id/tasks/:taskId/comments', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) return void response.status(401).json({ error: 'Unauthorized' })
  const id = projectId(request.params.id)
  const taskId = projectId(request.params.taskId)
  if (!id || !taskId) return void response.status(400).json({ error: 'Invalid task id' })

  const body: unknown = request.body?.body
  if (!validCommentBody(body)) {
    return void response.status(400).json({ error: 'Enter a comment up to 2000 characters' })
  }

  try {
    const comment = await writeProject(id, userId, async (tx, access) => {
      if (!canCommentOnProjectTask(access.role, access.viewersCanComment)) {
        throw new ProjectWriteError(403, 'Viewer comments are disabled for this project')
      }
      const mentions = await validateCommentMentions(tx, id, body, request.body?.mentions)
      if (!mentions) throw new ProjectWriteError(400, 'Comment mentions are invalid')
      const { task, ...created } = await tx.projectTaskComment.create({
        data: {
          body,
          mentions: { create: mentions },
          task: { connect: { id: taskId, projectId: id } },
          author: { connect: { id: userId } },
        },
        include: { ...commentInclude, task: { select: { title: true, assignments: projectTaskInclude.assignments } } },
      })
      await recordProjectActivity(tx, {
        projectId: id, taskId, actorId: userId, type: 'comment_created',
        metadata: { taskTitle: task.title, commentId: created.id },
      })
      await recordDiscussionNotifications(tx, { projectId: id, taskId, actorId: userId, commentId: created.id },
        mentions.map(({ userId }) => userId), task.assignments.map(({ userId }) => userId))
      return created
    })
    response.status(201).json(comment)
  } catch (error) {
    if (handleTaskWriteError(response, error)) return
    console.error('Could not create project task comment', error)
    response.status(503).json({ error: 'Comment could not be saved' })
  }
})

async function changeProjectTaskComment(request: Request, response: Response) {
  const editing = request.method === 'PATCH'

  const { userId } = getAuth(request)
  if (!userId) return void response.status(401).json({ error: 'Unauthorized' })
  const id = projectId(request.params.id)
  const taskId = projectId(request.params.taskId)
  const commentId = projectId(request.params.commentId)
  if (!id || !taskId || !commentId) return void response.status(400).json({ error: 'Invalid comment path' })

  const input: unknown = request.body?.body
  const body = validCommentBody(input) ? input : null
  if (editing && body === null) {
    return void response.status(400).json({ error: 'Enter a comment up to 2000 characters' })
  }

  try {
    const comment = await writeProject(id, userId, async (tx, access) => {
      if (!canCommentOnProjectTask(access.role, access.viewersCanComment)) {
        throw new ProjectWriteError(403, 'Viewer comments are disabled for this project')
      }
      const found = await tx.projectTaskComment.findFirst({
        where: { id: commentId, task: { id: taskId, projectId: id } },
        include: commentWithTask,
      })
      if (!found) throw new ProjectWriteError(404, 'Comment not found')
      const { task, ...existing } = found
      if (editing && existing.authorId !== userId) {
        throw new ProjectWriteError(403, 'Only the author can edit this comment')
      }
      if (!editing && existing.authorId !== userId && !isProjectOwner(access.role)) {
        throw new ProjectWriteError(403, 'Only the author or project owner can delete this comment')
      }
      if (existing.deletedAt) {
        if (editing) throw new ProjectWriteError(409, 'Deleted comments cannot be edited')
        return existing
      }
      const mentions = editing && body !== null
        ? await validateCommentMentions(tx, id, body, request.body?.mentions) : []
      if (!mentions) throw new ProjectWriteError(400, 'Comment mentions are invalid')
      if (editing && body === existing.body && mentions.length === existing.mentions.length &&
          mentions.every(({ userId, start, end }, index) => {
            const before = existing.mentions[index]
            return userId === before.userId && start === before.start && end === before.end
          })) return existing
      if (existing.mentions.length) await tx.projectTaskCommentMention.deleteMany({ where: { commentId } })
      const saved = await tx.projectTaskComment.update({
        where: { id: commentId },
        data: editing ? { body, editedAt: new Date(), mentions: { create: mentions } } : { body: null, deletedAt: new Date() },
        include: commentInclude,
      })
      await recordProjectActivity(tx, {
        projectId: id, taskId, actorId: userId, type: editing ? 'comment_edited' : 'comment_deleted',
        metadata: { taskTitle: task.title, commentId },
      })
      if (editing) {
        const previousMentions = new Set(existing.mentions.map(({ userId }) => userId))
        const newMentions = mentions.map(({ userId }) => userId).filter((id) => !previousMentions.has(id))
        await recordDiscussionNotifications(tx, { projectId: id, taskId, actorId: userId, commentId }, newMentions)
      }
      return saved
    })
    response.json(comment)
  } catch (error) {
    if (handleTaskWriteError(response, error)) return
    console.error('Could not update project task comment', error)
    response.status(503).json({ error: 'Comment change could not be saved' })
  }
}

projectRoutes.route(singleCommentPath).patch(changeProjectTaskComment).delete(changeProjectTaskComment)

projectRoutes.delete('/:id/tasks/:taskId', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return
  }
  const id = projectId(request.params.id)
  const taskId = projectId(request.params.taskId)
  if (!id || !taskId) {
    response.status(400).json({ error: 'Invalid task id' })
    return
  }
  try {
    await writeProject(id, userId, async (tx, access) => {
      await editableProjectTask(tx, id, taskId, userId, access)
      await tx.projectTask.delete({ where: { id: taskId, projectId: id } })
    })
    response.sendStatus(204)
  } catch (error) {
    if (handleTaskWriteError(response, error)) return
    console.error('Could not delete project task', error)
    response.status(503).json({ error: 'Project task could not be deleted' })
  }
})

projectRoutes.patch('/:id', async (request, response) => {
  const { userId } = getAuth(request)
  if (!userId) {
    response.status(401).json({ error: 'Unauthorized' })
    return
  }
  const id = projectId(request.params.id)
  const changes = projectInput(request.body, true)
  if (!id || !changes) {
    response.status(400).json({ error: 'Invalid project details' })
    return
  }
  try {
    const project = await writeProject(id, userId, async (tx, access) => {
      if (!isProjectOwner(access.role)) throw new ProjectWriteError(404, 'Project not found')
      const changedFields = projectSettingsKeys.filter((key) => changes[key] !== undefined && changes[key] !== access[key])
      if (changedFields.length === 0) return tx.project.findUniqueOrThrow({ where: { id } })
      const saved = await tx.project.update({ where: { id }, data: changes })
      await recordProjectActivity(tx, {
        projectId: id, actorId: userId, type: 'project_settings_updated', metadata: { changedFields },
      })
      return saved
    })
    response.json(project)
  } catch (error) {
    if (error instanceof ProjectWriteError) return void response.status(error.status).json({ error: error.message })
    if (missingProject(error)) {
      response.status(404).json({ error: 'Project not found' })
      return
    }
    console.error('Could not update project', error)
    response.status(503).json({ error: 'Project could not be updated' })
  }
})
