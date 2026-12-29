import { createApp } from 'vue'
import { hintDirective, installHintHost } from '../shell/components/hint'
import { bindFileManageRecovery } from '../customer/file-manage-submit'
import { bindLimitMailRecovery } from '../customer/limit-mail-submit'
import { recallRecovery, rememberRecovery } from '../recovery/wal-ledger'
import { bootstrapTelemetryRuntime } from '../telemetry/core/runtime-singleton'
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
installActivityPageBridge()

const app = createApp(App)
app.directive('hint', hintDirective)
installHintHost(document)
installStaleChunkGuard()
app.mount('#app')
