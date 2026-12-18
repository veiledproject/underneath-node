/**
 * Checks that each addon given loads on any machine its platform runs:
 * that the shared libraries it names are the system's own, which every
 * such machine has, and none that only the machine that built it had,
 * such as Homebrew's liblzma or Microsoft's C runtime.
 *
 * It reads the three formats itself, so it needs no tool of the platform:
 * the libraries an ELF file needs (`DT_NEEDED`), those a Mach-O file loads
 * (`LC_LOAD_DYLIB` and its kin), and those a PE file imports, delay-loaded
 * ones included.
 *
 *     node scripts/linked.ts <addon.node>…
 *
 * It prints what each addon names, and fails on a library outside the
 * system's.
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

/** The format of a binary, and the libraries it names. */
export interface Linked {
  format: 'elf' | 'mach-o' | 'pe';
  libraries: string[];
}

function cString(data: Buffer, offset: number): string {
  const end = data.indexOf(0, offset);
  return data.toString('latin1', offset, end < 0 ? data.length : end);
}

/** The libraries an ELF shared object needs, from its dynamic section. */
function elf(data: Buffer): string[] {
  const wide = data[4] === 2;
  const little = data[5] === 1;
  const u16 = (at: number): number => (little ? data.readUInt16LE(at) : data.readUInt16BE(at));
  const u32 = (at: number): number => (little ? data.readUInt32LE(at) : data.readUInt32BE(at));
  const word = (at: number): number =>
    wide ? Number(little ? data.readBigUInt64LE(at) : data.readBigUInt64BE(at)) : u32(at);
  const sectionsAt = wide ? word(0x28) : u32(0x20);
  const sectionSize = u16(wide ? 0x3a : 0x2e);
  const sectionCount = u16(wide ? 0x3c : 0x30);
  const section = (index: number): { type: number; offset: number; size: number; link: number } => {
    const at = sectionsAt + index * sectionSize;
    return wide
      ? { type: u32(at + 4), offset: word(at + 0x18), size: word(at + 0x20), link: u32(at + 0x28) }
      : { type: u32(at + 4), offset: u32(at + 0x10), size: u32(at + 0x14), link: u32(at + 0x18) };
  };
  const needed: string[] = [];
  for (let i = 0; i < sectionCount; i += 1) {
    const dynamic = section(i);
    // SHT_DYNAMIC; its link is the section of its strings.
    if (dynamic.type !== 6) {
      continue;
    }
    const strings = section(dynamic.link);
    const entry = wide ? 16 : 8;
    for (let at = dynamic.offset; at + entry <= dynamic.offset + dynamic.size; at += entry) {
      const tag = word(at);
      if (tag === 0) {
        break;
      }
      // DT_NEEDED
      if (tag === 1) {
        needed.push(cString(data, strings.offset + word(at + entry / 2)));
      }
    }
  }
  return needed;
}

/** The libraries a 64-bit Mach-O file loads, from its load commands. */
function machO(data: Buffer): string[] {
  const count = data.readUInt32LE(16);
  // LC_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB,
  // LC_LAZY_LOAD_DYLIB and LC_LOAD_UPWARD_DYLIB; not LC_ID_DYLIB, the
  // addon's own name.
  const loads = new Set([0xc, 0x80000018, 0x8000001f, 0x20, 0x80000023]);
  const loaded: string[] = [];
  let at = 32;
  for (let i = 0; i < count; i += 1) {
    const command = data.readUInt32LE(at);
    const size = data.readUInt32LE(at + 4);
    if (loads.has(command)) {
      loaded.push(cString(data, at + data.readUInt32LE(at + 8)));
    }
    at += size;
  }
  return loaded;
}

