import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { parseArgs, readJson, requireArg, writeJson } from "./common.mjs";
import { assertAppIdentifier, mergeTauriConfig } from "./tauri-config.mjs";
import { assertBinaryArchitecture, assertWindowsAppRuntime } from "./platform/native.mjs";
import { writeZipArchive } from "./platform/package.mjs";

function run(program, args, capture = false, cwd) {
  const child = spawnSync(program, args, {
    cwd,
    encoding: capture ? "utf8" : undefined,
    stdio: capture ? "pipe" : "inherit",
    windowsHide: true,
  });
  if (child.error) throw child.error;
  if (child.status !== 0)
    throw new Error(`${program} failed (${child.status})${capture ? `: ${child.stderr}` : "."}`);
  return child.stdout ?? "";
}

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function unique(directory, predicate, label) {
  const matches = walk(directory).filter(predicate);
  if (matches.length !== 1) throw new Error(`Expected one ${label}, found ${matches.length}.`);
  return matches[0];
}

/**
 * The app executable an extracted NSIS installer installs. The installer also unpacks a copy into its
 * own temporary $PLUGINSDIR, which it runs to check the data folder before it installs anything.
 */
export function installedNsisExecutable(stage) {
  const installed = (path) => relative(stage, path).split(/[\\/]/)[0] !== "$PLUGINSDIR";
  return unique(stage, (path) => basename(path).toLowerCase() === "risunest.exe" && installed(path), "installed NSIS app executable");
}

export function validateIosArchiveEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("IPA is empty.");
  const seen = new Set();
  const normalized = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry || entry.includes("\\") || entry.startsWith("/") || /^[A-Za-z]:/.test(entry))
      throw new Error(`IPA contains an unsafe path: ${entry}`);
    const parts = entry.split("/").filter(Boolean);
    if (parts.some((part) => part === "." || part === "..")) throw new Error(`IPA contains an unsafe path: ${entry}`);
    const key = `${parts.join("/")}${entry.endsWith("/") ? "/" : ""}`;
    if (seen.has(key)) throw new Error(`IPA contains a duplicate path: ${entry}`);
    seen.add(key);
    normalized.push(key);
  }
  if (normalized.some((entry) => entry !== "Payload/" && entry !== "Payload/RisuNest.app/" && !entry.startsWith("Payload/RisuNest.app/")))
    throw new Error("IPA must contain only the Payload/RisuNest.app bundle.");
  if (!seen.has("Payload/RisuNest.app/Info.plist")) throw new Error("IPA is missing Payload/RisuNest.app/Info.plist.");
  if (!seen.has(`Payload/RisuNest.app/${IOS_LIVE_ACTIVITY_EXTENSION}/Info.plist`))
    throw new Error(`IPA is missing the Live Activity extension ${IOS_LIVE_ACTIVITY_EXTENSION}.`);
  return normalized.sort();
}

export const IOS_LIVE_ACTIVITY_EXTENSION = "PlugIns/RisuNestLiveActivity.appex";

/** The widget extension must carry the app's version and identifier prefix, or iOS refuses to install the app. */
export function assertIosExtensionMetadata(extension, app, tauriConfig) {
  const expected = {
    identifier: `${tauriConfig.identifier}.liveactivity`,
    platforms: ["iPhoneOS"],
    version: app.CFBundleShortVersionString,
    build: app.CFBundleVersion,
    point: "com.apple.widgetkit-extension",
    liveActivities: true,
  };
  const actual = {
    identifier: extension.CFBundleIdentifier,
    platforms: extension.CFBundleSupportedPlatforms,
    version: extension.CFBundleShortVersionString,
    build: extension.CFBundleVersion,
    point: extension.NSExtension?.NSExtensionPointIdentifier,
    liveActivities: app.NSSupportsLiveActivities,
  };
  if (!isDeepStrictEqual(actual, expected))
    throw new Error(`IPA Live Activity extension metadata does not match the app: ${JSON.stringify(actual)}`);
  if (typeof extension.CFBundleExecutable !== "string" || !extension.CFBundleExecutable)
    throw new Error("IPA Live Activity extension does not name an executable.");
  return { ...actual, executable: extension.CFBundleExecutable };
}

