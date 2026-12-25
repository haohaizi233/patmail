<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import {
  sendPublicationIntakeMessage,
  type PublicationCreateEasyDispatchReply,
  type PublicationEasyCaseSnapshot,
  type PublicationEasyDictionaries,
  type PublicationFetchAttachmentReply,
  type PublicationLookupEasyReply,
  type PublicationSystemMode,
  type PublicationUpdateEasyCaseReply,
  type PublicationUploadEasyFileReply,
} from '../../shared/publication-intake-channel'
import type { PublicationIntakeRow } from '../../workflow/publication-intake'
import {
  buildCaseFieldDiff,
  inferDefaultEventKind,
  pickDefaultProcess,
  pickTargetCaseStatus,
  pickTargetFileDesc,
  pickTargetMailType,
  shouldDispatchCustomerMail,
  type PublicationEditableSyncFields,
  type PublicationEventKind,
} from '../../workflow/publication-sync'

const props = withDefaults(
  defineProps<{
    row: PublicationIntakeRow
    exmailTabId: number
    defaultSystemMode?: PublicationSystemMode
  }>(),
  {
    defaultSystemMode: 'sme',
  }
)

const systemMode = ref<PublicationSystemMode>(props.defaultSystemMode)
const eventKind = ref<PublicationEventKind>(inferDefaultEventKind(props.row.docKind))

const lookupLoading = ref(false)
const executingStep = ref<'' | 'upload' | 'update' | 'dispatch' | 'all'>('')
const errorMessage = ref('')
const statusMessage = ref('')

const easyOrigin = ref('')
const operatorId = ref('')
const matchedCases = ref<PublicationEasyCaseSnapshot[]>([])
const selectedCaseId = ref('')
const dictionaries = ref<PublicationEasyDictionaries>({
  caseStatuses: [],
  fileDescs: [],
  mailTypes: [],
})

const selectedAttachmentName = ref('')
const selectedFileDescId = ref('')
const selectedUploadProcId = ref('')
const postDate = ref(props.row.publicationDate || '')
const receiptDate = ref(new Date().toISOString().slice(0, 10))
const uploadRemark = ref('')

const targetFields = ref<PublicationEditableSyncFields>({
  caseStatusId: '',
  caseStatus: '',
  pubNo: props.row.publicationNo || '',
  pubDate: props.row.publicationDate || '',
  issueNo: '',
  issueDate: '',
  certificateNo: '',
  expireDate: '',
})

const dispatchEnabled = ref(shouldDispatchCustomerMail(systemMode.value))
const selectedMailTypeId = ref('')
const selectedFinishProcRowId = ref('')

const uploadedFileId = ref('')
const uploadedFileName = ref('')
const uploadReceipt = ref('')
const updateReceipt = ref('')
const dispatchReceipt = ref('')

const systemOptions = [
  { value: 'sme', label: '中小客户系统 (44)' },
  { value: 'large', label: '大客户系统 (66)' },
]

const eventOptions: Array<{ value: PublicationEventKind; label: string }> = [
  { value: 'publication', label: '公开 / 公布' },
  { value: 'issue', label: '公告' },
  { value: 'grant', label: '授权' },
  { value: 'certificate', label: '证书' },
  { value: 'other', label: '其他' },
]

const pdfAttachments = computed(() =>
  props.row.attachments.filter(a => a.href && a.fileName !== '邮件正文')
)

const attachmentOptions = computed(() =>
  pdfAttachments.value.length > 0
    ? pdfAttachments.value.map(a => ({ value: a.fileName, label: a.fileName }))
    : [{ value: '', label: '本封邮件无可上传 PDF 附件' }]
)

const activeCase = computed(
  () => matchedCases.value.find(c => c.caseId === selectedCaseId.value) ?? matchedCases.value[0] ?? null
)

const caseOptions = computed(() =>
  matchedCases.value.map(c => ({
    value: c.caseId,
    label: `${c.caseVolume || c.appNo} · ${c.customerName || '未知客户'} (${c.fields.caseStatus || '无状态'})`,
  }))
)

const statusOptions = computed(() => {
  const typeId = activeCase.value?.caseTypeId.toLowerCase() ?? ''
  const list = dictionaries.value.caseStatuses.filter(s => {
    if (s.statusClass && s.statusClass.toUpperCase() !== 'CASE') return false
    if (typeId && s.caseTypeId && s.caseTypeId.toLowerCase() !== typeId) return false
    return true
  })
  return [{ value: '', label: '（不修改状态）' }, ...list.map(s => ({ value: s.id, label: s.label }))]
})

