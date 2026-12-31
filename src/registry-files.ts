import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const REQUIRED_DOCUMENTS = [
  "providers.v1.json", "source-registry.v1.json", "account-identities.v1.json",
  "boundaries.v1.json", "policies.v1.json", "compatibility.v1.json",
] as const;
const SERVICE_DOCUMENT = /^services\..+\.v1\.json$/u;
const SAFE_SERVICE_DOCUMENT = /^services\.[a-zA-Z0-9][a-zA-Z0-9._-]*\.v1\.json$/u;
const WINDOWS = process.platform === "win32";
const run = promisify(execFile);

// Node identifies symlinks and junctions, but does not expose the Windows
// FILE_ATTRIBUTE_REPARSE_POINT flag for all tags. Inspect that flag separately.
// Paths are data, not interpolated into the static, profile-free command.
const WINDOWS_PATH_CHECK = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
try {
  $env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
  $PSModuleAutoLoadingPreference = 'None'
  Microsoft.PowerShell.Core\Import-Module -Name ([IO.Path]::Combine($env:PSModulePath, 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'))
  $inputPaths = Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $env:GUARDIAN_REGISTRY_PATHS
  $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($inputPaths.directories[0]))
  if ($drive.DriveType -notin @('Fixed', 'Removable', 'Ram')) { exit 1 }
  foreach ($item in $inputPaths.directories) {
    $attributes = [IO.File]::GetAttributes($item)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
        -not ($attributes -band [IO.FileAttributes]::Directory)) { exit 1 }
  }
  foreach ($item in $inputPaths.files) {
    $attributes = [IO.File]::GetAttributes($item)
    if ($attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory)) { exit 1 }
  }
} catch { exit 1 }
exit 0
`, "utf16le").toString("base64");

function rootDirectories(root: string): string[] {
  const rawParts = root.split(/[\\/]/u);
  if (rawParts.includes("..") || root.includes("\0") || (WINDOWS && !/^[a-z]:[\\/]/iu.test(root))) {
    throw new Error("invalid registry root");
  }
  if (WINDOWS && rawParts.slice(1).some((part) => part && (
    /[<>:"|?*\x00-\x1f]|[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)
  ))) throw new Error("invalid registry root");
  const absolute = path.resolve(root);
  const base = path.parse(absolute).root;
  const result = [base];
  for (const component of absolute.slice(base.length).split(path.sep).filter(Boolean)) {
    result.push(path.join(result.at(-1)!, component));
  }
  return result;
}

async function windowsPathCheck(directories: readonly string[], files: readonly string[]): Promise<void> {
  if (!WINDOWS) return;
  // The launcher attests SystemRoot against the OS. Syntax is not provenance.
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !/^[a-z]:\\/iu.test(systemRoot)
    || /[\/<>"|?*;\x00-\x1f]/u.test(systemRoot.slice(2))
    || systemRoot.slice(3).split("\\").some((part) => !part || /[.: ]$/u.test(part) || part.includes(":"))) {
    throw new Error("Windows path inspection unavailable");
  }
  const system32 = path.join(systemRoot, "System32");
  const inspectorHome = path.join(system32, "WindowsPowerShell", "v1.0");
  await run(path.join(inspectorHome, "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", WINDOWS_PATH_CHECK], {
      cwd: inspectorHome,
      env: {
        SystemRoot: systemRoot,
        Path: system32,
        PSModulePath: path.join(inspectorHome, "Modules"),
        GUARDIAN_REGISTRY_PATHS: JSON.stringify({ directories, files }),
      },
      shell: false,
      windowsHide: true,
      timeout: 10000,
    });
}

async function readRegularFile(file: string): Promise<Buffer> {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("not a regular registry file");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("registry file replaced");
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    if (after.size !== BigInt(bytes.length) || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      throw new Error("registry file changed during read");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Capture each selected file once. The bytes pinned are the same bytes parsed. */
export async function readRegistryFiles(root: string): Promise<{
  readonly files: ReadonlyMap<string, Buffer>;
  readonly services: readonly string[];
}> {
  const directories = rootDirectories(root);
  const directory = directories.at(-1)!;
  await windowsPathCheck(directories, []);
  for (const ancestor of directories) {
    const metadata = await lstat(ancestor);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("not a regular registry directory");
  }
  const services = (await readdir(directory)).filter((file) => SERVICE_DOCUMENT.test(file)).sort();
  if (services.some((file) => !SAFE_SERVICE_DOCUMENT.test(file))) throw new Error("invalid service registry filename");
  const names = [...REQUIRED_DOCUMENTS, ...services].sort();
  const paths = names.map((name) => path.join(directory, name));
  await windowsPathCheck(directories, paths);
  const files = await Promise.all(names.map(async (name, index) => [name, await readRegularFile(paths[index])] as const));
  return { files: new Map(files), services };
}