function expectedIosDocuments(tauriConfig) {
  return tauriConfig.bundle.fileAssociations.map((association) => ({
    CFBundleTypeExtensions: association.ext,
    CFBundleTypeName: association.name ?? association.ext[0],
    CFBundleTypeRole: association.role ?? "Editor",
    LSHandlerRank: association.rank ?? "Default",
    ...((association.exportedType || association.contentTypes) ? {
      LSItemContentTypes: association.exportedType
        ? [association.exportedType.identifier] : association.contentTypes,
    } : {}),
  }));
}

function expectedIosUrls(tauriConfig) {
  return tauriConfig.plugins["deep-link"].mobile
    .filter((deepLink) => !deepLink.appLink)
    .map((deepLink) => ({
      CFBundleURLSchemes: deepLink.scheme.filter((scheme) => scheme !== "http" && scheme !== "https"),
      CFBundleURLName: deepLink.scheme[0],
    }));
}

export function assertIosBundleMetadata(info, releaseInput, tauriConfig, iosConfig) {
  const expected = {
    identifier: tauriConfig.identifier,
    platforms: ["iPhoneOS"],
    minimumOS: iosConfig.bundle.iOS.minimumSystemVersion,
    version: releaseInput.version,
    build: releaseInput.iosBuildNumber,
    documents: expectedIosDocuments(tauriConfig),
    urls: expectedIosUrls(tauriConfig),
  };
  const actual = {
    identifier: info.CFBundleIdentifier,
    platforms: info.CFBundleSupportedPlatforms,
    minimumOS: info.MinimumOSVersion,
    version: info.CFBundleShortVersionString,
    build: info.CFBundleVersion,
    documents: info.CFBundleDocumentTypes,
    urls: info.CFBundleURLTypes,
  };
  if (!isDeepStrictEqual(actual, expected))
    throw new Error(`IPA bundle metadata does not match the release configuration: ${JSON.stringify(actual)}`);
  for (const association of tauriConfig.bundle.fileAssociations) {
    const exported = association.exportedType;
    const identifiers = exported ? [exported.identifier] : association.contentTypes ?? [];
    const declarations = exported ? info.UTExportedTypeDeclarations : info.UTImportedTypeDeclarations;
    for (const identifier of identifiers) {
      const declaration = declarations?.find(value => value.UTTypeIdentifier === identifier);
      if (!declaration
          || !isDeepStrictEqual(declaration.UTTypeTagSpecification?.["public.filename-extension"], association.ext)
          || !isDeepStrictEqual(declaration.UTTypeConformsTo, exported?.conformsTo ?? ["public.data"]))
        throw new Error(`IPA custom document type declaration does not match: ${identifier}`);
      if (exported && declaration.UTTypeTagSpecification?.["public.mime-type"] !== association.mimeType)
        throw new Error(`IPA custom document MIME type does not match: ${identifier}`);
    }
  }
  if (typeof info.CFBundleExecutable !== "string" || !info.CFBundleExecutable)
    throw new Error("IPA bundle metadata does not name an executable.");
  return { ...actual, executable: info.CFBundleExecutable };
}

function binaryFormat(os) {
  return os === "windows" ? "pe" : os === "linux" ? "elf" : "macho";
}

function countBytes(bytes, needle) {
  let count = 0;
  for (let offset = 0; (offset = bytes.indexOf(needle, offset)) !== -1; offset += needle.length) count += 1;
  return count;
}

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

// `files` pairs each packaged ELF path with its `readelf --version-info` output.
export function assertGlibcFloor(depends, label, files) {
  const minimum = /(?:^|,)\s*libc6 \(>= (\d+(?:\.\d+)+)\)/.exec(depends)?.[1];
  if (!minimum) throw new Error("Debian package declares no libc6 minimum.");
  let highest = "0";
  for (const { path, versionInfo } of files) {
    for (const [, version] of versionInfo.matchAll(/\bGLIBC_(\d+(?:\.\d+)+)\b/g)) {
      if (compareVersions(version, minimum) > 0)
        throw new Error(`${label} ${path} requires GLIBC_${version}, newer than the Debian libc6 minimum ${minimum}.`);
      if (compareVersions(version, highest) > 0) highest = version;
    }
  }
  return highest;
}

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function isElfFile(path) {
  if (!lstatSync(path).isFile()) return false;
  const descriptor = openSync(path, "r");
  try {
    const magic = Buffer.alloc(ELF_MAGIC.length);
    return readSync(descriptor, magic, 0, magic.length, 0) === magic.length && magic.equals(ELF_MAGIC);
  } finally {
    closeSync(descriptor);
  }
}

