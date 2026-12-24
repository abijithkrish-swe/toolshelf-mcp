import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import { envFor, findTool, locate, versionsOf, type Manifest } from "./components.js";
import { RunTracker, stopLeftovers } from "./leftovers.js";
import { goRunEnded, goRunStarted } from "./gocache.js";
import { CACHE_ROOT, HOME, STATE_ROOT } from "./paths.js";
import { Span, type Attrs } from "./telemetry.js";
import { readToolsrc } from "./toolsrc.js";

// ---------------------------------------------------------------------------
// Sandbox mode for `run`: macOS sandbox-exec with a generated profile.
//   writes  — project dir + sandbox-only caches (CACHE_ROOT) + a private tmp
//   network — localhost only, which includes the zero-trust proxy
//   reads   — everything except secrets and private app data
//   env     — minimal: approved component paths, proxy, cache locations
// ---------------------------------------------------------------------------

export class RunError extends Error {}

export interface RunRequest {
  tools: Record<string, string>;
  command: string;
  cwd: string;
  timeoutSec: number;
  /** Characters of output returned (the full log is always on disk) */
  tailChars: number;
  /** The run's trace span; phases become child spans */
  span?: Span;
}

export interface RunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  tail: string;
  truncated: boolean;
  logPath: string;
  selected: { tool: string; version: string }[];
  /** Programs the run left running, which toolshelf stopped (sandbox mode) */
  leftovers?: string[];
}

// Default output returned to the agent: ~8 KB (≈2k tokens). The full log is on disk.
export const DEFAULT_TAIL_KB = 8;

// Under $HOME, never usable as a project dir (or inside one of these).
const FORBIDDEN_PROJECT_ROOTS = [
  ".ssh", ".gnupg", ".aws", ".config", ".local", ".cache", ".claude", ".docker",
  "Library", "Components", "Applications",
];

// A project dir (or a parent) must contain one of these.
const PROJECT_MARKERS = [
  ".git", ".toolshelf", ".toolsrc", "package.json", "pom.xml", "build.gradle",
  "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "build.xml",
  "Cargo.toml", "go.mod", "pyproject.toml", "Makefile",
];

// Never readable from a run: credentials, history, private app data.
const SECRET_PATHS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config/gcloud",
  ".config/secrets", ".config/gh", ".config/docker", ".config/npm",
  ".config/toolshelf", // the HTTP server's token: a build mustn't call toolshelf itself
  ".config/claude-personal", ".claude", ".claude.json", ".netrc", ".git-credentials",
  ".codex", // Codex / ChatGPT app: auth.json holds login tokens; config, rules, sessions

  ".npmrc", ".m2/settings.xml", ".m2/settings-security.xml",
  ".local/share/gradle/gradle.properties", ".local/share/cargo/credentials.toml",
  ".zshcache", ".zsh_history", ".bash_history", "Library",
];

/**
 * Android Studio's SDK (platforms, build-tools, ndk/<ver>). Sandboxed runs may
 * read it (only it, in ~/Library); it stays managed by Android Studio.
 */
export const ANDROID_SDK = process.env.TOOLSHELF_ANDROID_SDK || join(HOME, "Library", "Android", "sdk");

/** The SDK's platform-tools (adb, fastboot) for the run's PATH, when installed. */
export function androidPlatformTools(sdk = ANDROID_SDK): string[] {
  const pt = join(sdk, "platform-tools");
  return existsSync(join(pt, "adb")) ? [pt] : [];
}