/** The DLLs a PE file imports, delay-loaded ones included. */
function pe(data: Buffer): string[] {
  const header = data.readUInt32LE(0x3c);
  const sectionCount = data.readUInt16LE(header + 6);
  const optionalSize = data.readUInt16LE(header + 20);
  const optional = header + 24;
  const wide = data.readUInt16LE(optional) === 0x20b;
  const directories = optional + (wide ? 112 : 96);
  const sections = optional + optionalSize;
  const offsetOf = (rva: number): number => {
    for (let i = 0; i < sectionCount; i += 1) {
      const at = sections + i * 40;
      const address = data.readUInt32LE(at + 12);
      const size = Math.max(data.readUInt32LE(at + 8), data.readUInt32LE(at + 16));
      if (rva >= address && rva < address + size) {
        return rva - address + data.readUInt32LE(at + 20);
      }
    }
    throw new Error(`no section holds the address ${rva.toString(16)}`);
  };
  const imported: string[] = [];
  // The import table, directory 1, with 20 bytes for each DLL and the name
  // at 12; the delay-load table, directory 13, with 32 bytes and the name
  // at 4. Each ends with an entry of zeros.
  for (const [index, entry, name] of [
    [1, 20, 12],
    [13, 32, 4],
  ] as const) {
    const rva = data.readUInt32LE(directories + index * 8);
    if (rva === 0) {
      continue;
    }
    for (let at = offsetOf(rva); ; at += entry) {
      const nameRva = data.readUInt32LE(at + name);
      if (nameRva === 0) {
        break;
      }
      imported.push(cString(data, offsetOf(nameRva)));
    }
  }
  return imported;
}

/** Reads the libraries a binary names. */
export function linked(data: Buffer): Linked {
  if (data.readUInt32BE(0) === 0x7f454c46) {
    return { format: 'elf', libraries: elf(data) };
  }
  if (data.readUInt32LE(0) === 0xfeedfacf) {
    return { format: 'mach-o', libraries: machO(data) };
  }
  if (data.toString('latin1', 0, 2) === 'MZ') {
    return { format: 'pe', libraries: pe(data) };
  }
  throw new Error('not an ELF, 64-bit Mach-O or PE file');
}

/** The libraries every machine of each format has: the system's own. */
const SYSTEM: Record<Linked['format'], RegExp> = {
  // glibc's and musl's own libraries, their loaders, and GCC's runtime,
  // which Node.js itself needs.
  elf: /^(?:libc\.so\.6|libm\.so\.6|libdl\.so\.2|libpthread\.so\.0|librt\.so\.1|libutil\.so\.1|libgcc_s\.so\.1|ld-linux[\w.-]*\.so\.\d|ld64\.so\.[12]|libc\.musl-\w+\.so\.1)$/,
  // What macOS itself ships in /usr/lib and its frameworks.
  'mach-o':
    /^(?:\/usr\/lib\/(?:libSystem\.B|libiconv\.2|libc\+\+\.1|libresolv\.9|libobjc\.A|libz\.1)\.dylib|\/System\/Library\/Frameworks\/\w+\.framework\/.+)$/,
  // Windows's own DLLs and API sets, the Universal C runtime among them,
  // which Windows 10 and later have; not the Visual C++ runtime.
  pe: /^(?:kernel32|ntdll|advapi32|ws2_32|bcrypt|bcryptprimitives|combase|ole32|oleaut32|pdh|shell32|user32|secur32|crypt32|ncrypt|iphlpapi|userenv|dbghelp|psapi|powrprof|shlwapi|rpcrt4|synchronization|api-ms-win-[\w-]+)\.dll$/i,
};

/** The libraries among `found` that are not the system's own. */
export function foreign(found: Linked): string[] {
  return found.libraries.filter((library) => !SYSTEM[found.format].test(library));
}

if (import.meta.main) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('usage: node scripts/linked.ts <addon.node>…');
    process.exit(2);
  }
  let failed = false;
  for (const file of files) {
    const found = linked(readFileSync(file));
    const outside = foreign(found);
    console.log(`${basename(file)} (${found.format}): ${found.libraries.join(', ')}`);
    if (outside.length > 0) {
      failed = true;
      console.error(`${basename(file)} needs what not every machine has: ${outside.join(', ')}`);
    }
  }
  if (failed) {
    process.exit(1);
  }
}
