import { t } from '../core/i18n';
import {webImageUrl} from '../core/web-image';
import { ChangeSet, Compartment, countColumn, EditorSelection, EditorState, StateEffect, StateField, Transaction, type Range as DecorationRange } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, drawSelection, dropCursor, highlightActiveLine, keymap, type DecorationSet } from '@codemirror/view';
import { defaultKeymap, history, historyField, historyKeymap, insertNewlineKeepIndent, invertedEffects, isolateHistory, undoDepth } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { codeFolding,foldEffect,unfoldEffect,unfoldAll,HighlightStyle, indentUnit, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import DOMPurify from 'dompurify';
import { anchorSpans, transformRanges, type DocumentChange } from '../content/anchors';
import { formatAssetEmbed,type AssetEmbed } from '../core/image-occlusion';
import { attachmentCharacter,documentOffset,projectDocument,projectedOffset,readLegacyDocument,validAttachmentDocument,
  type AttachmentDocument,type AttachmentObject } from '../core/attachment-document';
import type { Anchor, AnchorRangeUpdate, Asset, HighlightVisibility } from '../core/model';
import { mergeTextAnchorEdits, type TextAnchorEdit } from './undo-stack';
import { positionBox } from './image-occlusion';
import { externalUrl,decorateExternalLink,TaskCheckbox,CodeBlockCopy } from './editor-widgets';
import { adjacentMarkup,fileLink,formulaMatches,renderer,renderFormula } from './editor-markdown';
import {destroyRenderedTable,editRenderedTable,moveTableCell} from './editor-table';
import {editorHeadings,headingFoldControl} from './editor-headings';
import {foldedCallouts,hiddenCalloutBody,quoteCallouts,QuoteCalloutMarker,toggleQuoteCallout} from './editor-quotes';
import { assetInfo,attachmentField,discardedWidgets,editorMedia,mapAttachments,resetAutoplay,setAttachmentObjects,startAutomaticPlayback } from './editor-attachments';

export interface AttachmentTarget {
  token:string;
  from:number;
  url:string;
  filename:string;
  assetId:string;
  isImage:boolean;
  masked:boolean;
  rename:(name:string)=>void;
  removeReference:()=>void;
}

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
  onAnchorContext?:(event:MouseEvent,ids:string[],section:EditorOptions['section'])=>void;
  onSelectionContext?:(event:MouseEvent,section:EditorOptions['section'],from:number,to:number)=>void;
  onCopyHighlight?:(nodeId:string)=>string;
  onPasteHighlight?:(token:string,document:AttachmentDocument,expectedDocument:AttachmentDocument,from:number,to:number)=>boolean;
  onImageContext?:(event:MouseEvent,attachment:AttachmentTarget)=>void;
  onAttachments:(files:File[])=>Promise<Asset[]>;
  onError:(message:string)=>void;
}
const redraw=StateEffect.define<void>();
const focusChanged=StateEffect.define<boolean>();
const focusedField=StateField.define<boolean>({create:()=>false,update:(value,tr)=>{for(const effect of tr.effects)if(effect.is(focusChanged))value=effect.value;return value;}});

const clipboardAttachmentType='application/x-kasaneri-attachments';
const clipboardHighlightType='application/x-kasaneri-highlight';

