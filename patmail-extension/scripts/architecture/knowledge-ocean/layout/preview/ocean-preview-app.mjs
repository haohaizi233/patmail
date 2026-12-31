// Offline interactive 3D Canvas preview for Knowledge Ocean Phase 14.1.
// Zero Node built-ins, zero external CDN/fonts, pure textContent rendering,
// strict symmetric resource cleanup, and readable non-WebGL fallback.

import { LAYOUT_CAMERA_PILOT, projectWorldToScreen } from '../ocean-layout-core.mjs'
import { createPreviewController } from './ocean-preview-controller.mjs'

const KIND_STYLE = {
  workflow: { fill: '#6c5ce7', stroke: '#ffffff', text: '#f6f4ff', tag: '工作流' },
  parser: { fill: '#00a8a8', stroke: '#d8ffff', text: '#e7ffff', tag: '解析器' },
  rule: { fill: '#e67e22', stroke: '#ffe6cc', text: '#fff4e8', tag: '规则' },
  externalPackage: { fill: '#e84393', stroke: '#ffd9ec', text: '#fff0f7', tag: '外部包' },
  httpOperation: { fill: '#0984e3', stroke: '#d2ecff', text: '#eaf6ff', tag: 'HTTP操作' },
  capability: { fill: '#2ecc71', stroke: '#d9ffe8', text: '#effff5', tag: '能力' },
  metric: { fill: '#f1c40f', stroke: '#fff7c2', text: '#fffbe0', tag: '计量' },
  system: { fill: '#95a5a6', stroke: '#ecf0f1', text: '#f5f7f8', tag: '系统' },
  module: { fill: '#7f8fa6', stroke: '#dcdde1', text: '#f5f6fa', tag: '模块' },
}

function el(doc, tag, attrs = {}, text = '') {
  const node = doc.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = String(v)
    else if (k === 'style') node.setAttribute('style', String(v))
    else node.setAttribute(k, String(v))
  }
  if (text) node.textContent = text
  return node
}

function truncateLabel(text, maxLen = 14) {
  const s = String(text ?? '')
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s
}

function computeAutoFitZoom(placements, width, height, baseCam, margin = 0.14) {
  if (!placements || placements.length === 0 || width <= 0 || height <= 0) return 1
  const usableHalfW = (width * (1 - margin * 2)) / 2
  const usableHalfH = (height * (1 - margin * 2)) / 2
  const cx = width / 2
  const cy = height / 2
  let maxRatio = 0
  for (const p of placements) {
    const sp = projectWorldToScreen(p.position, width, height, baseCam)
    const rx = Math.abs(sp.x - cx) / Math.max(1, usableHalfW)
    const ry = Math.abs(sp.y - cy) / Math.max(1, usableHalfH)
    if (rx > maxRatio) maxRatio = rx
    if (ry > maxRatio) maxRatio = ry
  }
  // Only zoom out (scale < 1) when default OceanCameraRig pilot would clip outer nodes
  return maxRatio > 1 ? Math.max(0.55, Math.min(1, 1 / maxRatio)) : 1
}

function orbitCamera(baseCam, yaw, pitch, zoom) {
  const look = baseCam.lookAt
  const dx = baseCam.position[0] - look[0]
  const dy = baseCam.position[1] - look[1]
  const dz = baseCam.position[2] - look[2]
  const dist = Math.hypot(dx, dy, dz) / Math.max(0.45, Math.min(2.2, zoom))
  const baseYaw = Math.atan2(dx, dz) + yaw
  const basePitch = Math.max(-0.55, Math.min(0.85, Math.asin(dy / Math.hypot(dx, dy, dz)) + pitch))
  return {
    ...baseCam,
    position: [
      look[0] + Math.sin(baseYaw) * Math.cos(basePitch) * dist,
      Math.max(0.2, look[1] + Math.sin(basePitch) * dist),
      look[2] + Math.cos(baseYaw) * Math.cos(basePitch) * dist,
    ],
  }
}

