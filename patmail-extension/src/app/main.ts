import { createApp } from 'vue'
import { hintDirective, installHintHost } from '../shell/components/hint'
import { bindFileManageRecovery } from '../customer/file-manage-submit'
import { bindLimitMailRecovery } from '../customer/limit-mail-submit'
import { recallRecovery, rememberRecovery } from '../recovery/wal-ledger'
import {
  bootstrapTelemetryRuntime,
  buildNetworkTelemetryEvent,
  DEFAULT_TELEMETRY_FALLBACK_SERVER_URL,
  DEFAULT_TELEMETRY_SERVER_URL,
  emitTelemetryEvent,
  getUnambiguousActiveRunContext,
  installExtensionMessageContextBridge,
  installNetworkTelemetryObserver,
  loadTelemetryConfig,
  normalizeNetworkObservation,
  TELEMETRY_CONFIG_STORAGE_KEY,
} from '../telemetry'
import { installActivityPageBridge } from '../activity/bridge'
import { installStaleChunkGuard } from './utils/async-component'
import App from './App.vue'
import '../floating/style.css'
import './styles/workspace.css'
import '../shell/style.css'
import './styles/workflow-ocean-tokens.css'
import './styles/workflow-ocean.css'

bindLimitMailRecovery({
  load: () => recallRecovery('limit-mail', 'local'),
  save: marks => { void rememberRecovery('limit-mail', 'local', marks) }
})
bindFileManageRecovery({
  load: () => recallRecovery('file-mail', 'local'),
  save: marks => { void rememberRecovery('file-mail', 'local', marks) }
})

void bootstrapTelemetryRuntime()
installExtensionMessageContextBridge()

const excludedTelemetryOrigins = new Set<string>()
const addOriginSafe = (raw?: string): void => {
  if (!raw) return
  try {
    excludedTelemetryOrigins.add(new URL(raw).origin.toLowerCase())
  } catch {
    // Ignore invalid URL
  }
}
addOriginSafe(DEFAULT_TELEMETRY_SERVER_URL)
addOriginSafe(DEFAULT_TELEMETRY_FALLBACK_SERVER_URL)
void loadTelemetryConfig().then(cfg => addOriginSafe(cfg.serverBaseUrl)).catch(() => undefined)
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(TELEMETRY_CONFIG_STORAGE_KEY in changes)) return
    const next = changes[TELEMETRY_CONFIG_STORAGE_KEY]?.newValue as { serverBaseUrl?: string } | undefined
    addOriginSafe(next?.serverBaseUrl)
  })
}
installNetworkTelemetryObserver({
  transportPrefix: 'ext',
  getExcludedOrigins: () => excludedTelemetryOrigins,
  getContext: () => {
    const active = getUnambiguousActiveRunContext()
    return active
      ? {
          workflowId: active.workflowId,
          runId: active.runId,
          traceId: active.traceId,
          attemptId: active.attemptId,
          contextSource: 'active',
        }
      : undefined
  },
  onRecord: (obs, ctx) => {
    const normalized = normalizeNetworkObservation(obs, excludedTelemetryOrigins)
    if (!normalized) return
    emitTelemetryEvent(buildNetworkTelemetryEvent(normalized, 'extension', ctx))
  },
})

installActivityPageBridge()

const app = createApp(App)
app.directive('hint', hintDirective)
installHintHost(document)
installStaleChunkGuard()
app.mount('#app')