class RichWidget extends WidgetType {
  constructor(readonly type:'math'|'markdown'|'media'|'link',readonly value:string,
    readonly onNavigate:(id:string)=>void,
    readonly autoplay=false,readonly onImageContext?:EditorOptions['onImageContext'],readonly attachment?:AttachmentObject,readonly mediaReadOnly=false,
    readonly math?:{from:number;block:boolean;indent:number;quoted:boolean;formula:string;editing:boolean},
    readonly highlight?:{type:string;ids:string},readonly tableFrom?:number){
    super();
  }
  eq(other:RichWidget):boolean { return this.type===other.type&&this.value===other.value&&this.autoplay===other.autoplay&&
    this.attachment?.at===other.attachment?.at&&this.attachment?.embed===other.attachment?.embed&&this.mediaReadOnly===other.mediaReadOnly&&
    this.math?.from===other.math?.from&&this.math?.block===other.math?.block&&this.math?.indent===other.math?.indent&&
    this.math?.quoted===other.math?.quoted&&this.math?.formula===other.math?.formula&&this.math?.editing===other.math?.editing&&
    this.highlight?.type===other.highlight?.type&&this.highlight?.ids===other.highlight?.ids&&this.tableFrom===other.tableFrom; }
  toDOM(view:EditorView):HTMLElement {
    const wrapper=document.createElement(this.type==='markdown'?'div':'span');
    wrapper.className='reading-rich reading-rich-'+this.type;
    if(this.type==='math'){
      if(this.math?.block){
        wrapper.classList.add('reading-rich-math-block');
        wrapper.classList.toggle('is-formula-editing',this.math.editing);
        if(this.math.quoted)wrapper.classList.add('reading-rich-quoted-math');
        if(this.math.indent){
          wrapper.classList.add('md-indented-math');
          wrapper.style.setProperty('--md-indent-size',String(this.math.indent));
          const lastGuide=lastIndentGuideColumn(this.math.indent);
          if(lastGuide>=0){
            wrapper.classList.add('md-indent-guide');
            wrapper.style.setProperty('--md-guide-last-column',String(lastGuide));
          }
        }
      }
      const display=this.value.startsWith('$$')||this.value.startsWith('\\[');
      try{wrapper.innerHTML=renderFormula(this.math!.formula,display);}
      catch{
        const fallback=document.createElement('span');
        fallback.className='katex-error';fallback.textContent=this.value;
        wrapper.append(fallback);
      }
      if(this.highlight){
        const targets=this.math?.block?wrapper.querySelectorAll<HTMLElement>('.katex-html > .katex-base,.katex-tag,.katex-error'):[wrapper];
        for(const target of targets){
          target.classList.add('irtree-extracted','irtree-extracted-'+this.highlight.type);
          if(this.highlight.ids)target.dataset.anchorNodes=this.highlight.ids;
        }
      }
    }else if(this.type==='markdown'){
      wrapper.innerHTML=DOMPurify.sanitize(renderer.render(this.value).trimEnd());
      if(this.tableFrom!==undefined)editRenderedTable(wrapper,view,this.tableFrom);
      for(const link of wrapper.querySelectorAll('a')){
        const url=externalUrl(link.dataset.fileLink||link.getAttribute('href')||'');
        if(url)decorateExternalLink(link,url);
      }
    }else if(this.type==='link'){
      const match=this.value.match(/^\[\[([^|\]]+)(?:\|([^\]]*))?\]\]$/);
      const link=document.createElement('a');
      link.href='#';
      link.textContent=match?.[2]||match?.[1]||this.value;
      link.onclick=event=>{event.preventDefault();if(match)this.onNavigate(match[1]);};
      wrapper.append(link);
    }else{
      const object=this.attachment;
      const embed=object?.embed;
      if(!object||!embed)return wrapper;
      wrapper.classList.add('reading-media');
      wrapper.textContent='';wrapper.style.minHeight='22px';
      const id=embed.assetId;
      assetInfo(id).then(asset=>{
        if(discardedWidgets.has(wrapper))return;
        if(!asset){wrapper.textContent=t('附件缺失');return;}
        wrapper.replaceChildren();
        const url=window.reading.mediaUrl(id),filename=embed.name||asset.filename;
        const isImage=asset.mime.startsWith('image/');
        const current=()=>!discardedWidgets.has(wrapper)&&view.dom.isConnected&&!view.state.readOnly&&
          view.state.field(attachmentField).find(entry=>entry.at===object.at&&entry.embed===embed);
        const updateEmbed=(patch:Partial<AssetEmbed>)=>{
          const item=current();if(!item)return;
          const objects=view.state.field(attachmentField).map(entry=>entry===item?{...entry,embed:{...embed,...patch}}:entry);
          view.dispatch({effects:setAttachmentObjects.of(objects),userEvent:'input.attachment',annotations:isolateHistory.of('full')});
        };
        wrapper.oncontextmenu=event=>{
          const item=current();
          if(!item||!this.onImageContext)return;
          event.preventDefault();event.stopPropagation();
          const image=wrapper.querySelector('img');
          this.onImageContext(event,{
            from:projectedOffset(view.state.field(attachmentField),item.at),token:formatAssetEmbed(embed),
            url:image?.src||url,filename,assetId:id,isImage,masked:!!embed.mask,
            rename:name=>{const next=name.trim();if(next&&next!==filename)updateEmbed({name:next});},
            removeReference:()=>{
              if(!current())return;
              view.dispatch({changes:{from:item.at,to:item.at+1},selection:{anchor:item.at},
                userEvent:'delete',annotations:isolateHistory.of('full')});
              view.focus();
            },
          });
        };
        if(isImage){
          const image=document.createElement('img');
          const requestedWidth=Number(embed.display.match(/^\d+/)?.[0])||0;
          image.loading='lazy';image.decoding='async';image.src=url+'?preview='+(requestedWidth>1600?3200:1600);image.alt=filename;
          image.draggable=false;
          image.onload=()=>view.requestMeasure();
          const savedWidth=embed.display.match(/^(\d+)(?:x\d+)?$/)?.[1];
          if(savedWidth)image.style.width=savedWidth+'px';
          const commitWidth=(width:number)=>{if(String(width)!==embed.display)updateEmbed({display:String(width)});};
          const handle=document.createElement('button');handle.className='image-resize-handle';
          handle.setAttribute('aria-label',t('拖动调整图片大小'));
          handle.onpointerdown=event=>{
            if(event.button!==0||view.state.readOnly)return;
            event.preventDefault();event.stopPropagation();handle.setPointerCapture(event.pointerId);
            if(!current())return;
            const original=image.getBoundingClientRect(),x=event.clientX,y=event.clientY;
            let width=Math.round(original.width);
            wrapper.classList.add('is-resizing');
            const move=(move:PointerEvent)=>{
              if(move.pointerId!==event.pointerId)return;
              const dx=move.clientX-x,dy=(move.clientY-y)*(image.naturalWidth/(image.naturalHeight||1));
              width=Math.max(64,Math.min(4096,Math.round(original.width+(Math.abs(dx)>=Math.abs(dy)?dx:dy))));
              image.style.width=width+'px';
            };
            const finish=()=>{
              window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',finish);
              window.removeEventListener('pointercancel',finish);window.removeEventListener('blur',finish);
              wrapper.classList.remove('is-resizing');commitWidth(width);
            };
            window.addEventListener('pointermove',move);window.addEventListener('pointerup',finish);
            window.addEventListener('pointercancel',finish);window.addEventListener('blur',finish);
          };
          handle.onkeydown=event=>{
            if(!['ArrowLeft','ArrowRight'].includes(event.key))return;
            event.preventDefault();event.stopPropagation();
            commitWidth(Math.max(64,Math.min(4096,Math.round(image.getBoundingClientRect().width)+(event.key==='ArrowLeft'?-20:20))));
          };
          wrapper.classList.add('reading-image');
          if(embed.mask){
            const frame=document.createElement('span');frame.className='reading-image-frame';
            const mask=document.createElement('span');mask.className='reading-image-mask';mask.setAttribute('aria-hidden','true');
            positionBox(mask,embed.mask);
            frame.append(image,mask);wrapper.append(frame);
          }else wrapper.append(image);
          wrapper.append(handle);
          handle.hidden=this.mediaReadOnly;
        }else if(asset.mime.startsWith('audio/')||asset.mime.startsWith('video/')){
          const tag=asset.mime.startsWith('audio/')?'audio':'video';
          let mediaCache=editorMedia.get(view);
          if(!mediaCache){mediaCache=new Map();editorMedia.set(view,mediaCache);}
          let media=mediaCache.get(asset.id);
          if(!media||media.tagName.toLowerCase()!==tag){
            media=document.createElement(tag);media.controls=true;media.preload='metadata';media.src=url;
            if(media instanceof HTMLVideoElement){media.style.width='640px';media.style.aspectRatio='16 / 9';}
            media.onloadedmetadata=()=>view.requestMeasure();
            mediaCache.set(asset.id,media);
            if(mediaCache.size>24)mediaCache.delete(mediaCache.keys().next().value!);
          }
          const expanded=media.dataset.expanded==='1';
          media.controls=expanded;
          if(!expanded){
            const play=document.createElement('button');
            play.type='button';play.className='media-play';play.textContent='▶';play.title=t('播放 / 重播（点开可调进度）');
            play.onclick=event=>{
              event.stopPropagation();
              media!.dataset.expanded='1';media!.controls=true;play.remove();
              const result=media!.play?.();if(result)void result.catch(()=>{});
            };
            wrapper.append(play);
          }
          wrapper.append(media);
          if(this.autoplay){
            media.dataset.autoPlayback='';
            startAutomaticPlayback(media);
          }
        }else{
          const link=document.createElement('a');
          link.textContent=filename;link.href=url;link.download=filename;
          wrapper.append(link);
        }
        view.requestMeasure();
      }).catch(()=>{wrapper.textContent=t('附件载入失败');});
    }
    const math=this.math;
    if(math&&!view.state.readOnly){
      const selectBody=()=>{
        const delimiter=this.value.startsWith('\\')||this.value.startsWith('$$')?2:1;
        view.dispatch({selection:{anchor:math.from+delimiter,head:math.from+this.value.length-delimiter},userEvent:'select.formula'});
        view.focus();
      };
      wrapper.onmousedown=event=>{
        if(event.button===0&&!event.shiftKey&&!event.ctrlKey&&!event.metaKey)event.preventDefault();
      };
      wrapper.onclick=event=>{
        if(event.button!==0||event.shiftKey||event.ctrlKey||event.metaKey)return;
        event.stopPropagation();
        selectBody();
      };
      if(math.block){
        const edit=document.createElement('button');
        edit.type='button';
        edit.className='math-source-button';
        edit.textContent='</>';
        edit.setAttribute('aria-label',t('编辑公式源码'));
        edit.onclick=event=>{event.stopPropagation();selectBody();};
        wrapper.append(edit);
      }
    }
    if(['link','media'].includes(this.type))wrapper.addEventListener('mousedown',event=>event.stopPropagation());
    return wrapper;
  }
  coordsAt(dom:HTMLElement,pos:number){
    if(this.tableFrom===undefined)return null;
    const rows=dom.querySelector('table')?.rows;
    if(!rows?.length)return null;
    const first=pos===0;
    const cells=rows[first?0:rows.length-1].cells;
    const cell=cells[first?0:cells.length-1];
    if(!cell)return null;
    const rect=cell.getBoundingClientRect();
    const viewport=dom.getBoundingClientRect();
    const x=Math.max(viewport.left,Math.min(viewport.right-1,first?rect.left+1:rect.right-1));
    return {left:x,right:x,top:rect.top,bottom:rect.bottom};
  }
  ignoreEvent(event:Event):boolean {
    return ['link','media'].includes(this.type)||this.tableFrom!==undefined;
  }
  destroy(dom:HTMLElement):void {
    discardedWidgets.add(dom);
    if(this.tableFrom!==undefined)destroyRenderedTable(dom);
    for(const media of dom.querySelectorAll('audio,video')){
      const player=media as HTMLMediaElement;player.pause();
    }
    for(const image of dom.querySelectorAll('img'))image.removeAttribute('src');
  }
}

