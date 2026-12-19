/** `<id>/<model>` names for plans and key-sign-in providers (`chatgpt/gpt-5.5`, `openrouter/x/y`). */
import type { ModelInfo, UasId } from './interface.js';

export function withPrefix(id: UasId, models: readonly ModelInfo[]): ModelInfo[] {
  return models.map((m) => ({ ...m, id: `${id}/${m.id}` }));
}

/** The model without the provider's own prefix. A bare name is kept: a user route may send one. */
export function bareModel(id: UasId, model: UasId): UasId {
  const prefix = `${id}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}
