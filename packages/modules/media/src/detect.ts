// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'other'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

const MB = 1024 * 1024;

export const SIZE_LIMITS: Readonly<Record<MediaKind, number>> = { image: 25 * MB, video: 500 * MB, audio: 100 * MB, document: 25 * MB, other: 25 * MB };

export interface Detected {
  kind: MediaKind;
  contentType: string;
  program: boolean;
}

export const HEAD_BYTES = 4096;

const ascii = (bytes: Buffer, start: number, end: number) => bytes.toString('latin1', start, Math.min(end, bytes.length));
const starts = (bytes: Buffer, signature: readonly number[], at = 0) => signature.every((b, i) => bytes[at + i] === b);

function isoBox(bytes: Buffer): Detected | null {
  if (ascii(bytes, 4, 8) !== 'ftyp') return null;
  const major = ascii(bytes, 8, 12);
  if (major === 'avif' || major === 'avis') return { kind: 'image', contentType: 'image/avif', program: false };
  if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(major)) return { kind: 'image', contentType: 'image/heic', program: false };
  if (major.startsWith('M4A') || major === 'M4B ') return { kind: 'audio', contentType: 'audio/mp4', program: false };
  if (major === 'qt  ') return { kind: 'video', contentType: 'video/quicktime', program: false };
  if (major.startsWith('3g')) return { kind: 'video', contentType: 'video/3gpp', program: false };
  return { kind: 'video', contentType: 'video/mp4', program: false };
}

function isText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  const text = bytes.toString('utf8');
  const bad = (text.match(/\uFFFD/g) ?? []).length;
  return bad === 0 || (bad <= 1 && bytes.length >= HEAD_BYTES && text.endsWith('\uFFFD'));
}

function afterComments(text: string, starts: (rest: string) => boolean): boolean {
  if (starts(text)) return true;
  if (!text.startsWith('<!--')) return false;
  for (let end = text.indexOf('-->', 4); end >= 0; end = text.indexOf('-->', end + 1)) if (starts(text.slice(end + 3).trimStart())) return true;
  return false;
}

function textKind(bytes: Buffer, name: string): Detected {
  const head = bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart().slice(0, 1024).toLowerCase();
  if (head.startsWith('#!')) return { kind: 'other', contentType: 'text/x-script', program: true };
  const declared = /^<\?xml[^>]*>\s*/.exec(head)?.[0].length ?? 0;
  if (afterComments(head.slice(declared), (rest) => /^(<!doctype svg[^>]*>\s*)?<svg[\s>]/.test(rest))) return { kind: 'image', contentType: 'image/svg+xml', program: false };
  if (afterComments(head, (rest) => /^(<!doctype html|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>])/.test(rest))) return { kind: 'document', contentType: 'text/html', program: false };
  if (head.startsWith('<?xml')) return { kind: 'document', contentType: 'application/xml', program: false };
  if (head.startsWith('{\\rtf')) return { kind: 'document', contentType: 'application/rtf', program: false };
  if (/\.csv$/i.test(name)) return { kind: 'document', contentType: 'text/csv', program: false };
  return { kind: 'document', contentType: 'text/plain', program: false };
}

const OFFICE: Readonly<Record<string, string>> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  epub: 'application/epub+zip',
};