const codeLine=Decoration.line({class:'md-code-line'});
const firstCodeLine=Decoration.line({class:'md-code-line-start'});
const lastCodeLine=Decoration.line({class:'md-code-line-end'});
const hiddenCodeFence=Decoration.replace({});
const hiddenMarkdownMarker=Decoration.replace({});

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

const indentationWidth=4;
function lastIndentGuideColumn(columns:number):number{
  return (Math.ceil(columns/indentationWidth)-1)*indentationWidth;
}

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
        return tr.docChanged||tr.selection||tr.effects.some(effect=>effect.is(redraw)||effect.is(setAttachmentObjects)||effect.is(foldEffect)||effect.is(unfoldEffect)||effect.is(toggleQuoteCallout))
          ||syntaxTree(tr.startState)!==syntaxTree(tr.state)?this.decorations(tr.state):old;
      },
      provide:field=>EditorView.decorations.from(field),
    });
    const extensions=[
      history({newGroupDelay:800}),focusedField,foldedCallouts,this.editability.of(this.modeExtensions()),EditorView.lineWrapping,markdown({base:markdownLanguage,extensions:{
        remove:['IndentedCode'],
        defineNodes:['Highlight','HighlightMark'],
        parseInline:[adjacentMarkup,{name:'SingleStrikethrough',after:'Strikethrough',parse(cx,next,at){
          if(next!==126||cx.char(at-1)===126||cx.char(at+1)===126)return -1;
          const before=cx.slice(at-1,at),after=cx.slice(at+1,at+2);
          return cx.addDelimiter(singleStrikeDelimiter,at,at+1,!/\s|^$/.test(after),!/\s|^$/.test(before));
        }},{name:'Highlight',parse(cx,next,at){
          if(next!==61||cx.char(at+1)!==61||cx.char(at-1)===61||cx.char(at+2)===61)return -1;
          return cx.addDelimiter(highlightDelimiter,at,at+2,!/\s/.test(String.fromCharCode(cx.char(at+2))),!/\s/.test(String.fromCharCode(cx.char(at-1))));
        }}],
      }}),syntaxHighlighting(highlighting),attachmentField.init(()=>initial.objects),codeFolding({placeholderText:'…'}),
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
          const ids=this.anchorIdsAt(event.target);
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
  }


  private leaveFormula(view:EditorView,decorations:DecorationSet,selectionOnly:boolean):boolean{
    const range=view.state.selection.main;
    let end:number|undefined;
    decorations.between(range.from,range.to,(from,to,{spec})=>{
      if(spec.class!=='math-source'||range.from<from||range.to>to)return;
      const start=view.state.sliceDoc(from,from+2);
      const fence=start==='$$'||start.startsWith('\\')?2:1;
      if(selectionOnly&&(range.from!==from+fence||range.to!==to-fence))return;
      if(!selectionOnly&&range.empty&&range.head===to)return;
      end=to;
      return false;
    });
    if(end===undefined)return false;
    view.dispatch({selection:{anchor:end},userEvent:'select.formula'});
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
    const anchor=!cut&&this.options.onCopyHighlight&&state.selection.ranges.length===1&&this.selectedHighlight(from,to);
    const token=anchor?this.options.onCopyHighlight!(anchor):null;
    if(!objects.length&&!token)return false;
    event.preventDefault();
    event.clipboardData.setData('text/plain',text.replaceAll(attachmentCharacter,''));
    event.clipboardData.setData(clipboardAttachmentType,JSON.stringify({text,objects}));
    if(token)event.clipboardData.setData(clipboardHighlightType,token);
    if(cut&&!state.readOnly)this.view.dispatch({changes:{from,to},userEvent:'delete.cut',annotations:isolateHistory.of('full')});
    return true;
  }

  private selectedHighlight(from:number,to:number):string|null{
    if(from===to)return null;
    const document=this.attachmentDocument(),source=projectDocument(document);
    const start=projectedOffset(document.objects,from),end=projectedOffset(document.objects,to);
    const selected=source.slice(start,end),text=selected.trim();
    if(!text)return null;
    const selectedStart=start+selected.indexOf(text);
    const selectedEnd=selectedStart+text.length;
    const matches=this.options.anchors.filter(anchor=>{
      if(!anchor.nodeId||anchor.highlight==='related'||(anchor.section??'question')!==this.options.section||
        this.options.highlights?.[anchor.highlight??'extract']===false)return false;
      return anchorSpans(source,anchor).some(span=>span.start<=selectedStart&&span.end>=selectedEnd);
    });
    return matches.length===1?matches[0].nodeId!:null;
  }

  private pasteObjects(event:ClipboardEvent):boolean{
    if(this.view.state.readOnly)return false;
    const raw=event.clipboardData?.getData(clipboardAttachmentType);
    if(!raw)return false;
    let document:AttachmentDocument;
    try{document=JSON.parse(raw) as AttachmentDocument;}catch{return false;}
    if(!validAttachmentDocument(document))return false;
    event.preventDefault();
    const {from,to}=this.view.state.selection.main;
    const token=event.clipboardData?.getData(clipboardHighlightType);
    if(token&&this.options.onPasteHighlight?.(token,document,this.attachmentDocument(),from,to))return true;
    this.insertDocument(from,to,document);
    return true;
  }

  private decorations(state:EditorState):DecorationSet {
    const text=state.doc.toString(),objects=state.field(attachmentField);
    const tree=syntaxTree(state);
    const sourceMode=this.options.mode==='source';
    const displayState=this.mousePress?.doc===state.doc?this.mousePress:state;
    const editing=!state.readOnly&&displayState.field(focusedField);
    const displayedSelection=displayState.selection.main;
    const head=displayedSelection.head;
    const inside=(from:number,to:number,includeStart=false)=>editing&&displayedSelection.empty&&(includeStart?head>=from:head>from)&&head<=to;
    const touches=(from:number,to:number)=>editing&&!displayedSelection.empty&&displayedSelection.from<to&&displayedSelection.to>from;
    const selectedMarker=touches;
    const result:DecorationRange<Decoration>[]=[];
    const replaced:Array<[number,number]>=[];
    const renderedMath:Array<[number,number]>=[];
    const listMarkerLines=new Set<number>();
    const quoteDepths=new Map<number,number>();
    const overlaps=(from:number,to:number)=>replaced.some(([a,b])=>from<b&&to>a);
    const within=(position:number,names:RegExp)=>{
      for(let syntax=tree.resolveInner(position,1);syntax.parent;syntax=syntax.parent){
        if(names.test(syntax.name))return true;
      }
      return false;
    };
    const inCode=(position:number)=>within(position,/Code|HTMLBlock/);
    const source=this.options.anchors.length?projectDocument({text,objects}):text;
    const placed:Array<{anchor:Anchor;type:string;from:number;to:number}>=[];
    for(const anchor of this.options.anchors){
      if((anchor.section??'question')!==this.options.section)continue;
      const type=anchor.highlight||'extract';
      if(this.options.highlights?.[type]===false)continue;
      const live=anchor.highlight==='related'&&anchor.nodeId
        ?this.liveDirected.get(anchor.nodeId)
        :anchor.nodeId?this.liveRanges.get(anchor.nodeId):undefined;
      const spans=live??anchorSpans(source,anchor);
      for(const span of spans){
        try{
          const from=documentOffset(objects,span.start),to=documentOffset(objects,span.end,true);
          if(to>from&&to<=text.length)placed.push({anchor,type,from,to});
        }catch{}
      }
    }
    const addRich=(from:number,to:number,type:RichWidget['type'],value:string,block=false,showSource=false,object?:AttachmentObject,quotePrefix?:RegExp)=>{
      const formulaStart=type==='math'?from+text.slice(from,to).indexOf(value):from;
      if(overlaps(from,to)||(type!=='media'&&(sourceMode||inCode(formulaStart))))return;
      let math:RichWidget['math'];
      if(type==='math'){
        const fence=value.startsWith('$$')||value.startsWith('\\')?2:1;
        let formula=value.slice(fence,-fence);
        if(quotePrefix)formula=formula.split('\n').map((line,index)=>index?line.replace(quotePrefix,''):line).join('\n');
        math={from:formulaStart,block,formula,quoted:!!quotePrefix,editing:showSource,
          indent:block&&!quotePrefix?countColumn(text.slice(from,formulaStart),state.tabSize):0};
      }
      if(showSource){
        if(math){
          result.push(Decoration.mark({class:'math-source'}).range(formulaStart,formulaStart+value.length));
          for(const token of value.matchAll(/\\[A-Za-z]+|\\[()[\]]|\$\$?|[{}]|\d+(?:\.\d+)?/g)){
            const text=token[0],className=/^\\[A-Za-z]/.test(text)?'math-command':/^\d/.test(text)?'math-number':/[{}]/.test(text)?'math-brace':'md-syntax-marker';
            result.push(Decoration.mark({class:className}).range(math.from+token.index!,math.from+token.index!+text.length));
          }
        }
        if(!math?.block){replaced.push([from,to]);return;}
      }
      const highlighted=math&&!showSource?placed.filter(anchor=>anchor.from<formulaStart+value.length&&anchor.to>formulaStart):[];
      const highlight=highlighted.length?{type:highlighted[0].type,
        ids:highlighted.flatMap(entry=>entry.anchor.nodeId??[]).join(' ')}:undefined;
      const widget=new RichWidget(type,value,this.options.onNavigate,!!this.options.audioAutoplay,
        this.options.onImageContext,object,type==='media'&&state.readOnly,math,highlight,type==='markdown'?from:undefined);
      if(showSource){
        replaced.push([from,to]);
        result.push(Decoration.widget({widget,block:true,side:1}).range(to));
        return;
      }
      result.push(Decoration.replace({widget,block}).range(from,to));
      replaced.push([from,to]);
      if(math)renderedMath.push([from,to]);
    };
    if(!sourceMode)for(const callout of quoteCallouts(state)){
      if(overlaps(callout.from,callout.markerTo))continue;
      const {from,markerTo,headerFrom,bodyFrom,bodyTo,fold}=callout;
      const showSource=inside(headerFrom,bodyFrom,true)||touches(from,markerTo);
      const collapsed=!!fold&&(state.field(foldedCallouts).get(from)??fold==='-');
      result.push(Decoration.line({class:'md-callout-title'}).range(headerFrom));
      const widget=new QuoteCalloutMarker(callout,collapsed,showSource);
      if(showSource){
        if(fold&&bodyTo>bodyFrom)result.push(Decoration.widget({widget,side:-1}).range(from));
        result.push(Decoration.mark({class:'md-syntax-marker'}).range(from,markerTo));
      }else{
        result.push(Decoration.replace({widget}).range(from,markerTo));
        replaced.push([from,markerTo]);
      }
      if(collapsed&&bodyTo>bodyFrom){
        result.push(hiddenCalloutBody.range(bodyFrom,bodyTo));
        replaced.push([bodyFrom,bodyTo]);
      }
    }
    for(const object of objects){
      const {at}=object,line=state.doc.lineAt(at),block=line.text===attachmentCharacter;
      addRich(at,at+1,'media','',block,false,object);
    }
    if(!sourceMode)tree.iterate({enter:node=>{
      if(node.name==='Table'&&!overlaps(node.from,node.to)){
        const quoteDepth=(text.slice(state.doc.lineAt(node.from).from,node.from).match(/>/g)??[]).length;
        const markdown=text.slice(node.from,node.to);
        const quotePrefix=new RegExp('^(?:[ \\t]*>[ \\t]?){'+quoteDepth+'}','gm');
        addRich(node.from,node.to,'markdown',quoteDepth?markdown.replace(quotePrefix,''):markdown,true);
        return false;
      }
    }});
    for(const match of formulaMatches(text)){
      const from=match.index!,to=from+match[0].length;
      if(within(from,/^Link$/))continue;
      const first=state.doc.lineAt(from);
      const display=match[0].startsWith('$$')||match[0].startsWith('\\[');
      const leading=text.slice(first.from,from);
      let quotePrefix:RegExp|undefined;
      if(display&&/^[ \t]*(?:>[ \t]*)+$/.test(leading)&&within(from,/^Blockquote$/)){
        const depth=leading.match(/>/g)!.length;
        const prefix=new RegExp('^(?:[ \t]*>[ \t]?){'+depth+'}');
        if(match[0].split('\n').slice(1).every(line=>prefix.test(line)))quotePrefix=prefix;
      }
      const block=display&&(!leading.trim()||!!quotePrefix);
      const start=block?first.from:from;
      const active=inside(from,block?to:to-1,block)||touches(from,to);
      addRich(start,to,'math',match[0],block,active,undefined,quotePrefix);
    }
    for(const heading of editorHeadings(state)){
      const line=state.doc.lineAt(heading.from);
      const selected=state.selection.ranges.some(range=>!range.empty&&range.from<line.to&&range.to>line.from);
      const control=sourceMode?null:headingFoldControl(state,heading);
      const classes='md-heading-line md-heading-line-'+heading.level+(selected?' md-heading-selected':'')
        +(control?.folded?' md-heading-folded':'');
      result.push(Decoration.line({class:classes}).range(line.from));
      if(control)result.push(Decoration.widget({widget:control,side:-1}).range(line.from));
    }
    if(!sourceMode)tree.iterate({enter:node=>{
      if(node.name==='Escape'&&!overlaps(node.from,node.to)&&text[node.from]==='\\'){
        const show=inside(node.from,node.to,true)||touches(node.from,node.to);
        result.push((show?Decoration.mark({class:'md-syntax-marker'}):hiddenMarkdownMarker).range(node.from,node.from+1));
      }
      if(node.name==='HorizontalRule'&&!inside(node.from,node.to,true)&&!selectedMarker(node.from,node.to)&&!overlaps(node.from,node.to)){
        result.push(Decoration.line({class:'md-rule'}).range(state.doc.lineAt(node.from).from),Decoration.replace({}).range(node.from,node.to));
        return false;
      }
      if(node.name==='Blockquote'){
        const first=state.doc.lineAt(node.from),last=state.doc.lineAt(node.to);
        for(let line=first.number;line<=last.number;line++)quoteDepths.set(line,(quoteDepths.get(line)??0)+1);
      }
      if(node.name==='FencedCode'){
        const block=node.node;
        const [opening,closing]=block.getChildren('CodeMark');
        if(!opening)return false;

        const first=state.doc.lineAt(opening.from),last=state.doc.lineAt(block.to);
        for(let number=first.number;number<=last.number;number++){
          result.push(codeLine.range(state.doc.line(number).from));
        }
        result.push(firstCodeLine.range(first.from),lastCodeLine.range(last.from));

        const active=inside(first.from,last.to,true)||selectedMarker(opening.from,first.to)||
          (!!closing&&selectedMarker(closing.from,last.to));
        if(!active){
          result.push(hiddenCodeFence.range(opening.from,first.to));
          if(closing)result.push(hiddenCodeFence.range(closing.from,last.to));

          const code=block.getChildren('CodeText').map(part=>text.slice(part.from,part.to)).join('');
          const info=block.getChild('CodeInfo');
          const language=info?text.slice(info.from,info.to).split(/\s+/,1)[0]:'';
          result.push(Decoration.widget({widget:new CodeBlockCopy(code,language),side:1}).range(first.to));
        }
        return false;
      }
      if(node.name==='Table'&&replaced.some(([from,to])=>from===node.from&&to===node.to))return false;
      if(node.name==='Link'){
        const markers=node.node.getChildren('LinkMark');
        const [open,close,paren]=markers;
        const target=node.node.getChild('URL');
        if(open&&close&&paren&&target){
          if(text.slice(node.from,node.to).includes('\n')){
            result.push(Decoration.mark({class:'plain-bracket-text'}).range(node.from,node.to));
            return false;
          }
          const address=text.slice(target.from,target.to).replace(/^<|>$/g,'').replace(/\\([()])/g,'$1');
          const url=externalUrl(address);
          if(url&&open.to<close.from&&!overlaps(node.from,node.to)){
            const source=inside(node.from,node.to)||markers.some(mark=>selectedMarker(mark.from,mark.to))||selectedMarker(close.from,node.to);
            result.push(Decoration.mark({class:source?'md-editor-link':'md-editor-link md-editor-link-preview',
              attributes:{'data-editor-link':url}}).range(open.to,close.from));
            if(!source)result.push(hiddenMarkdownMarker.range(open.from,open.to),hiddenMarkdownMarker.range(close.from,node.to));
          }
        }
      }
      if(node.name==='Link'&&!node.node.getChild('URL')&&!overlaps(node.from,node.to)&&text[node.to]!=='('){
        result.push(Decoration.mark({class:'plain-bracket-text'}).range(node.from,node.to));
      }
      if(node.name==='InlineCode'&&!overlaps(node.from,node.to)){
        result.push(Decoration.mark({class:'md-inline-code'}).range(node.from,node.to));
      }
      if(node.name==='Highlight'&&!overlaps(node.from,node.to)){
        result.push(Decoration.mark({class:'md-highlight'}).range(node.from,node.to));
      }
      if(node.name==='Task'){
        const marker=node.node.getChild('TaskMarker'),bullet=node.node.parent?.getChild('ListMark');
        if(marker&&bullet&&!overlaps(bullet.from,marker.to)&&!inside(bullet.from,marker.to,true)&&!selectedMarker(bullet.from,marker.to)){
          const checked=/x/i.test(text[marker.from+1]);
          const widget=new TaskCheckbox(marker.from,checked,state.readOnly);
          result.push(Decoration.replace({widget}).range(bullet.from,marker.to));
          if(checked&&marker.to<node.to)result.push(Decoration.mark({class:'md-task-done'}).range(marker.to,node.to));
        }
      }
      if(node.name==='ListMark'){
        listMarkerLines.add(state.doc.lineAt(node.from).from);
        const item=node.node.parent;
        if(item?.parent?.name==='BulletList'&&!item.getChild('Task')&&!overlaps(node.from,node.to)&&
          !inside(node.from,node.to,true)&&!selectedMarker(node.from,node.to)){
          result.push(Decoration.mark({class:'md-list-bullet'}).range(node.from,node.to));
        }
      }
      if(['HeaderMark','EmphasisMark','CodeMark','HighlightMark','StrikethroughMark','QuoteMark'].includes(node.name)&&!overlaps(node.from,node.to)){
        const parent=node.node.parent||node.node;
        let end=node.to;
        if((node.name==='HeaderMark'||node.name==='QuoteMark')&&text[end]===' ')end++;
        const line=state.doc.lineAt(node.from);
        const show=inside(parent.from,parent.to,true)&&head>=line.from&&head<=line.to||
          touches(Math.max(parent.from,line.from),Math.min(parent.to,line.to));
        const markerClass=node.name==='QuoteMark'?'md-syntax-marker md-quote-marker':'md-syntax-marker';
        result.push((show?Decoration.mark({class:markerClass}):hiddenMarkdownMarker).range(node.from,end));
      }
    }});
    for(const [number,depth] of quoteDepths){
      const line=state.doc.line(number);
      const source=inside(line.from,line.to,true)||touches(line.from,line.to);
      result.push(Decoration.line({class:'md-quote'+(source?' md-quote-source':''),
        attributes:{style:'--md-quote-depth:'+depth}}).range(line.from));
    }
    for(const match of text.matchAll(/\[(?:\.\.\.|…)\]/g)){
      const from=match.index!,to=from+match[0].length;
      if(!overlaps(from,to)&&!inCode(from))result.push(Decoration.mark({class:'plain-cloze-placeholder'}).range(from,to));
    }
    let lineStart=0;
    for(const line of state.doc.iterLines()){
      if(!overlaps(lineStart,lineStart+1)){
        const leading=/^[ \t]+/.exec(line)?.[0];
        if(leading){
          const columns=countColumn(leading,state.tabSize);
          const lastGuide=lastIndentGuideColumn(columns);
          result.push(Decoration.line({class:lastGuide>=0&&!listMarkerLines.has(lineStart)?'md-indent-guide md-wrap-indent':'md-wrap-indent',
            attributes:{style:'--md-indent-size:'+columns+';--md-guide-last-column:'+lastGuide},
          }).range(lineStart));
        }
      }
      lineStart+=line.length+1;
    }
    for(const {anchor,type,from,to} of placed){
      const mark=Decoration.mark({class:'irtree-extracted irtree-extracted-'+type,
        attributes:anchor.nodeId?{'data-anchor-node':anchor.nodeId}:undefined});
      let mathIndex=0;
      for(let line=state.doc.lineAt(from);line.from<to;line=state.doc.line(line.number+1)){
        const start=Math.max(from,line.from),slice=text.slice(start,Math.min(to,line.to));
        const nonblank=slice.trim();
        if(nonblank){
          let cursor=start+slice.length-slice.trimStart().length;
          const end=cursor+nonblank.length;
          while(mathIndex<renderedMath.length&&renderedMath[mathIndex][0]<end){
            const [mathFrom,mathTo]=renderedMath[mathIndex];
            if(mathFrom>cursor)result.push(mark.range(cursor,mathFrom));
            cursor=Math.max(cursor,mathTo);
            if(mathTo>end)break;
            mathIndex++;
          }
          if(cursor<end)result.push(mark.range(cursor,end));
        }
        if(line.to>=to)break;
      }
    }
    return Decoration.set(result,true);
  }

  private anchorIdsAt(target:EventTarget|null):string[]{
    const ids=new Set<string>();
    for(let element=target instanceof HTMLElement?target:target instanceof Element?target.parentElement:null;
      element&&element!==this.view.contentDOM;element=element.parentElement){
      if(element.dataset.anchorNode)ids.add(element.dataset.anchorNode);
      if(element.dataset.anchorNodes)for(const id of element.dataset.anchorNodes.split(' '))ids.add(id);
    }
    return [...ids];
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
  setAnchors(anchors:Anchor[]):void {
    this.options.anchors=anchors;
    this.liveRanges.clear();
    this.liveDirected.clear();
    const source=projectDocument({text:this.view.state.doc.toString(),objects:this.view.state.field(attachmentField)});
    for(const anchor of anchors){
      if(!anchor.nodeId||(anchor.section??'question')!==this.options.section)continue;
      const ranges=anchorSpans(source,anchor);
      if(!ranges.length)continue;
      if(anchor.highlight==='related'){this.liveDirected.set(anchor.nodeId,ranges);continue;}
      this.liveRanges.set(anchor.nodeId,ranges);
    }
    this.view.dispatch({effects:redraw.of()});
  }

  anchorRangesForSave():AnchorRangeUpdate[]{
    const result:AnchorRangeUpdate[]=[];
    for(const [directed,live] of [[false,this.liveRanges],[true,this.liveDirected]] as const){
      for(const [id,ranges] of live)result.push({id,section:this.options.section,directed,ranges});
    }
    return result;
  }

  private trackAnchorChanges(transaction:Transaction):void{
    if(!this.liveRanges.size&&!this.liveDirected.size)return;
    const before=transaction.startState.field(attachmentField),after=transaction.state.field(attachmentField);
    const changes:DocumentChange[]=[];
    transaction.changes.iterChanges((fromA,toA,fromB,toB)=>changes.push({
      fromA:projectedOffset(before,fromA),toA:projectedOffset(before,toA),
      fromB:projectedOffset(after,fromB),toB:projectedOffset(after,toB),
    }));
    const edits:TextAnchorEdit[]=[];
    for(const [directed,live] of [[false,this.liveRanges],[true,this.liveDirected]] as const){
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
