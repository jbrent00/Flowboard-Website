import { useEffect, useState } from 'react'
import { backendBaseUrl } from './taskApi.js'
import styles from './ProjectActivity.module.css'

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const statusLabels = { todo: 'To do', in_progress: 'In progress', completed: 'Completed' }

function describe({ type, metadata = {} }) {
  const task = metadata.taskTitle ? `“${metadata.taskTitle}”` : 'a task'
  const member = metadata.memberName || 'a member'

  switch (type) {
    case 'task_created': return `created ${task}`
    case 'task_status_changed':
      return `moved ${task} from ${statusLabels[metadata.from]} to ${statusLabels[metadata.to]}`
    case 'task_assignees_changed': return `updated the assignees on ${task}`
    case 'comment_created': return `commented on ${task}`
    case 'comment_edited': return `edited a comment on ${task}`
    case 'comment_deleted': return `deleted a comment on ${task}`
    case 'member_joined': return `joined the project as ${metadata.role}`
    case 'member_removed': return `removed ${member} from the project`
    case 'member_role_changed': return `changed ${member} from ${metadata.from} to ${metadata.to}`
    case 'ownership_transferred': return 'transferred project ownership'
    case 'project_settings_updated': return 'updated project settings'
    case 'project_archived': return 'archived the project'
    case 'project_restored': return 'restored the project'
    default: return 'updated the project'
  }
}

function actorName(actor) {
  if (!actor) return 'Former member'
  return [actor.firstName, actor.lastName].filter(Boolean).join(' ') || 'Project member'
}

export default function ProjectActivity({ projectId, taskId, getToken }) {
  const [open, setOpen] = useState(false)
  return (
    <details className={styles.activity} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{taskId ? 'Task activity' : 'Project activity'}</summary>
      {open && <ActivityList projectId={projectId} taskId={taskId} getToken={getToken} />}
    </details>
  )
}

function ActivityList({ projectId, taskId, getToken }) {
  const [items, setItems] = useState([])
  const [pageRequest, setPageRequest] = useState({ before: null, previousItems: [] })
  const [nextCursor, setNextCursor] = useState(null)
  const [status, setStatus] = useState('loading')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const token = await getToken()
        if (!token || !backendBaseUrl) throw new Error('Project activity service unavailable')
        const taskPath = taskId ? `/tasks/${taskId}` : ''
        const query = pageRequest.before ? `?before=${encodeURIComponent(pageRequest.before)}` : ''
        const response = await fetch(`${backendBaseUrl}/api/projects/${projectId}${taskPath}/activity${query}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        })
        if (!response.ok) throw new Error('Activity request failed')
        const page = await response.json()
        if (!Array.isArray(page.items)) throw new Error('Activity service returned invalid data')
        if (controller.signal.aborted) return
        setItems([...pageRequest.previousItems, ...page.items])
        setNextCursor(page.nextCursor)
        setStatus('ready')
      } catch {
        if (!controller.signal.aborted) setStatus('error')
      }
    }
    load()
    return () => controller.abort()
  }, [projectId, taskId, getToken, pageRequest, attempt])

  function retry() {
    setStatus('loading')
    setAttempt((value) => value + 1)
  }

  function loadOlder() {
    setStatus('loading')
    setPageRequest({ before: nextCursor, previousItems: items })
  }

  return (
    <div className={styles.content}>
      {items.length > 0 && <ol aria-label="Newest activity first">
        {items.map((item) => <li key={item.id}>
          <div><strong>{actorName(item.actor)}</strong> {describe(item)}</div>
          <time dateTime={item.createdAt}>{dateTime.format(new Date(item.createdAt))}</time>
        </li>)}
      </ol>}
      {status === 'loading' && <div role="status">Loading activity…</div>}
      {status === 'ready' && items.length === 0 && <div>No activity has been recorded yet.</div>}
      {status === 'error' && <div role="alert">Activity could not be loaded. <button type="button" onClick={retry}>Retry</button></div>}
      {nextCursor && status !== 'error' && <button type="button" disabled={status === 'loading'} onClick={loadOlder}>Load older activity</button>}
    </div>
  )
}