function glibcRequirements(directory) {
  return walk(directory).filter(isElfFile).map((path) => ({
    path: relative(directory, path),
    versionInfo: run("readelf", ["--version-info", "--wide", path], true),
  }));
}

function assertBundleSelection(path, expected, bytes = readFileSync(path)) {
  const unknown = countBytes(bytes, Buffer.from("__TAURI_BUNDLE_TYPE_VAR_UNK"));
  const selected = countBytes(bytes, Buffer.from(`__TAURI_BUNDLE_TYPE_VAR_${expected}`));
  if (expected === "UNK" ? unknown === 0 : unknown !== 0 || selected === 0)
    throw new Error(`${path} does not have the ${expected} active Tauri bundle selection.`);
}

export function assertWindowsAppBinary(path, expected) {
  const bytes = readFileSync(path);
  assertBundleSelection(path, expected, bytes);
  assertWindowsAppRuntime(bytes);
}

export function assertMacBundleMetadata(info, releaseInput, config) {
  assertAppIdentifier(config, "macos");
  const expected = {
    identifier: config.identifier, version: releaseInput.version,
    executable: config.mainBinaryName, name: config.productName,
    minimumOS: config.bundle.macOS.minimumSystemVersion,
    documents: expectedIosDocuments(config),
    schemes: config.plugins["deep-link"].desktop.schemes.slice().sort(),
  };
  const actual = {
    identifier: info.CFBundleIdentifier, version: info.CFBundleShortVersionString,
    executable: info.CFBundleExecutable, name: info.CFBundleName,
    minimumOS: info.LSMinimumSystemVersion,
    documents: info.CFBundleDocumentTypes,
    schemes: (info.CFBundleURLTypes ?? []).flatMap(value => value.CFBundleURLSchemes ?? []).sort(),
  };
  if (!isDeepStrictEqual(actual, expected) || info.CFBundleVersion !== releaseInput.version)
    throw new Error("macOS bundle metadata does not match the effective release configuration.");
  return actual;
}

export function assertMacAdHocSignature(description) {
  if (!/^Signature=adhoc\s*$/m.test(description))
    throw new Error("macOS package must carry the configured ad-hoc signature.");
}

export function inspectMacAppRoot(root, arch, proofPath, releaseInput, config) {
  const apps = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
  if (apps.length !== 1 || apps[0].name !== "RisuNest.app")
    throw new Error("macOS package must contain exactly one RisuNest.app bundle.");
  const executable = join(root, apps[0].name, "Contents/MacOS/RisuNest");
  assertBinaryArchitecture(executable, arch, "macho");
  const app = join(root, apps[0].name);
  const info = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")], true));
  assertMacBundleMetadata(info, releaseInput, config);
  run("codesign", ["--verify", "--deep", "--strict", app]);
  const signature = spawnSync("codesign", ["--display", "--verbose=4", app], { encoding: "utf8", windowsHide: true });
  if (signature.error || signature.status !== 0) throw new Error("macOS package signature could not be inspected.");
  assertMacAdHocSignature(`${signature.stdout}\n${signature.stderr}`);
  copyFileSync(executable, proofPath);
  return proofPath;
}

