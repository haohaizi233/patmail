import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  acquireHintSuppression,
  dismissActiveHint,
  hintDirective,
  installHintHost,
} from '../../../src/shell/components/hint'

describe('drag / reorder hint suppression mutex (real HintHost)', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    document.head.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('shows hint on hover/focus with real HintHost, suppresses via ref-counted tokens, and restores only on fresh hover', () => {
    installHintHost(document)

    const target = document.createElement('button')
    target.setAttribute('title', '完整提示文本')
    document.body.appendChild(target)

    // Native title is absorbed into data-patmail-hint
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    const bubble = document.body.querySelector<HTMLElement>(':scope > .patmail-hint')
    expect(bubble).not.toBeNull()
    expect(bubble?.hidden).toBe(false)
    expect(bubble?.textContent).toBe('完整提示文本')
    expect(target.getAttribute('title')).toBeNull()

    // Acquire token 1 -> hides bubble immediately
    const releaseFirst = acquireHintSuppression(document)
    expect(bubble?.hidden).toBe(true)

    // Acquire token 2 & release token 1 -> still suppressed
    const releaseSecond = acquireHintSuppression(document)
    releaseFirst()
    // Duplicate release of token 1 is idempotent
    releaseFirst()

    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(bubble?.hidden).toBe(true)

    // Focusin is also blocked while suppressed
    target.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    expect(bubble?.hidden).toBe(true)

    // Release token 2 -> bubble does NOT pop back until a fresh hover
    releaseSecond()
    expect(bubble?.hidden).toBe(true)

    // Fresh hover restores tooltip
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(bubble?.hidden).toBe(false)

    // Mouseout / focusout hides bubble
    target.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
    expect(bubble?.hidden).toBe(true)

    // Fresh focusin shows, focusout hides
    target.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    expect(bubble?.hidden).toBe(false)
    target.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    expect(bubble?.hidden).toBe(true)
  })

  it('supports hintDirective lifecycle, DOM node removal, ShadowRoot isolation, and avoids scroll listener leaks', () => {
    installHintHost(document)
    const addSpy = vi.spyOn(window, 'addEventListener')

    const el = document.createElement('span')
    document.body.appendChild(el)
    hintDirective.mounted(el, { value: '指令提示', modifiers: {} })

    // Repeated hovers should not accumulate uncleaned scroll listeners
    for (let i = 0; i < 4; i += 1) {
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
    }
    const scrollAdds = addSpy.mock.calls.filter(([type]) => type === 'scroll')
    expect(scrollAdds.length).toBe(4)

    // ShadowRoot host has isolated suppression counts from document
    const shadowHost = document.createElement('div')
    document.body.appendChild(shadowHost)
    const shadow = shadowHost.attachShadow({ mode: 'open' })
    installHintHost(shadow)
    const shadowBtn = document.createElement('button')
    shadowBtn.dataset.patmailHint = 'Shadow 提示'
    shadow.appendChild(shadowBtn)

    const releaseDoc = acquireHintSuppression(document)
    shadowBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    const shadowBubble = shadow.querySelector<HTMLElement>('.patmail-hint')
    expect(shadowBubble?.hidden).toBe(false)

    const releaseShadow = acquireHintSuppression(shadow)
    expect(shadowBubble?.hidden).toBe(true)
    releaseShadow()
    releaseDoc()

    // DOM node removal + unmount safely dismisses
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    hintDirective.unmounted?.(el)
    el.remove()
    dismissActiveHint(document)
    const docBubble = document.body.querySelector<HTMLElement>(':scope > .patmail-hint')
    expect(docBubble?.hidden).toBe(true)
  })
})
