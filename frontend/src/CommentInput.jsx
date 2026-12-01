import { useId, useRef, useState } from 'react'
import { memberName } from './projectMemberApi.js'

const maxLength = 2000

function replaceMentionRange(mentions, start, end, length) {
  const shift = length - (end - start)
  return mentions.flatMap((mention) => {
    if (mention.end <= start) return [mention]
    if (mention.start >= end) return [{ ...mention, start: mention.start + shift, end: mention.end + shift }]
    return []
  })
}

function updateMentions(previous, next, mentions, caret) {
  if (!mentions.length || previous === next) return mentions

  const oldCaret = caret - (next.length - previous.length)
  // When text after the caret is unchanged, use the caret to disambiguate repeated characters.
  const unchangedSuffix = oldCaret >= 0 && previous.slice(oldCaret) === next.slice(caret)
  const prefixLimit = unchangedSuffix ? Math.min(caret, oldCaret) : next.length
  let start = 0
  while (start < previous.length && start < prefixLimit && previous[start] === next[start]) start += 1
  let oldEnd = previous.length
  let newEnd = next.length
  while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd -= 1
    newEnd -= 1
  }
  return replaceMentionRange(mentions, start, oldEnd, newEnd - start)
}

export default function CommentInput({ label, value, onChange, members, disabled, autoFocus }) {
  const [caret, setCaret] = useState(null)
  const textarea = useRef(null)
  const suggestions = useRef(null)
  const suggestionsId = useId()
  const { body, mentions } = value
  const match = caret === null ? null : body.slice(0, caret).match(/(?:^|[\s(])@([^@\n]*)$/)
  const query = match?.[1].toLowerCase()
  const start = match ? caret - match[1].length - 1 : null
  const picking = !disabled && start !== null && !mentions.some((mention) => mention.start < caret && mention.end > start)
  const room = match ? maxLength - body.length + match[1].length + 1 : 0
  const matches = picking && members ? members
    .map((member) => ({ ...member, name: memberName(member.user) }))
    .filter(({ name, user }) => name.toLowerCase().includes(query) || user.primaryEmail?.toLowerCase().includes(query)) : []
  const choices = matches.filter(({ name }) => name.length + 1 <= room).slice(0, 6)

  function trackCaret(event) {
    const { selectionStart, selectionEnd } = event.currentTarget
    setCaret(selectionStart === selectionEnd ? selectionStart : null)
  }

  function choose({ userId, name }) {
    const label = `@${name}`
    const after = body.slice(caret)
    const space = !after && label.length < room ? ' ' : ''
    const insertion = label + space
    const next = body.slice(0, start) + insertion + after
    const shifted = replaceMentionRange(mentions, start, caret, insertion.length)
    shifted.push({ userId, start, end: start + label.length })
    shifted.sort((a, b) => a.start - b.start)
    onChange({ ...value, body: next, mentions: shifted })
    setCaret(null)
    requestAnimationFrame(() => {
      textarea.current?.focus()
      textarea.current?.setSelectionRange(start + insertion.length, start + insertion.length)
    })
  }

  function handleKeys(event) {
    if (event.key === 'Escape' && picking) {
      event.preventDefault()
      textarea.current?.focus()
      setCaret(null)
    }
    if (!choices.length || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
    const buttons = Array.from(suggestions.current.querySelectorAll('button'))
    const index = buttons.indexOf(event.target)
    const next = event.key === 'ArrowDown'
      ? buttons[index + 1] ?? buttons[0]
      : buttons[index - 1] ?? buttons.at(-1)
    event.preventDefault()
    next.focus()
  }

  return <div className="projectCommentInput" onKeyDown={handleKeys} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setCaret(null)
  }}>
    <label>{label}
      <textarea ref={textarea} value={body} maxLength={maxLength} disabled={disabled} autoFocus={autoFocus} required
        aria-controls={picking ? suggestionsId : undefined} onSelect={trackCaret}
        onChange={(event) => {
          const next = event.target.value
          trackCaret(event)
          onChange({ ...value, body: next, mentions: updateMentions(body, next, mentions, event.target.selectionStart) })
        }} />
    </label>
    <small>Type @ to mention a project member.</small>
    {picking && <div id={suggestionsId} ref={suggestions} className="projectMentionChoices"
      role="group" aria-label="Project member suggestions">
      {choices.map(({ userId, name, user }) => <button key={userId} type="button"
        onPointerDown={(event) => event.preventDefault()} onClick={() => choose({ userId, name })}>
        {name}
        {user.primaryEmail && user.primaryEmail !== name && <small>{user.primaryEmail}</small>}
      </button>)}
      {!members && <p role="status">Member suggestions are unavailable. Check Members for status.</p>}
      {members && !matches.length && <p role="status">No matching members.</p>}
      {matches.length > 0 && !choices.length && <p role="status">There is no room for this mention.</p>}
    </div>}
  </div>
}
