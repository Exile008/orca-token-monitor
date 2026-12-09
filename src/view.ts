// Pure virtual DOM tree (`VNode`) and canvas draw commands (`ChartOp[]`) built from `PanelViewModel`.
// No browser globals are touched here so Node tests can verify every text string, attribute and draw command.

import { fmtDuration, fmtRate, fmtTokens } from './format.ts'
import type { AgentPaletteKey, ChartModel, PanelViewModel, SessionRowViewModel } from './viewmodel.ts'

export type VAttrs = Record<string, string | number | boolean | undefined>
export type VChild = VNode | string | null

export type VNode = {
  tag: string
  key?: string
  attrs?: VAttrs
  children?: VChild[]
}

export const ALLOWED_TAGS = new Set([
  'div',
  'section',
  'header',
  'main',
  'h2',
  'strong',
  'span',
  'p',
  'button',
  'select',
  'option',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'canvas',
  'dl',
  'dt',
  'dd'
])

export const ALLOWED_ATTRS = new Set([
  'id',
  'class',
  'role',
  'title',
  'tabindex',
  'disabled',
  'selected',
  'value',
  'type',
  'scope',
  'colspan',
  'width',
  'height',
  'hidden',
  'style',
  'aria-label',
  'aria-expanded',
  'aria-pressed',
  'aria-selected',
  'aria-current',
  'aria-live',
  'aria-hidden',
  'data-action',
  'data-id',
  'data-agent',
  'data-size',
  'data-tier',
  'data-step',
  'data-pct'
])

export function h(tag: string, attrs?: VAttrs | null, ...children: (VChild | VChild[])[]): VNode {
  if (!ALLOWED_TAGS.has(tag)) throw new Error('Disallowed tag: ' + tag)
  const flat: VChild[] = []
  for (const c of children) {
    if (Array.isArray(c)) {
      for (const inner of c) if (inner !== null && inner !== undefined && inner !== '') flat.push(inner)
    } else if (c !== null && c !== undefined && c !== '') {
      flat.push(c)
    }
  }
  let clean: VAttrs | undefined
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue
      if (k.startsWith('on') || !ALLOWED_ATTRS.has(k)) throw new Error('Disallowed attribute: ' + k)
      if (!clean) clean = {}
      clean[k] = v
    }
  }
  return { tag, attrs: clean, children: flat.length ? flat : undefined }
}

export type ChartOp =
  | { kind: 'clear'; w: number; h: number }
  | { kind: 'baseline'; x1: number; x2: number; y: number }
  | { kind: 'ref-line'; style: 'peak' | 'last-turn'; x1: number; x2: number; y: number; label: string }
  | {
      kind: 'bar'
      x: number
      y: number
      w: number
      h: number
      palette: AgentPaletteKey
      hatched: boolean
      dimmed: boolean
      selected: boolean
      pending?: boolean
    }
  | { kind: 'axis-ticks'; left: string; mid: string; right: string; plotX: number; plotW: number; y: number }

export function buildChartOps(chart: ChartModel, lang: 'en' | 'zh' = 'en'): ChartOp[] {
  const ops: ChartOp[] = [{ kind: 'clear', w: chart.width, h: chart.height }]
  const x1 = chart.plotX
  const x2 = chart.plotX + chart.plotW
  const bottom = chart.plotY + chart.plotH

  if (chart.peakY !== null && chart.peakText) {
    ops.push({
      kind: 'ref-line',
      style: 'peak',
      x1,
      x2,
      y: chart.peakY,
      label: (lang === 'zh' ? '峰值 ' : 'Peak ') + chart.peakText
    })
  }
  if (chart.lastTurnY !== null && chart.lastTurnText && (chart.peakY === null || Math.abs(chart.lastTurnY - chart.peakY) >= 11)) {
    ops.push({
      kind: 'ref-line',
      style: 'last-turn',
      x1,
      x2,
      y: chart.lastTurnY,
      label: (lang === 'zh' ? '均值 ' : 'Avg ') + chart.lastTurnText
    })
  }

  for (const b of chart.drawOrder) {
    ops.push({
      kind: 'bar',
      x: b.x,
      y: b.y,
      w: b.w,
      h: b.h,
      palette: b.palette,
      hatched: b.coarse,
      dimmed: b.dimmed,
      selected: b.selected
    })
  }

  if (chart.pending) {
    ops.push({
      kind: 'bar',
      x: chart.pending.x,
      y: chart.pending.y,
      w: chart.pending.w,
      h: chart.pending.h,
      palette: chart.pending.palette,
      hatched: true,
      dimmed: false,
      selected: false,
      pending: true
    })
  }

  ops.push({ kind: 'baseline', x1, x2, y: bottom })
  ops.push({
    kind: 'axis-ticks',
    left: chart.leftTick,
    mid: chart.midTick,
    right: chart.rightTick,
    plotX: chart.plotX,
    plotW: chart.plotW,
    y: chart.height - 3
  })
  return ops
}