const fileDescOptions = computed(() => {
  const list = dictionaries.value.fileDescs.filter(d =>
    /公开|公布|公告|授权|证书|publicat|ntc\.pub/i.test(`${d.label} ${d.enLabel} ${d.code}`)
  )
  const effective = list.length > 0 ? list : dictionaries.value.fileDescs.slice(0, 80)
  return [{ value: '', label: '请选择文件描述' }, ...effective.map(d => ({
    value: d.id,
    label: `${d.label}${d.countryId ? ` [${d.countryId}]` : ''}${d.code ? ` (${d.code})` : ''}`,
  }))]
})

const procOptions = computed(() => {
  const procs = activeCase.value?.procs ?? []
  return [
    { value: '', label: '（不指定处理事项）' },
    ...procs.map(p => ({
      value: p.procId,
      label: `${p.ctrlProc || '未命名事项'}${p.finishDate ? ` [已完 ${p.finishDate}]` : p.legalDueDate ? ` [法限 ${p.legalDueDate}]` : ' [未完]'}`,
    })),
  ]
})

const mailTypeOptions = computed(() => {
  const list = dictionaries.value.mailTypes.filter(m =>
    /公开|公布|公告|授权|证书|publicat/i.test(m.name)
  )
  const effective = list.length > 0 ? list : dictionaries.value.mailTypes.slice(0, 80)
  return [{ value: '', label: '请选择发文类型' }, ...effective.map(m => ({ value: m.id, label: m.name }))]
})

const syncPlan = computed(() => {
  if (!activeCase.value) return null
  return buildCaseFieldDiff(activeCase.value.fields, targetFields.value)
})

const selectedAttachment = computed(
  () => pdfAttachments.value.find(a => a.fileName === selectedAttachmentName.value) ?? pdfAttachments.value[0] ?? null
)

const finishProcRow = computed(
  () => (activeCase.value?.procs ?? []).find(p => p.procId === selectedFinishProcRowId.value) ?? null
)

const isBusy = computed(() => lookupLoading.value || executingStep.value !== '')

watch(
  () => props.row,
  next => {
    targetFields.value.pubNo = next.publicationNo || targetFields.value.pubNo
    targetFields.value.pubDate = next.publicationDate || targetFields.value.pubDate
    if (!postDate.value && next.publicationDate) postDate.value = next.publicationDate
    if (!selectedAttachmentName.value && pdfAttachments.value.length > 0) {
      selectedAttachmentName.value =
        pdfAttachments.value.find(a => a.fileName === next.primaryFileName)?.fileName ?? pdfAttachments.value[0].fileName
    }
  },
  { immediate: true, deep: false }
)

watch(systemMode, mode => {
  dispatchEnabled.value = shouldDispatchCustomerMail(mode)
  selectedMailTypeId.value = ''
  matchedCases.value = []
  selectedCaseId.value = ''
  easyOrigin.value = ''
  operatorId.value = ''
  uploadReceipt.value = ''
  updateReceipt.value = ''
  dispatchReceipt.value = ''
  uploadedFileId.value = ''
  uploadedFileName.value = ''
  errorMessage.value = ''
  statusMessage.value = mode === 'large' ? '已切换至大客户系统 (66)：默认不走发文。' : '已切换至中小客户系统 (44)：默认创建发文草稿并管制事项完成日。'
})

watch(
  () => targetFields.value.caseStatusId,
  newId => {
    const hit = dictionaries.value.caseStatuses.find(s => s.id === newId)
    targetFields.value.caseStatus = hit?.label ?? ''
  }
)

function applyDefaultsForCase(c: PublicationEasyCaseSnapshot): void {
  const status = pickTargetCaseStatus(
    dictionaries.value.caseStatuses,
    c.caseTypeId,
    eventKind.value,
    props.row.country || c.countryId
  )
  if (status) {
    targetFields.value.caseStatusId = status.id
    targetFields.value.caseStatus = status.label
  }
  const desc = pickTargetFileDesc(
    dictionaries.value.fileDescs,
    props.row.country || c.countryId,
    props.row.docKind,
    selectedAttachment.value?.fileName ?? props.row.primaryFileName
  )
  if (desc) selectedFileDescId.value = desc.id

  const proc = pickDefaultProcess(c.procs, eventKind.value)
  if (proc) {
    selectedUploadProcId.value = proc.procId
    selectedFinishProcRowId.value = proc.procId
  }

  const mailType = pickTargetMailType(
    dictionaries.value.mailTypes,
    systemMode.value,
    eventKind.value,
    props.row.country || c.countryId
  )
  selectedMailTypeId.value = mailType?.id ?? ''
}

