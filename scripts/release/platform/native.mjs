import { readFileSync } from "node:fs";

const EXPECTED = {
  x86_64: { pe: 0x8664, elf: 62, macho: 0x01000007 },
  aarch64: { pe: 0xaa64, elf: 183, macho: 0x0100000c },
};

function peMachine(bytes) {
  if (bytes.length < 64 || bytes.toString("ascii", 0, 2) !== "MZ") return null;
  const offset = bytes.readUInt32LE(0x3c);
  if (offset + 6 > bytes.length || bytes.toString("ascii", offset, offset + 4) !== "PE\0\0")
    return null;
  return bytes.readUInt16LE(offset + 4);
}

// Both Windows app targets use PE32+. Match imported DLLs, not arbitrary
// strings from bundled assets or diagnostics in the executable.
export function assertWindowsAppRuntime(bytes) {
  if (peMachine(bytes) === null) throw new Error("Expected a Windows PE executable.");
  const pe = bytes.readUInt32LE(0x3c);
  const optional = pe + 24;
  const optionalSize = bytes.readUInt16LE(pe + 20);
  const sections = optional + optionalSize;
  const sectionCount = bytes.readUInt16LE(pe + 6);
  const directoryCount = bytes.readUInt32LE(optional + 108);
  if (bytes.readUInt16LE(optional) !== 0x20b || directoryCount < 2 ||
      optionalSize < 112 + directoryCount * 8 || sections + sectionCount * 40 > bytes.length)
    throw new Error("Invalid Windows PE32+ header.");

  function fileOffset(rva, length) {
    for (let section = sections; section < sections + sectionCount * 40; section += 40) {
      const delta = rva - bytes.readUInt32LE(section + 12);
      const raw = bytes.readUInt32LE(section + 20) + delta;
      if (delta >= 0 && delta + length <= bytes.readUInt32LE(section + 16) && raw + length <= bytes.length)
        return raw;
    }
    throw new Error("Invalid Windows import address.");
  }

  // Directory index, descriptor size, and DLL name RVA offset for imports and delay imports.
  for (const [index, stride, nameField] of [[1, 20, 12], [13, 32, 4]]) {
    if (index >= directoryCount) continue;
    const directory = optional + 112 + index * 8;
    const rva = bytes.readUInt32LE(directory);
    if (!rva && index === 13) continue;
    const size = bytes.readUInt32LE(directory + 4);
    const start = fileOffset(rva, size);
    for (let offset = start; ; offset += stride) {
      if (offset + stride > start + size) throw new Error("Invalid Windows import table.");
      const nameRva = bytes.readUInt32LE(offset + nameField);
      if (!nameRva) break;
      const name = fileOffset(nameRva, 1);
      const end = bytes.indexOf(0, name);
      if (end <= name) throw new Error("Invalid Windows import name.");
      const dll = bytes.toString("latin1", name, end);
      if (/^(?:msvcp|vcruntime|concrt|vcomp)\d+\w*\.dll$/i.test(dll))
        throw new Error(`Windows app requires an unbundled Visual C++ runtime: ${dll}`);
    }
  }
}

function elfMachine(bytes) {
  if (bytes.length < 20 || !bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])))
    return null;
  if (bytes[4] !== 2) throw new Error("Expected a 64-bit ELF binary.");
  if (bytes[5] === 1) return bytes.readUInt16LE(18);
  if (bytes[5] === 2) return bytes.readUInt16BE(18);
  throw new Error("Unknown ELF byte order.");
}

function machoCpus(bytes) {
  if (bytes.length < 8) return null;
  const littleMagic = bytes.readUInt32LE(0);
  if (littleMagic === 0xfeedfacf) return [bytes.readUInt32LE(4)];
  const bigMagic = bytes.readUInt32BE(0);
  if (bigMagic === 0xfeedfacf) return [bytes.readUInt32BE(4)];
  if (bigMagic === 0xcafebabe || bigMagic === 0xcafebabf) {
    const count = bytes.readUInt32BE(4);
    const stride = bigMagic === 0xcafebabf ? 32 : 20;
    if (count < 1 || 8 + count * stride > bytes.length) throw new Error("Invalid universal Mach-O header.");
    return Array.from({ length: count }, (_, index) => bytes.readUInt32BE(8 + index * stride));
  }
  return null;
}

export function binaryArchitecture(path) {
  const bytes = readFileSync(path);
  const pe = peMachine(bytes);
  if (pe !== null) {
    for (const [arch, values] of Object.entries(EXPECTED)) if (values.pe === pe) return { format: "pe", arches: [arch] };
    return { format: "pe", arches: [`machine-0x${pe.toString(16)}`] };
  }
  const elf = elfMachine(bytes);
  if (elf !== null) {
    for (const [arch, values] of Object.entries(EXPECTED)) if (values.elf === elf) return { format: "elf", arches: [arch] };
    return { format: "elf", arches: [`machine-${elf}`] };
  }
  const cpus = machoCpus(bytes);
  if (cpus !== null) {
    const arches = cpus.map((cpu) => Object.entries(EXPECTED).find(([, values]) => values.macho === cpu)?.[0] ?? `cpu-0x${cpu.toString(16)}`);
    return { format: "macho", arches };
  }
  throw new Error(`${path} is not a recognized PE, ELF, or Mach-O executable.`);
}

export function assertBinaryArchitecture(path, expectedArch, expectedFormat) {
  const result = binaryArchitecture(path);
  if (expectedFormat && result.format !== expectedFormat)
    throw new Error(`${path} is ${result.format}, expected ${expectedFormat}.`);
  if (result.arches.length !== 1 || result.arches[0] !== expectedArch)
    throw new Error(`${path} targets ${result.arches.join(",")}, expected ${expectedArch}.`);
  return result;
}
