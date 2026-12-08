import { afterEach, describe, expect, it } from 'vitest'
import { acquireHintSuppression, dismissActiveHint } from '../../../src/shell/components/hint'

describe('drag / reorder hint suppression mutex', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('dismisses an existing active hint bubble and blocks new hovers until all suppression tokens are released', () => {
    const bubble = document.createElement('div')
    bubble.className = 'patmail-hint'
    bubble.hidden = false
    bubble.textContent = 'existing tooltip'
    document.body.appendChild(bubble)

    const target = document.createElement('button')
    target.dataset.patmailHint = '拖动排序'
    document.body.appendChild(target)

    const releaseFirst = acquireHintSuppression(document)
    expect(bubble.hidden).toBe(true)

    const releaseSecond = acquireHintSuppression(document)
    releaseFirst()

    // Still suppressed because releaseSecond is active
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(bubble.hidden).toBe(true)

    releaseSecond()

    // Explicit dismissActiveHint hides any visible bubble safely
    bubble.hidden = false
    dismissActiveHint(document)
    expect(bubble.hidden).toBe(true)
  })
})