/** NDK versions installed by Android Studio (ndk/<ver>), newest first. */
export function ndkVersions(sdk = ANDROID_SDK): string[] {
  const ndkDir = join(sdk, "ndk");
  if (!existsSync(ndkDir)) return [];
  return readdirSync(ndkDir)
    .filter((v) => /^\d+(\.\d+)*$/.test(v))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

/**
 * ANDROID_HOME / ANDROID_SDK_ROOT / ANDROID_NDK_HOME, when the SDK exists.
 * The NDK is the newest, or `want` from a project's .toolsrc ANDROID_NDK=:
 * exact, or a unique prefix on a segment boundary (28 → 28.2.13676358), the
 * same rule as component versions and the zsh use_android_ndk.
 */
export function androidEnv(sdk = ANDROID_SDK, want = ""): Record<string, string> {
  const vers = ndkVersions(sdk);
  if (want) {
    const hits = vers.includes(want) ? [want] : vers.filter((v) => v.startsWith(want + "."));
    if (hits.length !== 1) {
      throw new RunError(
        `ANDROID_NDK=${want} in .toolsrc ${hits.length ? "is ambiguous" : "is not installed"}; ` +
          `installed NDKs: ${vers.join(", ") || "none"} (add NDKs in Android Studio's SDK Manager)`,
      );
    }
    return { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_NDK_HOME: join(sdk, "ndk", hits[0]) };
  }
  if (!existsSync(sdk)) return {};
  const env: Record<string, string> = { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
  if (vers.length) env.ANDROID_NDK_HOME = join(sdk, "ndk", vers[0]);
  return env;
}

// ---------------------------------------------------------------------------
// Project dir
// ---------------------------------------------------------------------------

/** Resolve and validate the project dir: a real dir at least two levels under $HOME. */
export function validateProject(cwd: string): string {
  const expanded = cwd === "~" ? HOME : cwd.startsWith("~/") ? join(HOME, cwd.slice(2)) : cwd;
  let dir: string;
  try {
    dir = realpathSync(expanded);
  } catch {
    throw new RunError(`cwd does not exist: ${cwd}`);
  }
  if (!statSync(dir).isDirectory()) throw new RunError(`cwd is not a directory: ${dir}`);

  const rel = relative(HOME, dir);
  if (rel.startsWith("..") || rel === "" || rel.startsWith(sep)) {
    throw new RunError(`cwd must be a project folder inside ${HOME}, got ${dir}`);
  }
  const parts = rel.split(sep);
  if (parts.length < 2) {
    throw new RunError(`cwd is too broad (${dir}); use the project folder itself`);
  }
  if (FORBIDDEN_PROJECT_ROOTS.includes(parts[0])) {
    throw new RunError(`cwd ${dir} is inside ~/${parts[0]}, which is never a project folder`);
  }
  // A folder of projects (e.g. ~/Projects/Personal) is not a project: require a
  // marker in cwd or a parent, looking no higher than two levels below $HOME.
  for (let n = parts.length; n >= 2; n--) {
    const candidate = join(HOME, ...parts.slice(0, n));
    if (PROJECT_MARKERS.some((m) => existsSync(join(candidate, m)))) return dir;
  }
  throw new RunError(
    `${dir} doesn't look like a project (none of ${PROJECT_MARKERS.join(", ")} in it or a ` +
      `parent). Use the project folder itself; add an empty .toolshelf file to mark anything else.`,
  );
}

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------

export interface Proxy {
  url: string;
  host: string;
  port: string;
}

export function proxyFromEnv(): Proxy {
  const raw =
    process.env.TOOLSHELF_PROXY || process.env.https_proxy || process.env.HTTPS_PROXY ||
    "http://127.0.0.1:3128";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new RunError(`invalid proxy URL: ${raw}`);
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) {
    throw new RunError(`proxy must be on localhost for the sandbox, got ${raw}`);
  }
  return { url: `http://${u.hostname}:${u.port || "80"}`, host: u.hostname, port: u.port || "80" };
}

// ---------------------------------------------------------------------------
// Sandbox-only caches, configured to go through the proxy
// ---------------------------------------------------------------------------

function writeIfChanged(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, "utf-8") === content) return;
  writeFileSync(path, content);
}

