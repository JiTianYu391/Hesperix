import { expect, it } from 'vitest'
import type { MouseInput } from '../../src/tui/input.ts'
import { Selection } from '../../src/tui/selection.ts'

it('right click copies a word or current selection and right drag starts at the pressed cell', () => {
  const s = new Selection(() => {})
  const copied: string[] = []
  s.onSelect = text => copied.push(text)
  const regions = [{ id: 'body', scroll: 7, rect: { x: 3, y: 2, w: 20, h: 2 }, row: (i: number) => [{ text: i === 7 ? '你好 hello' : 'next line' }] }]
  const mouse = (action: MouseInput['action'], x: number, y = 2): MouseInput =>
    ({ type: 'mouse', button: 'right', action, x, y, delta: 0, alt: false, ctrl: false, shift: false })
  s.press(mouse('down', 5), regions, 1)
  expect(copied).toEqual([])
  s.release(regions)
  s.press(mouse('down', 9), regions, 1)
  s.release(regions)
  s.press(mouse('down', 9), regions, 1)
  s.drag(mouse('drag', 6, 3), regions)
  s.release(regions)
  expect(copied).toEqual(['你好', '你好', 'ello\nnext'])
})
