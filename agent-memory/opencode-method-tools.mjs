import { addOpenCodeMethods } from '../dsh-memory/lib/memory-method-tools.mjs'

// The caller supplies a method library scoped to this workspace.
export async function registerMethodTools(ctx, run) {
  await ctx.tool.transform(editor => addOpenCodeMethods(editor, (name, input) => run(name, input)))
}
