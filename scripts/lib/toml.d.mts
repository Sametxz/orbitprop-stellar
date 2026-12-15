export type TomlValue = string | number | boolean | (string | number | boolean)[];
export function parseToml(text: string): Record<string, Record<string, TomlValue>>;
