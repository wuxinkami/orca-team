import { OrcaTeamError } from "./errors.mjs";

export function parseCliArgs(argv, spec = null) {
  const positionals = [];
  const entries = new Map();
  const options = spec?.options;
  let afterSeparator = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!afterSeparator && arg === "--") {
      afterSeparator = true;
      continue;
    }
    if (afterSeparator || !arg.startsWith("-") || arg === "-") {
      if (spec?.allowPositionals === false) throw new OrcaTeamError("ERR_UNEXPECTED_ARG", `Unexpected positional argument "${arg}".`);
      positionals.push(arg);
      continue;
    }
    const equal = arg.indexOf("=");
    const name = arg.slice(2, equal < 0 ? undefined : equal);
    const option = options && Object.hasOwn(options, name) ? options[name] : null;
    if (!arg.startsWith("--") || !name || (options && !option && spec.allowUnknown !== true)) {
      const allowed = Object.keys(options || {});
      throw new OrcaTeamError("ERR_UNKNOWN_FLAG", `Unknown option "${arg.split("=")[0]}". Allowed: ${allowed.map(k => "--" + k).join(", ")}.`, { flag: arg, allowed });
    }
    let value = equal < 0 ? undefined : arg.slice(equal + 1);
    if (option?.type === "boolean") {
      if (value !== undefined && value !== "true" && value !== "false") {
        throw new OrcaTeamError("ERR_INVALID_ARG", `--${name} expects a boolean.`);
      }
      value = value !== "false";
    } else if (value === undefined) {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) value = argv[++i];
      else if (option?.type === "string") throw new OrcaTeamError("ERR_MISSING_ARG", `--${name} requires a value.`, { flag: name });
      else value = true;
    }
    if (!entries.has(name)) entries.set(name, []);
    entries.get(name).push(value);
  }
  const flags = Object.fromEntries([...entries].map(([key, items]) => [key, items.at(-1)]));
  const multi = Object.fromEntries([...entries].map(([key, items]) => [key, items.map(String)]));
  const values = Object.fromEntries([...entries].map(([key, items]) => [key, options?.[key]?.multiple ? items : items.at(-1)]));
  return { positionals, flags, multi, values };
}
