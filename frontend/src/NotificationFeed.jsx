import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { backendBaseUrl } from './taskApi.js'
import styles from './NotificationFeed.module.css'

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function describe({ type, task, role }) {
  const title = task ? `“${task.title}”` : 'a task'
  switch (type) {
    case 'task_assigned': return `assigned you to ${title}`
    case 'task_unassigned': return `removed you from ${title}`
    case 'task_commented': return `commented on ${title}`
    case 'comment_mentioned': return `mentioned you on ${title}`
    case 'project_removed': return 'removed you from'
    case 'ownership_transferred': return 'transferred ownership to you'
    case 'role_changed':
      if (role === 'editor') return 'changed your role to Editor'
      if (role === 'viewer') return 'changed your role to Viewer'
      return 'changed your project role'
    default: return 'made an update'
  }
}

function actorName(actor) {
  return [actor?.firstName, actor?.lastName].filter(Boolean).join(' ') || 'A teammate'
}

export default function NotificationFeed({ getToken }) {
  const [items, setItems] = useState([])
  const [nextCursor, setNextCursor] = useState(null)
  const [status, setStatus] = useState('loading')
  const [pageRequest, setPageRequest] = useState({ before: null, earlierItems: [] })
  const [markingRead, setMarkingRead] = useState(false)
  const [readError, setReadError] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const token = await getToken()
        if (!token || !backendBaseUrl) throw new Error('Notification service unavailable')
        const query = pageRequest.before ? `?before=${encodeURIComponent(pageRequest.before)}` : ''
        const response = await fetch(`${backendBaseUrl}/api/notifications${query}`, {
          headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
        })
        if (!response.ok) throw new Error('Notification request failed')
        const page = await response.json()
        if (!Array.isArray(page.items)) throw new Error('Invalid notification list')
        if (controller.signal.aborted) return
        setItems([...pageRequest.earlierItems, ...page.items])
        setNextCursor(page.nextCursor)
        setStatus('ready')
      } catch {
        if (!controller.signal.aborted) setStatus('error')
      }
    }
    load()
    return () => controller.abort()
  }, [getToken, pageRequest])

  function retry() {
    setStatus('loading')
    setPageRequest({ ...pageRequest })
  }

  function loadOlder() {
    if (status !== 'ready' || !nextCursor || markingRead) return
    setStatus('loading')
    setPageRequest({ before: nextCursor, earlierItems: items })
  }

  async function markRead(id) {
    if (status !== 'ready' || markingRead) return
    setMarkingRead(true)
    setReadError(false)
    try {
      const token = await getToken()
      if (!token || !backendBaseUrl) throw new Error('Notification service unavailable')
      const path = id === undefined ? '/read' : `/${id}/read`
      const response = await fetch(`${backendBaseUrl}/api/notifications${path}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${token}` },
      })
      if (!response.ok) throw new Error('Mark-read request failed')
      const { readAt } = await response.json()
      setItems((current) => current.map((item) => !item.readAt && (id === undefined || id === item.id)
        ? { ...item, readAt } : item))
    } catch {
      setReadError(true)
    } finally {
      setMarkingRead(false)
    }
  }

  const readDisabled = markingRead || status !== 'ready'
  return <div className={styles.feed}>
    {readError && <p role="alert">Notifications could not be marked as read. Try again.</p>}
    {(nextCursor || items.some((item) => !item.readAt)) && <button type="button" disabled={readDisabled}
      onClick={() => markRead()}>Mark all as read</button>}
    {items.length > 0 && <ol role="list" aria-label="Newest notifications first" className={styles.list}>
      {items.map((item) => <li key={item.id}>
        <p><strong>{actorName(item.actor)}</strong> {describe(item)}{' '}
          {item.project ? <>in <Link to={`/projects/${item.project.id}`}>{item.project.title}</Link></> : item.projectTitle}.
        </p>
        <div className={styles.entryFooter}>
          <div className={styles.meta}>
            {!item.readAt && <strong>Unread</strong>}
            <time dateTime={item.createdAt}>{dateTime.format(new Date(item.createdAt))}</time>
          </div>
          {!item.readAt && <button type="button" disabled={readDisabled} onClick={() => markRead(item.id)}>Mark as read</button>}
        </div>
      </li>)}
    </ol>}
    {status === 'loading' && <p role="status">Loading notifications...</p>}
    {status === 'ready' && items.length === 0 && <p>No notifications yet.</p>}
    {status === 'error' && <div role="alert">
      <p>Notifications could not be loaded.</p>
      <button type="button" onClick={retry}>Retry</button>
    </div>}
    {nextCursor && status !== 'error' && <button type="button" disabled={readDisabled} onClick={loadOlder}>
      Load older notifications
    </button>}
  </div>
}
