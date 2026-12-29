import {
  FILE_ICONS,
  fileBaseName,
  inferFileKindAndMime,
  type FileKind,
} from '@nopear/core';

export type FileViewerTarget =
  | {
      kind: 'path';
      workerId: string;
      sessionId: string;
      path: string;
      hash?: string;
    }
  | {
      kind: 'blob';
      workerId: string;
      sessionId?: string;
      blobHash: string;
      name: string;
      title?: string;
      mediaType: string;
      size: number;
      note?: string;
      sourcePath?: string;
    };

export function fileViewerTargetKey(target: FileViewerTarget): string {
  if (target.kind === 'path') {
    return `path:${target.workerId}:${target.path}`;
  }
  return `blob:${target.workerId}:${target.blobHash}`;
}

export function fileViewerTabMeta(target: FileViewerTarget): {
  icon: string;
  title: string;
  subtitle?: string;
  fileKind: FileKind;
} {
  if (target.kind === 'path') {
    const inferred = inferFileKindAndMime({ path: target.path });
    return {
      icon: FILE_ICONS[inferred.kind],
      title: fileBaseName(target.path),
      subtitle: target.path,
      fileKind: inferred.kind,
    };
  }
  const inferred = inferFileKindAndMime({ path: target.name, mediaType: target.mediaType });
  return {
    icon: FILE_ICONS[inferred.kind],
    title: target.title || target.name,
    subtitle: target.sourcePath || target.note || (target.title ? target.name : undefined),
    fileKind: inferred.kind,
  };
}
