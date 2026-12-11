/** 体系区提取卡片独立关系图谱窗口：支持全局/局部切换、目录筛选、搜索定位与参数调节。 */
import { t } from '../../core/i18n';
import { ForceGraphEngine, type EngineEdge, type EngineNode } from './graph-engine';

export interface GraphWindowDeps {
  request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  openCard: (id: string) => void;
  focusCard: (id: string) => void;
  initialScope: 'global' | 'local';
  initialCenterId: string | null;
  initialFolderId: string | null;
}

interface GraphPayload {
  nodes: EngineNode[];
  edges: EngineEdge[];
  packedEdges?: { src: Uint32Array; dst: Uint32Array; kind: Uint8Array };
  folders: Array<{ id: string; parentId: string | null; title: string }>;
  centerId: string | null;
}

export async function mountGraphWindow(workspace: HTMLElement, deps: GraphWindowDeps): Promise<void> {
  let scope: 'global' | 'local' = deps.initialScope;
  let centerId: string | null = deps.initialCenterId;
  let folderId: string | null = deps.initialFolderId;
  let depth = 2;

  workspace.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'graph-shell';

  const toolbar = document.createElement('div');
  toolbar.className = 'graph-toolbar';

  const scopeWrap = document.createElement('div');
  scopeWrap.className = 'graph-segmented';
  const btnGlobal = document.createElement('button');
  btnGlobal.type = 'button';
  btnGlobal.textContent = t('全局');
  const btnLocal = document.createElement('button');
  btnLocal.type = 'button';
  btnLocal.textContent = t('局部');
  scopeWrap.append(btnGlobal, btnLocal);

  const depthSelect = document.createElement('select');
  depthSelect.className = 'graph-select';
  depthSelect.setAttribute('aria-label', t('局部层级'));
  for (const d of [1, 2, 3]) {
    const opt = document.createElement('option');
    opt.value = String(d);
    opt.textContent = t('{0} 跳', String(d));
    if (d === depth) opt.selected = true;
    depthSelect.append(opt);
  }

  const folderSelect = document.createElement('select');
  folderSelect.className = 'graph-select';
  folderSelect.setAttribute('aria-label', t('体系目录'));

  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'graph-search';
  searchInput.placeholder = t('搜索提取卡…');
  searchInput.setAttribute('aria-label', t('搜索提取卡'));

  const statsEl = document.createElement('span');
  statsEl.className = 'graph-stats';

  const btnReset = document.createElement('button');
  btnReset.type = 'button';
  btnReset.className = 'graph-btn';
  btnReset.textContent = t('重置视角');

  const btnSettings = document.createElement('button');
  btnSettings.type = 'button';
  btnSettings.className = 'graph-btn';
  btnSettings.textContent = t('显示设置');

  toolbar.append(scopeWrap, depthSelect, folderSelect, searchInput, statsEl, btnReset, btnSettings);

  const stage = document.createElement('div');
  stage.className = 'graph-stage';
  const canvas = document.createElement('canvas');
  canvas.className = 'graph-canvas';
  const emptyEl = document.createElement('div');
  emptyEl.className = 'graph-empty';
  emptyEl.hidden = true;
  emptyEl.textContent = t('当前范围没有可显示的提取卡片。');

  const hoverPill = document.createElement('div');
  hoverPill.className = 'graph-hover-pill';
  hoverPill.hidden = true;

  // Collapsible Obsidian-style settings panel
  const panel = document.createElement('div');
  panel.className = 'graph-panel';
  panel.hidden = true;

  const makeCheck = (label: string, checked: boolean, onChange: (v: boolean) => void) => {
    const row = document.createElement('label');
    row.className = 'graph-check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.addEventListener('change', () => onChange(input.checked));
    const span = document.createElement('span');
    span.textContent = label;
    row.append(input, span);
    return row;
  };

  const makeSlider = (
    label: string,
    min: number,
    max: number,
    step: number,
    value: number,
    onChange: (v: number) => void,
  ) => {
    const row = document.createElement('label');
    row.className = 'graph-slider';
    const head = document.createElement('span');
    head.textContent = label;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    input.addEventListener('input', () => onChange(Number(input.value)));
    row.append(head, input);
    return row;
  };

  // Context menu for nodes
  const menu = document.createElement('div');
  menu.className = 'graph-context-menu';
  menu.hidden = true;
  const menuCenter = document.createElement('button');
  menuCenter.type = 'button';
  menuCenter.textContent = t('设为局部图谱中心');
  const menuFocus = document.createElement('button');
  menuFocus.type = 'button';
  menuFocus.textContent = t('在主窗口打开');
  const menuSolo = document.createElement('button');
  menuSolo.type = 'button';
  menuSolo.textContent = t('独立窗口打开');
  menu.append(menuCenter, menuFocus, menuSolo);

  let menuNode: EngineNode | null = null;
  const hideMenu = () => {
    menu.hidden = true;
    menuNode = null;
  };
  document.addEventListener('pointerdown', e => {
    if (!menu.hidden && !menu.contains(e.target as Node)) hideMenu();
  });

  stage.append(canvas, emptyEl, hoverPill, panel, menu);
  root.append(toolbar, stage);
  workspace.append(root);

  const engine = new ForceGraphEngine(canvas, {
    onHover(node) {
      if (!node) {
        hoverPill.hidden = true;
        return;
      }
      hoverPill.textContent = `${node.title || node.id} · ${t('{0} 条连接', String(node.degree))}`;
      hoverPill.hidden = false;
    },
    onOpen(node) {
      deps.focusCard(node.id);
    },
    onContextMenu(node, clientX, clientY) {
      menuNode = node;
      const rect = stage.getBoundingClientRect();
      menu.style.left = `${Math.min(rect.width - 170, Math.max(8, clientX - rect.left))}px`;
      menu.style.top = `${Math.min(rect.height - 110, Math.max(8, clientY - rect.top))}px`;
      menu.hidden = false;
    },
  });

  const updateCounts = () => {
    const c = engine.getVisibleCounts();
    statsEl.textContent = t('{0} 张提取卡 · {1} 条连接', String(c.nodes), String(c.edges));
    emptyEl.hidden = c.nodes > 0;
  };

  panel.append(
    makeCheck(t('显示孤立卡片'), true, v => {
      engine.setOptions({ showOrphans: v }, true);
      updateCounts();
    }),
    makeCheck(t('体系嵌套连线'), true, v => {
      engine.setOptions({ showNested: v }, true);
      updateCounts();
    }),
    makeCheck(t('关联连线'), true, v => {
      engine.setOptions({ showRelated: v }, true);
      updateCounts();
    }),
    makeCheck(t('记忆父子连线'), true, v => {
      engine.setOptions({ showMemory: v }, true);
      updateCounts();
    }),
    makeCheck(t('按体系目录着色'), true, v => {
      engine.setOptions({ colorByFolder: v }, false);
    }),
    makeSlider(t('节点斥力'), 80, 900, 10, 420, v => engine.setOptions({ repel: v }, true)),
    makeSlider(t('连线长度'), 32, 180, 2, 86, v => engine.setOptions({ linkDist: v }, true)),
    makeSlider(t('中心引力'), 0.005, 0.14, 0.005, 0.035, v => engine.setOptions({ centerPull: v }, true)),
  );

  menuCenter.addEventListener('click', () => {
    if (!menuNode) return;
    centerId = menuNode.id;
    scope = 'local';
    hideMenu();
    void reload();
  });
  menuFocus.addEventListener('click', () => {
    if (!menuNode) return;
    const id = menuNode.id;
    hideMenu();
    deps.focusCard(id);
  });
  menuSolo.addEventListener('click', () => {
    if (!menuNode) return;
    const id = menuNode.id;
    hideMenu();
    deps.openCard(id);
  });

  const syncControls = () => {
    btnGlobal.classList.toggle('is-active', scope === 'global');
    btnLocal.classList.toggle('is-active', scope === 'local');
    depthSelect.hidden = scope !== 'local';
    folderSelect.hidden = scope !== 'global';
  };

  let foldersPopulated = false;
  const reload = async () => {
    syncControls();
    const data = await deps.request<GraphPayload>('graphData', {
      scope,
      centerId,
      depth,
      folderId: scope === 'global' ? folderId : null,
      packed: true,
    });
    if (!foldersPopulated) {
      foldersPopulated = true;
      folderSelect.innerHTML = '';
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = t('全部体系目录');
      folderSelect.append(allOpt);
      for (const f of data.folders) {
        const opt = document.createElement('option');
        opt.value = f.id;
        opt.textContent = f.title || f.id;
        if (f.id === folderId) opt.selected = true;
        folderSelect.append(opt);
      }
    }
    if (scope === 'local' && !data.centerId && data.nodes.length > 0) {
      centerId = data.nodes[0].id;
    }
    engine.setData(data.nodes, data.edges, data.centerId, data.packedEdges);
    if (searchInput.value.trim()) engine.setSearch(searchInput.value);
    updateCounts();
  };

  btnGlobal.addEventListener('click', () => {
    if (scope === 'global') return;
    scope = 'global';
    void reload();
  });
  btnLocal.addEventListener('click', () => {
    if (scope === 'local') return;
    scope = 'local';
    void reload();
  });
  depthSelect.addEventListener('change', () => {
    depth = Number(depthSelect.value) || 2;
    void reload();
  });
  folderSelect.addEventListener('change', () => {
    folderId = folderSelect.value || null;
    void reload();
  });
  searchInput.addEventListener('input', () => {
    engine.setSearch(searchInput.value);
  });
  searchInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') engine.focusFirstMatch();
  });
  btnReset.addEventListener('click', () => engine.resetView());
  btnSettings.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    btnSettings.classList.toggle('is-active', !panel.hidden);
  });

  await reload();
}
