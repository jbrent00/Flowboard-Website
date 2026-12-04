import { useEffect, useState } from 'react'
import CommentInput from './CommentInput.jsx'
import { memberName } from './projectMemberApi.js'
import { createProjectTaskComment, deleteProjectTaskComment, listProjectTaskComments, updateProjectTaskComment } from './projectTaskApi.js'

const emptyDraft = { body: '', mentions: [] }
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function commentFields({ body, mentions }, members) {
  const offset = body.length - body.trimStart().length
  const trimmed = body.trim()
  const currentMentions = members ? mentions.filter(({ userId, start, end }) => {
    const member = members.find((item) => item.userId === userId)
    return member && body.slice(start, end) === `@${memberName(member.user)}`
  }) : mentions
  return { body: trimmed, mentions: currentMentions.map(({ userId, start, end }) =>
    ({ userId, start: start - offset, end: end - offset })) }
}

function renderCommentBody(body, mentions = []) {
  const parts = []
  let start = 0
  for (const mention of mentions) {
    parts.push(body.slice(start, mention.start))
    parts.push(<strong className="projectCommentMention" key={mention.start}>
      {body.slice(mention.start, mention.end)}
    </strong>)
    start = mention.end
  }
  return [...parts, body.slice(start)]
}

export default function ProjectTaskComments({ project, taskId, userId, getToken, members }) {
  const [open, setOpen] = useState(false)
  const readOnly = project.archivedAt ? 'This archived project is read-only.' :
    project.role === 'viewer' && !project.viewersCanComment ? 'The project owner has turned off viewer comments.' : ''

  return <details className="projectTaskComments" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Discussion</summary>
    {open && <Discussion projectId={project.id} taskId={taskId} userId={userId} role={project.role}
      getToken={getToken} readOnly={readOnly} members={members} />}
  </details>
}

function Discussion({ projectId, taskId, userId, role, getToken, readOnly, members }) {
  const [comments, setComments] = useState([])
  const [status, setStatus] = useState('loading')
  const [attempt, setAttempt] = useState(0)
  const [draft, setDraft] = useState(emptyDraft)
  const [edit, setEdit] = useState(null)
  const [deleteId, setDeleteId] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const items = await listProjectTaskComments(await getToken(), projectId, taskId, controller.signal)
        if (controller.signal.aborted) return
        setComments(items)
        setStatus('ready')
      } catch {
        if (!controller.signal.aborted) setStatus('error')
      }
    }
    load()
    return () => controller.abort()
  }, [getToken, projectId, taskId, attempt])

  async function save(action) {
    if (saving || readOnly) return
    setSaving(true)
    setError('')
    setFeedback('')
    try {
      const token = await getToken()
      if (action === 'post') {
        const comment = await createProjectTaskComment(token, projectId, taskId, commentFields(draft, members))
        setComments((current) => [...current, comment])
        setDraft(emptyDraft)
        setFeedback('Comment posted.')
      } else {
        const comment = action === 'edit'
          ? await updateProjectTaskComment(token, projectId, taskId, edit.id, commentFields(edit, members))
          : await deleteProjectTaskComment(token, projectId, taskId, deleteId)
        setComments((current) => current.map((item) => item.id === comment.id ? comment : item))
        setEdit(null)
        setDeleteId(null)
        setFeedback(action === 'edit' ? 'Comment updated.' : 'Comment deleted.')
      }
    } catch (cause) {
      setError(cause.message || 'Comment could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  function clearMessages() {
    setError('')
    setFeedback('')
  }

  if (status === 'loading') return <p role="status">Loading comments...</p>
  if (status === 'error') return <>
    <p role="alert">Comments could not be loaded.</p>
    <button type="button" onClick={() => {
      setStatus('loading')
      setAttempt((value) => value + 1)
    }}>Retry</button>
  </>

  return <>
    {comments.length ? <ol role="list">{comments.map(({ id, author, authorId, createdAt, editedAt, deletedAt, body, mentions }) => {
      const isAuthor = authorId === userId
      return <li key={id}>
        <div className="projectCommentMeta">
          <strong>{[author.firstName, author.lastName].filter(Boolean).join(' ') || 'Member'}</strong>
          <time dateTime={createdAt}>{dateTime.format(new Date(createdAt))}</time>
          {editedAt && !deletedAt && <span>Edited</span>}
        </div>
        <p className="projectCommentBody" hidden={edit?.id === id}>
          {deletedAt ? <em>This comment was deleted.</em> : renderCommentBody(body, mentions)}
        </p>
        {!readOnly && !deletedAt && edit?.id === id && <form className="projectTaskEdit" onSubmit={(event) => {
          event.preventDefault()
          if (edit.body.trim()) save('edit')
        }}>
          <CommentInput label="Edit comment" value={edit} onChange={setEdit} members={members} disabled={saving} autoFocus />
          <div className="projectTaskActions">
            <button type="submit" disabled={saving || !edit.body.trim()}>Save comment</button>
            <button type="button" disabled={saving} onClick={() => { setEdit(null); clearMessages() }}>Cancel</button>
          </div>
        </form>}
        {!readOnly && !deletedAt && deleteId === id && <>
          <p>Delete this comment? A deleted comment marker will remain.</p>
          <div className="projectTaskActions">
            <button type="button" disabled={saving} onClick={() => save('delete')}>Delete comment</button>
            <button type="button" disabled={saving} autoFocus onClick={() => { setDeleteId(null); clearMessages() }}>Cancel</button>
          </div>
        </>}
        {!readOnly && !deletedAt && !edit && deleteId === null && (isAuthor || role === 'owner') &&
          <div className="projectTaskActions">
            {isAuthor && <button type="button" aria-label="Edit comment" disabled={saving} onClick={() => {
              clearMessages()
              setEdit({ id, body, mentions: mentions ?? [] })
            }}>Edit</button>}
            <button type="button" aria-label="Delete comment" disabled={saving} onClick={() => {
              clearMessages()
              setDeleteId(id)
            }}>Delete</button>
          </div>}
      </li>
    })}</ol> : <p>No comments yet.</p>}
    {error && <p role="alert">{error}</p>}
    <div role="status">{saving ? 'Saving comment...' : feedback}</div>
    {readOnly ? <p>{readOnly}</p> : <form className="projectTaskEdit projectCommentComposer" onSubmit={(event) => {
      event.preventDefault()
      if (!edit && deleteId === null && draft.body.trim()) save('post')
    }}>
      <CommentInput label="Comment" value={draft} onChange={setDraft} members={members}
        disabled={saving || !!edit || deleteId !== null} />
      <div className="projectTaskActions">
        <button type="submit" disabled={saving || !!edit || deleteId !== null || !draft.body.trim()}>Post comment</button>
      </div>
    </form>}
  </>
}
