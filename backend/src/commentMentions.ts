import { Prisma } from './generated/prisma/client.js'

type Mention = { userId: string; start: number; end: number }
type Member = { userId: string; firstName: string | null; lastName: string | null; primaryEmail: string | null }

export async function validateCommentMentions(
  tx: Prisma.TransactionClient, projectId: number, body: string, input: unknown,
): Promise<Mention[] | null> {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length > body.length) return null

  const mentions: Mention[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object') return null
    const { userId, start, end } = item as Record<string, unknown>
    if (typeof userId !== 'string' || !userId || userId.length > 255 ||
      typeof start !== 'number' || typeof end !== 'number' ||
      !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || end <= start || end > body.length) return null
    mentions.push({ userId, start, end })
  }
  mentions.sort((a, b) => a.start - b.start)
  if (mentions.some(({ start }, index) => index > 0 && start < mentions[index - 1].end)) return null
  if (!mentions.length) return []

  const userIds = [...new Set(mentions.map((mention) => mention.userId))]
  // Hold the membership rows until the enclosing comment write commits.
  const members = await tx.$queryRaw<Member[]>`
    SELECT m."userId", u."firstName", u."lastName", u."primaryEmail"
    FROM "ProjectMembership" m JOIN "User" u ON u."id" = m."userId"
    WHERE m."projectId" = ${projectId} AND m."userId" IN (${Prisma.join(userIds)})
    FOR SHARE OF m
  `
  const names = new Map(members.map(({ userId, firstName, lastName, primaryEmail }) =>
    [userId, [firstName, lastName].filter(Boolean).join(' ') || primaryEmail || 'Project member']))
  for (const { userId, start, end } of mentions) {
    const name = names.get(userId)
    if (!name || body.slice(start, end) !== `@${name}`) return null
  }
  return mentions
}
