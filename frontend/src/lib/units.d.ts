export type WeightUnit = 'kg' | 'lb';

export function convertWeight<T>(value: T, from: WeightUnit, to: WeightUnit): T extends number ? number : T;
export function convertBodyWeight<T>(value: T, from: WeightUnit, to: WeightUnit): T extends number ? number : T;
export function convertStateUnit<T extends Record<string, unknown>>(state: T, to: WeightUnit): T;
