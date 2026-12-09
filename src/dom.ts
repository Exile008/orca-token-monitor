// Thin DOM reconciler and fractional-DPR canvas renderer (< 160 lines, zero `innerHTML`, zero `eval`).
// Preserves `<canvas>` and `<select>` element identity across live updates so focus and pointer capture never drop.

import { ALLOWED_ATTRS, ALLOWED_TAGS, type ChartOp, type VChild, type VNode } from './view.ts'
import type { AgentPaletteKey } from './viewmodel.ts'

function applyAttrs(el: HTMLElement, next: VNode['attrs'], prevKeys?: Set<string>): Set<string> {
  const active = new Set<string>()
  if (next) {
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined || v === false || k.startsWith('on') || !ALLOWED_ATTRS.has(k)) continue
      active.add(k)
      const str = v === true ? '' : String(v)
      if (k === 'value' && el instanceof HTMLSelectElement) {
        if (el.value !== str) el.value = str
      } else if (k === 'selected' && el instanceof HTMLOptionElement) {
        el.selected = Boolean(v)
      } else if (el.getAttribute(k) !== str) {
        el.setAttribute(k, str)
      }
    }
  }
  const toCheck = prevKeys ?? new Set(Array.from(el.attributes, (a) => a.name))
  for (const old of toCheck) {
    if (!active.has(old)) el.removeAttribute(old)
  }
  return active
}

const attrCache = new WeakMap<HTMLElement, Set<string>>()

function createDomNode(v: VChild): Node {
  if (v === null || v === undefined) return document.createComment('')
  if (typeof v === 'string') return document.createTextNode(v)
  if (!ALLOWED_TAGS.has(v.tag)) throw new Error('Disallowed tag: ' + v.tag)
  const el = document.createElement(v.tag)
  attrCache.set(el, applyAttrs(el, v.attrs, new Set()))
  if (v.children) {
    for (const c of v.children) el.appendChild(createDomNode(c))
  }
  if (v.tag === 'select' && v.attrs?.value !== undefined && el instanceof HTMLSelectElement) {
    el.value = String(v.attrs.value)
  }
  return el
}

function patchNode(parent: Node, existing: Node | null, next: VChild): Node {
  if (!existing) {
    const created = createDomNode(next)
    parent.appendChild(created)
    return created
  }
  if (next === null || next === undefined) {
    if (existing.nodeType === Node.COMMENT_NODE) return existing
    const c = document.createComment('')
    parent.replaceChild(c, existing)
    return c
  }
  if (typeof next === 'string') {
    if (existing.nodeType === Node.TEXT_NODE) {
      if (existing.nodeValue !== next) existing.nodeValue = next
      return existing
    }
    const t = document.createTextNode(next)
    parent.replaceChild(t, existing)
    return t
  }
  if (existing.nodeType !== Node.ELEMENT_NODE || (existing as HTMLElement).tagName.toLowerCase() !== next.tag) {
    const created = createDomNode(next)
    parent.replaceChild(created, existing)
    return created
  }
  const el = existing as HTMLElement
  attrCache.set(el, applyAttrs(el, next.attrs, attrCache.get(el)))
  const nextChildren = next.children ?? []
  let cursor = el.firstChild
  for (let i = 0; i < nextChildren.length; i++) {
    const after = cursor ? cursor.nextSibling : null
    const patched = patchNode(el, cursor, nextChildren[i])
    cursor = patched === cursor ? after : patched.nextSibling
  }
  while (cursor) {
    const rm = cursor
    cursor = cursor.nextSibling
    el.removeChild(rm)
  }
  if (next.tag === 'select' && next.attrs?.value !== undefined && el instanceof HTMLSelectElement && el.value !== String(next.attrs.value)) {
    el.value = String(next.attrs.value)
  }
  return el
}

export function patchRoot(container: HTMLElement, tree: VNode): void {
  patchNode(container, container.firstChild, tree)
  while (container.childNodes.length > 1 && container.lastChild) {
    container.removeChild(container.lastChild)
  }
}

type PaletteColors = { stroke: string; fill: string; capDash: number[] }

function resolvePalette(isLight: boolean): Record<AgentPaletteKey, PaletteColors> {
  // Scheme-adapted lightness so contrast holds on both light and dark Orca themes; distinct cap dashes aid color-blind vision.
  return isLight
    ? {
        claude: { stroke: 'oklch(0.50 0.14 38)', fill: 'oklch(0.50 0.14 38 / 0.20)', capDash: [] },
        codex: { stroke: 'oklch(0.48 0.13 160)', fill: 'oklch(0.48 0.13 160 / 0.20)', capDash: [5, 2] },
        antigravity: { stroke: 'oklch(0.48 0.14 258)', fill: 'oklch(0.48 0.14 258 / 0.20)', capDash: [2, 2] },
        other: { stroke: 'oklch(0.50 0.11 85)', fill: 'oklch(0.50 0.11 85 / 0.20)', capDash: [6, 2, 2, 2] }
      }
    : {
        claude: { stroke: 'oklch(0.74 0.14 40)', fill: 'oklch(0.74 0.14 40 / 0.23)', capDash: [] },
        codex: { stroke: 'oklch(0.75 0.13 160)', fill: 'oklch(0.75 0.13 160 / 0.22)', capDash: [5, 2] },
        antigravity: { stroke: 'oklch(0.74 0.13 258)', fill: 'oklch(0.74 0.13 258 / 0.23)', capDash: [2, 2] },
        other: { stroke: 'oklch(0.76 0.12 85)', fill: 'oklch(0.76 0.12 85 / 0.22)', capDash: [6, 2, 2, 2] }
      }
}

