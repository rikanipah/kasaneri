/** 编辑器语法模式装配：GFM/LaTeX/高亮扩展与大型文档迟滞降级。 */
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { codeFolding, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { defaultKeymap } from '@codemirror/commands';
import type { Extension } from '@codemirror/state';
import {
  changeIndentation,
  continueIndentedParagraph,
  highlightDelimiter,
  highlighting,
  singleStrikeDelimiter,
  type EditorOptions,
} from './core-setup';
import { adjacentMarkup, latexMarkdownExtension } from './markdown-ext';
import { hasGiantPipeTable, shouldUseFastSyntaxMode } from './decorations';
import { indentationWidth } from './widgets';
import { exitEmptyQuote } from './quotes';
import { exitEmptyTask, indentList } from './list-indent';
import { moveTableCell } from './widgets/table';
import { readLegacyDocument } from '../../core/attachment-document';

export type SyntaxMode = 'full' | 'no-table' | 'fast';

export interface SyntaxControllerOptions {
  readonly options: EditorOptions;
  readonly onInitialMode: (mode: SyntaxMode) => void;
}

/** 语法模式装配与巨表/大文档迟滞降级（阈值只降不升，恢复需同时低于字数与行数）。 */
export class SyntaxController {
  private readonly compartment = new Compartment();
  private mode: SyntaxMode = 'full';
  private readonly options: EditorOptions;
  private readonly onInitialMode: (mode: SyntaxMode) => void;

  constructor(options: SyntaxControllerOptions) {
    this.options = options.options;
    this.onInitialMode = options.onInitialMode;
  }

  get currentMode(): SyntaxMode {
    return this.mode;
  }

  syntaxExtensions(mode: SyntaxMode): Extension[] {
    if (mode === 'fast') return [];
    const remove = mode === 'no-table' ? ['IndentedCode', 'Table'] : ['IndentedCode'];
    return [
      markdown({
        base: markdownLanguage,
        extensions: [
          { parseInline: [adjacentMarkup] },
          latexMarkdownExtension,
          {
            remove,
            defineNodes: ['Highlight', 'HighlightMark'],
            parseInline: [
              {
                name: 'SingleStrikethrough',
                after: 'Strikethrough',
                parse(cx, next, at) {
                  if (next !== 126 || cx.char(at - 1) === 126 || cx.char(at + 1) === 126) return -1;
                  const before = cx.slice(at - 1, at),
                    after = cx.slice(at + 1, at + 2);
                  return cx.addDelimiter(
                    singleStrikeDelimiter,
                    at,
                    at + 1,
                    !/\s|^$/.test(after),
                    !/\s|^$/.test(before),
                  );
                },
              },
              {
                name: 'Highlight',
                parse(cx, next, at) {
                  if (next !== 61 || cx.char(at + 1) !== 61 || cx.char(at - 1) === 61 || cx.char(at + 2) === 61)
                    return -1;
                  return cx.addDelimiter(
                    highlightDelimiter,
                    at,
                    at + 2,
                    !/\s/.test(String.fromCharCode(cx.char(at + 2))),
                    !/\s/.test(String.fromCharCode(cx.char(at - 1))),
                  );
                },
              },
            ],
          },
        ],
      }),
      syntaxHighlighting(highlighting),
      codeFolding({ placeholderText: '…' }),
    ];
  }

  /** 按初始正文装配模式；巨型管道表降级 no-table，超长文档降级 fast。 */
  initialMode(): SyntaxMode {
    const initial = this.options.document?.objects.length
      ? this.options.document
      : readLegacyDocument(this.options.value);
    const next = shouldUseFastSyntaxMode(initial.text) ? 'fast' : hasGiantPipeTable(initial.text) ? 'no-table' : 'full';
    this.mode = next;
    this.onInitialMode(next);
    return next;
  }

  /** 语法 compartments 扩展与缩进/表格单元格命令挂载。 */
  configure(): Extension[] {
    return [
      EditorState.tabSize.of(indentationWidth),
      indentUnit.of(' '.repeat(indentationWidth)),
      Prec.highest(keymap.of([{ key: 'Enter', run: view => exitEmptyQuote(view) || exitEmptyTask(view) }])),
      keymap.of([
        { key: 'Enter', run: continueIndentedParagraph },
        {
          key: 'Tab',
          run: view => moveTableCell(view, 1) || indentList(view) || changeIndentation(view),
          shift: view => moveTableCell(view, -1) || indentList(view, true) || changeIndentation(view, true),
        },
        ...defaultKeymap,
      ]),
    ];
  }

  /** 大文档降级迟滞：超过 35 万字或 1.4 万行切 fast。 */
  downgrade(view: EditorView): void {
    if (this.mode !== 'fast') {
      this.mode = 'fast';
      queueMicrotask(() => view.dispatch({ effects: this.compartment.reconfigure(this.syntaxExtensions('fast')) }));
    }
  }

  /** fast 恢复迟滞：降至 25 万字以下且 1 万行以下才恢复 full。 */
  restore(view: EditorView): void {
    if (this.mode === 'fast') {
      this.mode = 'full';
      queueMicrotask(() => view.dispatch({ effects: this.compartment.reconfigure(this.syntaxExtensions('full')) }));
    }
  }
}
