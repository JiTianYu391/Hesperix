import { z } from 'zod'
import { L } from '../core/i18n.ts'
import { defineTool, ToolError } from './tool.ts'

export const todoTool = defineTool({
  name: 'todo',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  label: 'Todo',
  description: `Keep a task list that the user can see. Each call replaces the whole list.

- Use it for work with three or more distinct steps, or when the user gives several tasks. Skip it for small or single-step work.
- Exactly one item is in_progress while you work. Mark an item completed as soon as it is really done, not in batches, and never while tests fail or parts are missing.
- Write items as short, concrete actions.`,
  input: z.object({
    items: z.array(z.object({ text: z.string().min(1), status: z.enum(['pending', 'in_progress', 'completed']) })).max(100).describe('The complete list, in order'),
  }),
  title: i => `${i.items.filter(t => t.status === 'completed').length}/${i.items.length}`,
  access: () => ({ kind: 'none' }),
  async run(i) {
    if (i.items.filter(t => t.status === 'in_progress').length > 1) throw new ToolError('Only one item may be in_progress')
    const left = i.items.filter(t => t.status !== 'completed').length
    return { text: left ? `List saved. ${left} left.` : L('全部完成', 'List saved. Everything is completed.'), display: { kind: 'todos', items: i.items } }
  },
})