function pctWidthStyle(pct: number): string {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0))
  return `width:${clamped.toFixed(2)}%`
}

function renderTopBar(vm: Extract<PanelViewModel, { kind: 'ready' }>): VNode {
  const sizes: ('small' | 'default' | 'large')[] = ['small', 'default', 'large']
  const sizeLabels = { small: 'A-', default: 'A', large: 'A+' } as const
  return h(
    'header',
    { class: 'tm-topbar' },
    h(
      'div',
      { class: 'tm-select-wrap' },
      h(
        'select',
        {
          class: 'tm-select',
          'aria-label': vm.sessionSelectLabel,
          'data-action': 'select-session',
          value: vm.selectedSessionId
        },
        vm.sessionOptions.map((o) => h('option', { value: o.value, selected: o.value === vm.selectedSessionId }, o.label))
      )
    ),
    vm.stale ? h('span', { class: 'tm-status-tag tm-hatched' }, vm.lang === 'zh' ? '未刷新' : 'stale') : null,
    h('span', { class: vm.activityWorking ? 'tm-status-tag tm-status-active' : 'tm-status-tag' }, vm.activityText),
    h(
      'div',
      { class: 'tm-tools', role: 'group', 'aria-label': 'Display options' },
      sizes.map((sz) =>
        h(
          'button',
          {
            type: 'button',
            class: vm.textSize === sz ? 'tm-tool-btn tm-tool-on' : 'tm-tool-btn',
            'data-action': 'set-size',
            'data-size': sz,
            'aria-pressed': vm.textSize === sz ? 'true' : 'false',
            title: vm.sizeTitles[sz]
          },
          sizeLabels[sz]
        )
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'tm-tool-btn',
          'data-action': 'copy-summary',
          title: vm.copyBtnText
        },
        vm.copyBtnText
      )
    )
  )
}

function renderHeroAndChart(vm: Extract<PanelViewModel, { kind: 'ready' }>): VNode {
  const srRows = vm.chart.bars.slice(-12).map((b) =>
    h(
      'tr',
      null,
      h('td', null, b.agentName),
      h('td', null, `${fmtRate(b.rate)} tok/s`),
      h('td', null, fmtTokens(b.out)),
      h('td', null, fmtDuration(b.durMs))
    )
  )

  return h(
    'section',
    { class: 'tm-hero-section' },
    vm.contextTopPct !== null
      ? h(
          'div',
          {
            class: vm.contextTopWarn ? 'tm-ctx-horizon tm-ctx-warn' : 'tm-ctx-horizon',
            role: 'progressbar',
            'aria-label': vm.lang === 'zh' ? '上下文占用比例' : 'Context window occupancy',
            'data-pct': vm.contextTopPct
          },
          h('div', { class: 'tm-ctx-horizon-fill', style: pctWidthStyle(vm.contextTopPct) })
        )
      : null,
    h(
      'div',
      { class: 'tm-hero-row' },
      h(
        'button',
        {
          type: 'button',
          class: 'tm-hero-btn',
          'data-action': 'toggle-compact',
          'aria-pressed': vm.compact ? 'true' : 'false',
          title: vm.compactToggleTitle
        },
        h(
          'h2',
          { class: 'tm-hero-heading' },
          h('span', { class: 'tm-num tm-hero-val' }, vm.heroValueText),
          vm.heroUnitText ? ' ' : null,
          vm.heroUnitText ? h('span', { class: 'tm-hero-unit' }, vm.heroUnitText) : null
        )
      ),
      h(
        'span',
        {
          class: vm.heroModeLive
            ? 'tm-mode tm-mode-live'
            : vm.heroInspecting
              ? 'tm-mode tm-mode-inspect'
              : 'tm-mode'
        },
        vm.heroModeLive ? h('span', { class: 'tm-live-dot', 'aria-hidden': 'true' }) : null,
        vm.heroModeText
      )
    ),
    vm.heroSubText ? h('p', { class: 'tm-hero-sub' }, vm.heroSubText) : null,
    h(
      'div',
      { class: 'tm-chart-well' },
      h('canvas', {
        id: 'tm-rate-canvas',
        class: 'tm-chart-canvas',
        tabindex: 0,
        role: 'img',
        'aria-label': vm.chartLabel
      }),
      srRows.length > 0
        ? h(
            'table',
            { class: 'tm-sr-only', 'aria-label': vm.chartLabel },
            h('tbody', null, srRows)
          )
        : null
    )
  )
}