export function paintChartOps(
  canvas: HTMLCanvasElement,
  ops: readonly ChartOp[],
  cssWidth: number,
  cssHeight: number,
  deviceWidth: number,
  deviceHeight: number
): void {
  if (cssWidth <= 0 || cssHeight <= 0) return
  const bw = Math.max(1, Math.round(deviceWidth))
  const bh = Math.max(1, Math.round(deviceHeight))
  if (canvas.width !== bw) canvas.width = bw
  if (canvas.height !== bh) canvas.height = bh
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const scaleX = bw / cssWidth
  const scaleY = bh / cssHeight
  const dpr = scaleX || 1
  const snap = (v: number) => Math.round(v * dpr) / dpr
  const hair = (v: number) => (Math.round(v * dpr) + 0.5) / dpr

  const rootStyle = getComputedStyle(document.documentElement)
  const isLight = document.documentElement.classList.contains('light')
  const fg = rootStyle.getPropertyValue('--orca-foreground').trim() || (isLight ? '#18181b' : '#f4f4f5')
  const border = rootStyle.getPropertyValue('--orca-border').trim() || (isLight ? '#e4e4e7' : '#27272a')
  const monoFont = rootStyle.getPropertyValue('--tm-font-mono').trim() || 'ui-monospace, monospace'
  const microPx = parseInt(rootStyle.getPropertyValue('--tm-fs-micro').trim(), 10) || 10
  const pal = resolvePalette(isLight)

  ctx.save()
  ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0)
  ctx.clearRect(0, 0, cssWidth, cssHeight)

  for (const op of ops) {
    if (op.kind === 'clear') {
      continue
    }
    if (op.kind === 'baseline') {
      ctx.save()
      ctx.strokeStyle = border
      ctx.lineWidth = 1 / dpr
      ctx.beginPath()
      ctx.moveTo(snap(op.x1), hair(op.y))
      ctx.lineTo(snap(op.x2), hair(op.y))
      ctx.stroke()
      ctx.restore()
    } else if (op.kind === 'ref-line') {
      ctx.save()
      ctx.strokeStyle = fg
      ctx.globalAlpha = op.style === 'peak' ? 0.24 : 0.34
      ctx.lineWidth = 1 / dpr
      ctx.setLineDash(op.style === 'peak' ? [2, 3] : [4, 3])
      const y = hair(op.y)
      ctx.beginPath()
      ctx.moveTo(snap(op.x1), y)
      ctx.lineTo(snap(op.x2), y)
      ctx.stroke()
      ctx.setLineDash([])
      ctx.globalAlpha = 0.52
      ctx.fillStyle = fg
      ctx.font = `500 ${microPx}px ${monoFont}`
      ctx.textAlign = 'right'
      ctx.textBaseline = 'bottom'
      ctx.fillText(op.label, snap(op.x2 - 2), Math.max(microPx, y - 2))
      ctx.restore()
    } else if (op.kind === 'bar') {
      const c = pal[op.palette]
      const x = snap(op.x)
      const y = snap(op.y)
      const w = Math.max(2 / dpr, snap(op.x + op.w) - x)
      const h = Math.max(2 / dpr, snap(op.y + op.h) - y)
      ctx.save()
      ctx.globalAlpha = op.dimmed ? 0.18 : op.pending ? 0.55 : 1
      ctx.fillStyle = c.fill
      ctx.fillRect(x, y, w, h)

      if (op.hatched) {
        ctx.save()
        ctx.beginPath()
        ctx.rect(x, y, w, h)
        ctx.clip()
        ctx.strokeStyle = c.stroke
        ctx.globalAlpha = (op.dimmed ? 0.18 : 0.35)
        ctx.lineWidth = 1 / dpr
        const step = 5
        for (let d = -h; d < w + h; d += step) {
          ctx.beginPath()
          ctx.moveTo(x + d, y + h)
          ctx.lineTo(x + d + h, y)
          ctx.stroke()
        }
        ctx.restore()
      }

      // Crisp top cap line whose Y directly reads tok/s against the reference lines.
      ctx.strokeStyle = c.stroke
      ctx.lineWidth = op.selected ? 2 : 1.5
      ctx.setLineDash(op.pending ? [2, 2] : c.capDash)
      ctx.beginPath()
      ctx.moveTo(x, hair(op.y))
      ctx.lineTo(x + w, hair(op.y))
      ctx.stroke()

      if (op.selected) {
        ctx.setLineDash([])
        ctx.lineWidth = 1.25
        ctx.strokeStyle = fg
        ctx.strokeRect(x + 0.5 / dpr, y + 0.5 / dpr, Math.max(1, w - 1 / dpr), Math.max(1, h - 1 / dpr))
      }
      ctx.restore()
    } else if (op.kind === 'axis-ticks') {
      ctx.save()
      ctx.fillStyle = fg
      ctx.globalAlpha = 0.42
      ctx.font = `400 ${microPx}px ${monoFont}`
      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'left'
      ctx.fillText(op.left, snap(op.plotX), snap(op.y))
      ctx.textAlign = 'center'
      ctx.fillText(op.mid, snap(op.plotX + op.plotW / 2), snap(op.y))
      ctx.textAlign = 'right'
      ctx.fillText(op.right, snap(op.plotX + op.plotW), snap(op.y))
      ctx.restore()
    }
  }
  ctx.restore()
}