watch(selectedCaseId, () => {
  if (activeCase.value) applyDefaultsForCase(activeCase.value)
})

watch(eventKind, () => {
  if (activeCase.value) applyDefaultsForCase(activeCase.value)
})

async function runLookup(): Promise<void> {
  if (!props.row.docketNo && !props.row.applicationNo) {
    errorMessage.value = '当前记录缺少案号和申请号，无法在知易通检索案件。'
    return
  }
  lookupLoading.value = true
  errorMessage.value = ''
  statusMessage.value = `正在连接${systemMode.value === 'sme' ? '中小客户系统 (44)' : '大客户系统 (66)'}预检案件…`
  try {
    const res = await sendPublicationIntakeMessage<PublicationLookupEasyReply>({
      action: 'lookup-easy-case',
      systemMode: systemMode.value,
      docketNo: props.row.docketNo,
      applicationNo: props.row.applicationNo,
    })
    if (!res.ok) {
      errorMessage.value = res.error
      statusMessage.value = ''
      return
    }
    easyOrigin.value = res.easyOrigin
    operatorId.value = res.operatorId
    dictionaries.value = res.dictionaries
    matchedCases.value = res.cases
    if (res.cases.length === 0) {
      selectedCaseId.value = ''
      statusMessage.value = `已在 ${res.easyOrigin} 查询，未找到匹配案件（${props.row.docketNo || props.row.applicationNo}）。请确认是否切换系统（44/66）。`
      return
    }
    selectedCaseId.value = res.cases[0].caseId
    applyDefaultsForCase(res.cases[0])
    statusMessage.value = `预检完成：命中 ${res.cases.length} 条案件（${res.easyOrigin}），请核对下方字段差异与发文设置。`
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '知易通预检失败。'
    statusMessage.value = ''
  } finally {
    lookupLoading.value = false
  }
}

async function runUploadStep(): Promise<boolean> {
  if (!activeCase.value) {
    errorMessage.value = '请先执行「预检知易通」并确认目标案件。'
    return false
  }
  if (!selectedAttachment.value) {
    errorMessage.value = '没有可上传的官文 PDF 附件。'
    return false
  }
  if (!selectedFileDescId.value) {
    errorMessage.value = '请先选择知易通文件描述。'
    return false
  }
  if (props.exmailTabId < 0) {
    errorMessage.value = '请先在顶部选择已打开的腾讯企业邮标签页以提取官文。'
    return false
  }
  errorMessage.value = ''
  const att = selectedAttachment.value
  const fetched = await sendPublicationIntakeMessage<PublicationFetchAttachmentReply>({
    action: 'fetch-exmail-attachment',
    tabId: props.exmailTabId,
    href: att.href,
    fileName: att.fileName,
  })
  if (!fetched.ok) {
    errorMessage.value = `从企微读取官文失败：${fetched.error}`
    return false
  }
  const uploaded = await sendPublicationIntakeMessage<PublicationUploadEasyFileReply>({
    action: 'upload-easy-case-file',
    systemMode: systemMode.value,
    expectedOrigin: easyOrigin.value,
    operatorId: operatorId.value,
    caseId: activeCase.value.caseId,
    customerId: activeCase.value.customerId,
    caseVolume: activeCase.value.caseVolume,
    procId: selectedUploadProcId.value,
    fileName: att.fileName,
    fileBase64: fetched.base64,
    contentType: fetched.contentType,
    fileDescId: selectedFileDescId.value,
    postDate: postDate.value,
    receiptDate: receiptDate.value,
    remark: uploadRemark.value.trim(),
    mailid: props.row.mailid,
  })
  if (!uploaded.ok) {
    errorMessage.value = uploaded.error
    return false
  }
  uploadedFileId.value = uploaded.fileId
  uploadedFileName.value = uploaded.fileName
  uploadReceipt.value = uploaded.message
  return true
}