function renderSummary(vm: Extract<PanelViewModel, { kind: 'ready' }>): VNode {
  const s = vm.summary
  return h(
    'section',
    { class: 'tm-section', 'aria-label': s.heading },
    h(
      'div',
      { class: 'tm-section-head' },
      h('span', { class: 'tm-section-title' }, s.heading)
    ),
    s.inputSegments.length > 0
      ? h(
          'div',
          { class: 'tm-split-bars' },
          h(
            'div',
            { class: 'tm-bar-track', title: vm.lang === 'zh' ? '输入构成' : 'Input breakdown' },
            s.inputSegments.map((seg) =>
              h('span', {
                class: `tm-bar-seg tm-seg-${seg.key}`,
                style: pctWidthStyle(seg.pct),
                title: `${seg.label}: ${seg.valueText}`
              })
            )
          ),
          s.outputSegments.length > 1
            ? h(
                'div',
                { class: 'tm-bar-track tm-bar-track-out', title: vm.lang === 'zh' ? '输出构成' : 'Output breakdown' },
                s.outputSegments.map((seg) =>
                  h('span', {
                    class: `tm-bar-seg tm-seg-${seg.key}`,
                    style: pctWidthStyle(seg.pct),
                    title: `${seg.label}: ${seg.valueText}`
                  })
                )
              )
            : null
        )
      : null,
    h(
      'dl',
      { class: s.backfilling ? 'tm-kv tm-kv-approx' : 'tm-kv' },
      s.items.map((it) =>
        h(
          'div',
          { class: 'tm-kv-row' },
          h('dt', { class: 'tm-kv-label' }, it.label),
          h('dd', { class: it.tone ? `tm-num tm-kv-val tm-tone-${it.tone}` : 'tm-num tm-kv-val' }, it.value)
        )
      )
    ),
    s.contextText !== null
      ? h(
          'div',
          { class: 'tm-ctx-block' },
          h(
            'div',
            { class: 'tm-kv-row' },
            h('span', { class: 'tm-kv-label' }, s.contextLabel),
            h('span', { class: s.contextWarn ? 'tm-num tm-kv-val tm-tone-warning' : 'tm-num tm-kv-val' }, s.contextText)
          ),
          s.contextPct !== null
            ? h(
                'div',
                {
                  class: s.contextWarn ? 'tm-progress tm-progress-warn' : 'tm-progress',
                  role: 'progressbar',
                  'aria-label': vm.lang === 'zh' ? '上下文占用比例' : 'Context window occupancy',
                  'data-pct': s.contextPct
                },
                h('div', { class: 'tm-progress-fill', style: pctWidthStyle(s.contextPct) })
              )
            : null
        )
      : null
  )
}

