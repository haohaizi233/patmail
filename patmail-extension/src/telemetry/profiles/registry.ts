import { createDeclarativeProfile, type MeasurementProfile } from './contracts'

const STANDARD_MAPPINGS = [
  { resultStatus: 'confirmed', outcome: 'verified', certainty: 'confirmed' },
  { resultStatus: 'verified', outcome: 'verified', certainty: 'confirmed' },
  { resultStatus: 'success', outcome: 'verified', certainty: 'confirmed' },
  { resultStatus: 'processed', outcome: 'processed', certainty: 'not_applicable' },
  { resultStatus: 'detected', outcome: 'detected', certainty: 'not_applicable' },
  { resultStatus: 'skipped', outcome: 'skipped', certainty: 'not_applicable' },
  { resultStatus: 'failed', outcome: 'failed', certainty: 'confirmed' },
  { resultStatus: 'needs-review', outcome: 'unknown', certainty: 'unconfirmed' },
  { resultStatus: 'conflict', outcome: 'unknown', certainty: 'unconfirmed' },
] as const

export const BUILT_IN_MEASUREMENT_PROFILES: readonly MeasurementProfile[] = [
  createDeclarativeProfile({
    id: 'generic',
    version: 1,
    defaultUnit: 'workflow_item',
    defaultUnitLabel: '已处理业务单元',
    businessMeasurementEnabled: false,
    mappings: [
      { resultStatus: 'processed', outcome: 'processed', certainty: 'not_applicable' },
      { resultStatus: 'failed', outcome: 'failed', certainty: 'confirmed' },
      { resultStatus: 'skipped', outcome: 'skipped', certainty: 'not_applicable' },
    ],
  }),
  createDeclarativeProfile({
    id: 'query',
    version: 1,
    defaultUnit: 'query_record',
    defaultUnitLabel: '已查询记录',
    businessMeasurementEnabled: true,
    resultContract: 'query-result-v1',
    mappings: STANDARD_MAPPINGS,
  }),
  createDeclarativeProfile({
    id: 'file-download',
    version: 1,
    defaultUnit: 'downloaded_file',
    defaultUnitLabel: '已下载文件',
    businessMeasurementEnabled: true,
    resultContract: 'file-download-v1',
    mappings: STANDARD_MAPPINGS,
  }),
  createDeclarativeProfile({
    id: 'file-upload',
    version: 1,
    defaultUnit: 'uploaded_file',
    defaultUnitLabel: '已确认上传文件',
    businessMeasurementEnabled: true,
    resultContract: 'file-upload-v1',
    mappings: STANDARD_MAPPINGS,
  }),
  createDeclarativeProfile({
    id: 'document-recognition',
    version: 1,
    defaultUnit: 'publication_notice',
    defaultUnitLabel: '已识别官文',
    businessMeasurementEnabled: true,
    resultContract: 'document-review-v1',
    mappings: [
      { resultStatus: 'confirmed', outcome: 'verified', certainty: 'confirmed' },
      { resultStatus: 'needs-review', outcome: 'unknown', certainty: 'unconfirmed' },
      { resultStatus: 'conflict', outcome: 'unknown', certainty: 'unconfirmed' },
      { resultStatus: 'not-publication', outcome: 'skipped', certainty: 'not_applicable' },
      { resultStatus: 'failed', outcome: 'failed', certainty: 'confirmed' },
    ],
  }),
  createDeclarativeProfile({
    id: 'mail-draft',
    version: 1,
    defaultUnit: 'mail_draft',
    defaultUnitLabel: '已核验邮件草稿',
    businessMeasurementEnabled: true,
    resultContract: 'mail-draft-v1',
    mappings: STANDARD_MAPPINGS,
  }),
  createDeclarativeProfile({
    id: 'business-submit',
    version: 1,
    defaultUnit: 'submitted_case',
    defaultUnitLabel: '已递交业务案件',
    businessMeasurementEnabled: true,
    resultContract: 'business-submit-v1',
    mappings: STANDARD_MAPPINGS,
  }),
  createDeclarativeProfile({
    id: 'report-export',
    version: 1,
    defaultUnit: 'export_row',
    defaultUnitLabel: '已导出记录',
    businessMeasurementEnabled: true,
    resultContract: 'report-export-v1',
    mappings: STANDARD_MAPPINGS,
  }),
  createDeclarativeProfile({
    id: 'validation',
    version: 1,
    defaultUnit: 'checked_record',
    defaultUnitLabel: '已校验记录',
    businessMeasurementEnabled: true,
    resultContract: 'validation-v1',
    mappings: STANDARD_MAPPINGS,
  }),
  createDeclarativeProfile({
    id: 'transfer',
    version: 1,
    defaultUnit: 'transfer_notice',
    defaultUnitLabel: '已处理转文官文',
    businessMeasurementEnabled: true,
    resultContract: 'transfer-v1',
    mappings: STANDARD_MAPPINGS,
  }),
  createDeclarativeProfile({
    id: 'composite',
    version: 1,
    defaultUnit: 'workflow_item',
    defaultUnitLabel: '已处理组合业务项',
    businessMeasurementEnabled: true,
    resultContract: 'composite-v1',
    mappings: STANDARD_MAPPINGS,
  }),
]

const PROFILE_MAP = new Map<string, MeasurementProfile>(
  BUILT_IN_MEASUREMENT_PROFILES.map(profile => [profile.id, profile])
)

export function getMeasurementProfile(profileId?: string): MeasurementProfile {
  if (!profileId) return PROFILE_MAP.get('generic')!
  return PROFILE_MAP.get(profileId) ?? PROFILE_MAP.get('generic')!
}

export function hasMeasurementProfile(profileId?: string): boolean {
  return Boolean(profileId && PROFILE_MAP.has(profileId))
}

export function listMeasurementProfiles(): readonly MeasurementProfile[] {
  return BUILT_IN_MEASUREMENT_PROFILES
}
