import { methodTools } from '../dsh-memory/lib/memory-method-recall.mjs'

// The caller supplies a method library scoped to this workspace.
export async function registerMethodTools(ctx, run) {
  await ctx.tool.transform(editor => {
    editor.namespace({ name: 'method', description: '已授权的验证方法。' })
    for (const { name, description, properties, required } of methodTools) editor.add({
      name, description, options: { namespace: 'method', codemode: true },
      input: { type: 'object', properties, required, additionalProperties: false },
      execute: async input => ({ content: await run(name, input) }),
    })
  })
}