function renderAgents(vm: Extract<PanelViewModel, { kind: 'ready' }>): VNode | null {
  if (vm.agents.length === 0) return null
  return h(
    'section',
    { class: 'tm-section' },
    h(
      'div',
      { class: 'tm-section-head' },
      h('span', { class: 'tm-section-title' }, vm.byAgentHeading),
      h(
        'div',
        { class: 'tm-section-meta' },
        vm.focusedAgent !== null
          ? h(
              'button',
              { type: 'button', class: 'tm-link-btn', 'data-action': 'focus-agent', 'data-agent': '' },
              vm.clearAgentFilterText
            )
          : null,
        h('span', { class: 'tm-muted' }, vm.agentCountText)
      )
    ),
    h(
      'div',
      { class: 'tm-agent-list' },
      vm.agents.map((a) =>
        h(
          'div',
          {
            class: `tm-agent-row tm-pal-${a.palette}${a.focused ? ' tm-agent-focused' : ''}${vm.focusedAgent && !a.focused ? ' tm-agent-dim' : ''}`
          },
          h(
            'div',
            { class: 'tm-agent-main' },
            h(
              'button',
              {
                type: 'button',
                class: 'tm-agent-pick',
                'data-action': 'focus-agent',
                'data-agent': a.kind,
                'aria-pressed': a.focused ? 'true' : 'false'
              },
              h('span', { class: a.working ? 'tm-agent-chip tm-chip-live' : 'tm-agent-chip' }, a.name),
              a.modelShort
                ? h('span', { class: 'tm-agent-model', title: a.modelFull }, a.modelShort)
                : null
            ),
            h('span', { class: 'tm-num tm-agent-rate' }, a.rateText)
          ),
          h(
            'div',
            { class: 'tm-progress tm-agent-share', role: 'progressbar', 'aria-label': a.shareAria, 'data-pct': a.sharePct },
            h('div', { class: 'tm-progress-fill', style: pctWidthStyle(a.sharePct) })
          ),
          a.subBars.length > 0
            ? h(
                'div',
                { class: 'tm-subbar-row', 'aria-hidden': 'true' },
                a.subBars.map((sb) =>
                  h('span', {
                    class: sb.active ? 'tm-subbar-seg tm-subbar-on' : 'tm-subbar-seg',
                    style: pctWidthStyle(sb.sharePct)
                  })
                )
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              class: 'tm-collapse-btn',
              'data-action': 'toggle-agent',
              'data-agent': a.kind,
              'aria-expanded': a.expanded ? 'true' : 'false'
            },
            h('span', { class: 'tm-caret', 'aria-hidden': 'true' }, a.expanded ? '▾' : '▸'),
            h('span', { class: 'tm-collapse-title' }, a.summaryTitle)
          ),
          a.expanded
            ? h(
                'div',
                { class: 'tm-agent-details' },
                h(
                  'dl',
                  { class: 'tm-kv tm-kv-compact' },
                  a.detailItems.map((it) =>
                    h(
                      'div',
                      { class: 'tm-kv-row' },
                      h('dt', { class: 'tm-kv-label' }, it.label),
                      h('dd', { class: 'tm-num tm-kv-val' }, it.value)
                    )
                  )
                ),
                a.subLines.map((line) => h('p', { class: 'tm-sub-line' }, line)),
                a.moreSubsText ? h('p', { class: 'tm-sub-line' }, a.moreSubsText) : null
              )
            : null
        )
      )
    )
  )
}

function renderSessionCell(row: SessionRowViewModel, key: 'session' | 'rate' | 'total' | 'updated'): VNode {
  if (key === 'session') {
    return h(
      'td',
      { class: 'tm-td-session' },
      h('span', { class: 'tm-trunc', title: row.sessionText }, row.sessionText)
    )
  }
  const val = key === 'rate' ? row.rateText : key === 'total' ? row.totalText : row.updatedText
  return h('td', { class: 'tm-num tm-td-num' }, val)
}

function renderSessions(vm: Extract<PanelViewModel, { kind: 'ready' }>): VNode | null {
  if (vm.sessions.length === 0) return null
  return h(
    'section',
    { class: 'tm-section' },
    h(
      'button',
      {
        type: 'button',
        class: 'tm-collapse-btn tm-sessions-toggle',
        'data-action': 'toggle-sessions',
        'aria-expanded': vm.sessionsOpen ? 'true' : 'false'
      },
      h('span', { class: 'tm-caret', 'aria-hidden': 'true' }, vm.sessionsOpen ? '▾' : '▸'),
      h('span', { class: 'tm-section-title' }, vm.sessionsTitle)
    ),
    vm.sessionsOpen
      ? h(
          'div',
          { class: 'tm-table-wrap' },
          h(
            'table',
            { class: 'tm-table', 'aria-label': vm.workspaceSessionsLabel },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                vm.sessionColumns.map((col) =>
                  h('th', { scope: 'col', class: col.align === 'end' ? 'tm-th-num' : 'tm-th-start' }, col.label)
                )
              )
            ),
            h(
              'tbody',
              null,
              vm.sessions.map((row) =>
                h(
                  'tr',
                  {
                    class: row.selected ? 'tm-tr tm-tr-selected' : 'tm-tr',
                    tabindex: 0,
                    'data-action': 'select-row',
                    'data-id': row.id,
                    'aria-selected': row.selected ? 'true' : 'false'
                  },
                  vm.sessionColumns.map((col) => renderSessionCell(row, col.key))
                )
              )
            )
          )
        )
      : null
  )
}