export function mountOceanPreview(container, initialBundle, options = {}) {
  const doc = container.ownerDocument ?? globalThis.document
  const win = doc.defaultView ?? globalThis
  const reducedMotionQuery =
    typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-reduced-motion: reduce)') : null

  const controller = createPreviewController(initialBundle, {
    reducedMotion: Boolean(reducedMotionQuery?.matches || options.reducedMotion),
    maxHighlightLinks: options.maxHighlightLinks,
  })

  // Tracked resources for guaranteed symmetric cleanup (A14)
  const cleanups = []
  const listCleanups = []
  const inspectorCleanups = []
  let activeListeners = 0
  let activeObservers = 0
  const activeTimers = new Set()
  const activeRafs = new Set()
  let pendingRafId = null
  let disposed = false

  const clearScope = scope => {
    while (scope.length > 0) {
      const fn = scope.pop()
      fn?.()
    }
  }

  const addScopedListener = (scope, target, type, handler, opts) => {
    if (!target || typeof target.addEventListener !== 'function') return
    target.addEventListener(type, handler, opts)
    activeListeners += 1
    scope.push(() => {
      target.removeEventListener(type, handler, opts)
      activeListeners = Math.max(0, activeListeners - 1)
    })
  }

  const addListener = (target, type, handler, opts) => addScopedListener(cleanups, target, type, handler, opts)

  const scheduleRaf = fn => {
    if (disposed || typeof win.requestAnimationFrame !== 'function') return
    if (pendingRafId !== null) return
    const id = win.requestAnimationFrame(ts => {
      pendingRafId = null
      activeRafs.delete(id)
      if (!disposed) fn(ts)
    })
    pendingRafId = id
    activeRafs.add(id)
  }

  // Root layout (pure offline, zero external URLs)
  container.textContent = ''
  const root = el(doc, 'div', {
    className: 'ko-preview-root',
    'data-testid': 'ko-preview-root',
    style:
      'display:grid;grid-template-columns:280px 1fr 340px;grid-template-rows:48px 1fr;width:100%;height:100%;min-height:600px;background:#0d1424;color:#e8eefc;font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif;overflow:hidden;box-sizing:border-box;',
  })

  // Header bar
  const header = el(doc, 'header', {
    style:
      'grid-column:1 / -1;display:flex;align-items:center;justify-content:space-between;padding:0 14px;background:#131d33;border-bottom:1px solid #243354;font-size:13px;gap:12px;',
  })
  const titleWrap = el(doc, 'div', { style: 'display:flex;align-items:center;gap:10px;min-width:0;' })
  titleWrap.appendChild(el(doc, 'strong', { style: 'font-size:14px;color:#fff;white-space:nowrap;' }, 'PatMail 知识海洋 · Phase 14.1 离线预览'))
  const statusPill = el(doc, 'span', {
    'data-testid': 'ko-status-pill',
    style: 'font-size:12px;padding:2px 8px;border-radius:999px;background:#1d2b49;color:#b8cbff;white-space:nowrap;',
  })
  titleWrap.appendChild(statusPill)
  header.appendChild(titleWrap)

  const headerActions = el(doc, 'div', { style: 'display:flex;align-items:center;gap:8px;' })
  const btnResetCam = el(
    doc,
    'button',
    {
      type: 'button',
      'data-testid': 'ko-reset-camera',
      style: 'padding:4px 10px;border:1px solid #354b7a;border-radius:6px;background:#1a2742;color:#dce6ff;cursor:pointer;font-size:12px;',
    },
    '重置视角',
  )
  const btnExitFocus = el(
    doc,
    'button',
    {
      type: 'button',
      'data-testid': 'ko-exit-focus',
      style: 'padding:4px 10px;border:1px solid #4e669e;border-radius:6px;background:#24355a;color:#fff;cursor:pointer;font-size:12px;',
    },
    '退出焦点 (Esc)',
  )
  headerActions.appendChild(btnResetCam)
  headerActions.appendChild(btnExitFocus)
  header.appendChild(headerActions)

  // Left sidebar: search + workflows + key assets + legend
  const left = el(doc, 'aside', {
    style:
      'display:flex;flex-direction:column;gap:8px;padding:10px;background:#111a2e;border-right:1px solid #243354;overflow:auto;min-height:0;',
  })
  const searchInput = el(doc, 'input', {
    type: 'search',
    placeholder: '搜索工作流 / 共享资产...',
    'data-testid': 'ko-search',
    'aria-label': '搜索工作流或资产',
    style:
      'width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #2f436e;border-radius:6px;background:#0b1220;color:#eef3ff;font-size:12px;',
  })
  left.appendChild(searchInput)

  const legend = el(doc, 'div', {
    style: 'padding:8px;border:1px solid #243354;border-radius:8px;background:#0d1629;font-size:11px;line-height:1.6;',
  })
  legend.appendChild(el(doc, 'div', { style: 'font-weight:600;color:#cbd7f7;margin-bottom:4px;' }, '图例（静态依赖方向，非执行顺序）'))
  for (const text of [
    '● 紫：工作流   ● 青：解析器   ● 橙：规则',
    '● 粉：外部包   ● 蓝：HTTP   ● 黄：计量挂件',
    '━━ 确定依赖   ╌╌ [条件] 条件依赖   ··· 计量',
    '□ 待核验/未解析（默认不参与实线高亮）',
  ]) {
    legend.appendChild(el(doc, 'div', { style: 'color:#9fb2de;' }, text))
  }
  left.appendChild(legend)

  const btnToggleUnverified = el(
    doc,
    'button',
    {
      type: 'button',
      'data-testid': 'ko-toggle-unverified',
      'aria-pressed': 'false',
      style:
        'padding:5px 8px;border:1px solid #354b7a;border-radius:6px;background:#16223c;color:#cbd7f7;cursor:pointer;font-size:11px;text-align:left;',
    },
    '待核验 / 未绑定层：关',
  )
  left.appendChild(btnToggleUnverified)

  const wfSectionTitle = el(doc, 'div', { style: 'font-size:12px;font-weight:600;color:#c9d6f8;margin-top:4px;' }, '工作流（按住临时聚焦 / Space）')
  left.appendChild(wfSectionTitle)
  const wfList = el(doc, 'div', {
    'data-testid': 'ko-workflow-list',
    style: 'display:flex;flex-direction:column;gap:4px;',
  })
  left.appendChild(wfList)

  const assetSectionTitle = el(doc, 'div', { style: 'font-size:12px;font-weight:600;color:#c9d6f8;margin-top:8px;' }, '共享资产（点击锁定反查 / Enter）')
  left.appendChild(assetSectionTitle)
  const assetList = el(doc, 'div', {
    'data-testid': 'ko-asset-list',
    style: 'display:flex;flex-direction:column;gap:4px;',
  })
  left.appendChild(assetList)

  // Center 3D canvas stage
  const stage = el(doc, 'main', {
    style: 'position:relative;overflow:hidden;background:radial-gradient(circle at 50% 35%, #19294d 0%, #0b1222 72%);min-width:0;min-height:0;',
  })
  const canvas = el(doc, 'canvas', {
    'data-testid': 'ko-canvas',
    tabindex: '0',
    'aria-label': '知识海洋三维依赖视图',
    style: 'display:block;width:100%;height:100%;cursor:grab;outline:none;',
  })
  const overlayHint = el(
    doc,
    'div',
    {
      style:
        'position:absolute;left:12px;bottom:10px;padding:4px 10px;border-radius:6px;background:rgba(13,20,36,0.78);border:1px solid #283b64;font-size:11px;color:#b4c6f2;pointer-events:none;',
    },
    '拖拽旋转 · 滚轮缩放 · 按住工作流临时聚焦 · 点击资产锁定反查 · Esc 退出',
  )
  stage.appendChild(canvas)
  stage.appendChild(overlayHint)

  // Right inspector drawer
  const inspector = el(doc, 'aside', {
    'data-testid': 'ko-inspector',
    style:
      'display:flex;flex-direction:column;gap:8px;padding:12px;background:#111a2e;border-left:1px solid #243354;overflow:auto;min-height:0;font-size:12px;',
  })

  root.appendChild(header)
  root.appendChild(left)
  root.appendChild(stage)
  root.appendChild(inspector)
  container.appendChild(root)

  const applyResponsiveLayout = () => {
    const w = win.innerWidth || container.clientWidth || 1920
    if (w <= 1440) {
      root.style.gridTemplateColumns = '232px 1fr 286px'
    } else {
      root.style.gridTemplateColumns = '280px 1fr 340px'
    }
  }
  applyResponsiveLayout()

  let screenPoints = [] // [{ nodeId, x, y, r, depth, kind, label }]
  let canvasWidth = 800
  let canvasHeight = 600
  let dragStart = null
  let dragMovedPx = 0

  function drawScene(state) {
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    if (!ctx) return
    const dpr = Math.min(2, win.devicePixelRatio || 1)
    const targetW = Math.max(320, Math.floor(canvasWidth))
    const targetH = Math.max(240, Math.floor(canvasHeight))
    if (canvas.width !== Math.floor(targetW * dpr) || canvas.height !== Math.floor(targetH * dpr)) {
      canvas.width = Math.floor(targetW * dpr)
      canvas.height = Math.floor(targetH * dpr)
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, targetW, targetH)

    if (state.bundle.projection.visibleNodes.length === 0) {
      ctx.fillStyle = '#9db2df'
      ctx.font = '14px "Microsoft YaHei", sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText('当前快照为空（0 个工作流 / 0 个可见节点）', targetW / 2, targetH / 2)
      ctx.textAlign = 'start'
      screenPoints = []
      return
    }

    // Subtle ocean plane horizon grid at Y = oceanSurfaceY
    const baseCam = state.bundle.layout.cameraPilot ?? LAYOUT_CAMERA_PILOT
    const autoFit = computeAutoFitZoom(state.bundle.layout.placements, targetW, targetH, baseCam, 0.14)
    const cam = orbitCamera(baseCam, state.camera.yaw, state.camera.pitch, state.camera.zoom * autoFit)
    const seaY = cam.oceanSurfaceY ?? -1.35
    ctx.strokeStyle = 'rgba(84,126,204,0.16)'
    ctx.lineWidth = 1
    for (let z = -18; z <= -2; z += 4) {
      const a = projectWorldToScreen([-16, seaY, z], targetW, targetH, cam)
      const b = projectWorldToScreen([16, seaY, z], targetW, targetH, cam)
      if (a.inFrustum || b.inFrustum) {
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(b.x, b.y)
        ctx.stroke()
      }
    }

    const nodeMap = new Map(state.bundle.projection.visibleNodes.map(n => [n.id, n]))
    const placementMap = new Map(state.bundle.layout.placements.map(p => [p.nodeId, p]))
    const hl = state.highlight
    const isFocused = hl.mode !== 'idle'
    const activeNodes = new Set(hl.activeNodeIds)
    const activeLinks = new Set(hl.activeLinkIds)

    // Project all placements
    const projected = new Map()
    screenPoints = []
    for (const p of state.bundle.layout.placements) {
      const node = nodeMap.get(p.nodeId)
      if (!node) continue
      const sp = projectWorldToScreen(p.position, targetW, targetH, cam)
      if (!sp.inFrustum) continue
      const scale = Math.max(0.45, Math.min(1.6, 18 / Math.max(4, sp.depth)))
      const r = Math.max(4, p.radius * 26 * scale)
      const rec = { nodeId: p.nodeId, x: sp.x, y: sp.y, r, depth: sp.depth, kind: node.kind, label: node.label, priority: p.priority }
      projected.set(p.nodeId, rec)
      screenPoints.push(rec)
    }

    // Draw edges (overview shows sparse strong links only; focused shows active links clearly)
    const drawLink = (link, emphasized) => {
      const a = projected.get(link.source)
      const b = projected.get(link.target)
      if (!a || !b) return
      ctx.save()
      if (link.relation === 'measurement') {
        ctx.setLineDash([2, 4])
        ctx.strokeStyle = emphasized ? 'rgba(241,196,15,0.9)' : 'rgba(241,196,15,0.16)'
        ctx.lineWidth = emphasized ? 1.8 : 1
      } else if (link.resolution === 'conditional') {
        ctx.setLineDash([6, 4])
        ctx.strokeStyle = emphasized ? 'rgba(255,184,77,0.95)' : 'rgba(255,184,77,0.14)'
        ctx.lineWidth = emphasized ? 2.4 : 1
      } else {
        ctx.setLineDash([])
        const isRev = hl.direction === 'reverse' && emphasized
        ctx.strokeStyle = emphasized
          ? isRev
            ? 'rgba(255,107,178,0.95)'
            : 'rgba(92,225,230,0.95)'
          : 'rgba(130,164,230,0.14)'
        ctx.lineWidth = emphasized ? 2.4 : 1
      }
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()

      // Always keep arrow pointing in original dependency direction (never invert on reverse lookup!)
      if (emphasized) {
        const ang = Math.atan2(b.y - a.y, b.x - a.x)
        const tipX = b.x - Math.cos(ang) * (b.r + 3)
        const tipY = b.y - Math.sin(ang) * (b.r + 3)
        ctx.setLineDash([])
        ctx.fillStyle = ctx.strokeStyle
        ctx.beginPath()
        ctx.moveTo(tipX, tipY)
        ctx.lineTo(tipX - Math.cos(ang - 0.45) * 8, tipY - Math.sin(ang - 0.45) * 8)
        ctx.lineTo(tipX - Math.cos(ang + 0.45) * 8, tipY - Math.sin(ang + 0.45) * 8)
        ctx.closePath()
        ctx.fill()
      }
      ctx.restore()
    }

    const linksToDraw = isFocused
      ? state.bundle.projection.displayLinks
      : state.bundle.projection.displayLinks.filter(l => l.relation === 'dependency' && (state.bundle.projection.assetIndex[l.target]?.isSharedWithinKnownScope || l.source === l.target))
    for (const link of linksToDraw) {
      if (!activeLinks.has(link.id)) drawLink(link, false)
    }
    for (const link of state.bundle.projection.displayLinks) {
      if (activeLinks.has(link.id)) drawLink(link, true)
    }

    // Painter's algorithm depth sort (back to front)
    screenPoints.sort((a, b) => b.depth - a.depth)
    const labelBoxes = []
    for (const pt of screenPoints) {
      const style = KIND_STYLE[pt.kind] ?? KIND_STYLE.module
      const isActive = !isFocused || activeNodes.has(pt.nodeId)
      const isFocusRoot = hl.focusId === pt.nodeId
      const isLocked = state.lockedAssetId === pt.nodeId

      ctx.save()
      ctx.globalAlpha = isActive ? 1 : 0.22
      ctx.fillStyle = style.fill
      ctx.beginPath()
      ctx.arc(pt.x, pt.y, isFocusRoot ? pt.r * 1.25 : pt.r, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = isLocked ? '#ff6bb2' : isFocusRoot ? '#ffffff' : style.stroke
      ctx.lineWidth = isLocked || isFocusRoot ? 3 : 1.2
      ctx.stroke()

      const shouldShowLabel =
        isFocusRoot ||
        isLocked ||
        (isFocused && activeNodes.has(pt.nodeId)) ||
        (!isFocused && (pt.kind === 'workflow' || (pt.kind === 'externalPackage' && pt.priority >= 80)))
      if (shouldShowLabel) {
        const text = truncateLabel(pt.label, pt.kind === 'workflow' ? 12 : 18)
        ctx.font = isFocusRoot || pt.kind === 'workflow' ? '600 12px "Microsoft YaHei", sans-serif' : '11px "Microsoft YaHei", sans-serif'
        const tw = ctx.measureText(text).width
        const bx = pt.x - tw * 0.5 - 4
        const by = pt.y - pt.r - 20
        const box = { x1: bx, y1: by, x2: bx + tw + 8, y2: by + 16 }
        const collides = !isFocusRoot && !isLocked && labelBoxes.some(o => !(box.x2 < o.x1 || box.x1 > o.x2 || box.y2 < o.y1 || box.y1 > o.y2))
        if (!collides) {
          labelBoxes.push(box)
          ctx.fillStyle = 'rgba(13,20,36,0.82)'
          ctx.fillRect(box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1)
          ctx.fillStyle = style.text
          ctx.fillText(text, pt.x - tw * 0.5, by + 12)
        }
      }
      ctx.restore()
    }

    // Store placementMap ref check to prevent unused warnings
    void placementMap
  }

  let lastRenderedBundle = null
  let lastSearchQuery = null
  let pointerHeldWorkflowId = null
  const wfButtonsById = new Map()
  const assetButtonsById = new Map()

  function updateListHighlights(state) {
    for (const [id, btn] of wfButtonsById.entries()) {
      const isHeld = state.heldWorkflowId === id
      btn.style.borderColor = isHeld ? '#8b7dff' : '#263659'
      btn.style.background = isHeld ? '#2f2c64' : '#16213a'
    }
    for (const [id, btn] of assetButtonsById.entries()) {
      const isLocked = state.lockedAssetId === id
      btn.style.borderColor = isLocked ? '#ff6bb2' : '#263659'
      btn.style.background = isLocked ? '#42203a' : '#16213a'
    }
  }

  function renderLists(state) {
    clearScope(listCleanups)
    wfButtonsById.clear()
    assetButtonsById.clear()
    lastRenderedBundle = state.bundle
    lastSearchQuery = state.searchQuery

    const q = state.searchQuery.trim().toLowerCase()
    const match = n => !q || n.label.toLowerCase().includes(q) || n.id.toLowerCase().includes(q)

    wfList.textContent = ''
    const wfs = state.bundle.projection.visibleNodes.filter(n => n.kind === 'workflow' && match(n))
    for (const wf of wfs) {
      const isHeld = state.heldWorkflowId === wf.id
      const btn = el(
        doc,
        'button',
        {
          type: 'button',
          'data-testid': `ko-wf-${wf.workflowId ?? wf.id}`,
          style: `text-align:left;padding:5px 8px;border-radius:6px;border:1px solid ${isHeld ? '#8b7dff' : '#263659'};background:${isHeld ? '#2f2c64' : '#16213a'};color:#eef3ff;cursor:pointer;font-size:12px;`,
        },
        `${wf.label}`,
      )
      addScopedListener(listCleanups, btn, 'pointerdown', ev => {
        if (ev.button !== 0 && ev.pointerType === 'mouse') return
        pointerHeldWorkflowId = wf.id
        controller.holdWorkflow(wf.id)
      })
      addScopedListener(listCleanups, btn, 'pointerup', () => {
        if (pointerHeldWorkflowId === wf.id) pointerHeldWorkflowId = null
        controller.releaseHold()
      })
      addScopedListener(listCleanups, btn, 'pointercancel', () => {
        if (pointerHeldWorkflowId === wf.id) pointerHeldWorkflowId = null
        controller.cancelTransient('pointercancel')
      })
      addScopedListener(listCleanups, btn, 'keydown', ev => {
        if (ev.code === 'Space') {
          ev.preventDefault()
          controller.holdWorkflow(wf.id)
        } else if (ev.code === 'Enter') {
          ev.preventDefault()
          controller.clickNode(wf.id)
        }
      })
      addScopedListener(listCleanups, btn, 'keyup', ev => {
        if (ev.code === 'Space') controller.releaseHold()
      })
      wfButtonsById.set(wf.id, btn)
      wfList.appendChild(btn)
    }

    assetList.textContent = ''
    const assets = state.bundle.projection.visibleNodes
      .filter(n => (n.kind === 'parser' || n.kind === 'rule' || n.kind === 'externalPackage') && match(n))
      .filter(n => state.bundle.projection.assetIndex[n.id]?.isSharedWithinKnownScope || q.length > 0)
      .slice(0, 40)
    for (const a of assets) {
      const idxEntry = state.bundle.projection.assetIndex[a.id]
      const isLocked = state.lockedAssetId === a.id
      const btn = el(
        doc,
        'button',
        {
          type: 'button',
          'data-testid': `ko-asset-${a.id}`,
          style: `text-align:left;padding:5px 8px;border-radius:6px;border:1px solid ${isLocked ? '#ff6bb2' : '#263659'};background:${isLocked ? '#42203a' : '#16213a'};color:#e6eeff;cursor:pointer;font-size:11px;word-break:break-all;`,
        },
        `${truncateLabel(a.label, 28)} (${idxEntry?.reverseWorkflowIds.length ?? 0} wf)`,
      )
      addScopedListener(listCleanups, btn, 'click', () => controller.clickNode(a.id))
      assetButtonsById.set(a.id, btn)
      assetList.appendChild(btn)
    }
  }

  function renderInspector(state) {
    clearScope(inspectorCleanups)
    const hl = state.highlight
    statusPill.textContent =
      hl.mode === 'held'
        ? `临时聚焦: ${hl.focusId}`
        : hl.mode === 'locked'
          ? `已锁定反查: ${hl.focusId}`
          : hl.mode === 'hovered'
            ? `悬停: ${hl.focusId}`
            : `总览 · ${state.bundle.projection.stats.workflowCount} 工作流 / ${state.bundle.projection.stats.uniqueVisibleNodes} 可见节点`

    btnToggleUnverified.setAttribute('aria-pressed', state.showUnverified ? 'true' : 'false')
    btnToggleUnverified.textContent = state.showUnverified ? '待核验 / 未绑定层：开' : '待核验 / 未绑定层：关'
    btnToggleUnverified.style.background = state.showUnverified ? '#2c3d69' : '#16223c'

    inspector.textContent = ''
    if (state.notice) {
      inspector.appendChild(
        el(doc, 'div', { style: 'padding:6px 8px;border-radius:6px;background:#26385f;color:#dce8ff;font-size:11px;' }, state.notice),
      )
    }

    const appendUnverifiedLayer = () => {
      if (!state.showUnverified) return
      const box = el(doc, 'div', {
        'data-testid': 'ko-unverified-panel',
        style: 'padding:8px;border-radius:8px;background:#141f36;border:1px dashed #4a6396;font-size:11px;line-height:1.6;',
      })
      box.appendChild(el(doc, 'div', { style: 'font-weight:600;color:#ffdca8;margin-bottom:4px;' }, '待核验 / 未绑定层（默认不参与实线高亮）'))
      const unv = state.bundle.projection.unverifiedLinks ?? []
      box.appendChild(el(doc, 'div', { style: 'color:#b5c5ec;' }, `待核验依赖边：${unv.length} 条`))
      for (const l of unv.slice(0, 12)) {
        box.appendChild(el(doc, 'div', { style: 'color:#95a8d4;word-break:break-all;' }, `[${l.resolution}] ${l.source} → ${l.target}`))
      }
      const unb = state.bundle.projection.unboundCapabilities ?? []
      box.appendChild(el(doc, 'div', { style: 'color:#9ee6b8;margin-top:4px;' }, `未绑定能力：${unb.length} 项（禁止按名称猜测依赖）`))
      for (const capId of unb) {
        box.appendChild(el(doc, 'div', { style: 'color:#7fc89b;word-break:break-all;' }, capId))
      }
      box.appendChild(el(doc, 'div', { style: 'color:#9fb2de;margin-top:4px;' }, `源图未解析诊断：${state.bundle.projection.stats.sourceUnresolvedCount} 项`))
      inspector.appendChild(box)
    }

    if (state.bundle.projection.visibleNodes.length === 0) {
      inspector.appendChild(el(doc, 'h3', { style: 'margin:0;font-size:14px;color:#fff;' }, '海洋总览'))
      inspector.appendChild(el(doc, 'div', { style: 'color:#aec2ef;' }, '当前快照为空（0 个工作流 / 0 个可见节点）。'))
      appendUnverifiedLayer()
      return
    }

    if (!hl.focusId) {
      const st = state.bundle.projection.stats
      inspector.appendChild(el(doc, 'h3', { style: 'margin:0;font-size:14px;color:#fff;' }, '海洋总览'))
      inspector.appendChild(
        el(
          doc,
          'div',
          { style: 'color:#aec2ef;line-height:1.7;' },
          `工作流：${st.workflowCount}（分类 ${st.categoryCount}）\n可见节点：${st.uniqueVisibleNodes}\n可画折叠关系：${st.displayLinkCount}（条件 ${st.conditionalLinkCount}）\n计量挂件：${st.measurementLinkCount}\n未解析项（源图）：${st.sourceUnresolvedCount}`,
        ),
      )
      inspector.appendChild(
        el(
          doc,
          'div',
          { style: 'padding:8px;border-radius:8px;background:#0d1629;border:1px solid #243354;color:#98addb;font-size:11px;line-height:1.6;' },
          '按住左侧任意工作流可临时查看可信依赖；点击共享资产（如 pdfjs-dist 或 downloadXlsxSheets）可锁定反查；箭头始终表示静态依赖方向。',
        ),
      )
      appendUnverifiedLayer()
      return
    }

    const node = state.bundle.projection.visibleNodes.find(n => n.id === hl.focusId)
    const assetEntry = state.bundle.projection.assetIndex?.[hl.focusId]
    inspector.appendChild(el(doc, 'h3', { style: 'margin:0;font-size:14px;color:#fff;word-break:break-word;' }, node?.label ?? hl.focusId))
    inspector.appendChild(
      el(
        doc,
        'div',
        { style: 'font-size:11px;color:#8fa6d9;word-break:break-all;' },
        `${hl.direction === 'reverse' ? '查询方向：反向影响（哪些工作流依赖它）' : '查询方向：正向依赖（静态依赖，非真实执行顺序）'}${assetEntry?.scopeCertainty === 'known-scope-only' ? ' · 已知范围内' : ''}\nID：${hl.focusId}`,
      ),
    )
    if (hl.capped) {
      inspector.appendChild(
        el(
          doc,
          'div',
          { style: 'padding:6px 8px;border-radius:6px;background:#4a2b1c;color:#ffd5b5;font-size:11px;' },
          `当前展示 ${hl.displayedLinkCount} / 已知 ${hl.knownLinkCount}（原因：高亮上限裁剪）`,
        ),
      )
    }

    if (hl.direction === 'reverse') {
      inspector.appendChild(el(doc, 'div', { style: 'font-weight:600;color:#d6e2ff;margin-top:4px;' }, `影响工作流（${hl.reverseWorkflowIds.length}）`))
      const expandedByKey = new Map(state.expandedOutOfBudget.map(e => [`${e.workflowId}|${e.targetAssetId}`, e]))
      for (const wfId of hl.reverseWorkflowIds) {
        const wfNode = state.bundle.projection.visibleNodes.find(n => n.id === wfId)
        const isOut = hl.outOfBudgetWorkflowIds.includes(wfId)
        const oobKey = `${wfId}|${hl.focusId}`
        const expanded = expandedByKey.get(oobKey)
        const wrap = el(doc, 'div', { style: 'padding:4px 6px;border-radius:5px;background:#16223c;' })
        const row = el(doc, 'div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px;' })
        row.appendChild(el(doc, 'span', {}, `${wfNode?.label ?? wfId}${isOut ? '（当前范围外）' : ''}`))
        if (isOut) {
          const expandBtn = el(
            doc,
            'button',
            {
              type: 'button',
              'data-testid': `ko-expand-oob-${oobKey}`,
              style:
                'padding:2px 6px;border:1px solid #5976b3;border-radius:4px;background:#243863;color:#eef4ff;font-size:10px;cursor:pointer;white-space:nowrap;',
            },
            expanded ? '已展开' : '展开路径',
          )
          addScopedListener(inspectorCleanups, expandBtn, 'click', () => {
            const gen = controller.nextGeneration()
            const exp =
              typeof options.onExpandOutOfBudget === 'function'
                ? options.onExpandOutOfBudget(wfId, hl.focusId)
                : state.bundle.projection.outOfBudgetPaths?.[oobKey]
            if (exp && (exp.found !== false) && Array.isArray(exp.sourceEdgeIds) && exp.sourceEdgeIds.length > 0) {
              controller.recordExpandedPath(gen, wfId, hl.focusId, {
                found: true,
                workflowId: wfId,
                targetAssetId: hl.focusId,
                sourceEdgeIds: exp.sourceEdgeIds,
                evidenceIds: exp.evidenceIds ?? [],
                resolution: exp.resolution ?? 'confirmed',
              })
            }
          })
          row.appendChild(expandBtn)
        }
        wrap.appendChild(row)
        if (expanded) {
          const expBox = el(doc, 'div', {
            'data-testid': `ko-oob-proof-${oobKey}`,
            style: 'margin-top:4px;padding-top:4px;border-top:1px solid #2a3e68;font-size:10px;color:#a9bce6;word-break:break-all;line-height:1.45;',
          })
          expBox.appendChild(el(doc, 'div', {}, `等级：${expanded.resolution} · 路径：${expanded.sourceEdgeIds.join(' → ')}`))
          for (const evId of (expanded.evidenceIds ?? []).slice(0, 6)) {
            const ev = state.bundle.projection.evidenceRefs[evId]
            if (ev) {
              expBox.appendChild(
                el(doc, 'div', { style: 'color:#7fd8e8;' }, `${ev.repoRelativePath}:${ev.lineStart} (${ev.symbol})${ev.jsonPointer ? ` ${ev.jsonPointer}` : ''}`),
              )
            }
          }
          wrap.appendChild(expBox)
        }
        inspector.appendChild(wrap)
      }
    }

    inspector.appendChild(
      el(doc, 'div', { style: 'font-weight:600;color:#d6e2ff;margin-top:4px;' }, `折叠关系与证据（${hl.displayedLinkCount} / 已知 ${hl.knownLinkCount}）`),
    )
    const activeSet = new Set(hl.activeLinkIds)
    const activeLinks = state.bundle.projection.displayLinks.filter(l => activeSet.has(l.id))
    for (const link of activeLinks) {
      const sourceNode = state.bundle.projection.visibleNodes.find(n => n.id === link.source)
      const targetNode = state.bundle.projection.visibleNodes.find(n => n.id === link.target)
      const gradeTag = link.resolution === 'conditional' ? '[条件]' : link.relation === 'measurement' ? '[计量]' : '[确定]'
      const labelText =
        hl.direction === 'reverse'
          ? `${gradeTag} ${truncateLabel(sourceNode?.label ?? link.source, 16)} → ${truncateLabel(targetNode?.label ?? link.target, 16)}`
          : `${gradeTag} ${truncateLabel(targetNode?.label ?? link.target, 32)}`
      const item = el(doc, 'div', {
        style: 'padding:6px;border-radius:6px;background:#152039;border:1px solid #26385d;',
      })
      const btn = el(
        doc,
        'button',
        {
          type: 'button',
          'data-testid': `ko-proof-${link.id}`,
          style: 'width:100%;text-align:left;background:none;border:none;color:#eef3ff;cursor:pointer;padding:0;font-size:11px;word-break:break-all;',
        },
        `${labelText}（折叠 ${link.proofs[0]?.hiddenNodeCount ?? 0} 节点，${link.proofs[0]?.sourceEdgeIds.length ?? 0} 边）`,
      )
      addScopedListener(inspectorCleanups, btn, 'click', () => controller.toggleProofLink(link.id))
      item.appendChild(btn)
      if (state.expandedProofLinkId === link.id) {
        const proofBox = el(doc, 'div', { style: 'margin-top:6px;padding-top:6px;border-top:1px solid #283a61;font-size:11px;color:#a9bce6;line-height:1.5;word-break:break-all;' })
        if (link.representativeOnly) {
          proofBox.appendChild(el(doc, 'div', { style: 'color:#ffd599;' }, '代表路径（非穷举）'))
        }
        for (const p of link.proofs) {
          proofBox.appendChild(el(doc, 'div', {}, `来源工作流：${p.workflowId || '—'} · 等级：${p.resolution}`))
          proofBox.appendChild(el(doc, 'div', {}, `路径：${p.sourceEdgeIds.join(' → ')}`))
          for (const evId of p.evidenceIds.slice(0, 6)) {
            const ev = state.bundle.projection.evidenceRefs[evId]
            if (ev) {
              proofBox.appendChild(
                el(doc, 'div', { style: 'color:#7fd8e8;' }, `${ev.repoRelativePath}:${ev.lineStart} (${ev.symbol})${ev.jsonPointer ? ` ${ev.jsonPointer}` : ''}`),
              )
            }
          }
        }
        item.appendChild(proofBox)
      }
      inspector.appendChild(item)
    }
    appendUnverifiedLayer()
  }

  let latestState = controller.getState()
  const renderAll = state => {
    latestState = state
    renderInspector(state)
    renderLists(state)
    drawScene(state)
  }

  const unsub = controller.subscribe(state => {
    latestState = state
    if (state.bundle !== lastRenderedBundle || state.searchQuery !== lastSearchQuery) {
      renderLists(state)
    } else {
      updateListHighlights(state)
    }
    renderInspector(state)
    if (state.reducedMotion) {
      drawScene(state)
    } else {
      scheduleRaf(() => drawScene(latestState))
    }
  })

  // Events on canvas & window (all tracked for symmetric cleanup)
  const hitTest = (clientX, clientY) => {
    const rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : { left: 0, top: 0 }
    const x = clientX - rect.left
    const y = clientY - rect.top
    for (let i = screenPoints.length - 1; i >= 0; i -= 1) {
      const pt = screenPoints[i]
      if (Math.hypot(x - pt.x, y - pt.y) <= pt.r + 6) return pt.nodeId
    }
    return null
  }

  addListener(searchInput, 'input', () => {
    controller.setSearchQuery(searchInput.value)
  })
  addListener(btnToggleUnverified, 'click', () => controller.setShowUnverified(!controller.getState().showUnverified))
  addListener(btnResetCam, 'click', () => controller.resetCamera())
  addListener(btnExitFocus, 'click', () => controller.escape())
  addListener(win, 'resize', () => {
    applyResponsiveLayout()
    drawScene(latestState)
  })

  addListener(canvas, 'pointerdown', ev => {
    dragStart = { x: ev.clientX, y: ev.clientY }
    dragMovedPx = 0
  })
  addListener(canvas, 'pointermove', ev => {
    if (dragStart && typeof ev.buttons === 'number' && (ev.buttons & 1) === 0) {
      dragStart = null
      dragMovedPx = 0
    }
    if (dragStart) {
      const dx = ev.clientX - dragStart.x
      const dy = ev.clientY - dragStart.y
      dragMovedPx += Math.hypot(dx, dy)
      dragStart = { x: ev.clientX, y: ev.clientY }
      controller.adjustCamera({ dYaw: -dx * 0.005, dPitch: dy * 0.004 })
    } else {
      const hit = hitTest(ev.clientX, ev.clientY)
      controller.hover(hit)
    }
  })
  addListener(canvas, 'pointerup', ev => {
    if (!dragStart) return
    const moved = dragMovedPx
    dragStart = null
    dragMovedPx = 0
    if (moved <= 6) {
      const hit = hitTest(ev.clientX, ev.clientY)
      controller.clickNode(hit, { dragDistancePx: moved })
    }
  })
  addListener(win, 'pointerup', () => {
    dragStart = null
    dragMovedPx = 0
    if (pointerHeldWorkflowId) {
      pointerHeldWorkflowId = null
      controller.releaseHold()
    }
  })
  addListener(win, 'pointercancel', () => {
    dragStart = null
    dragMovedPx = 0
    pointerHeldWorkflowId = null
    controller.cancelTransient('pointercancel')
  })
  addListener(canvas, 'pointercancel', () => {
    dragStart = null
    dragMovedPx = 0
    controller.cancelTransient('pointercancel')
  })
  addListener(canvas, 'lostpointercapture', () => {
    dragStart = null
    dragMovedPx = 0
    controller.cancelTransient('lostpointercapture')
  })
  addListener(
    canvas,
    'wheel',
    ev => {
      ev.preventDefault()
      controller.adjustCamera({ zoomFactor: ev.deltaY < 0 ? 1.08 : 0.92 })
    },
    { passive: false },
  )

  addListener(win, 'keydown', ev => {
    if (ev.key === 'Escape') controller.escape()
  })
  addListener(win, 'blur', () => {
    dragStart = null
    dragMovedPx = 0
    pointerHeldWorkflowId = null
    controller.cancelTransient('blur')
  })
  addListener(doc, 'visibilitychange', () => {
    if (doc.hidden) controller.cancelTransient('hidden')
  })
  if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
    const onMotion = ev => controller.setReducedMotion(ev.matches)
    addListener(reducedMotionQuery, 'change', onMotion)
  }

  // ResizeObserver for stage dimensions
  if (typeof win.ResizeObserver === 'function') {
    const ro = new win.ResizeObserver(entries => {
      const entry = entries[0]
      if (!entry) return
      canvasWidth = entry.contentRect.width || canvasWidth
      canvasHeight = entry.contentRect.height || canvasHeight
      drawScene(latestState)
    })
    ro.observe(stage)
    activeObservers += 1
    cleanups.push(() => {
      ro.disconnect()
      activeObservers = Math.max(0, activeObservers - 1)
    })
  }

  renderAll(latestState)

  return {
    controller,
    getDiagnostics() {
      return {
        disposed,
        activeListeners,
        activeObservers,
        activeTimers: activeTimers.size,
        activeRafs: activeRafs.size,
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsub()
      pendingRafId = null
      for (const id of activeRafs) {
        if (typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(id)
      }
      activeRafs.clear()
      for (const id of activeTimers) {
        win.clearTimeout(id)
      }
      activeTimers.clear()
      clearScope(inspectorCleanups)
      clearScope(listCleanups)
      clearScope(cleanups)
      wfButtonsById.clear()
      assetButtonsById.clear()
      container.textContent = ''
    },
  }
}
