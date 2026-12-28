/** Display-only filter for sub-agent model variants in the model pickers. */

/**
 * A model id or display name marks a sub-agent variant when it carries a
 * standalone `sub-agent` / `subagent` token (any separator, any case):
 * `muse-glimmer-subagent`, `Qwen4-35B-A3B NVFP4 sub-agent mode (ceiling)`, etc.
 * This is a UI rule only - the variant stays servable and selectable by
 * agents; it just never appears in a human's model picker.
 */
const SUBAGENT_TOKEN = /(?:^|[-_/\s(])sub[-_ ]?agent(?:$|[-_/\s)])/i

/**
 * @param model - Catalog entry with an id and a display name.
 * @returns whether the model is a sub-agent variant to hide from pickers.
 */
export function isSubAgentModel(model: { readonly id: string; readonly name: string }): boolean {
  return SUBAGENT_TOKEN.test(model.id) || SUBAGENT_TOKEN.test(model.name)
}

/**
 * Drop sub-agent variants from every group, dropping groups left empty.
 * The input groups are untouched; the surviving models keep catalog order.
 * @param groups - Provider groups in catalog order.
 * @returns a display copy with only human-selectable models.
 */
export function withoutSubAgentModels<T extends { readonly models: readonly { readonly id: string; readonly name: string }[] }>(
  groups: readonly T[],
): T[] {
  return groups
    .map((group): T => ({ ...group, models: group.models.filter(model => !isSubAgentModel(model)) }))
    .filter(group => group.models.length > 0)
}