async function runUpdateStep(): Promise<boolean> {
  if (!activeCase.value || !syncPlan.value) {
    errorMessage.value = '请先执行「预检知易通」。'
    return false
  }
  if (!syncPlan.value.hasChanges) {
    updateReceipt.value = '所有非空字段均与知易通一致，无需更新。'
    return true
  }
  errorMessage.value = ''
  const updated = await sendPublicationIntakeMessage<PublicationUpdateEasyCaseReply>({
    action: 'update-easy-case-fields',
    systemMode: systemMode.value,
    expectedOrigin: easyOrigin.value,
    operatorId: operatorId.value,
    caseId: activeCase.value.caseId,
    patch: syncPlan.value.patch,
  })
  if (!updated.ok) {
    errorMessage.value = updated.error
    return false
  }
  if (activeCase.value) {
    activeCase.value.fields = { ...updated.currentFields }
  }
  updateReceipt.value = updated.message
  return true
}

async function runDispatchStep(): Promise<boolean> {
  if (!dispatchEnabled.value) {
    dispatchReceipt.value = systemMode.value === 'large' ? '大客户系统默认不设置发文，已跳过。' : '未勾选发文，已跳过。'
    return true
  }
  if (!activeCase.value) {
    errorMessage.value = '请先执行「预检知易通」。'
    return false
  }
  if (!uploadedFileId.value) {
    errorMessage.value = '请先完成官文上传并获取 file_id，再创建发文草稿。'
    return false
  }
  if (!selectedMailTypeId.value) {
    errorMessage.value = '请选择发文类型。'
    return false
  }
  errorMessage.value = ''
  const dispatched = await sendPublicationIntakeMessage<PublicationCreateEasyDispatchReply>({
    action: 'create-easy-dispatch-draft',
    systemMode: systemMode.value,
    expectedOrigin: easyOrigin.value,
    operatorId: operatorId.value,
    caseId: activeCase.value.caseId,
    fileId: uploadedFileId.value,
    fileName: uploadedFileName.value || selectedAttachment.value?.fileName || '',
    mailTypeId: selectedMailTypeId.value,
    mailStyle: '2',
    finishCtrlProcId: finishProcRow.value?.ctrlProcId ?? '',
    procId: finishProcRow.value?.procId ?? '',
  })
  if (!dispatched.ok) {
    errorMessage.value = dispatched.error
    return false
  }
  dispatchReceipt.value = dispatched.message
  return true
}

async function handleStep(step: 'upload' | 'update' | 'dispatch' | 'all'): Promise<void> {
  if (isBusy.value) return
  executingStep.value = step
  errorMessage.value = ''
  try {
    if (step === 'upload' || step === 'all') {
      const ok = await runUploadStep()
      if (!ok) return
    }
    if (step === 'update' || step === 'all') {
      const ok = await runUpdateStep()
      if (!ok) return
    }
    if (step === 'dispatch' || step === 'all') {
      const ok = await runDispatchStep()
      if (!ok) return
    }
    statusMessage.value = step === 'all' ? '同步流程已完成，请核对各项回执。' : '当前步骤已执行完成。'
  } finally {
    executingStep.value = ''
  }
}
</script>

