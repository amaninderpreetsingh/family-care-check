import { env } from '../env';
import { configSchemas, type ConfigKey, type ConfigValue } from '../models/app';

/**
 * Reads a cap or threshold. Never cached, so an admin edit works at once.
 * Throws when the row is missing or invalid: guards must fail closed, not guess a limit.
 */
export async function getConfig<K extends ConfigKey>(key: K): Promise<ConfigValue<K>> {
  const value = await env.DB.prepare('SELECT value_json FROM config WHERE key = ?').bind(key).first<string>('value_json');
  if (value === null) throw new Error(`config row missing: ${key}`);
  return configSchemas[key].parse(JSON.parse(value)) as ConfigValue<K>;
}