function prepareCaches(m: Manifest, proxy: Proxy) {
  const dirs = {
    m2: join(CACHE_ROOT, "m2"),
    gradle: join(CACHE_ROOT, "gradle"),
    npm: join(CACHE_ROOT, "npm"),
    cargo: join(CACHE_ROOT, "cargo"),
    gopath: join(CACHE_ROOT, "go"),
    gocache: join(CACHE_ROOT, "go-build"),
    pip: join(CACHE_ROOT, "pip"),
    pnpm: join(CACHE_ROOT, "pnpm"),
    pub: join(CACHE_ROOT, "pub"),
    flutterConfig: join(CACHE_ROOT, "flutter-config"),
    tmp: join(CACHE_ROOT, "tmp"),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  mkdirSync(join(dirs.m2, "repository"), { recursive: true });

  // Maven: proxy + sandbox local repo (Maven ignores JVM proxy properties)
  writeIfChanged(
    join(dirs.m2, "settings.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!-- Generated by toolshelf-mcp for sandboxed runs. Do not edit. -->
<settings>
  <localRepository>${join(dirs.m2, "repository")}</localRepository>
  <proxies>
    <proxy><id>zt-https</id><active>true</active><protocol>https</protocol>
      <host>${proxy.host}</host><port>${proxy.port}</port><nonProxyHosts>localhost|127.0.0.1</nonProxyHosts></proxy>
    <proxy><id>zt-http</id><active>true</active><protocol>http</protocol>
      <host>${proxy.host}</host><port>${proxy.port}</port><nonProxyHosts>localhost|127.0.0.1</nonProxyHosts></proxy>
  </proxies>
</settings>
`,
  );

  // Gradle: proxy, no daemon (a daemon would outlive this run's sandbox),
  // toolchains limited to approved JDKs
  const jdk = findTool(m, "jdk");
  const jdkHomes = jdk
    ? versionsOf(m, jdk)
        .map((v) => locate(jdk, v.version))
        .flatMap((l) => ("problem" in l ? [] : [l.home]))
    : [];
  writeIfChanged(
    join(dirs.gradle, "gradle.properties"),
    [
      "# Generated by toolshelf-mcp for sandboxed runs. Do not edit.",
      "org.gradle.daemon=false",
      "kotlin.compiler.execution.strategy=in-process",
      "org.gradle.java.installations.auto-download=false",
      "org.gradle.java.installations.auto-detect=false",
      `org.gradle.java.installations.paths=${jdkHomes.join(",")}`,
      ...["http", "https"].flatMap((p) => [
        `systemProp.${p}.proxyHost=${proxy.host}`,
        `systemProp.${p}.proxyPort=${proxy.port}`,
        `systemProp.${p}.nonProxyHosts=localhost|127.0.0.1`,
      ]),
      "",
    ].join("\n"),
  );

  return dirs;
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

function buildEnv(
  m: Manifest,
  tools: Record<string, string>,
  proxy: Proxy,
  caches: ReturnType<typeof prepareCaches>,
  tmp: string,
  androidNdk = "",
) {
  const comp = envFor(m, tools);
  const env: Record<string, string> = {
    HOME,
    USER: process.env.USER || "",
    LOGNAME: process.env.LOGNAME || process.env.USER || "",
    SHELL: "/bin/zsh",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TERM: "dumb",
    TMPDIR: tmp,
    // zsh writes here-documents (`python - <<'EOF'`) and `=(…)` to $TMPPREFIX*,
    // default /tmp/zsh, not to $TMPDIR. /tmp isn't writable here.
    TMPPREFIX: join(tmp, "zsh"),
    // Tool state (logs, swap, history) goes to $XDG_STATE_HOME, default
    // ~/.local/state, which the sandbox can't write: Neovim printed errors on
    // every run (its log and swap dirs). A run's state is scratch: keep it in
    // the run's temp folder.
    XDG_STATE_HOME: join(tmp, "state"),
    // adb/fastboot from the Android SDK's platform-tools, after the components
    PATH: [...comp.path, ...androidPlatformTools(), ...SYSTEM_PATH].join(":"),
    // proxy (curl, npm, cargo, go honour these)
    http_proxy: proxy.url,
    https_proxy: proxy.url,
    HTTP_PROXY: proxy.url,
    HTTPS_PROXY: proxy.url,
    no_proxy: "localhost,127.0.0.1,::1",
    NO_PROXY: "localhost,127.0.0.1,::1",
    // caches
    GRADLE_USER_HOME: caches.gradle,
    MAVEN_ARGS: `-s ${join(caches.m2, "settings.xml")}`,
    // Java on macOS ignores TMPDIR (uses the per-user /var/folders temp, which
    // the sandbox doesn't allow); point Maven's and Gradle's JVMs at our tmp.
    MAVEN_OPTS: `-Djava.io.tmpdir=${tmp}`,
    GRADLE_OPTS: `-Djava.io.tmpdir=${tmp}`,
    npm_config_cache: caches.npm,
    npm_config_userconfig: "/dev/null",
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    // pnpm: its macOS defaults (~/Library/pnpm, ~/Library/Caches/pnpm) are outside
    // the sandbox. And never let it fetch the pnpm version a project's
    // packageManager field asks for: toolchain versions come from the manifest.
    // pnpm ≤ 10 reads npm_config_*, pnpm ≥ 11 only pnpm_config_*: set both.
    PNPM_HOME: join(caches.pnpm, "home"),
    npm_config_store_dir: join(caches.pnpm, "store"),
    npm_config_cache_dir: join(caches.pnpm, "cache"),
    npm_config_state_dir: join(caches.pnpm, "state"),
    npm_config_manage_package_manager_versions: "false",
    pnpm_config_store_dir: join(caches.pnpm, "store"),
    pnpm_config_cache_dir: join(caches.pnpm, "cache"),
    pnpm_config_state_dir: join(caches.pnpm, "state"),
    pnpm_config_manage_package_manager_versions: "false",
    CARGO_HOME: caches.cargo,
    CARGO_HTTP_PROXY: proxy.url,
    GOPATH: caches.gopath,
    GOCACHE: caches.gocache,
    GOFLAGS: "-modcacherw",
    GOTOOLCHAIN: "local",
    GOENV: "off",
    // pip's default cache is in ~/Library, which the sandbox can't read or write
    PIP_CACHE_DIR: caches.pip,
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    // Dart/Flutter: packages in the sandbox cache, not ~/.pub-cache; no analytics
    // (they'd write ~/.dart-tool and ~/.flutter, outside the sandbox), and no
    // "a new version is available" check against the network.
    PUB_CACHE: caches.pub,
    FLUTTER_SUPPRESS_ANALYTICS: "true",
    DART_SUPPRESS_ANALYTICS: "true",
    ...androidEnv(ANDROID_SDK, androidNdk),
    TOOLSHELF_SANDBOX: "1",
  };
  for (const [k, v] of comp.vars) env[k] = v;
  // Flutter keeps its settings and tool state in $XDG_CONFIG_HOME (default
  // ~/.config/flutter, which the sandbox can't write) and exits when it can't
  // create it. Only for Flutter runs, so git & co. elsewhere keep ~/.config.
  if (env.FLUTTER_ROOT) env.XDG_CONFIG_HOME = caches.flutterConfig;
  return { env, selected: comp.selected };
}

// ---------------------------------------------------------------------------
// Sandbox profile
// ---------------------------------------------------------------------------

const sbq = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const rxEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\"]/g, "\\$&");

/**
 * Files inside an SDK that the SDK itself rewrites on every run. Flutter's
 * launcher writes bin/cache/engine.stamp (via engine.stamp.tmp.<pid>) and
 * engine.realm each time, and fails (set -e) when it can't; its tool takes
 * bin/cache/lockfile. Only these names: the engine artifacts in bin/cache stay
 * read-only, so a missing one is fetched by the user (`flutter --version`).
 */
export function sdkStampWrites(env: Record<string, string>): string[] {
  const out: string[] = [];
  if (env.FLUTTER_ROOT) {
    const root = rxEscape(env.FLUTTER_ROOT);
    out.push(
      `^${root}/bin/cache/(engine\\.stamp(\\.tmp\\.[0-9]+)?|engine\\.realm|lockfile|\\.upgrade_lock)$`,
      // Android apps includeBuild Flutter's Gradle plugin from the SDK, and
      // Gradle builds it in place (.gradle, build, .kotlin). Blocked, Gradle 9.5
      // only said "The settings are not yet available for build" (2026-12-07).
      // The folder itself too: Gradle refuses an included build whose project
      // dir "can't be written to" (2026-12-08). Its files stay read-only.
      `^${root}/packages/flutter_tools/gradle(/(\\.gradle|build|\\.kotlin)(/.*)?)?$`,
    );
  }
  return out;
}

/**
 * xcrun (Xcode's tool finder, used by cc/clang/ld and so by cargo, cgo and
 * iOS builds) keeps a lookup cache in the per-user temp dir
 * (getconf DARWIN_USER_TEMP_DIR, /var/folders/…/T/), not $TMPDIR. Without it
 * every compiler call prints "couldn't create cache file" and looks the SDK up
 * again. Allow just its xcrun_db-* files there.
 */
let darwinTmp: string | null | undefined;
export function xcrunCacheWrites(): string[] {
  if (darwinTmp === undefined) {
    try {
      const out = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf-8" }).stdout.trim();
      darwinTmp = out ? realpathSync(out) : null;
    } catch {
      darwinTmp = null;
    }
  }
  if (!darwinTmp) return [];
  const t = rxEscape(darwinTmp.replace(/\/$/, ""));
  return [
    `^${t}/xcrun_db-[^/]+$`,
    // the JVM's perf-counter files (Gradle, javac): harmless when refused, but noisy
    `^${t}/hsperfdata_[^/]+(/[^/]+)?$`,
  ];
}

/** Extra access for one run, on top of the fixed rules. */
export interface ProfileExtras {
  /** subpaths that may be written (and read, even inside ~/Library) */
  writes?: string[];
  /** subpaths or files that may be read inside the denied areas */
  reads?: string[];
  /** unix sockets that may be connected to (the rest stay denied) */
  unixSockets?: string[];
  /** SBPL regexes for files that may be written (outside $HOME, so already readable) */
  writeRegexes?: string[];
}

export type IosAccess = "" | "build" | "device";

function darwinDir(name: "DARWIN_USER_TEMP_DIR" | "DARWIN_USER_CACHE_DIR"): string | undefined {
  try {
    const out = spawnSync("/usr/bin/getconf", [name], { encoding: "utf-8" }).stdout.trim();
    return out ? realpathSync(out) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Android, every run: Gradle and adb keep their per-user state in ~/.android
 * (debug.keystore, adbkey, prefs). Writable, so debug builds are signed with
 * the user's own debug key and install over the user's builds. Devices are
 * reached through the user's adb server on localhost:5037, already allowed.
 */
export function androidUserWrites(): string[] {
  return [join(HOME, ".android")];
}

/**
 * iOS, opt-in per project (.toolsrc IOS=build|device; user's decision
 * 2026-12-07). Only named folders: ~/Library/Developer/Xcode also holds
 * CodingAssistant data, which stays closed.
 *   build:  Xcode DerivedData, SwiftPM caches, the Simulator, Xcode's SDK
 *           index files and prefs, the per-user cache dir (clang module
 *           cache) and only ResultBundle_*.xcresult in the per-user temp dir
 *           (the rest of it holds other apps' temp files; first version
 *           opened all of it, and the test caught a readable fake keychain).
 *   device: + signing (login keychain, provisioning profiles, the security
 *           prefs) and the device connection (usbmuxd socket, DeviceSupport).
 */
export function iosExtras(mode: IosAccess): ProfileExtras {
  if (!mode) return {};
  const L = join(HOME, "Library");
  const X = join(L, "Developer", "Xcode");
  const userTmp = darwinDir("DARWIN_USER_TEMP_DIR");
  const userCache = darwinDir("DARWIN_USER_CACHE_DIR");
  const build: ProfileExtras = {
    writes: [
      join(X, "DerivedData"),
      join(L, "Developer", "CoreSimulator"),
      join(L, "Caches", "org.swift.swiftpm"),
      join(L, "org.swift.swiftpm"),
      // SwiftPM's own folder (links into the two above); not writable, Xcode's
      // package resolution failed with "permissionDenied" (2026-12-07)
      join(HOME, ".swiftpm"),
      // CocoaPods (the cocoapods component): spec repos and its download cache
      join(HOME, ".cocoapods"),
      join(L, "Caches", "CocoaPods"),
      join(L, "Caches", "com.apple.dt.xcodebuild"),
      ...(userCache ? [userCache] : []),
    ],
    // Writes anywhere below the per-user temp dir (DARWIN_USER_TEMP_DIR,
    // /var/folders/.../T). Xcode's tools ignore $TMPDIR and each uses its own
    // names there: result bundles, Foundation's safe-save folders
    // (TemporaryItems/NSIRD_*), swbuild.tmp.*, actool's UUID files and
    // Untitled-*.uicatalog databases, ibtoold-<pid>/ … Opening them one name at
    // a time broke six times in a row (2026-12-08 to 12-11), so IOS= projects get
    // the whole folder for writing. Reading it was never denied; non-iOS runs
    // still can't write it. A regex (writes only), not a subpath, so it doesn't
    // widen the read exceptions.
    writeRegexes: userTmp ? [`^${rxEscape(userTmp.replace(/\/$/, ""))}/.+$`] : [],
    reads: [
      // Components Xcode downloads itself (Metal toolchain, platforms)
      join(L, "Developer", "DVTDownloads"),
      join(X, "SDKToSimulatorIndexMapping.plist"),
      join(X, "XcodeToMetalToolchainIndexMapping.plist"),
      join(L, "Preferences", "com.apple.dt.Xcode.plist"),
      join(L, "Preferences", "com.apple.dt.xcodebuild.plist"),
    ],
  };
  if (mode === "build") return build;
  return {
    writeRegexes: build.writeRegexes,
    writes: [...build.writes!, join(X, "iOS DeviceSupport"), join(L, "Developer", "Xcode", "UserData", "Provisioning Profiles")],
    reads: [
      ...build.reads!,
      join(L, "Keychains"),
      join(L, "MobileDevice"),
      join(L, "Preferences", "com.apple.security.plist"),
    ],
    unixSockets: ["/private/var/run/usbmuxd"],
  };
}

/**
 * The folders on the way to each opened path inside a denied area, for
 * file-read-metadata only (stat, not listing). realpath() and Foundation look
 * up every parent: javac's toRealPath on ~/Library/Android/sdk/... and
 * xcodebuild saving into ~/Library/Developer/Xcode/DerivedData failed with
 * "Operation not permitted" on ~/Library itself (2026-12-08).
 */
export function parentLookups(paths: string[], denied: string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    for (const d of denied) {
      if (p !== d && !p.startsWith(d + "/")) continue;
      for (let cur = p; cur.length >= d.length; cur = dirname(cur)) {
        out.add(cur);
        if (cur === d) break;
      }
    }
  }
  return [...out].sort();
}

export function buildProfile(project: string, extraWriteRegexes: string[] = [], extras: ProfileExtras = {}): string {
  const secrets = SECRET_PATHS.map((p) => join(HOME, p));
  const extra = [...extraWriteRegexes, ...(extras.writeRegexes ?? [])].map((r) => `\n  (regex #"${r}")`).join("");
  const writes = extras.writes ?? [];
  const reads = [...writes, ...(extras.reads ?? [])];
  const extraWrites = writes.map((p) => `\n  (subpath ${sbq(p)})`).join("");
  const extraReads = reads.length
    ? `\n\n; ...and what this run's toolchain needs (Android user dir, .toolsrc IOS=)\n(allow file-read*${reads
        .map((p) => `\n  (subpath ${sbq(p)})`)
        .join("")})`
    : "";
  const lookups = parentLookups([ANDROID_SDK, ...reads], secrets);
  const lookupRule = lookups.length
    ? `\n\n; Look up (stat, not list) the folders on the way there: realpath() and\n; Foundation check every parent, e.g. ~/Library itself.\n(allow file-read-metadata${lookups
        .map((p) => `\n  (literal ${sbq(p)})`)
        .join("")})`
    : "";
  const sockets = (extras.unixSockets ?? [])
    .map((p) => `\n(allow network-outbound (remote unix-socket (path-literal ${sbq(p)})))`)
    .join("");
  return `(version 1)
; Generated by toolshelf-mcp for one sandboxed run.
(allow default)

; Writes: the project, sandbox-only caches (incl. this run's tmp), device files,
; pnpm ≥ 12's lock dir (it ignores TMPDIR; only .lock files go there), and the
; stamp/lock files an SDK rewrites on every run (sdkStampWrites)
(deny file-write*)
(allow file-write*
  (subpath ${sbq(project)})
  (subpath ${sbq(CACHE_ROOT)})
  (subpath ${sbq(`/private/tmp/pnpm-store-operation-locks-${process.getuid?.() ?? 501}`)})${extra}${extraWrites}
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty")
  (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (regex #"^/dev/ttys"))

; Reads: never credentials, shell history or private app data
(deny file-read*
${secrets.map((p) => `  (subpath ${sbq(p)})`).join("\n")})

; ...except the Android SDK (Android Studio keeps it in ~/Library), read-only,
; for cargo-ndk and Android Gradle/Flutter builds. Later rules win.
(allow file-read* (subpath ${sbq(ANDROID_SDK)}))${extraReads}${lookupRule}

; Network: localhost only — the zero-trust proxy and local test servers.
; No DNS, no direct internet, no unix sockets (e.g. the Docker socket),
; except the ones listed below (IOS=device: usbmuxd, for the iPhone).
(deny network*)
(allow network* (remote ip "localhost:*") (local ip "localhost:*"))${sockets}
`;
}

/**
 * Did the sandbox refuse something during this run? Checked on the whole log,
 * because commands often hide the error (2>/dev/null, || true) and exit 0.
 */
export function sandboxDenied(logPath: string): boolean {
  try {
    if (statSync(logPath).size > 32 * 1024 * 1024) return false;
    return /operation not permitted/i.test(readFileSync(logPath, "utf-8"));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export function runId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(
    d.getMinutes(),
  )}${pad(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}

/** runs/ dir for logs and generated profiles. */
export function runsDir(): string {
  const dir = join(STATE_ROOT, "runs");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface ExecOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  tailChars: number;
  logPath: string;
  /** Lines written at the top of the log */
  header: string;
  /** Extra cleanup on timeout (e.g. `docker kill`), besides signalling the process group */
  onTimeout?: () => void;
  /** Called with the child's pid once it has started */
  onSpawn?: (pid: number) => void;
}

export type ExecResult = Omit<RunResult, "logPath" | "selected">;

/**
 * Spawn a command in its own process group, stream its output to a log file,
 * keep the last `tailChars` of it, and kill the group on timeout.
 */
export async function execLogged(file: string, args: string[], o: ExecOptions): Promise<ExecResult> {
  const log = createWriteStream(o.logPath);
  log.write(o.header + "\n");

  const started = Date.now();
  let tail = "";
  let truncated = false;
  let timedOut = false;

  const child = spawn(file, args, {
    cwd: o.cwd,
    env: o.env,
    detached: true, // own process group, so a timeout kills the whole tree
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (child.pid) o.onSpawn?.(child.pid);

  const onData = (chunk: Buffer) => {
    log.write(chunk);
    tail += chunk.toString("utf-8");
    if (tail.length > o.tailChars * 2) {
      tail = tail.slice(-o.tailChars);
      truncated = true;
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);

  const killGroup = (sig: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, sig);
    } catch {
      /* already gone */
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    o.onTimeout?.();
    // Kill the shell outright FIRST, so it can't start the script's next
    // command. With TERM to the group first, TERM ended the foreground sleep
    // and zsh ran a builtin (`echo never`) before its own SIGKILL arrived.
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    // Then let its children stop cleanly; KILL them after 5 s below.
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
  }, o.timeoutSec * 1000);

  const [exitCode, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, sig) => resolve([code, sig]));
  }).finally(() => clearTimeout(timer));

  const durationMs = Date.now() - started;
  // Wait for the flush: callers read the log right away (sandboxDenied).
  await new Promise<void>((resolve) =>
    log.end(`\n# exit: ${exitCode ?? signal}${timedOut ? " (timed out)" : ""} after ${durationMs} ms\n`, () => resolve()),
  );

  if (tail.length > o.tailChars) {
    tail = tail.slice(-o.tailChars);
    truncated = true;
  }
  // Start at a whole line when the cut landed mid-line
  if (truncated) {
    const nl = tail.indexOf("\n");
    if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1);
  }
  return { exitCode, signal, timedOut, durationMs, tail, truncated };
}

/**
 * Delete a run's temp folder, even where the run made folders read-only (Go's
 * module cache, test fixtures): rmSync gives up with EACCES there, and in Dec
 * 2026 88 run folders had piled up that way. Make every folder writable, then
 * delete again. Never follows symlinks out of the tree.
 */
export function removeTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    /* read-only folders inside: fix permissions below */
  }
  const makeWritable = (d: string) => {
    try {
      chmodSync(d, 0o700);
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (lstatSync(p).isDirectory()) makeWritable(p);
      }
    } catch {
      /* gone, or not ours */
    }
  };
  makeWritable(dir);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover still writing into it: never fail the run over its temp folder */
  }
}

