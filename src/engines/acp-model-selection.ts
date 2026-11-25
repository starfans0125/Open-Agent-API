import { Fault } from '../core/util.js';
import { ACP_TEXT } from './acp-text.js';
import { record } from './shared.js';

type Json = Record<string, unknown>;
type Request = (method: string, params: Json) => Promise<unknown>;
const optionsOf = (value: Json) =>
  (Array.isArray(value.configOptions) ? value.configOptions : []).map(record);
const selectorId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 160;
const isModel = (option: Json) => option.category === 'model' && option.type === 'select';

function supports(options: unknown, model: string): boolean {
  return (
    Array.isArray(options) &&
    options.some((value) => {
      const entry = record(value);
      return Array.isArray(entry.options) ? supports(entry.options, model) : entry.value === model;
    })
  );
}

/** A saved selector is a way to request the model again, not evidence of the fresh process's model. */
export async function confirmAcpModel(
  requested: string,
  sessionId: string,
  session: Json,
  restored: Json | undefined,
  request: Request,
): Promise<string | undefined> {
  if (requested === 'default') return undefined;
  const options = optionsOf(session);
  const option = options.find((o) => isModel(o) && selectorId(o.id));
  const set = async (id: string, requireCategory = false) => {
    const changed = record(
      await request('session/set_config_option', {
        sessionId,
        configId: id,
        value: requested,
      }),
    );
    const observed = optionsOf(changed).find((o) => o.id === id);
    if (observed?.currentValue !== requested || (requireCategory && !isModel(observed)))
      throw new Fault('native_model_mismatch', ACP_TEXT.modelUnconfirmed, 409);
    return id;
  };
  if (option && selectorId(option.id) && supports(option.options, requested))
    return option.currentValue === requested ? option.id : await set(option.id);
  const legacy = record(session.models);
  const legacyModels = (Array.isArray(legacy.availableModels) ? legacy.availableModels : [])
    .map((m) => record(m).modelId)
    .filter((m): m is string => typeof m === 'string');
  if (legacyModels.includes(requested)) {
    if (legacy.currentModelId !== requested)
      await request('session/set_model', { sessionId, modelId: requested });
    return undefined;
  }
  if (restored?.model === requested && !option && !legacyModels.length) {
    const savedId = restored.modelConfigId;
    if (selectorId(savedId) && !options.some((o) => o.id === savedId))
      return await set(savedId, true);
    throw new Fault('native_model_mismatch', ACP_TEXT.modelUnconfirmed, 409);
  }
  throw new Fault('model_not_supported', ACP_TEXT.modelNotOffered(requested.slice(0, 120)), 400);
}
