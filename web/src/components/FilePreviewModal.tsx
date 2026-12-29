import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { isDesktopApp } from '../lib/desktop';
import type { FileViewerTarget } from '../lib/fileViewer';
import { useWorkbench } from '../workbench/splitTree';
import { Drawer } from './Drawer';
import { FileViewerPane } from './FileViewerPane';

export interface OpenBlobPreviewSpec {
  blobHash: string;
  name: string;
  title?: string;
  mediaType: string;
  size: number;
  note?: string;
  sourcePath?: string;
}

export interface FilePreviewCtx {
  workerId: string;
  sessionId: string;
  openFile: (path: string, hash?: string) => void;
  openBlob: (spec: OpenBlobPreviewSpec) => void;
}

const Ctx = createContext<FilePreviewCtx | null>(null);

export function useFilePreview(): FilePreviewCtx | null {
  return useContext(Ctx);
}

/**
 * Provides non-modal file & rich media preview across all clients:
 * - On macOS Desktop (`isDesktopApp()`): opens directly as a tab in the right-side Split-Pane Workspace (`useWorkbench.openFileViewer`).
 * - On Web `SessionView` (`onOpenTarget` supplied): opens directly as a tab in `SessionView`'s resizable `RightDockPane`.
 * - Fallback (standalone mount outside `SessionView`): slides in a non-blocking right `Drawer`.
 */
export function FilePreviewProvider({
  workerId,
  sessionId,
  onOpenTarget,
  children,
}: {
  workerId: string;
  sessionId: string;
  onOpenTarget?: (target: FileViewerTarget) => void;
  children: ReactNode;
}) {
  const [fallbackTarget, setFallbackTarget] = useState<FileViewerTarget | null>(null);

  const dispatchTarget = useCallback(
    (target: FileViewerTarget) => {
      if (isDesktopApp()) {
        useWorkbench.getState().openFileViewer(target);
        return;
      }
      if (onOpenTarget) {
        onOpenTarget(target);
        return;
      }
      setFallbackTarget(target);
    },
    [onOpenTarget],
  );

  const openFile = useCallback(
    (path: string, hash?: string) => {
      dispatchTarget({
        kind: 'path',
        workerId,
        sessionId,
        path,
        ...(hash ? { hash } : {}),
      });
    },
    [dispatchTarget, workerId, sessionId],
  );

  const openBlob = useCallback(
    (spec: OpenBlobPreviewSpec) => {
      dispatchTarget({
        kind: 'blob',
        workerId,
        sessionId,
        blobHash: spec.blobHash,
        name: spec.name,
        ...(spec.title ? { title: spec.title } : {}),
        mediaType: spec.mediaType,
        size: spec.size,
        ...(spec.note ? { note: spec.note } : {}),
        ...(spec.sourcePath ? { sourcePath: spec.sourcePath } : {}),
      });
    },
    [dispatchTarget, workerId, sessionId],
  );

  const ctx = useMemo(
    () => ({ workerId, sessionId, openFile, openBlob }),
    [workerId, sessionId, openFile, openBlob],
  );

  return (
    <Ctx.Provider value={ctx}>
      {children}
      {fallbackTarget && (
        <Drawer
          open
          onClose={() => setFallbackTarget(null)}
          side="right"
          label="文件预览"
        >
          <FileViewerPane
            target={fallbackTarget}
            onClose={() => setFallbackTarget(null)}
          />
        </Drawer>
      )}
    </Ctx.Provider>
  );
}
