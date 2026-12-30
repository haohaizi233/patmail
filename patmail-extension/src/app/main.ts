import { createApp } from 'vue'
import { hintDirective, installHintHost } from '../shell/components/hint'
import { bindFileManageRecovery } from '../customer/file-manage-submit'
import { bindLimitMailRecovery } from '../customer/limit-mail-submit'
import { recallRecovery, rememberRecovery } from '../recovery/wal-ledger'
import {
  bootstrapTelemetryRuntime,
  buildNetworkTelemetryEvent,
  captureNetworkObservationSnapshot,
  createExcludedTelemetryOriginsTracker,
  emitTelemetryEvent,
  getUnambiguousActiveRunContext,
  installExtensionMessageContextBridge,
  installNetworkTelemetryObserver,
  isNetworkTelemetryEnabled,
  normalizeNetworkObservation,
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

const excludedTelemetryTracker = createExcludedTelemetryOriginsTracker()
installNetworkTelemetryObserver({
  transportPrefix: 'ext',
  isEnabled: isNetworkTelemetryEnabled,
  getExcludedOrigins: () => excludedTelemetryTracker.getOrigins(),
  getContext: () => {
    const active = getUnambiguousActiveRunContext()
    return captureNetworkObservationSnapshot(
      active
        ? {
            workflowId: active.workflowId,
            runId: active.runId,
            traceId: active.traceId,
            attemptId: active.attemptId,
            contextSource: 'active',
          }
        : undefined,
    )
  },
  onRecord: (obs, ctx) => {
    const normalized = normalizeNetworkObservation(obs, excludedTelemetryTracker.getOrigins())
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
