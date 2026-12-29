import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import * as echarts from 'echarts/core'
import { BarChart, HeatmapChart, LineChart, PieChart, ScatterChart } from 'echarts/charts'
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
  VisualMapComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { EChartsCoreOption } from 'echarts/core'
import { CHART_COLORS, prefersReducedMotion } from '../utils/chart-format'

echarts.use([
  LineChart,
  BarChart,
  PieChart,
  ScatterChart,
  HeatmapChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  VisualMapComponent,
  DataZoomComponent,
  MarkLineComponent,
  CanvasRenderer,
])

export type ChartOption = EChartsCoreOption

function computeStructuralSignature(opt: ChartOption): string {
  const s = opt as Record<string, unknown>
  const series = Array.isArray(s.series) ? s.series : []
  const types = series.map(item => String((item as Record<string, unknown>)?.type ?? '')).join(',')
  const hasZoom = Boolean(s.dataZoom)
  const hasVMap = Boolean(s.visualMap)
  const xType = String(((s.xAxis as Record<string, unknown> | undefined)?.type) ?? '')
  const yType = String(((s.yAxis as Record<string, unknown> | undefined)?.type) ?? '')
  return `${types}|z:${hasZoom}|v:${hasVMap}|x:${xType}|y:${yType}`
}

/**
 * Tree-shaken ECharts composable with unified ResizeObserver,
 * smooth morphing updates (replaceMerge on series), reduced-motion handling,
 * click callback, and leak-free dispose().
 */
export function useChart(
  elRef: Ref<HTMLElement | null>,
  optionRef: Ref<ChartOption | null>,
  options: {
    onClick?: (params: unknown) => void
  } = {},
) {
  const ready = ref(false)
  let instance: echarts.ECharts | null = null
  let resizeObserver: ResizeObserver | null = null
  let resizeRaf: number | null = null
  let lastStructSig = ''
  let hasRendered = false

  function init(): void {
    const el = elRef.value
    if (!el || instance) return
    instance = echarts.init(el, undefined, { renderer: 'canvas' })
    if (options.onClick) {
      instance.on('click', params => options.onClick?.(params))
    }
    applyOption()
    ready.value = true

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(entries => {
        const entry = entries[0]
        if (entry && (entry.contentRect.width === 0 || entry.contentRect.height === 0)) return
        if (resizeRaf !== null) cancelAnimationFrame(resizeRaf)
        resizeRaf = requestAnimationFrame(() => {
          instance?.resize()
          resizeRaf = null
        })
      })
      resizeObserver.observe(el)
    }
  }

  function applyOption(): void {
    if (!instance || !optionRef.value) return
    const reduced = prefersReducedMotion()
    const nextSig = computeStructuralSignature(optionRef.value)
    const needsFullReplace = !hasRendered || nextSig !== lastStructSig
    const base: ChartOption = {
      animation: !reduced,
      animationDuration: reduced ? 0 : 380,
      animationDurationUpdate: reduced ? 0 : 420,
      animationEasingUpdate: 'cubicOut',
      textStyle: {
        fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
        color: CHART_COLORS.textPrimary,
      },
      ...optionRef.value,
    }
    if (needsFullReplace) {
      instance.setOption(base, { notMerge: true, lazyUpdate: false })
    } else {
      instance.setOption(base, { notMerge: false, replaceMerge: ['series'], lazyUpdate: true })
    }
    lastStructSig = nextSig
    hasRendered = true
  }

  function dispose(): void {
    if (resizeRaf !== null) {
      cancelAnimationFrame(resizeRaf)
      resizeRaf = null
    }
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
    if (instance) {
      instance.dispose()
      instance = null
    }
    hasRendered = false
    lastStructSig = ''
    ready.value = false
  }

  watch(optionRef, () => {
    if (!instance) init()
    else applyOption()
  }, { deep: true })

  onMounted(() => init())
  onBeforeUnmount(() => dispose())

  return {
    ready,
    resize: () => instance?.resize(),
    dispose,
  }
}
