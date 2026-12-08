import { t } from '../core/i18n';
import {webImageUrl} from '../core/web-image';
import { ChangeSet, Compartment, countColumn, EditorSelection, EditorState, StateEffect, StateField, Transaction } from '@codemirror/state';
import { EditorView, drawSelection, dropCursor, highlightActiveLine, keymap, type DecorationSet } from '@codemirror/view';
import { defaultKeymap, history, historyField, historyKeymap, insertNewlineKeepIndent, invertedEffects, isolateHistory, undoDepth } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { codeFolding,foldEffect,unfoldEffect,unfoldAll,HighlightStyle, indentUnit, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { anchorSpans, transformRanges, type DocumentChange } from '../content/anchors';
import { attachmentCharacter,documentOffset,projectDocument,projectedOffset,readLegacyDocument,validAttachmentDocument,
  type AttachmentDocument } from '../core/attachment-document';
import type { Anchor, AnchorRangeUpdate, Asset, HighlightVisibility } from '../core/model';
import { mergeTextAnchorEdits, type TextAnchorEdit } from './undo-stack';
import { RichWidget, paintMathSelection, indentationWidth, type AttachmentTarget } from './editor-widgets';
import { adjacentMarkup,fileLink,latexMarkdownExtension } from './editor-markdown';
import {moveTableCell} from './editor-table';
import {foldedCallouts,hiddenCalloutBody,toggleQuoteCallout} from './editor-quotes';
import { attachmentField,mapAttachments,resetAutoplay,setAttachmentObjects,startAutomaticPlayback } from './editor-attachments';
import { buildEditorDecorations, hiddenMarkdownMarker } from './editor-decorations';

export type { AttachmentTarget };

export type EditorMode='live'|'source'|'reading';

export interface EditorOptions {
  value:string;
  document?:AttachmentDocument;
  label:string;
  section:'question'|'answer';
  anchors:Anchor[];
  highlights?:Partial<HighlightVisibility>;
  textOnlyCursor?:boolean;
  readOnly?:boolean;
  mode?:EditorMode;
  snapshot?:any;
  onStructureChange?:()=>void;
  onChange:(value:string,typing:boolean,document:AttachmentDocument,composition?:string,anchors?:TextAnchorEdit[])=>void;

  audioAutoplay?:boolean;
  onNavigate:(id:string)=>void;

  onNavigateChoice?:(ids:string[],at:{x:number,y:number},types:Record<string,string>)=>void;
  onInsertMenu:(event:MouseEvent,attachment:()=>void,fileLink:()=>void)=>void;
  onAnchorContext?:(event:MouseEvent,ids:Array<{id:string;prerequisite:boolean}>,section:EditorOptions['section'])=>void;

  onSelectionContext?:(event:MouseEvent,section:EditorOptions['section'],from:number,to:number)=>void;

  onSelectionDrag?:(event:{section:EditorOptions['section'];from:number;to:number;x:number;y:number;phase:'move'|'drop'|'end'})=>boolean;
  onImageContext?:(event:MouseEvent,attachment:AttachmentTarget)=>void;
  onAttachments:(files:File[])=>Promise<Asset[]>;
  onError:(message:string)=>void;

}
const redraw=StateEffect.define<void>();
const focusChanged=StateEffect.define<boolean>();
const focusedField=StateField.define<boolean>({create:()=>false,update:(value,tr)=>{for(const effect of tr.effects)if(effect.is(focusChanged))value=effect.value;return value;}});
const escapeFormula=StateEffect.define<number|null>();
const escapedFormulaField=StateField.define<number|null>({
  create:()=>null,
  update:(value,tr)=>{
    for(const effect of tr.effects)if(effect.is(escapeFormula))return effect.value;
    if(tr.docChanged||(tr.selection&&!tr.isUserEvent('select.formula')))return null;
    return value;
  },
});

const clipboardAttachmentType='application/x-kasaneri-attachments';

const highlighting=HighlightStyle.define([
  {tag:tags.heading1,fontSize:'1.8em',fontWeight:'700'},
  {tag:tags.heading2,fontSize:'1.5em',fontWeight:'650'},
  {tag:tags.heading3,fontSize:'1.25em',fontWeight:'650'},
  {tag:tags.heading,fontWeight:'650'},
  {tag:tags.strong,fontWeight:'700'},
  {tag:tags.emphasis,fontStyle:'italic'},
  {tag:tags.strikethrough,textDecoration:'line-through'},
  {tag:tags.link,color:'var(--markdown-link)',textDecoration:'underline'},
  {tag:tags.monospace,fontFamily:'var(--font-monospace)',color:'var(--text-normal)'},
  {tag:tags.quote,color:'var(--text-muted)'},
  {tag:tags.processingInstruction,color:'var(--text-faint)'},
]);

const highlightDelimiter={resolve:'Highlight',mark:'HighlightMark'};
const singleStrikeDelimiter={resolve:'Strikethrough',mark:'StrikethroughMark'};

function continueIndentedParagraph(view:EditorView):boolean{
  const {state}=view,{main}=state.selection;
  if(state.readOnly||!main.empty||!/^[ \t]/.test(state.doc.lineAt(main.head).text))return false;
  for(let node=syntaxTree(state).resolveInner(main.head,-1);node.parent;node=node.parent){
    if(/^(FencedCode|ListItem|Blockquote|Table|HTMLBlock)$/.test(node.name))return false;
  }
  return insertNewlineKeepIndent(view);
}

function changeIndentation(view:EditorView,outdent=false):boolean{
  const {state}=view;
  if(state.readOnly)return false;
  const width=state.facet(indentUnit).length;
  const update=state.changeByRange(range=>{
    const first=state.doc.lineAt(range.from),last=state.doc.lineAt(range.to);
    const endLine=last.number-(first.number<last.number&&range.to===last.from?1:0);
    const edits:Array<{from:number;to:number;insert:string}>=[];
    for(let number=first.number;number<=endLine;number++){
      const line=state.doc.line(number);
      const indent=/^[ \t]*/.exec(line.text)![0];
      const column=countColumn(indent,state.tabSize);
      const target=outdent?Math.max(0,column-(column%width||width)):column+width-column%width;
      let keep=0,keptColumn=0;
      while(keep<indent.length){
        const next=keptColumn+(indent[keep]==='\t'?state.tabSize-keptColumn%state.tabSize:1);
        if(next>target)break;
        keptColumn=next;keep++;
      }
      if(keep!==indent.length||keptColumn!==target)edits.push({
        from:line.from+keep,to:line.from+indent.length,insert:' '.repeat(target-keptColumn),
      });
    }
    const changes=state.changes(edits);
    if(range.empty)return {changes,range:EditorSelection.cursor(changes.mapPos(range.head,1))};
    const from=changes.mapPos(range.from,-1),to=changes.mapPos(range.to,1);
    return {changes,range:range.anchor<=range.head?EditorSelection.range(from,to):EditorSelection.range(to,from)};
  });
  view.dispatch({...update,userEvent:outdent?'delete.dedent':'input.indent',scrollIntoView:true});
  return true;
}

export class ReadingEditor {
  readonly view:EditorView;
  private options:EditorOptions;
  private readonly editability=new Compartment();
  private destroyed=false;

  private liveRanges=new Map<string,{start:number;end:number}[]>();
  private anchorEdits=new WeakMap<Transaction,TextAnchorEdit[]>();

  private liveDirected=new Map<string,{start:number;end:number}[]>();
  private livePrerequisite=new Map<string,{start:number;end:number}[]>();
  private cursorFrame=0;
  private readonly mouseEvents=new AbortController();
  private mousePress:EditorState|null=null;
  private selectionFrame=0;

  private undoPending=false;
  private compositionId:string|undefined;
  private mousePoint:{x:number;y:number;target:Element|null}|null=null;

  constructor(host:HTMLElement,options:EditorOptions){
    this.options=options;
    const initial=options.document?.objects.length?options.document:readLegacyDocument(options.value);
    const decorationField=StateField.define<DecorationSet>({
      create:state=>this.decorations(state),
      update:(old,tr)=>{

        if(tr.docChanged)this.trackAnchorChanges(tr);
        return tr.docChanged||tr.selection||tr.effects.some(effect=>effect.is(redraw)||effect.is(escapeFormula)||effect.is(setAttachmentObjects)||effect.is(foldEffect)||effect.is(unfoldEffect)||effect.is(toggleQuoteCallout))
          ||syntaxTree(tr.startState)!==syntaxTree(tr.state)?this.decorations(tr.state):old;
      },
      provide:field=>EditorView.decorations.from(field),
    });
    const extensions=[
      history({newGroupDelay:800}),focusedField,escapedFormulaField,foldedCallouts,this.editability.of(this.modeExtensions()),EditorView.lineWrapping,markdown({base:markdownLanguage,extensions:[
        {parseInline:[adjacentMarkup]},
        latexMarkdownExtension,
        {

          remove:['IndentedCode'],
          defineNodes:['Highlight','HighlightMark'],
          parseInline:[{name:'SingleStrikethrough',after:'Strikethrough',parse(cx,next,at){
            if(next!==126||cx.char(at-1)===126||cx.char(at+1)===126)return -1;
            const before=cx.slice(at-1,at),after=cx.slice(at+1,at+2);
            return cx.addDelimiter(singleStrikeDelimiter,at,at+1,!/\s|^$/.test(after),!/\s|^$/.test(before));
          }},{name:'Highlight',parse(cx,next,at){
            if(next!==61||cx.char(at+1)!==61||cx.char(at-1)===61||cx.char(at+2)===61)return -1;
            return cx.addDelimiter(highlightDelimiter,at,at+2,!/\s/.test(String.fromCharCode(cx.char(at+2))),!/\s/.test(String.fromCharCode(cx.char(at-1))));
          }}],
        },
      ]}),syntaxHighlighting(highlighting),attachmentField.init(()=>initial.objects),codeFolding({placeholderText:'…'}),
      highlightActiveLine(),decorationField,drawSelection(),dropCursor(),
      invertedEffects.of(tr=>tr.startState.field(attachmentField)!==tr.state.field(attachmentField)?[setAttachmentObjects.of(tr.startState.field(attachmentField))]:[]),
      EditorView.atomicRanges.of(view=>view.state.field(decorationField).update({
        filter:(_from,_to,value)=>value===hiddenMarkdownMarker||value===hiddenCalloutBody||value.spec.widget?.type==='media'||value.spec.widget?.tableFrom!==undefined,
      })),
      EditorState.transactionFilter.of(tr=>this.undoPending&&!tr.isUserEvent('undo.workspace')&&
        (tr.docChanged||tr.effects.some(effect=>effect.is(setAttachmentObjects)))?[]:tr),
      EditorState.phrases.of({
        'Control character':t('控制字符'),'close':t('关闭'),'Fold line':t('折叠行'),'Unfold line':t('展开行'),
        'Folded lines':t('已折叠行'),'Unfolded lines':t('已展开行'),'to':t('至'),
        'folded code':t('已折叠代码'),'unfold':t('展开'),
      }),
      EditorView.contentAttributes.of({'aria-label':options.label,spellcheck:'false',tabindex:'0'}),
      EditorState.tabSize.of(indentationWidth),indentUnit.of(' '.repeat(indentationWidth)),
      keymap.of([
        {key:'ArrowRight',run:view=>this.leaveFormula(view,view.state.field(decorationField),true)},
        {key:'Escape',run:view=>this.leaveFormula(view,view.state.field(decorationField),false)},
        {key:'ArrowUp',run:view=>this.moveVerticalCursor(view,false,view.state.field(decorationField))},
        {key:'ArrowDown',run:view=>this.moveVerticalCursor(view,true,view.state.field(decorationField))},
        {key:'Enter',run:continueIndentedParagraph},
        {key:'Tab',run:view=>moveTableCell(view,1)||changeIndentation(view),shift:view=>moveTableCell(view,-1)||changeIndentation(view,true)},
        ...defaultKeymap,...historyKeymap,
      ]),
      EditorView.inputHandler.of((view,from,to,input)=>{
        if(view.state.readOnly||input!=='$'||from===to||view.composing)return false;
        const selection=view.state.selection.main;
        if(from!==selection.from||to!==selection.to)return false;
        view.dispatch({changes:[{from,insert:'$'},{from:to,insert:'$'}],
          selection:EditorSelection.single(selection.anchor+1,selection.head+1),userEvent:'input.type.math'});
        return true;
      }),
      EditorView.updateListener.of(update=>{
        if(update.selectionSet||update.docChanged){
          for(const formula of update.view.contentDOM.querySelectorAll<HTMLElement>('.reading-rich-math[data-math-from]')){
            paintMathSelection(formula,update.state);
          }
        }
        if(update.docChanged||update.selectionSet||syntaxTree(update.startState)!==syntaxTree(update.state))options.onStructureChange?.();

        if(update.transactions.some(tr=>tr.isUserEvent('undo.workspace')))return;
        const objects=update.state.field(attachmentField);
        if(update.docChanged||objects!==update.startState.field(attachmentField)){
          const document={text:update.state.doc.toString(),objects};
          const composing=update.view.composing||update.transactions.some(tr=>tr.isUserEvent('input.type.compose'));
          if(composing&&!this.compositionId)this.compositionId=crypto.randomUUID();
          const anchors=mergeTextAnchorEdits(update.transactions.flatMap(tr=>this.anchorEdits.get(tr)??[]));
          options.onChange(projectDocument(document),update.transactions.every(tr=>tr.isUserEvent('input.type')),document,composing?this.compositionId:undefined,anchors);
        }
      }),
      EditorView.domEventHandlers({
        compositionstart:()=>{this.compositionId=crypto.randomUUID();return false;},
        focus:(_,view)=>{queueMicrotask(()=>{if(!this.destroyed)view.dispatch({effects:[focusChanged.of(true),redraw.of()]});});return false;},
        blur:(_,view)=>{queueMicrotask(()=>{if(!this.destroyed)view.dispatch({effects:[focusChanged.of(false),redraw.of()]});});return false;},

        mousedown:(event)=>{
          if(event.button===0&&event.ctrlKey&&(event.target as Element)?.closest('[data-editor-link]')){
            event.preventDefault();return true;
          }
          if(!event.ctrlKey&&!event.metaKey)return false;

          const ids=this.anchorIdsAt(event.target);
          if(!ids.length)return false;
          event.preventDefault();event.stopPropagation();
          if(ids.length===1)this.options.onNavigate(ids[0]!);
          else if(this.options.onNavigateChoice)this.options.onNavigateChoice(ids,{x:event.clientX,y:event.clientY},this.highlightTypes(ids));
          else this.options.onNavigate(ids[0]!);
          return true;
        },
        click:(event)=>{
          const link=(event.target as Element)?.closest<HTMLElement>('[data-editor-link]');
          const url=link?.dataset.editorLink;
          if(!url)return false;
          event.preventDefault();
          if(event.button!==0||!event.ctrlKey)return true;
          if(fileLink.test(url))void window.reading.request('openFileLink',{url}).catch(error=>options.onError(error instanceof Error?error.message:String(error)));
          else window.open(url,'_blank','noopener,noreferrer');
          return true;
        },
        mousemove:event=>{
          this.view.dom.classList.toggle('is-link-modifier',event.ctrlKey);
          if(options.textOnlyCursor)this.updateMousePointer(event);
          return false;
        },
        mouseleave:()=>{this.clearMousePointer();return false;},
        contextmenu:(event,view)=>{
          const selected=view.state.selection.main;
          if(!view.state.readOnly&&selected.from!==selected.to&&options.onSelectionContext){
            event.preventDefault();
            options.onSelectionContext(event,options.section,this.sourcePosition(selected.from),this.sourcePosition(selected.to));
            return true;
          }
          const ids=this.anchorHits(event.target);
          if(ids.length&&options.onAnchorContext){
            event.preventDefault();
            options.onAnchorContext(event,ids,options.section);
            return true;
          }
          if(view.state.readOnly)return false;
          const at=view.posAtCoords({x:event.clientX,y:event.clientY})??view.state.selection.main.head;
          event.preventDefault();
          options.onInsertMenu(event,()=>this.pickAttachments(at),()=>void this.insertFileLink(at));
          return true;
        },
        copy:event=>this.copyObjects(event,false),
        cut:event=>this.copyObjects(event,true),
        paste:event=>this.handleFiles(event.clipboardData?.files,event)||this.pasteObjects(event),
        drop:(event,view)=>{
          const files=event.dataTransfer?.files;
          if(view.state.readOnly)return false;
          const source=files?.length?null:this.droppedImageSource(event.dataTransfer);
          if(!files?.length&&!source)return false;
          const position=view.posAtCoords({x:event.clientX,y:event.clientY});
          if(position!==null)view.dispatch({selection:{anchor:position}});
          if(source){
            event.preventDefault();
            const at=view.state.selection.main.head;
            void this.insertAttachments(()=>window.reading.importWebImage(source),at,at,false);
            return true;
          }
          return this.handleFiles(files,event);
        },
        dragover:event=>{
          if(!this.view.state.readOnly&&Array.from(event.dataTransfer?.types||[]).some(type=>['Files','text/html','text/uri-list'].includes(type))){event.preventDefault();return true;}
          return false;
        },
      }),
    ];
    let state:EditorState;
    try{
      state=options.snapshot?.doc===initial.text
        ?EditorState.fromJSON(options.snapshot,{extensions},{history:historyField,attachments:attachmentField})
        :EditorState.create({doc:initial.text,extensions});
    }catch{state=EditorState.create({doc:initial.text,extensions});}
    this.view=new EditorView({state,parent:host});
    if(options.anchors.length)this.setAnchors(options.anchors);
    const {signal}=this.mouseEvents;
    const updateLinkModifier=(event:KeyboardEvent)=>this.view.dom.classList.toggle('is-link-modifier',event.ctrlKey);
    window.addEventListener('keydown',updateLinkModifier,{capture:true,signal});
    window.addEventListener('keyup',updateLinkModifier,{capture:true,signal});
    window.addEventListener('blur',()=>this.view.dom.classList.remove('is-link-modifier'),{signal});
    const finish=()=>{
      if(!this.mousePress)return;
      this.mousePress=null;
      this.scheduleSelectionRedraw();
    };
    this.view.contentDOM.addEventListener('mousedown',event=>{
      if(event.button!==0||event.ctrlKey||event.metaKey||this.view.state.readOnly||this.options.mode==='source'||
        (event.target as Element).closest('.cm-editor')!==this.view.dom)return;
      this.mousePress=this.view.state;
    },{capture:true,signal});
    window.addEventListener('mousemove',event=>{
      if(this.mousePress&&!(event.buttons&1))finish();
    },{capture:true,signal});
    this.view.contentDOM.addEventListener('dragend',finish,{signal});
    window.addEventListener('mouseup',event=>{if(event.button===0)finish();},{capture:true,signal});
    window.addEventListener('pointercancel',finish,{signal});
    window.addEventListener('blur',finish,{signal});
    let selectionDrag:{section:'question'|'answer';from:number;to:number}|null=null;
    this.view.contentDOM.addEventListener('dragstart',()=>{
      if(this.view.state.readOnly||!this.options.onSelectionDrag)return;
      const sel=this.view.state.selection.main;
      if(sel.from>=sel.to)return;
      if(!this.view.state.sliceDoc(sel.from,sel.to).trim())return;
      selectionDrag={section:this.options.section,from:this.sourcePosition(sel.from),to:this.sourcePosition(sel.to)};
    },{signal});
    window.addEventListener('dragover',event=>{
      if(!selectionDrag)return;
      const hit=this.options.onSelectionDrag?.({...selectionDrag,x:event.clientX,y:event.clientY,phase:'move'});
      if(hit){
        event.preventDefault();
        if(event.dataTransfer){
          const allowed=(event.dataTransfer.effectAllowed||'').toLowerCase();
          event.dataTransfer.dropEffect=allowed.includes('link')||allowed==='all'||allowed==='uninitialized'?'link':'copy';
        }
      }
    },{capture:true,signal});
    window.addEventListener('drop',event=>{
      if(!selectionDrag)return;
      const current=selectionDrag;
      selectionDrag=null;
      const hit=this.options.onSelectionDrag?.({...current,x:event.clientX,y:event.clientY,phase:'drop'});
      if(hit){
        event.preventDefault();
        event.stopPropagation();
      }
    },{capture:true,signal});
    window.addEventListener('dragend',event=>{
      if(!selectionDrag)return;
      const current=selectionDrag;
      selectionDrag=null;
      this.options.onSelectionDrag?.({...current,x:event.clientX,y:event.clientY,phase:'end'});
    },{capture:true,signal});
  }

  private leaveFormula(view:EditorView,decorations:DecorationSet,selectionOnly:boolean):boolean{
    const range=view.state.selection.main;
    let end:number|undefined;
    decorations.between(range.from,range.to,(from,to,{spec})=>{
      if(spec.class!=='math-source'||range.from<from||range.to>to)return;
      const start=view.state.sliceDoc(from,from+2);
      const fence=start==='$$'||start.startsWith('\\')?2:1;
      if(selectionOnly&&(range.from!==from+fence||range.to!==to-fence))return;
      end=to;
      return false;
    });
    if(end===undefined)return false;
    view.dispatch({selection:{anchor:end},effects:escapeFormula.of(end),userEvent:'select.formula'});
    return true;
  }

  private moveVerticalCursor(view:EditorView,forward:boolean,decorations:DecorationSet):boolean{
    const {selection}=view.state;
    const current=selection.main;
    if(view.state.readOnly||selection.ranges.length!==1||!current.empty)return false;
    let next=view.moveVertically(current,forward);
    if(next.head===current.head)next=view.moveToLineBoundary(current,forward);
    decorations.between(next.head,next.head,(from,to,{spec})=>{
      if(spec.widget instanceof RichWidget&&spec.widget.math&&next.head>from&&next.head<=to&&
        (current.head<from||current.head>to)){
        next=EditorSelection.cursor(from,1,undefined,next.goalColumn);
        return false;
      }
    });
    const moved=EditorSelection.create([next]);
    if(moved.eq(selection,true))return false;
    view.dispatch({selection:moved,scrollIntoView:true,userEvent:'select'});
    return true;
  }

  private scheduleSelectionRedraw(){
    cancelAnimationFrame(this.selectionFrame);
    this.selectionFrame=requestAnimationFrame(()=>{
      this.selectionFrame=0;
      this.view.dispatch({effects:redraw.of()});
    });
  }

  private modeExtensions(){
    const mode=this.options.mode??'live';
    const readOnly=!!this.options.readOnly||mode==='reading';
    return [EditorState.readOnly.of(readOnly),EditorView.editable.of(!readOnly),EditorView.editorAttributes.of({'data-editor-mode':mode})];
  }

  setMode(mode:EditorMode):void{
    if((this.options.mode??'live')===mode)return;
    this.options.mode=mode;
    if(mode==='source')unfoldAll(this.view);
    this.view.dispatch({effects:[this.editability.reconfigure(this.modeExtensions()),redraw.of()]});
  }

  private updateMousePointer(event:MouseEvent):void {
    this.mousePoint={x:event.clientX,y:event.clientY,target:event.target instanceof Element?event.target:null};
    if(this.cursorFrame)return;
    this.cursorFrame=requestAnimationFrame(()=>{
      this.cursorFrame=0;
      if(this.destroyed||!this.mousePoint)return;
      const {x,y,target}=this.mousePoint;
      const interactive=target?.closest('a:not([data-editor-link]),button,input,textarea,audio,video,.reading-media');
      this.view.dom.classList.toggle('is-over-text',!interactive&&this.hitsText(x,y));
    });
  }

  private hitsText(x:number,y:number):boolean {
    const document=this.view.dom.ownerDocument;
    const caretDocument=document as Document&{
      caretPositionFromPoint?:(x:number,y:number)=>{offsetNode:Node;offset:number}|null;
      caretRangeFromPoint?:(x:number,y:number)=>Range|null;
    };
    const caret=caretDocument.caretPositionFromPoint?.(x,y);
    const legacy=caret?null:caretDocument.caretRangeFromPoint?.(x,y);
    const node=caret?.offsetNode||legacy?.startContainer;
    const offset=caret?.offset??legacy?.startOffset??0;
    if(!node||node.nodeType!==Node.TEXT_NODE||!this.view.contentDOM.contains(node))return false;
    const text=node.textContent||'',range=document.createRange();
    for(const index of [offset-1,offset]){
      if(index<0||index>=text.length)continue;
      range.setStart(node,index);range.setEnd(node,index+1);
      for(const rect of Array.from(range.getClientRects())){
        if(rect.width>0&&x>=rect.left&&x<=rect.right&&y>=rect.top&&y<=rect.bottom)return true;
      }
    }
    return false;
  }

  private clearMousePointer():void {
    if(this.cursorFrame)cancelAnimationFrame(this.cursorFrame);
    this.cursorFrame=0;this.mousePoint=null;this.view?.dom.classList.remove('is-over-text');
  }

  private droppedImageSource(transfer:DataTransfer|null):string|null{
    if(!transfer)return null;

    const template=document.createElement('template');
    template.innerHTML=transfer.getData('text/html');
    const image=template.content.querySelector('img');
    const source=image?.getAttribute('src')?.trim();
    const uri=transfer.getData('text/uri-list').split(/\r?\n/).find(line=>line.trim()&&!line.startsWith('#'))?.trim();
    if(source&&(webImageUrl(source)||/^data:image\//i.test(source)))return source;
    if(uri&&(webImageUrl(uri)||/^data:image\//i.test(uri)))return uri;
    return image?source||'unsupported-image':null;
  }

  private handleFiles(files:FileList|null|undefined,event:Event):boolean {
    if(this.view.state.readOnly)return false;
    if(!files?.length)return false;
    event.preventDefault();
    const {from,to}=this.view.state.selection.main;
    void this.insertFiles(Array.from(files),from,to,true);
    return true;
  }
  private pickAttachments(at:number):void{
    if(this.destroyed||this.view.state.readOnly)return;
    const input=document.createElement('input');
    input.type='file';input.multiple=true;input.hidden=true;
    input.addEventListener('change',()=>{
      const files=Array.from(input.files||[]);
      input.remove();
      if(files.length)void this.insertFiles(files,at,at,false);
    },{once:true});
    input.addEventListener('cancel',()=>input.remove(),{once:true});
    document.body.append(input);
    input.click();
  }
  private async insertFileLink(at:number):Promise<void>{
    const before=this.view.state.doc;
    try{
      const file=await window.reading.request<{name:string;url:string}|null>('pickFileLink');
      if(!file||this.destroyed||this.view.state.readOnly)return;
      if(this.view.state.doc!==before)at=this.view.state.selection.main.head;
      const name=file.name.replace(/[\r\n]/g,' ').replace(/[\\[\]`*_~!<&]/g,'\\$&');
      const insert='['+name+'](<'+file.url+'>)';
      this.view.dispatch({changes:{from:at,insert},selection:{anchor:at+insert.length},userEvent:'input'});
      this.view.focus();
    }catch(error){this.options.onError(error instanceof Error?error.message:String(error));}
  }

  private insertFiles(files:File[],from:number,to:number,replace:boolean):Promise<void>{
    return this.insertAttachments(()=>this.options.onAttachments(files),from,to,replace);
  }

  private async insertAttachments(load:()=>Promise<Asset[]>,from:number,to:number,replace:boolean):Promise<void>{
    if(this.destroyed||this.view.state.readOnly)return;
    const before=this.view.state.doc;
    try{
      const filesInLibrary=await load();
      if(this.destroyed||this.view.state.readOnly||!filesInLibrary.length)return;
      if(this.view.state.doc!==before){
        const selection=this.view.state.selection.main;
        from=replace?selection.from:selection.head;
        to=replace?selection.to:selection.head;
      }
      const insert='\n'+filesInLibrary.map(()=>attachmentCharacter).join('\n')+'\n';
      const objects=filesInLibrary.map((asset,index)=>({at:index*2+1,embed:{assetId:asset.id,display:'',boxes:[],mask:null}}));
      this.insertDocument(from,to,{text:insert,objects});
      this.view.focus();
    }catch(error){this.options.onError(error instanceof Error?error.message:String(error));}
  }

  private insertDocument(from:number,to:number,document:AttachmentDocument):void{
    const state=this.view.state;
    const changes=state.changes({from,to,insert:document.text});
    const objects=mapAttachments(state.field(attachmentField),changes)
      .concat(document.objects.map(entry=>({...entry,at:entry.at+from}))).sort((a,b)=>a.at-b.at);
    this.view.dispatch({changes,effects:setAttachmentObjects.of(objects),selection:{anchor:from+document.text.length},
      userEvent:'input.paste',annotations:isolateHistory.of('full')});
  }

  private copyObjects(event:ClipboardEvent,cut:boolean):boolean{
    const state=this.view.state,{from,to}=state.selection.main;
    const objects=state.field(attachmentField).filter(entry=>entry.at>=from&&entry.at<to)
      .map(entry=>({...entry,at:entry.at-from}));
    if(!event.clipboardData)return false;
    const text=state.doc.sliceString(from,to);
    if(!objects.length)return false;
    event.preventDefault();
    event.clipboardData.setData('text/plain',text.replaceAll(attachmentCharacter,''));
    event.clipboardData.setData(clipboardAttachmentType,JSON.stringify({text,objects}));
    if(cut&&!state.readOnly)this.view.dispatch({changes:{from,to},userEvent:'delete.cut',annotations:isolateHistory.of('full')});
    return true;
  }

  private pasteObjects(event:ClipboardEvent):boolean{
    if(this.view.state.readOnly)return false;
    const raw=event.clipboardData?.getData(clipboardAttachmentType);
    let document:AttachmentDocument|null=null;
    if(raw){
      try{
        const parsed=JSON.parse(raw) as AttachmentDocument;
        if(validAttachmentDocument(parsed))document=parsed;
      }catch{}
    }
    if(!document){
      const plain=event.clipboardData?.getData('text/plain')||'';
      if(plain.includes('![[asset:')){
        const parsed=readLegacyDocument(plain);
        if(parsed.objects.length)document=parsed;
      }
    }
    if(!document)return false;
    event.preventDefault();
    const {from,to}=this.view.state.selection.main;
    this.insertDocument(from,to,document);
    return true;
  }

  private decorations(state:EditorState):DecorationSet {
    return buildEditorDecorations({
      state,mode:this.options.mode,section:this.options.section,anchors:this.options.anchors,
      highlights:this.options.highlights,audioAutoplay:this.options.audioAutoplay,mousePress:this.mousePress,
      focusedField,escapedFormulaField,anchorMap:anchor=>this.anchorMap(anchor),
      onNavigate:this.options.onNavigate,onImageContext:this.options.onImageContext,
    });
  }

  private anchorIdsAt(target:EventTarget|null):string[]{
    return [...new Set(this.anchorHits(target).map(hit=>hit.id))];
  }

  private anchorHits(target:EventTarget|null){
    const hits=new Map<string,{id:string;prerequisite:boolean}>();
    for(let element=target instanceof HTMLElement?target:target instanceof Element?target.parentElement:null;
      element&&element!==this.view.contentDOM;element=element.parentElement){
      const {anchorNode,anchorNodes,prerequisiteNodes}=element.dataset;
      for(const id of [anchorNode,...(anchorNodes?.split(' ')??[])]){
        if(id)hits.set('anchor:'+id,{id,prerequisite:false});
      }
      for(const id of prerequisiteNodes?.split(' ')??[]){
        if(id)hits.set('prerequisite:'+id,{id,prerequisite:true});
      }
    }
    return [...hits.values()];
  }

  private highlightTypes(ids:string[]):Record<string,string>{
    const types:Record<string,string>={};
    for(const anchor of this.options.anchors){
      if(!anchor.nodeId||types[anchor.nodeId]||!ids.includes(anchor.nodeId))continue;
      types[anchor.nodeId]=anchor.highlight??'extract';
    }
    return types;
  }

  focus():void {this.view.focus();}
  snapshot():any {return this.view.state.toJSON({history:historyField,attachments:attachmentField});}

  setUndoPending(pending:boolean){this.undoPending=pending;}
  canUndo():boolean{return undoDepth(this.view.state)>0;}

  attachmentDocument():AttachmentDocument{
    const state=this.view.state;
    return {text:state.doc.toString(),objects:state.field(attachmentField)};
  }

  restoreDocument(document:AttachmentDocument,caret?:number){
    const view=this.view,state=view.state,before=state.doc.toString(),after=document.text;
    let from=0,end=0;
    while(from<before.length&&from<after.length&&before[from]===after[from])from++;
    while(end<before.length-from&&end<after.length-from&&before[before.length-1-end]===after[after.length-1-end])end++;
    const change=ChangeSet.of({from,to:before.length-end,insert:after.slice(from,after.length-end)},before.length);
    const snapshot=view.scrollSnapshot();
    const scroll=snapshot.value.range.to<=change.length?snapshot.map(change):undefined;
    const transaction=state.update({changes:change,selection:caret===undefined?state.selection.map(change):{anchor:caret},
      effects:[setAttachmentObjects.of(document.objects),...(scroll?[scroll]:[])],
      annotations:Transaction.addToHistory.of(false),userEvent:'undo.workspace'});

    if(!scroll){view.setState(transaction.state);return;}
    try{view.dispatch(transaction);}
    catch(error){
      if(!(error instanceof RangeError)||!/is out of range for changeset of length/.test(error.message))throw error;
      view.setState(transaction.state);
    }
  }
  selectedDocument():AttachmentDocument{
    const {state}=this.view,{from,to}=state.selection.main;
    const objects=state.field(attachmentField).filter(entry=>entry.at>=from&&entry.at<to)
      .map(entry=>({...entry,at:entry.at-from}));
    return {text:state.doc.sliceString(from,to),objects};
  }
  sourcePosition(at:number):number{return projectedOffset(this.view.state.field(attachmentField),at);}
  editorPosition(at:number):number{return documentOffset(this.view.state.field(attachmentField),at);}

  static toggleWrap(view:EditorView,marker:string):void{
    if(view.state.readOnly)return;
    const {from,to}=view.state.selection.main;
    const doc=view.state.doc.toString();
    if(from===to){
      const insert=marker+marker;
      view.dispatch({changes:{from,to,insert},selection:{anchor:from+marker.length},userEvent:'input.format',annotations:isolateHistory.of('full')});
      view.focus();return;
    }
    const selected=doc.slice(from,to);
    const outsideBefore=doc.slice(Math.max(0,from-marker.length),from),outsideAfter=doc.slice(to,to+marker.length);
    if(outsideBefore===marker&&outsideAfter===marker){
      view.dispatch({changes:[{from:from-marker.length,to:from,insert:''},{from:to,to:to+marker.length,insert:''}],
        selection:{anchor:from-marker.length,head:to-marker.length},userEvent:'input.format',annotations:isolateHistory.of('full')});
      view.focus();return;
    }
    if(selected.length>=marker.length*2&&selected.startsWith(marker)&&selected.endsWith(marker)){
      const inner=selected.slice(marker.length,-marker.length);
      view.dispatch({changes:[{from,to:from+marker.length},{from:to-marker.length,to}],selection:{anchor:from,head:from+inner.length},userEvent:'input.format',annotations:isolateHistory.of('full')});
      view.focus();return;
    }
    view.dispatch({changes:[{from,insert:marker},{from:to,insert:marker}],selection:{anchor:from+marker.length,head:to+marker.length},
      userEvent:'input.format',annotations:isolateHistory.of('full')});
    view.focus();
  }
  setMediaVisible(visible:boolean):void{
    for(const media of this.view.dom.querySelectorAll<HTMLMediaElement>('audio,video')){
      if(!visible){media.pause();resetAutoplay(media);}
      else if(media.hasAttribute('data-auto-playback'))startAutomaticPlayback(media);
    }
  }
  private anchorMap(anchor:Anchor){
    if(anchor.highlight==='prerequisite')return this.livePrerequisite;
    return anchor.highlight==='related'?this.liveDirected:this.liveRanges;
  }

  private liveAnchorMaps(){
    return [[false,this.liveRanges],[true,this.liveDirected],['prerequisite',this.livePrerequisite]] as const;
  }

  setAnchors(anchors:Anchor[]):void {
    this.options.anchors=anchors;
    for(const [,live] of this.liveAnchorMaps())live.clear();

    const source=projectDocument({text:this.view.state.doc.toString(),objects:this.view.state.field(attachmentField)});
    for(const anchor of anchors){
      if(!anchor.nodeId||(anchor.section??'question')!==this.options.section)continue;
      const ranges=anchorSpans(source,anchor);
      if(!ranges.length)continue;
      this.anchorMap(anchor).set(anchor.nodeId,ranges);
    }
    this.view.dispatch({effects:redraw.of()});
  }

  anchorRangesForSave():AnchorRangeUpdate[]{
    const result:AnchorRangeUpdate[]=[];
    for(const [directed,live] of this.liveAnchorMaps()){
      for(const [id,ranges] of live)result.push({id,section:this.options.section,directed,ranges});
    }
    return result;
  }

  private trackAnchorChanges(transaction:Transaction):void{
    if(!this.liveAnchorMaps().some(([,live])=>live.size))return;
    const before=transaction.startState.field(attachmentField),after=transaction.state.field(attachmentField);
    const changes:DocumentChange[]=[];
    transaction.changes.iterChanges((fromA,toA,fromB,toB)=>changes.push({
      fromA:projectedOffset(before,fromA),toA:projectedOffset(before,toA),
      fromB:projectedOffset(after,fromB),toB:projectedOffset(after,toB),
    }));
    const edits:TextAnchorEdit[]=[];
    for(const [directed,live] of this.liveAnchorMaps()){
      for(const [id,ranges] of live){
        if(!ranges.length)continue;
        const next=transformRanges(ranges,changes);
        if(next.length===ranges.length&&next.every(({start,end},i)=>start===ranges[i].start&&end===ranges[i].end))continue;
        live.set(id,next);
        edits.push({id,directed,ranges,expected:next});
      }
    }
    if(edits.length)this.anchorEdits.set(transaction,edits);
  }

  setHighlights(value:Partial<HighlightVisibility>){this.options.highlights=value;this.view.dispatch({effects:redraw.of()});}
  selectSource(anchor:Anchor):boolean {
    const {state}=this.view;
    const source=projectDocument({text:state.doc.toString(),objects:state.field(attachmentField)});
    const spans=anchorSpans(source,anchor);
    if(!spans.length)return false;

    const at=this.editorPosition(spans[0].start);
    const head=this.editorPosition(spans[spans.length-1].end);
    this.view.dispatch({selection:{anchor:at,head},effects:EditorView.scrollIntoView(at,{y:'center'})});
    this.view.focus();return true;
  }
  destroy():void {
    this.destroyed=true;
    this.mouseEvents.abort();
    cancelAnimationFrame(this.selectionFrame);
    this.clearMousePointer();
    this.view.destroy();
  }
}
