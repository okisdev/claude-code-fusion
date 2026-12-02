import fs from "node:fs";
import path from "node:path";

export const SENSITIVE_HOME_DIRS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config", ".local/share", ".gemini",
  ".claude", ".codex", ".grok", ".cursor", ".devin", "Library/Keychains", "Library/Application Support"
];
export const SENSITIVE_HOME_FILES = [".netrc", ".npmrc", ".git-credentials"];

function within(child, parent) {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function realpathOrNull(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

function withCanonical(paths) {
  return [...new Set(paths.flatMap((entry) => [entry, realpathOrNull(entry)]).filter(Boolean))];
}

function realpathThroughNearestAncestorOrNull(target) {
  const missing = [];
  let existing = target;
  while (!fs.existsSync(existing)) {
    missing.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) return null;
    existing = parent;
  }
  try {
    return path.join(fs.realpathSync.native(existing), ...missing);
  } catch {
    return null;
  }
}

function sensitiveHomeDirectories(homes) {
  const directories = homes.flatMap((home) => SENSITIVE_HOME_DIRS.map((directory) => path.join(home, directory)));
  return [...new Set(directories.flatMap((entry) => [entry, realpathThroughNearestAncestorOrNull(entry)]).filter(Boolean))];
}

export function isSensitivePath(target, realHome) {
  const homes = withCanonical([path.resolve(realHome)]);
  const directories = sensitiveHomeDirectories(homes);
  const files = withCanonical(homes.flatMap((home) => SENSITIVE_HOME_FILES.map((file) => path.join(home, file))));
  return directories.some((directory) => within(target, directory)) || files.includes(target);
}

export function isAncestorOfSensitiveHomeDirectory(target, realHome) {
  const directories = sensitiveHomeDirectories(withCanonical([path.resolve(realHome)]));
  return withCanonical([target]).some((entry) => directories.some((directory) => within(directory, entry)));
}

export function isReadablePath(target, realHome) {
  if (typeof target !== "string" || !path.isAbsolute(target)) return false;
  const root = path.parse(target).root;
  const separator = path.sep === "\\" ? /[\\/]/ : path.sep;
  let current = root;
  let missing = false;
  const suffix = [];
  for (const component of target.slice(root.length).split(separator).filter(Boolean)) {
    if (missing) {
      if (component === "." || component === "..") return false;
      suffix.push(component);
      continue;
    }
    if (component === ".") continue;
    if (component === "..") {
      current = path.dirname(current);
      if (isSensitivePath(current, realHome)) return false;
      continue;
    }
    const candidate = path.join(current, component);
    try {
      fs.lstatSync(candidate);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return false;
      missing = true;
      suffix.push(component);
      continue;
    }
    if (isSensitivePath(candidate, realHome)) return false;
    const resolved = realpathOrNull(candidate);
    if (resolved === null) return false;
    current = resolved;
    if (isSensitivePath(current, realHome)) return false;
  }
  const physical = missing ? path.join(current, ...suffix) : current;
  return !isSensitivePath(physical, realHome);
}