export function renderPanel(vm: PanelViewModel): VNode {
  const rootAttrs: VAttrs = {
    class: `tm-root tm-size-${vm.textSize} tm-tier-${vm.tier}`,
    'data-size': vm.textSize,
    'data-tier': vm.tier
  }

  if (vm.kind === 'no-workspace' || vm.kind === 'empty') {
    return h(
      'main',
      rootAttrs,
      h(
        'section',
        { class: 'tm-empty', role: 'status' },
        h('h2', { class: 'tm-empty-title' }, vm.title),
        h('p', { class: 'tm-empty-desc' }, vm.description)
      )
    )
  }

  if (vm.kind === 'loading') {
    return h(
      'main',
      rootAttrs,
      h(
        'section',
        { class: 'tm-skeleton', role: 'status', 'aria-label': vm.label },
        h('div', { class: 'tm-skel-line tm-skel-lg' }),
        h('div', { class: 'tm-skel-block' }),
        h('div', { class: 'tm-skel-line' }),
        h('div', { class: 'tm-skel-line tm-skel-short' })
      )
    )
  }

  if (vm.compact) {
    const grossItem = vm.summary.items.find((x) => x.key === 'gross')
    const outItem = vm.summary.items.find((x) => x.key === 'out')
    return h(
      'main',
      rootAttrs,
      renderTopBar(vm),
      renderHeroAndChart(vm),
      h(
        'div',
        { class: 'tm-compact-footer' },
        outItem ? h('span', { class: 'tm-muted' }, `${outItem.label}: `) : null,
        outItem ? h('span', { class: 'tm-num' }, outItem.value) : null,
        grossItem ? h('span', { class: 'tm-muted' }, ` · ${grossItem.label}: `) : null,
        grossItem ? h('span', { class: 'tm-num' }, grossItem.value) : null
      )
    )
  }

  return h(
    'main',
    rootAttrs,
    renderTopBar(vm),
    vm.isRemote
      ? h(
          'section',
          { class: 'tm-notice', role: 'note', 'aria-label': vm.remoteTitle },
          h('strong', SafeTitle(vm.remoteTitle), vm.remoteTitle),
          h('p', { class: 'tm-notice-body' }, vm.remoteDesc)
        )
      : null,
    vm.degraded ? h('p', { class: 'tm-degraded' }, vm.degradedNote) : null,
    vm.tier === 'wide'
      ? h(
          'div',
          { class: 'tm-grid-wide' },
          h('div', { class: 'tm-col-primary' }, renderHeroAndChart(vm), renderAgents(vm)),
          h('div', { class: 'tm-col-secondary' }, renderSummary(vm), renderSessions(vm))
        )
      : h('div', { class: 'tm-stack' }, renderHeroAndChart(vm), renderSummary(vm), renderAgents(vm), renderSessions(vm))
  )
}

function SafeTitle(_title: string): VAttrs {
  return { class: 'tm-notice-title' }
}

/** Collects every visible text node and aria-label inside a VNode tree (for Node tests and parity checks). */
export function collectVNodeText(node: VChild, out: string[] = []): string[] {
  if (node === null || node === undefined) return out
  if (typeof node === 'string') {
    const t = node.trim()
    if (t) out.push(t)
    return out
  }
  const al = node.attrs?.['aria-label']
  if (typeof al === 'string' && al.trim()) out.push(al.trim())
  if (node.children) {
    // Also push joined direct text of headings/paragraphs so compound inline runs (`114.2` + `tok/s`) match verbatim.
    if (node.tag === 'h2' || node.tag === 'p') {
      const joined = flattenInlineText(node).replace(/\s+/g, ' ').trim()
      if (joined) out.push(joined)
    }
    for (const c of node.children) collectVNodeText(c, out)
  }
  return out
}

function flattenInlineText(node: VChild): string {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  return (node.children ?? []).map(flattenInlineText).join('')
}

export function countVNodes(node: VChild): number {
  if (node === null || node === undefined) return 0
  if (typeof node === 'string') return 1
  return 1 + (node.children ?? []).reduce((n, c) => n + countVNodes(c), 0)
}
