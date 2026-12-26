import { z } from 'zod'

const label = z.object({ zh: z.string().min(1), en: z.string().min(1) })
const httpURL = z.string().regex(/^https?:\/\/[^\s]+$/).refine(u => !u.endsWith('/'), 'no trailing slash')

/** Everything a vendor does differently. The agent loop never looks at vendor names. */
export const adapterSchema = z.strictObject({
  /** Header that carries the key (Anthropic protocol only; OpenAI-style APIs use Bearer). */
  auth: z.enum(['x-api-key', 'bearer']).optional(),
  /** Anthropic protocol: the `thinking` value to send when the model list does not say. */
  thinking: z.enum(['adaptive', 'enabled', 'omit']).optional(),
  /** Ask for readable thinking summaries (only endpoints that document `display`). */
  thinkingDisplay: z.boolean().optional(),
  /** Mark cache breakpoints, for vendors that only cache what is marked. */
  cacheControl: z.boolean().optional(),
  /** Where to send the conversation ID that leads requests to the machine holding their cache. */
  cacheKey: z.strictObject({ body: z.string().optional(), header: z.string().optional() }).optional(),
  /** Minutes an unused cache entry lives, per the vendor's docs. */
  cacheMinutes: z.number().positive().optional(),
  /** Defer rewriting warm tool history until context pressure warrants it. */
  routeByPrefix: z.boolean().optional(),
  preservePrefix: z.boolean().optional(),
  eagerToolInput: z.boolean().optional(),
  /** OpenAI protocol: delta fields that hold reasoning text. */
  reasoningFields: z.array(z.string()).optional(),
  /** OpenAI protocol: message field used to send reasoning back, or null to drop it. */
  replayReasoning: z.string().nullable().optional(),
  effortParam: z.enum(['reasoning_effort', 'reasoning.effort']).optional(),
  /** Body fields that switch thinking off. */
  disableThinking: z.record(z.string(), z.unknown()).optional(),
  maxTokensParam: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  responses: z.boolean().optional(),
  streamUsage: z.boolean().optional(),
  cacheReadFields: z.array(z.string()).optional(),
  stripModelPrefix: z.string().optional(),
})
export type AdapterConfig = z.infer<typeof adapterSchema>

export const searchSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('anthropic'), types: z.array(z.string()).min(1) }),
  z.strictObject({ kind: z.literal('openai-responses') }),
  z.strictObject({ kind: z.literal('kimi'), url: httpURL }),
  z.strictObject({ kind: z.literal('zhipu'), url: httpURL }),
])
export type VendorSearch = z.infer<typeof searchSchema>

const common = {
  id: z.string().regex(/^[a-z0-9-]+$/),
  label,
  keyUrl: z.url().optional(),
  /** Values such as a workspace ID that fill `{name}` in baseURL. */
  params: z
    .array(z.strictObject({ name: z.string(), label, pattern: z.string().optional(), default: z.string().optional(), options: z.array(z.string()).optional() }))
    .optional(),
  adapter: adapterSchema.default({}),
  search: searchSchema.optional(),
  modelsDev: z.array(z.string()).optional(),
}
export const variantSchema = z.discriminatedUnion('protocol', [
  z.strictObject({ ...common, protocol: z.literal('claude-agent'), baseURL: z.literal('local://claude-agent') }),
  z.strictObject({
    ...common, protocol: z.enum(['openai', 'anthropic']), baseURL: httpURL,
    models: z.strictObject({
      path: z.string().startsWith('/').optional(),
      url: httpURL.optional(),
      query: z.record(z.string(), z.string()).optional(),
      /** false when the vendor's docs do not mention a list endpoint; a 404 is then expected. */
      documented: z.boolean().optional(),
    }),
  }),
])
export type Variant = z.infer<typeof variantSchema>

export const presetSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    region: z.enum(['cn', 'global', 'local']),
    env: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)),
    keyless: z.boolean().optional(),
    keyUrl: z.url().optional(),
    keyNote: label.optional(),
    docs: z.array(z.url()).min(1),
    verifiedAt: z.iso.date(),
    modelsDev: z.array(z.string()),
    variants: z.array(variantSchema).min(1),
  })
  .refine(p => new Set(p.variants.map(v => v.id)).size === p.variants.length, 'variant ids must be unique')
export type Preset = z.infer<typeof presetSchema>
