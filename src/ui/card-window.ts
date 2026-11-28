import { mountAddCardWindow } from './add-card';

export type WindowFlags = {
  mode: 'main' | 'card' | 'browser' | 'add';
  isSolo: boolean;
  cardId: string | null;
  addFolderId: string | null;
  browseStatus?: 'conflict';
  browseCard: string | null;
};

export function readWindowFlags(search: string): WindowFlags {
  const params = new URLSearchParams(search);
  const card = params.get('card');
  const add = params.get('add') === '1';
  const browser = params.get('browser') === '1';
  const mode: WindowFlags['mode'] = add ? 'add' : browser ? 'browser' : card ? 'card' : 'main';
  return {
    mode,
    isSolo: add || browser,
    cardId: mode === 'card' ? card : null,
    addFolderId: add ? params.get('folderId') : null,
    browseStatus: params.get('status') === 'conflict' ? 'conflict' : undefined,
    browseCard: params.get('select'),
  };
}

export type SoloWindowDeps = {
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  message: (text: string) => void;
  closeWindow: () => void;
  browser: { open(status?: 'conflict', card?: string | null): void };
};

export async function mountSoloWindow(flags: WindowFlags, deps: SoloWindowDeps): Promise<boolean> {
  if (!flags.isSolo) return false;
  if (flags.mode === 'add') {
    await mountAddCardWindow({
      folderId: flags.addFolderId,
      request: deps.request,
      enqueue: deps.enqueue,
      message: deps.message,
      close: deps.closeWindow,
    });
    return true;
  }
  document.body.classList.add('solo-browser');
  deps.browser.open(flags.browseStatus, flags.browseCard);
  return true;
}
