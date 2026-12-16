/** 力导向图谱引擎的共享数据类型、常量与可变渲染/物理状态契约。 */
import type { GraphPhysicsSolver } from './graph-physics';

export interface EngineNode {
  id: string;
  title: string;
  folderId: string | null;
  degree: number;
}

export interface EngineEdge {
  source: string;
  target: string;
  kind: 'nested' | 'related';
}

export interface GraphPhysicsOptions {
  repel: number;
  linkDist: number;
  centerPull: number;
  showOrphans: boolean;
  showNested: boolean;
  showRelated: boolean;
  colorByFolder: boolean;
}

export interface GraphEngineCallbacks {
  onHover?: (node: EngineNode | null) => void;
  onSelect?: (node: EngineNode | null) => void;
  onOpen?: (node: EngineNode) => void;
  onContextMenu?: (node: EngineNode, clientX: number, clientY: number) => void;
}

export const FOLDER_PALETTE = [
  '#a9dbc2',
  '#7eafff',
  '#f2d680',
  '#e08a7a',
  '#b89bf5',
  '#76d1d8',
  '#e8a87c',
  '#c3d97c',
  '#d896c8',
  '#89b4fa',
];

export const KIND_NESTED = 0;
export const KIND_RELATED = 1;

export interface GraphEngineState {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly cb: GraphEngineCallbacks;
  readonly physics: GraphPhysicsSolver;
  nodes: EngineNode[];
  readonly idToIndex: Map<string, number>;
  idMapBuilt: boolean;
  adjBuilt: boolean;
  adjStart: Int32Array;
  adjNeighbors: Int32Array;
  adjEdgeKind: Uint8Array;
  readonly folderColors: Map<string, string>;
  nodeColorIdx: Uint8Array;
  centerIndex: number;
  x: Float32Array;
  y: Float32Array;
  vx: Float32Array;
  vy: Float32Array;
  radius: Float32Array;
  visible: Uint8Array;
  activeIdx: Int32Array;
  degOrder: Int32Array;
  edgeSrc: Int32Array;
  edgeDst: Int32Array;
  edgeKind: Uint8Array;
  edgeVisible: Uint8Array;
  kindStart: number[];
  kindEnd: number[];
  readonly gridDim: number;
  readonly gridHead: Int32Array;
  gridNext: Int32Array;
  gridMinX: number;
  gridMinY: number;
  gridInvW: number;
  gridInvH: number;
  gridDirty: boolean;
  pixelGrid: Uint8Array;
  width: number;
  height: number;
  dpr: number;
  camX: number;
  camY: number;
  zoom: number;
  alpha: number;
  destroyed: boolean;
  hoverIndex: number;
  selectedIndex: number;
  dragIndex: number;
  panning: boolean;
  pointerDownX: number;
  pointerDownY: number;
  lastPointerX: number;
  lastPointerY: number;
  moved: boolean;
  readonly searchMatches: Set<number>;
  readonly opts: GraphPhysicsOptions;
  requestFrame(): void;
}