export async function runSandboxed(m: Manifest, req: RunRequest): Promise<RunResult> {
  const span = req.span ?? new Span("toolshelf.run");
  const id = runId();
  const { project, env, selected, tmp, profilePath, logPath } = await span.within("sandbox.prepare", (s) => {
    const project = validateProject(req.cwd);
    const proxy = proxyFromEnv();
    const caches = prepareCaches(m, proxy);
    const tmp = mkdtempSync(join(caches.tmp, "run-"));
    // ANDROID_NDK picks an SDK folder, not a component: it applies even when
    // the agent passes `tools` explicitly.
    const rc = readToolsrc(project);
    const androidNdk = rc?.androidNdk ?? "";
    const { env, selected } = buildEnv(m, req.tools, proxy, caches, tmp, androidNdk);
    const ios = iosExtras(rc?.ios ?? "");
    const extras: ProfileExtras = {
      writes: [...androidUserWrites(), ...(ios.writes ?? [])],
      reads: ios.reads,
      unixSockets: ios.unixSockets,
      writeRegexes: ios.writeRegexes,
    };
    if (rc?.ios) {
      s.set({ "toolshelf.ios": rc.ios });
      // Swift macros (SwiftUI's @State …) run in a plugin sandbox that can't start
      // inside this one: swift-plugin-server "produced malformed response". The
      // compiler's -disable-sandbox turns that off; an override xcconfig passes it
      // to every xcodebuild in the run, Flutter's included. The plugins still run
      // inside toolshelf's sandbox.
      if (!env.XCODE_XCCONFIG_FILE) {
        const xc = join(CACHE_ROOT, "xcode", "toolshelf-ios.xcconfig");
        mkdirSync(join(CACHE_ROOT, "xcode"), { recursive: true });
        writeIfChanged(
          xc,
          "// Generated by toolshelf-mcp for .toolsrc IOS= runs. Do not edit.\n" +
            "// Swift macro plugins can't start their own sandbox inside toolshelf's.\n" +
            "OTHER_SWIFT_FLAGS = $(inherited) -disable-sandbox\n",
        );
        env.XCODE_XCCONFIG_FILE = xc;
      }
    }
    const profilePath = join(runsDir(), `${id}.sb`);
    const logPath = join(runsDir(), `${id}.log`);
    writeFileSync(profilePath, buildProfile(project, [...sdkStampWrites(env), ...xcrunCacheWrites()], extras));
    s.set({ "toolshelf.tools.count": selected.length });
    return { project, env, selected, tmp, profilePath, logPath };
  });
  span.set({ "toolshelf.run_id": id });

  // Records the command's descendants while it runs: see leftovers.ts.
  const tracker = new RunTracker();
  let leftovers: string[] | undefined;
  goRunStarted();
  try {
    const r = await span.within("sandbox.exec", async (s) => {
      const r = await execLogged("/usr/bin/sandbox-exec", ["-f", profilePath, "/bin/zsh", "-f", "-c", req.command], {
        cwd: project,
        env,
        timeoutSec: req.timeoutSec,
        tailChars: req.tailChars,
        logPath,
        onSpawn: (pid) => tracker.start(pid),
        header: `# toolshelf run ${id} (sandbox)\n# cwd: ${project}\n# tools: ${
          selected.map((s) => `${s.tool} ${s.version}`).join(", ") || "(none)"
        }\n# command: ${req.command}\n`,
      });
      endExec(s, r);
      return r;
    });
    // Daemons a test started and never stopped keep running after the command
    // ends (detached ones escape the process group too). Stop them every time.
    leftovers = await stopLeftovers(tracker, tmp);
    if (leftovers.length) span.set({ "toolshelf.leftovers": leftovers.length });
    return { ...r, logPath, selected, leftovers };
  } finally {
    if (leftovers === undefined) await stopLeftovers(tracker, tmp);
    removeTree(tmp);
    // A size limit for the Go build cache, checked when no run is going: gocache.ts.
    goRunEnded(env.GOCACHE);
  }
}

/** Record a finished process on its exec span; non-zero, a signal or a timeout is an error. */
export function endExec(s: Span, r: Omit<ExecResult, "tail">): void {
  s.set(execAttrs(r));
  if (r.timedOut) s.error("timed out");
  else if (r.exitCode !== 0) s.error(r.exitCode !== null ? `exit ${r.exitCode}` : `killed by ${r.signal}`);
  else s.ok();
}

/** Span attributes for a finished process (OTel semantic names where they exist). */
export function execAttrs(r: Omit<ExecResult, "tail">): Attrs {
  return {
    "process.exit.code": r.exitCode ?? undefined,
    "process.signal": r.signal ?? undefined,
    "toolshelf.timed_out": r.timedOut,
    "toolshelf.output_truncated": r.truncated,
  };
}