<template>
  <div class="pub-sync-panel">
    <div class="sync-head">
      <div class="sync-title-row">
        <strong>知易通同步与客户发文</strong>
        <span class="sync-skip-pill">共享文件夹归档：本期暂不做</span>
      </div>
      <div class="sync-head-controls">
        <ThemeSelect v-model="systemMode" :options="systemOptions" :disabled="isBusy" aria-label="目标知易通系统" />
        <ThemeSelect v-model="eventKind" :options="eventOptions" :disabled="isBusy" aria-label="业务事件类型" />
        <button type="button" class="sync-btn-outline" :disabled="isBusy" @click="runLookup">
          {{ lookupLoading ? '预检中…' : '预检知易通' }}
        </button>
      </div>
    </div>

    <p v-if="errorMessage" class="sync-alert is-error">{{ errorMessage }}</p>
    <p v-else-if="statusMessage" class="sync-alert is-info">{{ statusMessage }}</p>

    <div v-if="matchedCases.length > 0 && activeCase" class="sync-body">
      <div class="sync-row">
        <span class="sync-label">目标案件</span>
        <ThemeSelect v-model="selectedCaseId" :options="caseOptions" :disabled="isBusy" aria-label="目标案件" />
      </div>

      <!-- Step 1: Upload Official Document -->
      <div class="sync-card">
        <div class="sync-card-title">
          <span>① 上传官文到知易通</span>
          <span v-if="uploadReceipt" class="sync-receipt">{{ uploadReceipt }}</span>
        </div>
        <div class="sync-grid">
          <div class="sync-field">
            <span class="sync-caption">官文附件</span>
            <ThemeSelect v-model="selectedAttachmentName" :options="attachmentOptions" :disabled="isBusy" aria-label="官文附件" />
          </div>
          <div class="sync-field">
            <span class="sync-caption">文件描述</span>
            <ThemeSelect v-model="selectedFileDescId" :options="fileDescOptions" :disabled="isBusy" aria-label="文件描述" />
          </div>
          <div class="sync-field">
            <span class="sync-caption">关联处理事项</span>
            <ThemeSelect v-model="selectedUploadProcId" :options="procOptions" :disabled="isBusy" aria-label="关联处理事项" />
          </div>
          <div class="sync-field">
            <span class="sync-caption">发文日</span>
            <WDatePicker v-model="postDate" :disabled="isBusy" placeholder="YYYY-MM-DD" />
          </div>
          <div class="sync-field">
            <span class="sync-caption">收文日</span>
            <WDatePicker v-model="receiptDate" :disabled="isBusy" placeholder="YYYY-MM-DD" />
          </div>
          <label class="sync-field">
            <span class="sync-caption">上传备注（可选）</span>
            <input v-model="uploadRemark" type="text" class="sync-input" placeholder="如 USPTO 公开通知" :disabled="isBusy" />
          </label>
        </div>
        <div class="sync-card-actions">
          <button type="button" class="sync-btn-soft" :disabled="isBusy || !selectedAttachment" @click="handleStep('upload')">
            {{ executingStep === 'upload' ? '上传中…' : '仅上传官文' }}
          </button>
        </div>
      </div>

      <!-- Step 2: Update Case Status & Bibliographic Fields -->
      <div class="sync-card">
        <div class="sync-card-title">
          <span>② 更新案件状态与著录字段（非空才写，绝不覆盖为空）</span>
          <span v-if="updateReceipt" class="sync-receipt">{{ updateReceipt }}</span>
        </div>
        <div class="sync-grid">
          <div class="sync-field">
            <span class="sync-caption">案件状态</span>
            <ThemeSelect v-model="targetFields.caseStatusId" :options="statusOptions" :disabled="isBusy" aria-label="案件状态" />
          </div>
          <label class="sync-field">
            <span class="sync-caption">公开号</span>
            <input v-model="targetFields.pubNo" type="text" class="sync-input" placeholder="如 US-2026-0397539-A1" :disabled="isBusy" />
          </label>
          <div class="sync-field">
            <span class="sync-caption">公开日</span>
            <WDatePicker v-model="targetFields.pubDate" :disabled="isBusy" placeholder="YYYY-MM-DD" />
          </div>
          <label class="sync-field">
            <span class="sync-caption">公告号</span>
            <input v-model="targetFields.issueNo" type="text" class="sync-input" placeholder="无则留空" :disabled="isBusy" />
          </label>
          <div class="sync-field">
            <span class="sync-caption">公告日</span>
            <WDatePicker v-model="targetFields.issueDate" :disabled="isBusy" placeholder="YYYY-MM-DD" />
          </div>
          <label class="sync-field">
            <span class="sync-caption">证书号</span>
            <input v-model="targetFields.certificateNo" type="text" class="sync-input" placeholder="无则留空" :disabled="isBusy" />
          </label>
          <div class="sync-field">
            <span class="sync-caption">届满日</span>
            <WDatePicker v-model="targetFields.expireDate" :disabled="isBusy" placeholder="YYYY-MM-DD" />
          </div>
        </div>

        <div v-if="syncPlan" class="diff-strip">
          <span
            v-for="item in syncPlan.diffs"
            :key="item.key"
            class="diff-pill"
            :class="{ 'is-changed': item.changed }"
          >
            {{ item.label }}：{{ item.from || '空' }}
            <template v-if="item.changed"> → <strong>{{ item.to }}</strong></template>
          </span>
        </div>

        <div class="sync-card-actions">
          <button
            type="button"
            class="sync-btn-soft"
            :disabled="isBusy || !syncPlan?.hasChanges"
            @click="handleStep('update')"
          >
            {{ executingStep === 'update' ? '更新中…' : '仅更新著录' }}
          </button>
        </div>
      </div>

      <!-- Step 3: Customer Dispatch & Process Completion Date Control -->
      <div class="sync-card">
        <div class="sync-card-title">
          <span>③ 客户发文与事项完成日管制</span>
          <span v-if="dispatchReceipt" class="sync-receipt">{{ dispatchReceipt }}</span>
        </div>
        <div class="sync-dispatch-toggle">
          <label class="sync-check">
            <input v-model="dispatchEnabled" type="checkbox" :disabled="isBusy" />
            <span>
              {{
                systemMode === 'sme'
                  ? '中小客户系统：上传后创建发文草稿并管制事项完成日（finish_ctrl_proc）'
                  : '大客户系统默认不设置发文（如需手动发起可勾选）'
              }}
            </span>
          </label>
        </div>
        <div v-if="dispatchEnabled" class="sync-grid">
          <div class="sync-field">
            <span class="sync-caption">发文类型</span>
            <ThemeSelect v-model="selectedMailTypeId" :options="mailTypeOptions" :disabled="isBusy" aria-label="发文类型" />
          </div>
          <div class="sync-field">
            <span class="sync-caption">管制完成事项（finish_ctrl_proc）</span>
            <ThemeSelect v-model="selectedFinishProcRowId" :options="procOptions" :disabled="isBusy" aria-label="管制完成事项" />
          </div>
        </div>
        <div class="sync-card-actions">
          <button
            type="button"
            class="sync-btn-soft"
            :disabled="isBusy || !dispatchEnabled || !uploadedFileId || !selectedMailTypeId"
            @click="handleStep('dispatch')"
          >
            {{ executingStep === 'dispatch' ? '建草稿中…' : '仅创建发文草稿' }}
          </button>
          <button type="button" class="sync-btn-primary" :disabled="isBusy" @click="handleStep('all')">
            {{ executingStep === 'all' ? '执行中…' : '一键执行同步' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pub-sync-panel {
  margin-top: 12px;
  padding: 12px;
  border-radius: 12px;
  background: #fff9fc;
  border: 1px solid #f2dce7;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sync-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}

.sync-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sync-skip-pill {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #f3eff7;
  color: #6b7280;
}

.sync-head-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.sync-alert {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
}

.sync-alert.is-error {
  background: #fff0f3;
  color: #b91c48;
  border: 1px solid #f7c0ce;
}

.sync-alert.is-info {
  background: #f3f7ff;
  color: #2f4f8f;
  border: 1px solid #d7e3ff;
}

.sync-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sync-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sync-label {
  font-size: 12px;
  font-weight: 600;
  color: #4d5975;
  white-space: nowrap;
}

.sync-card {
  background: #fff;
  border: 1px solid #efe2ea;
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sync-card-title {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: #2f3b5c;
}

.sync-receipt {
  font-size: 12px;
  font-weight: 500;
  color: #16794f;
}

.sync-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
  align-items: flex-end;
}

.sync-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.sync-caption {
  font-size: 11px;
  color: #6b7280;
}

.sync-input {
  height: 34px;
  border: 1px solid #eadff0;
  border-radius: 8px;
  padding: 0 9px;
  font-size: 12px;
  background: #fff;
  color: var(--text, #243056);
}

.diff-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.diff-pill {
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 6px;
  background: #f5f5f7;
  color: #5b6476;
}

.diff-pill.is-changed {
  background: #fff0f6;
  color: #a61e56;
  border: 1px solid #f5bdd4;
}

.sync-dispatch-toggle {
  font-size: 12px;
  color: #374151;
}

.sync-check {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.sync-card-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.sync-btn-primary,
.sync-btn-outline,
.sync-btn-soft {
  height: 32px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.sync-btn-primary {
  border: 0;
  background: linear-gradient(180deg, #ff78ae, #ff4f93);
  color: #fff;
}

.sync-btn-outline {
  border: 1px solid #f3c4d9;
  background: #fff;
  color: #c44b7e;
}

.sync-btn-soft {
  border: 1px solid #eadff0;
  background: #fdf9fb;
  color: #4d5975;
}
</style>
