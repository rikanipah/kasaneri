/** 本机管理窗口只向原工作区交回需要保存或打开其他视图的动作。 */
export type LibraryIntent =
  | { action: 'detach' | 'delete'; id: string; sharedId: string; path?: string }
  | { action: 'switch' | 'openWindow' | 'exportTo'; id: string }
  | { action: 'sync' | 'export' | 'import' | 'merge' | 'preview' | 'backup' };
export interface LibraryManagement {
  openLibraryWindow(id: string): Promise<void>;
  manageLibraries(): Promise<LibraryIntent | null>;
}

export interface LibraryEntry {
  id: string;
  displayName?: string;
  /** 跨设备共享标识，与本机注册编号和目录无关。 */
  sharedId: string;
  /** 命名库的 path 是整库根目录，旧库保留原有布局。 */
  layout?: 'named';
  managed?: boolean;
  name: string;
  path?: string;
  syncEnabled?: boolean;
  /** 本机同步界面中的可选资料库分组，各设备独立保存。 */
  syncGroup?: string;
  createdAt: string;
}

export interface LibraryRegistry {
  schemaVersion: 2;
  activeId: string;
  libraries: LibraryEntry[];
}
