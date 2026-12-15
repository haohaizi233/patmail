export interface FileBuiltinTemplate {
  id: string
  name: string
  fields: Record<string, string>
  displayValues: Record<string, string>
  /** Download-name controls (`filetemp`, `selfilename*`, `txtfilename*`); isolated in `unknownFields` so they echo in UI and drive naming without entering `GetSearchFiles`. */
  downloadControls: Record<string, string>
  downloadNaming: {
    templateId: string
    parts: ReadonlyArray<{ column: string; fixedText: string }>
    newFilename: string
    fileNameType: string
  }
}

export const MIDEA_OA_BUILTIN_TEMPLATE_ID = 'builtin-file-midea-oa-feedback'

export const MIDEA_OA_BUILTIN_TEMPLATE: FileBuiltinTemplate = {
  id: MIDEA_OA_BUILTIN_TEMPLATE_ID,
  name: '美的OA复审补正递交反馈',
  fields: {
    customer_name_vague: '美的',
    case_type: '31D1A147-2931-43B5-94AE-B72B1525BA8A',
    flow_direction: 'II,OI',
    filetype:
      '653003A9-087A-4CDE-846E-511BDABB1422,36A47296-EF92-4C17-A475-13A026BC2872,00BCE749-2120-44BA-BEE1-87C5AACDA174,FCE0AAC5-7288-4AA4-821B-A75D852C0844,E5F4CD76-AE29-42F7-9662-535620F4F2F3,F9A49F82-6B9A-4203-A259-ECB87ED41A6F,BE5149F9-7CBA-4AF0-9517-E7319648952B',
    fileclass: 'general',
    i_ctrl_proc:
      '533e5719-d804-4985-8c03-65497e5ce3dd,8b96378e-05a0-4a8d-b3d1-39af92fddaf5,96B9ED56-AB51-4B45-A20E-7CF11A8C1484,be3d524a-fbd9-46a1-9310-4ff4fdbf9c11',
  },
  displayValues: {
    flow_direction: '内-内,外-内',
    filetype:
      '电子申请回执(200105),复审、无效宣告程序中电子文件提交回执(200109),递交文件合并档(666000012),意见陈述书正文(666100012),修改对照页(666100042),复审无效宣告程序意见陈述书正文(666100902),复审请求理由(666100901)',
    fileclass: '所有文件（不含官方来文zip及分析纸件通知书）',
    i_ctrl_proc: '请求复审,处理审查意见,复审意见陈述,电话补正',
  },
  downloadControls: {
    filetemp: 'builtin-download-name-midea-oa',
    selfilename1: 'app_no',
    selfilename2: 'fixtxt',
    txtfilename2: '-',
    selfilename3: 'file_desc',
  },
  downloadNaming: {
    templateId: 'builtin-download-name-midea-oa',
    parts: [
      { column: 'app_no', fixedText: '' },
      { column: 'fixtxt', fixedText: '-' },
      { column: 'file_desc', fixedText: '' },
    ],
    newFilename: 'app_no;-;file_desc',
    fileNameType: 'colname;txt;colname',
  },
}

export const FILE_BUILTIN_TEMPLATES: readonly FileBuiltinTemplate[] = [MIDEA_OA_BUILTIN_TEMPLATE]

export interface BuiltinDownloadNameTemplate {
  id: string
  name: string
  newFilename: string
  fileNameType: string
  parts: ReadonlyArray<{ column: string; fixedText: string }>
}

export const QIHU360_DOWNLOAD_NAME_TEMPLATE_ID = 'builtin-download-name-qihu360'
export const MIDEA_OA_DOWNLOAD_NAME_TEMPLATE_ID = 'builtin-download-name-midea-oa'
export const TCL_IPMS_DOWNLOAD_NAME_TEMPLATE_ID = 'builtin-download-name-tcl-ipms'
export const CMB_DOWNLOAD_NAME_TEMPLATE_ID = 'builtin-download-name-cmb'

export const QIHU360_DOWNLOAD_NAME_TEMPLATE: BuiltinDownloadNameTemplate = {
  id: QIHU360_DOWNLOAD_NAME_TEMPLATE_ID,
  name: '360命名',
  newFilename: 'case_volume_customer;-;case_volume;-;file_desc',
  fileNameType: 'colname;txt;colname;txt;colname',
  parts: [
    { column: 'case_volume_customer', fixedText: '' },
    { column: 'fixtxt', fixedText: '-' },
    { column: 'case_volume', fixedText: '' },
    { column: 'fixtxt', fixedText: '-' },
    { column: 'file_desc', fixedText: '' },
  ],
}

export const MIDEA_OA_DOWNLOAD_NAME_TEMPLATE: BuiltinDownloadNameTemplate = {
  id: MIDEA_OA_DOWNLOAD_NAME_TEMPLATE_ID,
  name: '美的OA命名',
  newFilename: 'app_no;-;file_desc',
  fileNameType: 'colname;txt;colname',
  parts: [
    { column: 'app_no', fixedText: '' },
    { column: 'fixtxt', fixedText: '-' },
    { column: 'file_desc', fixedText: '' },
  ],
}

export const TCL_IPMS_DOWNLOAD_NAME_TEMPLATE: BuiltinDownloadNameTemplate = {
  id: TCL_IPMS_DOWNLOAD_NAME_TEMPLATE_ID,
  name: 'TCL官文',
  newFilename: 'case_volume_customer;-;case_volume;-;file_desc',
  fileNameType: 'colname;txt;colname;txt;colname',
  parts: [
    { column: 'case_volume_customer', fixedText: '' },
    { column: 'fixtxt', fixedText: '-' },
    { column: 'case_volume', fixedText: '' },
    { column: 'fixtxt', fixedText: '-' },
    { column: 'file_desc', fixedText: '' },
  ],
}

export const CMB_DOWNLOAD_NAME_TEMPLATE: BuiltinDownloadNameTemplate = {
  id: CMB_DOWNLOAD_NAME_TEMPLATE_ID,
  name: '内置兜底 · 招商官文 (我方文号-文件描述)',
  newFilename: 'case_volume;-;file_desc',
  fileNameType: 'colname;txt;colname',
  parts: [
    { column: 'case_volume', fixedText: '' },
    { column: 'fixtxt', fixedText: '-' },
    { column: 'file_desc', fixedText: '' },
  ],
}

export const BUILTIN_DOWNLOAD_NAME_TEMPLATES: readonly BuiltinDownloadNameTemplate[] = [
  QIHU360_DOWNLOAD_NAME_TEMPLATE,
  MIDEA_OA_DOWNLOAD_NAME_TEMPLATE,
  TCL_IPMS_DOWNLOAD_NAME_TEMPLATE,
  CMB_DOWNLOAD_NAME_TEMPLATE,
]

export function findBuiltinDownloadNameTemplate(id: string): BuiltinDownloadNameTemplate | null {
  const key = id.trim()
  if (!key) return null
  return BUILTIN_DOWNLOAD_NAME_TEMPLATES.find(item => item.id === key) ?? null
}

export function isBuiltinDownloadNameTemplateId(id: string): boolean {
  return findBuiltinDownloadNameTemplate(id) !== null
}
