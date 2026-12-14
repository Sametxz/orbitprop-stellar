// Minimal TOML reader for the flat files in config/: [sections] with
// `key = value`, where value is a number, a "string", true/false or a
// one-line [array] of those. Anything else is rejected rather than guessed:
// strings may not contain quotes, backslashes, commas or #; numbers are plain
// decimals (underscores allowed); keys and sections may not repeat.

const NUMBER = /^-?\d[\d_]*(\.\d[\d_]*)?$/;
const STRING = /^"([^"\\,#]*)"$/;

function parseScalar(v, where) {
  if (v === "true" || v === "false") return v === "true";
  const s = v.match(STRING);
  if (s) return s[1];
  if (NUMBER.test(v)) {
    const n = Number(v.replaceAll("_", ""));
    if (Number.isInteger(n) && !Number.isSafeInteger(n)) throw new Error(`${where}: ${v} is too large`);
    return n;
  }
  throw new Error(`${where}: unsupported value ${v || "(empty)"}`);
}

function parseValue(raw, where) {
  const v = raw.trim();
  if (v.startsWith("[")) {
    if (!v.endsWith("]")) throw new Error(`${where}: arrays must be on one line`);
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((x) => {
      const item = x.trim();
      if (item.startsWith("[")) throw new Error(`${where}: nested arrays are not supported`);
      return parseScalar(item, where);
    });
  }
  return parseScalar(v, where);
}

/** Strip a trailing comment: a # outside a string (strings cannot contain #). */
function stripComment(line) {
  const i = line.indexOf("#");
  return (i < 0 ? line : line.slice(0, i)).trim();
}

export function parseToml(text) {
  const out = {};
  let section = null;
  text.split(/\r?\n/).forEach((line, i) => {
    const where = `line ${i + 1}`;
    const l = stripComment(line);
    if (!l) return;
    const sec = l.match(/^\[([A-Za-z0-9_-]+)\]$/);
    if (sec) {
      if (Object.hasOwn(out, sec[1])) throw new Error(`${where}: section [${sec[1]}] repeats`);
      section = out[sec[1]] = {};
      return;
    }
    const kv = l.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (!kv || !section) throw new Error(`${where}: expected key = value inside a [section]`);
    if (Object.hasOwn(section, kv[1])) throw new Error(`${where}: key ${kv[1]} repeats`);
    section[kv[1]] = parseValue(kv[2], where);
  });
  return out;
}