export function detect(bytes: Buffer, name: string): Detected {
  const extension = (/\.([a-z0-9]+)$/i.exec(name.trim())?.[1] ?? '').toLowerCase();
  const program = (contentType: string): Detected => ({ kind: 'other', contentType, program: true });
  if (ascii(bytes, 0, 2) === 'MZ') return program('application/vnd.microsoft.portable-executable');
  if (starts(bytes, [0x7f, 0x45, 0x4c, 0x46])) return program('application/x-elf');
  if ([[0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe]].some((s) => starts(bytes, s))) return program('application/x-mach-binary');
  if (starts(bytes, [0xca, 0xfe, 0xba, 0xbe])) return program('application/java-vm');
  if (starts(bytes, [0x00, 0x61, 0x73, 0x6d])) return program('application/wasm');
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: 'image', contentType: 'image/png', program: false };
  if (starts(bytes, [0xff, 0xd8, 0xff])) return { kind: 'image', contentType: 'image/jpeg', program: false };
  if (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a') return { kind: 'image', contentType: 'image/gif', program: false };
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return { kind: 'image', contentType: 'image/webp', program: false };
  if (ascii(bytes, 0, 2) === 'BM' && bytes.length >= 26 && bytes.readUInt32LE(14) >= 12) return { kind: 'image', contentType: 'image/bmp', program: false };
  if (starts(bytes, [0x00, 0x00, 0x01, 0x00]) && bytes.length >= 6 && bytes.readUInt16LE(4) > 0) return { kind: 'image', contentType: 'image/x-icon', program: false };
  if (starts(bytes, [0x49, 0x49, 0x2a, 0x00]) || starts(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return { kind: 'image', contentType: 'image/tiff', program: false };
  const box = bytes.length >= 12 ? isoBox(bytes) : null;
  if (box) return box;
  if (starts(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return { kind: 'video', contentType: extension === 'mkv' ? 'video/x-matroska' : 'video/webm', program: false };
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'AVI ') return { kind: 'video', contentType: 'video/x-msvideo', program: false };
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE') return { kind: 'audio', contentType: 'audio/wav', program: false };
  if (ascii(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0 && ((bytes[1] ?? 0) & 0x06) !== 0)) return { kind: 'audio', contentType: 'audio/mpeg', program: false };
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0) return { kind: 'audio', contentType: 'audio/aac', program: false };
  if (ascii(bytes, 0, 4) === 'OggS') return { kind: 'audio', contentType: 'audio/ogg', program: false };
  if (ascii(bytes, 0, 4) === 'fLaC') return { kind: 'audio', contentType: 'audio/flac', program: false };
  if (ascii(bytes, 0, 5) === '%PDF-') return { kind: 'document', contentType: 'application/pdf', program: false };
  if (starts(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    const types: Record<string, string> = { doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint' };
    return { kind: 'document', contentType: types[extension] ?? 'application/x-ole-storage', program: false };
  }
  if (starts(bytes, [0x50, 0x4b, 0x03, 0x04]) || starts(bytes, [0x50, 0x4b, 0x05, 0x06])) {
    const office = OFFICE[extension];
    if (office) return { kind: 'document', contentType: office, program: false };
    if (['apk', 'jar', 'msix', 'appx', 'xpi', 'crx'].includes(extension)) return program('application/zip');
    return { kind: 'other', contentType: 'application/zip', program: false };
  }
  if (bytes.length > 0 && isText(bytes)) return textKind(bytes, name);
  return { kind: 'other', contentType: 'application/octet-stream', program: false };
}

export function claimedKind(name: string, contentType: string): MediaKind | null {
  const type = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (type === 'application/pdf') return 'document';
  const extension = (/\.([a-z0-9]+)$/i.exec(name.trim())?.[1] ?? '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'ico', 'tif', 'tiff'].includes(extension)) return 'image';
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', '3gp'].includes(extension)) return 'video';
  if (['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac'].includes(extension)) return 'audio';
  if (extension === 'pdf') return 'document';
  return null;
}

export const KIND_WORDS: Readonly<Record<MediaKind, string>> = { image: 'an image', video: 'a video', audio: 'an audio file', document: 'a document', other: 'a file' };

export function limitText(bytes: number): string {
  return `${Math.round(bytes / MB)} MB`;
}

export function bmpSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 26) return null;
  const width = Math.abs(bytes.readInt32LE(18));
  const height = Math.abs(bytes.readInt32LE(22));
  return width > 0 && height > 0 ? { width, height } : null;
}
