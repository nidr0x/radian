import { sha256 } from './mcpAuth';

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)])) : value;

export const requestFingerprint = (value: unknown): Promise<string> => sha256(JSON.stringify(canonical(value)));
