import { describe, expect, it } from 'vitest'
import { buildOptionTree, hasOptionTree, searchOptionTree } from '../../../src/query/option-tree'

const options = [
  { value: 'root', label: '恒程创新' },
  { value: 'office', label: '总裁办', parent: 'root' },
  { value: 'lab', label: '天策研究院', parent: 'root' },
  { value: 'solo', label: '歌尔-专利部' }
]

describe('选项树', () => {
  it('keeps parent and child levels', () => {
    expect(hasOptionTree(options)).toBe(true)
    const tree = buildOptionTree(options)
    expect(tree.roots).toEqual(['root', 'solo'])
    expect(tree.byId.get('root')?.childIds).toEqual(['office', 'lab'])
  })

  it('search keeps the path and expands ancestors', () => {
    const found = searchOptionTree(buildOptionTree(options), '总裁')
    expect([...found.visible]).toEqual(['office', 'root'])
    expect([...found.expand]).toEqual(['root'])
  })

  it('search includes and expands descendants when matching a folder node', () => {
    const tree = buildOptionTree([
      { value: 'cat', label: '国内通知函' },
      { value: 'dir', label: '办理登记手续通知书', parent: 'cat' },
      { value: 'leaf', label: '办登授权转达-我所代缴', parent: 'dir' },
      { value: 'other', label: '审查意见通知书', parent: 'cat' },
    ])
    const found = searchOptionTree(tree, '办理登')
    expect(found.visible.has('cat')).toBe(true)
    expect(found.visible.has('dir')).toBe(true)
    expect(found.visible.has('leaf')).toBe(true)
    expect(found.visible.has('other')).toBe(false)
    expect(found.expand.has('cat')).toBe(true)
    expect(found.expand.has('dir')).toBe(true)
  })

  it('treats a flat list as not a tree', () => {
    expect(hasOptionTree([{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }])).toBe(false)
  })
})