function desktopAssets({ os, arch, bundleDirectory, binary, output, releaseInput, tauriConfig }) {
  const proof = [{ path: resolve(binary), arch, format: binaryFormat(os), role: "app" }];
  if (os === "windows") {
    assertWindowsAppBinary(binary, "UNK");
    const stage = mkdtempSync(join(output, ".app-zip-"));
    try {
      copyFileSync(binary, join(stage, "RisuNest.exe"));
      copyFileSync(resolve("LICENSE"), join(stage, "LICENSE"));
      const zip = join(output, "app.zip");
      writeZipArchive(stage, zip);
      const installer = unique(bundleDirectory, (path) => path.endsWith("-setup.exe"), "NSIS installer");
      const installerStage = mkdtempSync(join(output, ".nsis-proof-"));
      run("7z", ["x", "-y", `-o${installerStage}`, installer]);
      const installedBinary = installedNsisExecutable(installerStage);
      assertBinaryArchitecture(installedBinary, arch, "pe");
      assertWindowsAppBinary(installedBinary, "NSS");
      const installedProof = join(output, "nsis-app-proof.exe");
      copyFileSync(installedBinary, installedProof);
      rmSync(installerStage, { recursive: true, force: true });
      return [
        { download: { product: "app", variant: "desktop", os, arch, format: "zip" }, path: zip, binaries: proof, checks: ["archive-layout"] },
        { download: { product: "app", variant: "desktop", os, arch, format: "nsis" }, path: installer, binaries: [{ path: installedProof, arch, format: "pe", role: "installed-app" }], checks: ["installer-layout", "bundle-marker-nsis"] },
      ];
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  if (os === "linux") {
    const deb = unique(bundleDirectory, (path) => path.endsWith(".deb"), "Debian package");
    const appimage = unique(bundleDirectory, (path) => path.endsWith(".AppImage"), "AppImage");
    const depends = run("dpkg-deb", ["--field", deb, "Depends"], true);
    const stage = mkdtempSync(join(output, ".deb-proof-"));
    run("dpkg-deb", ["--extract", deb, stage]);
    const installed = unique(stage, (path) => basename(path) === "RisuNest", "installed Debian app executable");
    assertBinaryArchitecture(installed, arch, "elf");
    assertBundleSelection(installed, "DEB");
    const debGlibc = assertGlibcFloor(depends, "DEB", glibcRequirements(stage));
    const debProof = join(output, "deb-app-proof");
    copyFileSync(installed, debProof);
    rmSync(stage, { recursive: true, force: true });
    assertBinaryArchitecture(appimage, arch, "elf");
    const appImageStage = mkdtempSync(join(output, ".appimage-proof-"));
    run(appimage, ["--appimage-extract"], false, appImageStage);
    const appImageRoot = join(appImageStage, "squashfs-root");
    const appImageBinary = unique(appImageRoot, (path) => basename(path) === "RisuNest", "packaged AppImage executable");
    assertBinaryArchitecture(appImageBinary, arch, "elf");
    assertBundleSelection(appImageBinary, "APP");
    const appImageGlibc = assertGlibcFloor(depends, "AppImage", glibcRequirements(appImageRoot));
    console.log(`Linux ${arch} packages require GLIBC ${debGlibc} (DEB) and ${appImageGlibc} (AppImage).`);
    const appImageProof = join(output, "appimage-app-proof");
    copyFileSync(appImageBinary, appImageProof);
    rmSync(appImageStage, { recursive: true, force: true });
    return [
      { download: { product: "app", variant: "desktop", os, arch, format: "deb" }, path: deb, binaries: [{ path: debProof, arch, format: "elf", role: "installed-app" }], checks: ["package-inspected", "bundle-marker-deb"] },
      { download: { product: "app", variant: "desktop", os, arch, format: "appimage" }, path: appimage, binaries: [{ path: appImageProof, arch, format: "elf", role: "packaged-app" }], checks: ["package-inspected", "bundle-marker-app"] },
    ];
  }
  const updater = unique(bundleDirectory, (path) => path.endsWith(".app.tar.gz"), "macOS updater archive");
  const entries = run("tar", ["-tzf", updater], true).trim().split(/\r?\n/).filter(Boolean);
  if (!entries.length || entries.some((entry) => !entry.startsWith("RisuNest.app/")))
    throw new Error("macOS updater archive must contain only RisuNest.app.");
  const stage = mkdtempSync(join(output, ".mac-proof-"));
  run("tar", ["-xzf", updater, "-C", stage]);
  const packagedProof = join(output, "macos-app-proof");
  inspectMacAppRoot(stage, arch, packagedProof, releaseInput, tauriConfig);
  rmSync(stage, { recursive: true, force: true });
  const dmg = unique(bundleDirectory, (path) => path.endsWith(".dmg"), "DMG");
  const dmgStage = mkdtempSync(join(output, ".dmg-proof-"));
  let mounted = false;
  const dmgProof = join(output, "macos-dmg-app-proof");
  try {
    run("hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", dmgStage, dmg]);
    mounted = true;
    inspectMacAppRoot(dmgStage, arch, dmgProof, releaseInput, tauriConfig);
  } finally {
    if (mounted) run("hdiutil", ["detach", dmgStage]);
    rmSync(dmgStage, { recursive: true, force: true });
  }
  return [
    { download: { product: "app", variant: "desktop", os, arch, format: "dmg" }, path: dmg, binaries: [{ path: dmgProof, arch, format: "macho", role: "packaged-app" }], checks: ["app-bundle-layout", "dmg-mounted", "bundle-metadata", "ad-hoc-signature"] },
    { download: { product: "app", variant: "desktop", os, arch, format: "app.tar.gz" }, path: updater, binaries: [{ path: packagedProof, arch, format: "macho", role: "packaged-app" }], checks: ["whole-app", "bundle-metadata", "ad-hoc-signature"] },
  ];
}

function androidAssets({ arch, packagePath, releaseInput, output }) {
  if (arch !== "aarch64") throw new Error("The Android release is ARM64 only.");
  const verify = run("apksigner", ["verify", "--verbose", packagePath], true);
  if (!/Verified using v[234] scheme.*true/i.test(verify))
    throw new Error("APK does not have a modern Android signature.");
  run("zipalign", ["-c", "-P", "16", "4", packagePath]);
  const badge = run("aapt", ["dump", "badging", packagePath], true);
  if (!badge.includes(`versionName='${releaseInput.version}'`) || !badge.includes(`versionCode='${releaseInput.mobileBuildNumber}'`))
    throw new Error("APK version metadata does not match release input.");
  if (!/native-code:.*'arm64-v8a'/.test(badge) || /native-code:.*'(x86|x86_64|armeabi-v7a)'/.test(badge))
    throw new Error("APK ABI set is not ARM64-only.");
  const stage = mkdtempSync(join(output, ".apk-proof-"));
  run("unzip", ["-q", packagePath, "lib/arm64-v8a/*", "-d", stage]);
  const libraries = walk(join(stage, "lib/arm64-v8a"));
  if (!libraries.length) throw new Error("APK does not contain an ARM64 native library.");
  for (const library of libraries) assertBinaryArchitecture(library, arch, "elf");
  const proofBinary = join(output, "android-native-proof.so");
  copyFileSync(libraries[0], proofBinary);
  rmSync(stage, { recursive: true, force: true });
  return [{
    download: { product: "app", variant: "mobile", os: "android", arch, format: "apk" },
    path: resolve(packagePath),
    binaries: [{ path: proofBinary, arch, format: "elf", role: "packaged-native-library" }],
    checks: ["abi-arm64", "apk-signed", "version-match", "zipaligned-16k"],
  }];
}

function iosAssets({ arch, packagePath, releaseInput, output, tauriConfig, iosConfig }) {
  if (arch !== "aarch64") throw new Error("The iOS release is ARM64 only.");
  const stage = mkdtempSync(join(output, ".ipa-proof-"));
  try {
    const entries = validateIosArchiveEntries(run("unzip", ["-Z1", packagePath], true).trim().split(/\r?\n/).filter(Boolean));
    run("unzip", ["-q", packagePath, "-d", stage]);
    const apps = readdirSync(join(stage, "Payload"), { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
    if (apps.length !== 1 || apps[0].name !== "RisuNest.app") throw new Error("IPA must contain exactly one RisuNest.app bundle.");
    const app = join(stage, "Payload", apps[0].name);
    const plist = join(app, "Info.plist");
    const info = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", plist], true));
    const metadata = assertIosBundleMetadata(info, releaseInput, tauriConfig, iosConfig);
    const binary = join(app, metadata.executable);
    if (!entries.includes(`Payload/RisuNest.app/${metadata.executable}`)) throw new Error("IPA is missing its declared executable.");
    const extensionDirectory = join(app, ...IOS_LIVE_ACTIVITY_EXTENSION.split("/"));
    const extensionInfo = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", join(extensionDirectory, "Info.plist")], true));
    const extension = assertIosExtensionMetadata(extensionInfo, info, tauriConfig);
    if (!entries.includes(`Payload/RisuNest.app/${IOS_LIVE_ACTIVITY_EXTENSION}/${extension.executable}`))
      throw new Error("IPA Live Activity extension is missing its declared executable.");
    for (const [directory, executable] of [[app, binary], [extensionDirectory, join(extensionDirectory, extension.executable)]]) {
      const platform = run("xcrun", ["vtool", "-show-build", executable], true);
      if (!/platform IOS\b/.test(platform) || /IOSSIMULATOR/.test(platform))
        throw new Error("IPA binary is not an iPhoneOS device build.");
      if (existsSync(join(directory, "_CodeSignature")) || existsSync(join(directory, "embedded.mobileprovision")))
        throw new Error("Unsigned IPA contains signing material.");
      const signing = spawnSync("codesign", ["-d", executable], { stdio: "ignore", windowsHide: true });
      if (signing.status === 0) throw new Error("IPA executable is code signed.");
    }
    const proofBinary = join(output, "ios-app-proof");
    copyFileSync(binary, proofBinary);
    writeJson(join(output, "ios-package-inventory.json"), {
      schema: "risunest-ios-package-inventory/v1",
      entries,
      metadata,
      extension,
    });
    return [{
      download: { product: "app", variant: "mobile", os: "ios", arch, format: "ipa" },
      path: resolve(packagePath),
      binaries: [{ path: proofBinary, arch, format: "macho", role: "app" }],
      checks: ["iphoneos", "payload-single-app", "version-match", "archive-inventory", "bundle-metadata"],
    }];
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function packageApp(options) {
  const output = resolve(options.output);
  mkdirSync(output, { recursive: true });
  const os = options.kind === "desktop" ? options.os : options.kind;
  const tauriPlatform = os === "darwin" ? "macos" : os;
  const platformConfig = options.kind === "ios" && options.iosConfig
    ? options.iosConfig : readJson(resolve(`src-tauri/tauri.${tauriPlatform}.conf.json`));
  const tauriConfig = mergeTauriConfig(options.tauriConfig ?? readJson(resolve("src-tauri/tauri.conf.json")),
    platformConfig, { version: options.releaseInput.version });
  assertAppIdentifier(tauriConfig, tauriPlatform);
  let assets;
  if (options.kind === "desktop") assets = desktopAssets({ ...options, output, tauriConfig });
  else if (options.kind === "android") assets = androidAssets(options);
  else if (options.kind === "ios") assets = iosAssets({
    ...options,
    output,
    tauriConfig,
    iosConfig: options.iosConfig ?? readJson(resolve("src-tauri/tauri.ios.conf.json")),
  });
  else throw new Error(`Unsupported app package kind: ${options.kind}.`);
  const manifest = join(output, "assets.json");
  writeJson(manifest, assets);
  return { assets, manifest };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const releaseInput = readJson(requireArg(args, "release-input"));
  const result = packageApp({
    kind: requireArg(args, "kind"),
    os: args.os,
    arch: requireArg(args, "arch"),
    bundleDirectory: args["bundle-dir"] ? resolve(args["bundle-dir"]) : undefined,
    binary: args.binary ? resolve(args.binary) : undefined,
    packagePath: args.package ? resolve(args.package) : undefined,
    tauriConfig: args["tauri-config"] ? readJson(resolve(args["tauri-config"])) : undefined,
    iosConfig: args["ios-config"] ? readJson(resolve(args["ios-config"])) : undefined,
    output: requireArg(args, "output"),
    releaseInput,
  });
  process.stdout.write(`${JSON.stringify({ manifest: result.manifest })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
