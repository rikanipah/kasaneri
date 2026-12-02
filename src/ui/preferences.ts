import {contextMenuPreferences} from './context-menu-settings';
import {renderSync,SyncPanelState} from '../features/sync';
import {createHint,createSection,preferenceHint} from './preference-kit';
import { getLocale, parseLocale, t } from '../core/i18n';
import { renderHelp } from '../features/help';
import { renderBackup } from '../features/backup';
import {COMMANDS,DAILY_LIMIT_KEYS,REVIEW_KEYS,TRASH_RETENTION_RANGE,shortcutFromEvent,type DailyLimit,type DailyLimitKey,type Shortcuts,type StudySettings,type ReviewSettings} from '../core/settings';
import type {TreeNode,DeckConfiguration,OptimizeResult} from '../core/model';
import type {SettingsConflict} from '../settings/sync';
import type {TrashRequest} from '../data/trash-contracts';
import type {AssetTrashRequest} from '../data/asset-trash-contracts';
import {errorText} from '../core/errors';
import {icon,type IconName} from './icons';

const formatBytes=(value:number)=>value>=1024*1024?(Math.round(value/1024/1024*10)/10)+' MB':value>=1024?Math.round(value/1024)+' KB':value+' B';
async function openAttachmentManager():Promise<void>{
 if(document.querySelector('#attachment-manager'))return;
 const dialog=document.createElement('dialog');dialog.id='attachment-manager';document.body.append(dialog);
 const body=document.createElement('div');body.className='attachment-manager';
 const status=preferenceHint('');status.setAttribute('role','status');status.hidden=true;
 dialog.append(status,body);
 const close=()=>dialog.close(),request:AssetTrashRequest=window.reading.request;
 let busy=false,renderVersion=0;
 const report=(message:string)=>{status.hidden=false;status.textContent=message;};
 const fail=(reason:unknown)=>report(errorText(reason).replace(/^Error invoking remote method 'reading:request': Error: /,''));
 const writeButton=(button:HTMLButtonElement)=>{
  button.dataset.assetWrite='';button.disabled=busy;
 };
 const mutate=async(action:()=>Promise<void>)=>{
  if(busy)return;
  busy=true;status.hidden=true;
  for(const button of body.querySelectorAll<HTMLButtonElement>('[data-asset-write]'))button.disabled=true;
  try{await action();await render();}
  catch(error){fail(error);}
  finally{
   busy=false;
   for(const button of body.querySelectorAll<HTMLButtonElement>('[data-asset-write]'))button.disabled=false;
  }
 };
 const render=async()=>{
  const version=++renderVersion;
  const usage=await request('assetUsage',{limit:200}),trashed=usage.trashedItems;
  if(version!==renderVersion||!dialog.open)return;
  body.replaceChildren();
  const title=document.createElement('h3');title.textContent=t('附件管理');body.append(title);
  const note=document.createElement('p');note.className='preference-hint';
  note.textContent=t('附件 {0} 个 · 占用 {1}；未被正文引用 {2} 个（{3}）；回收站 {4} 个',usage.count,formatBytes(usage.bytes),usage.unused,formatBytes(usage.unusedBytes),trashed.length);
  body.append(note);
  const unusedTitle=document.createElement('h4');unusedTitle.textContent=t('未引用附件');body.append(unusedTitle);
  if(!usage.items.length){const empty=document.createElement('p');empty.className='preference-hint';empty.textContent=t('没有未引用附件。');body.append(empty);}
  else{
   const list=document.createElement('div');list.className='attachment-list';
   for(const item of usage.items){
    const row=document.createElement('div');row.className='attachment-row';
    const name=document.createElement('span');name.textContent=item.filename;name.title=item.filename;
    const size=document.createElement('small');size.textContent=formatBytes(item.size);
    row.append(name,size);list.append(row);
   }
   body.append(list);
   const actions=document.createElement('div');actions.className='dialog-actions';
   const clean=document.createElement('button');clean.type='button';clean.textContent=t('全部移入附件回收站');
   writeButton(clean);
   clean.onclick=()=>{
    if(!confirm(t('把未引用附件移到回收站？可从回收站恢复。')))return;
    void mutate(async()=>{
     const result=await request('assetTrashUnused');
     report(t('已移入回收站 {0} 个（{1}）{2}',result.moved,formatBytes(result.bytes),result.missing?t('，{0} 个文件缺失已跳过',result.missing):''));
    });
   };
   actions.append(clean);body.append(actions);
  }
  const trashTitle=document.createElement('h4');trashTitle.textContent=t('附件回收站');body.append(trashTitle);
  if(!trashed.length){const empty=document.createElement('p');empty.className='preference-hint';empty.textContent=t('回收站是空的。');body.append(empty);}
  else{
   const list=document.createElement('div');list.className='attachment-list';
   for(const item of trashed){
    const row=document.createElement('div');row.className='attachment-row';
    const name=document.createElement('span');name.textContent=item.filename;name.title=item.filename;
    const size=document.createElement('small');size.textContent=formatBytes(item.size);
    const restore=document.createElement('button');restore.type='button';restore.textContent=t('恢复');
    writeButton(restore);
    restore.onclick=()=>void mutate(async()=>{await request('assetRestore',{id:item.id});});
    const purge=document.createElement('button');purge.type='button';purge.textContent=t('彻底删除');
    writeButton(purge);
    purge.onclick=()=>{if(confirm(t('彻底删除这个附件？不可恢复。')))void mutate(async()=>{await request('assetPurge',{id:item.id});});};
    row.append(name,size,restore,purge);list.append(row);
   }
   body.append(list);
  }
  const footer=document.createElement('div');footer.className='dialog-actions';
  const done=document.createElement('button');done.type='button';done.textContent=t('关闭');done.onclick=close;footer.append(done);body.append(footer);
 };
 const unsubscribe=window.reading.onAssetTrashChanged(()=>void render().catch(fail));
 dialog.addEventListener('close',()=>{unsubscribe();dialog.remove();},{once:true});
 dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
 dialog.showModal();
 await render().catch(error=>{
  fail(error);
  const done=document.createElement('button');done.type='button';done.textContent=t('关闭');done.onclick=close;body.append(done);
 });
}

export interface Configuration {settings:StudySettings;shortcuts:Shortcuts;algorithm:string}
export type PreferenceTab='appearance'|'general'|'review'|'reading'|'files'|'sync'|'backup'|'trash'|'shortcuts'|'contextMenu'|'help';
export class PreferencesDialog {
  private dialog=document.createElement('dialog');
  private content=document.createElement('div');
  private draft!:Configuration;
  private tab:PreferenceTab='general';
  private node:TreeNode|null=null;
  private priority:string='';
  private deck:DeckConfiguration|null=null;
  private inherit=true;
  private optimizeResult:OptimizeResult|null=null;
  private optimizeNote='';
  private pendingWeights:number[]|null=null;
  private optimizeBusy=false;
  readonly syncPanel=new SyncPanelState();
  private viewVersion=0;
  private position={x:0,y:0};
  constructor(private apply:(draft:Configuration,node:TreeNode|null,priority:number|null)=>Promise<Configuration>,
    private applyDeck:(id:string,overrides:Partial<ReviewSettings>|null)=>Promise<DeckConfiguration>,
    private openConflicts:()=>void,
    private applyPriority:(node:TreeNode,priority:number|null)=>Promise<void>){
    this.dialog.id='preferences';this.content.className='preference-content';this.dialog.append(this.content);document.body.append(this.dialog);
    try{
      const saved=JSON.parse(localStorage.getItem('preferencesSize')||'null') as {width:number;height:number}|null;
      if(saved&&saved.width>360&&saved.height>320){this.dialog.style.width=saved.width+'px';this.dialog.style.height=saved.height+'px';}
    }catch{}
    window.addEventListener('resize',()=>{if(this.dialog.open)this.moveDialog(this.position);});
    let timer:ReturnType<typeof setTimeout>|undefined;
    new ResizeObserver(()=>{
      if(!this.dialog.open)return;
      const width=Math.round(this.dialog.getBoundingClientRect().width),height=Math.round(this.dialog.getBoundingClientRect().height);
      if(timer)clearTimeout(timer);
      timer=setTimeout(()=>{try{localStorage.setItem('preferencesSize',JSON.stringify({width,height}));}catch{}},500);
    }).observe(this.dialog);
  }
  private moveDialog(position:{x:number;y:number}){
    const {width,height}=this.dialog.getBoundingClientRect();
    this.position={
      x:Math.max(0,Math.min(Math.round(position.x),innerWidth-width)),
      y:Math.max(0,Math.min(Math.round(position.y),innerHeight-height)),
    };
    this.dialog.style.left=this.position.x+'px';this.dialog.style.top=this.position.y+'px';
  }
  private placeDialog(){
    const rect=this.dialog.getBoundingClientRect();
    let position={x:(innerWidth-rect.width)/2,y:(innerHeight-rect.height)/2};
    try{
      const saved=JSON.parse(localStorage.getItem('preferencesPosition')||'null');
      if(Number.isFinite(saved?.x)&&Number.isFinite(saved?.y))position=saved;
    }catch{}
    this.moveDialog(position);
  }
  open(tab:PreferenceTab,configuration:Configuration,node:TreeNode|null){
    const version=++this.viewVersion;
    if(this.dialog.open){this.dialog.close();}
    this.draft=structuredClone(configuration);this.tab=tab;this.node=node;this.priority=node?.priority?.toString()??'';this.deck=null;
    this.optimizeResult=null;this.optimizeNote='';this.pendingWeights=null;this.optimizeBusy=false;
    const show=()=>{
      if(version!==this.viewVersion)return;
      this.render();this.dialog.showModal();this.placeDialog();
    };
    if(tab==='sync')void this.loadSync(version).then(show);
    else show();
  }
  openDeck(deck:DeckConfiguration,configuration:Configuration,node:TreeNode){
    this.viewVersion++;
    if(this.dialog.open)this.dialog.close();
    this.draft=structuredClone(configuration);this.deck=structuredClone(deck);this.tab='general';
    this.inherit=false;this.node=node;this.priority=node.priority?.toString()??'';
    this.optimizeResult=null;this.optimizeNote='';this.pendingWeights=null;this.optimizeBusy=false;
    this.render();this.dialog.showModal();this.placeDialog();
  }
  private render(){
    const error=document.createElement('p');error.className='preference-error';error.hidden=true;error.setAttribute('role','alert');
    let commit=async()=>{};
    const SHELL:Array<[string,string,PreferenceTab[]]>=this.deck?[[t('设置'),'',['general','review','reading']]]:[
      [t('选项'),'',['appearance','general','review','reading','files','sync','backup','trash']],
      [t('其它'),'',['shortcuts','contextMenu','help']],
    ];
    const LABELS:{[key in PreferenceTab]:string}={appearance:t('外观'),general:t('常规'),review:t(this.deck?'复习设置':'默认复习'),reading:t(this.deck?'待办设置':'默认待办'),files:t('文件管理'),sync:t('同步'),backup:t('备份'),trash:t('垃圾桶'),shortcuts:t('快捷键'),contextMenu:t('右键菜单'),help:t('帮助与说明')};
    const title=document.createElement('h3');title.textContent=this.deck?t('设置')+' · '+this.deck.title:t('设置');
    const nav=document.createElement('nav');nav.className='preference-nav';
    const search=document.createElement('input');search.type='search';search.placeholder=t('搜索设置…');search.className='preference-search';
    search.setAttribute('aria-label',t('搜索设置'));
    const navList=document.createElement('div');
    for(const [groupName,,keys] of SHELL){
      const group=document.createElement('div');group.className='preference-nav-group';
      group.append(Object.assign(document.createElement('p'),{className:'preference-nav-heading',textContent:groupName}));
      for(const key of keys){
        const button=document.createElement('button');button.dataset.tab=key;button.className='preference-nav-item';
        button.textContent=LABELS[key];button.classList.toggle('is-active',key===this.tab);
        button.onclick=()=>{
          const version=++this.viewVersion;
          if(key===this.tab&&(key!=='sync'||this.syncPanel.status))return;
          const show=()=>{
            if(version!==this.viewVersion||!this.dialog.open)return;
            this.collect();this.tab=key;this.render();
          };
          if(key==='sync')void this.loadSync(version).then(show);
          else show();
        };
        group.append(button);
      }
      navList.append(group);
    }
    search.oninput=()=>{const keyword=search.value.trim();
      for(const item of navList.querySelectorAll<HTMLButtonElement>('.preference-nav-item'))
        item.hidden=!!keyword&&!item.textContent!.includes(keyword);};
    nav.append(search,navList);
    const body=document.createElement('div');body.className='preference-body';
    const close=document.createElement('button');close.className='preference-close';close.type='button';
    close.textContent='×';close.setAttribute('aria-label',t('关闭设置'));close.title=t('关闭（Esc）');
    close.onclick=()=>this.dialog.close();
    const main=document.createElement('div');main.className='preference-main';
    const header=document.createElement('div');header.className='preference-header';
    header.append(title);
    main.append(header,close,body);
    header.style.cursor='move';
    header.addEventListener('pointerdown',event=>{
      if((event.target as HTMLElement).closest('button'))return;
      event.preventDefault();
      const rect=this.dialog.getBoundingClientRect();
      const start={x:event.clientX,y:event.clientY,left:rect.left,top:rect.top};
      const move=(moveEvent:PointerEvent)=>{
        this.moveDialog({x:start.left+moveEvent.clientX-start.x,y:start.top+moveEvent.clientY-start.y});
      };
      const stop=()=>{
        window.removeEventListener('pointermove',move);
        window.removeEventListener('pointerup',stop);
        window.removeEventListener('pointercancel',stop);
        try{localStorage.setItem('preferencesPosition',JSON.stringify(this.position));}catch{}
      };
      window.addEventListener('pointermove',move);
      window.addEventListener('pointerup',stop);
      window.addEventListener('pointercancel',stop);
    });
    let currentCard:HTMLElement|null=null;
    if(!this.deck&&this.tab==='shortcuts'){
      body.append(preferenceHint(t('点击输入框后按下组合键。复习评价键只在对应卡片中生效，文字编辑时保留正常输入。')));
      for(const command of COMMANDS){
        const row=document.createElement('label');row.className='shortcut-row';
        const name=document.createElement('span');name.textContent=t(command.name);
        const input=document.createElement('input');input.readOnly=true;input.value=this.draft.shortcuts[command.id];input.placeholder=t('未绑定');
        input.setAttribute('aria-label',t('{0}快捷键',t(command.name)));input.dataset.command=command.id;
        input.onkeydown=event=>{
          if(event.key==='Tab')return;
          event.preventDefault();event.stopPropagation();if(event.key==='Escape'){input.blur();return;}
          if((event.key==='Backspace'||event.key==='Delete')&&!event.ctrlKey&&!event.altKey&&!event.metaKey){input.value='';this.draft.shortcuts[command.id]='';return;}
          const value=shortcutFromEvent(event);if(value){input.value=value;this.draft.shortcuts[command.id]=value;}
        };
        input.onblur=()=>void commit();
        const clear=document.createElement('button');clear.type='button';clear.textContent=t('清除');clear.onclick=event=>{event.preventDefault();input.value='';this.draft.shortcuts[command.id]='';void commit();};
        row.append(name,input,clear);body.append(row);
      }
    }else{
    const section=createSection(()=>body,card=>{currentCard=card;});
      const field=(label:string,key:keyof StudySettings,type:'number'|'select'|'checkbox'|'text',options?:Array<[string,string]>,limits?:[number,number,number])=>{
        if(this.deck&&this.inherit)return;
        const row=document.createElement('label');row.className='setting-row';const text=document.createElement('span');text.textContent=label;
        const input=type==='select'?document.createElement('select'):document.createElement('input');input.dataset.setting=key;input.setAttribute('aria-label',label);
        const value=this.deck?(this.inherit?this.deck.inherited:this.deck.effective)[key as keyof ReviewSettings]:this.draft.settings[key];
        if(input instanceof HTMLSelectElement){for(const [value,name] of options||[]){const item=document.createElement('option');item.value=value;item.textContent=name;input.append(item);}input.value=String(value);}
        else{input.type=type==='text'?'text':type;input.value=String(value??'');if(type==='checkbox')input.checked=!!value;
          if(limits){input.min=String(limits[0]);input.max=String(limits[1]);input.step=String(limits[2]);}}
        input.disabled=!!this.deck&&this.inherit;
        input.addEventListener('change',()=>{void commit();if(key==='enableShortTerm')this.render();});
        row.append(text,input);(currentCard||body).append(row);
      };
      const limitField=(label:string,key:DailyLimitKey)=>{
        const row=document.createElement('div');row.className='setting-row';
        const text=document.createElement('span');text.textContent=label;
        const control=document.createElement('span');control.className='daily-limit-control';
        const mode=document.createElement('select');mode.dataset.dailyLimit=key;mode.setAttribute('aria-label',label);
        if(this.deck){
          const inherited=this.deck.inherited[key];
          mode.add(new Option(t('继承（{0}）',inherited===null?t('不限'):inherited),'inherit'));
        }
        mode.add(new Option(t('不限'),'unlimited'));
        mode.add(new Option(t('指定张数'),'count'));
        const value=this.deck?this.deck.overrides?.[key]:this.draft.settings[key];
        mode.value=value===undefined?'inherit':value===null?'unlimited':'count';
        const count=document.createElement('input');count.dataset.dailyLimitCount='';count.type='number';
        count.min='0';count.max='10000';count.step='1';count.required=true;
        count.value=String(value??0);count.hidden=mode.value!=='count';count.setAttribute('aria-label',t('{0} · 张数',label));
        mode.onchange=()=>{count.hidden=mode.value!=='count';if(!count.hidden)count.focus();void commit();};
        count.onchange=()=>void commit();
        control.append(mode,count);row.append(text,control);(currentCard||body).append(row);
      };
      const hint=createHint(()=>currentCard||body);
      if(this.deck&&this.tab==='review'){
        hint(t('牌组：{0}。自定义复习参数后，未单独设定的参数使用全局默认值。',this.deck.path));
      }
      if(this.deck&&this.tab==='general'){
        section(t('常规'));
        hint(t('文件夹路径 · {0}',this.deck.path));
      }else if(this.deck&&this.tab==='reading'){
        const group=section(t('待办设置'));
        limitField(t('每天最多待办'),'readingPerDay');
        hint(t('0 张不出卡。子牌组仍受各级父牌组的剩余额度限制。'));
        const row=document.createElement('label');row.className='setting-row';
        const label=document.createElement('span');label.textContent=t('待办优先级');
        const select=document.createElement('select');select.id='node-priority';
        select.add(new Option(t('继承父级／默认'),''));
        select.add(new Option(t('0 · 优先处理'),'0'));
        for(let priority=1;priority<=9;priority++)select.add(new Option(String(priority),String(priority)));
        select.value=this.priority;select.onchange=()=>void commit();
        row.append(label,select);group.append(row);
        hint(t('文件夹的待办优先级供下级项目继承。'));
      }else if((this.deck&&!this.inherit)||(!this.deck&&this.tab==='review')){
        if(!this.deck){
          section(t('回答按钮'));
          field(t('显示「困难」'),'showHardRating','checkbox');
          field(t('显示「简单」'),'showEasyRating','checkbox');
        }
        const profile=this.deck?(this.inherit?this.deck.inherited:this.deck.effective):this.draft.settings;
        const stepField=(label:string,key:'learningSteps'|'relearningSteps')=>{
          if(this.deck&&this.inherit)return;
          const row=document.createElement('label');row.className='setting-row short-term-step';
          const text=document.createElement('span');text.textContent=label;
          const input=document.createElement('input');input.dataset.memory=key;input.setAttribute('aria-label',label);
          input.disabled=(!!this.deck&&this.inherit)||!profile.enableShortTerm;
          input.value=(profile[key]||[]).join(' ');
          input.placeholder=t('例如：1m 10m（可写 s/m/h/d）');
          row.append(text,input);(currentCard||body).append(row);
        };
        section(t('新卡片'));
        stepField(t('初学间隔'),'learningSteps');
        if(!this.deck){
          field(t('新卡片插入位置'),'newOrder','select',[['position',t('顺序插入（旧卡片在前）')],['random',t('随机排列')]]);
          hint(t('初学间隔里每一步到点后会再出现，走完才转成复习卡。'));
        }
        section(t('每日上限'));
        limitField(t('每天最多新卡'),'newPerDay');
        limitField(t('每天最多复习'),'reviewPerDay');
        if(!this.deck){
          field(t('待办和记忆的学习日'),'dayStartHour','number',undefined,[0,23,1]);
          hint(t('「新的一天」默认凌晨 4 点：每日上限从这里重新计数，搁置也是挪到下一个这个时间点。'));
          hint(t('0 张不出新卡或复习卡。已进入短期学习或重学的卡片不占用这两种额度。'));
        }else hint(t('0 张不出卡。子牌组仍受各级父牌组的剩余额度限制。'));
        section(t('遗忘'));
        stepField(t('重学间隔'),'relearningSteps');
        field(t('学习提前限制（分钟，0 关闭）'),'learnAheadMinutes','number',undefined,[0,1440,1]);
        field(t('新卡不受复习上限影响'),'newCardsIgnoreReviewLimit','checkbox');
        field(t('新卡收集顺序'),'newCardGatherOrder','select',[['position',t('按位置（默认）')],['deck',t('按目录')],['deckThenRandom',t('按目录，组内当天随机')],['lowest',t('位置最前的先')],['highest',t('位置最后的先')],['random',t('随机（当天稳定）')]]);
        field(t('按目录分散出卡'),'directoryDispersion','checkbox');
        field(t('仅今日追加新卡额度'),'todayExtraNew','number',undefined,[0,9999,1]);
        field(t('仅今日追加复习额度'),'todayExtraReview','number',undefined,[0,9999,1]);
        field(t('跨日学习与复习的混合'),'interdayLearningMix','select',[['mixed',t('与复习混合（默认）')],['after',t('复习之后')],['before',t('复习之前')]]);
        hint(t('学习中（红色）的卡片在到期前这么多分钟内可以直接学，默认 20 分钟；填 0 表示必须等到点。'))
        field(t('记忆难点（leech）阈值'),'leechThreshold','number',undefined,[0,1000000,1]);
        field(t('记忆难点（leech）处理'),'leechAction','select',[['suspend',t('暂停卡片并添加 leech 标签')],['tag',t('只加 leech 标签')]]);
        field(t('搁置新的关联卡片到次日'),'buryNew','checkbox');
        field(t('搁置待复习的关联卡片到次日'),'buryReview','checkbox');
        field(t('搁置跨日学习中的关联卡片到次日'),'buryLearning','checkbox');
        hint(t('关联卡片＝记忆树里与这张卡相连的父/子检测卡。有子卡被搁置时父卡会一起搁置，其它没被搁置的子卡不受影响；搁置只是挪到明天零点，不改记忆状态。'));
        section(t('先修解锁'));
        field(t('记忆先修间隔（天）'),'prerequisiteReviewDays','number',undefined,[1,36500,1]);
        field(t('待办先修间隔（天）'),'prerequisiteReadingDays','number',undefined,[1,36500,1]);
        if(!this.deck){
          hint(t('忘记次数达到阈值就按上面的方式处理；阈值 0 表示不判定。默认 8 次。'));
          section(t('展示顺序'));
          field(t('新学/复习的先后顺序'),'newReviewOrder','select',[['mixed',t('学新与复习混合（默认）')],['newFirst',t('新卡先出')],['reviewFirst',t('复习先出')]]);
          field(t('复习卡片排列顺序'),'reviewOrder','select',[
            ['forgetting',t('最容易忘的先（默认）')],['relative',t('相对超期（已过天数/计划间隔）')],
            ['intervals',t('按间隔（短的先）')],['intervalsDesc',t('按间隔（长的先）')],
            ['ease',t('按难度（难的先）')],['easeDesc',t('按难度（易的先）')],
            ['retrievability',t('按可提取度（低的先）')],['retrievabilityDesc',t('按可提取度（高的先）')],
            ['due',t('按到期日期')],['dueThenDeck',t('按到期日期，再按目录')],['deckThenDue',t('按目录，再按到期日期')],
            ['added',t('按添加顺序（旧的先）')],['addedDesc',t('按添加顺序（新的先）')],
            ['random',t('随机排列卡片')]]);
          hint(t('学习/重学的卡片永远排在最前；「按到期日期」只影响复习卡的先后。'));
        }
        const reviewGroup=section('FSRS');
        if(!this.deck)hint(t('牌组默认使用这里的参数。可右键文件夹单独调整。'));
        field(t('FSRS 模型'),'fsrsVersion','select',[['FSRS-6',t('FSRS-6（默认，与 Anki 一致）')],['FSRS-7',t('FSRS-7（实验性，默认权重未冻结）')]]);
        field(t('目标记忆率'),'desiredRetention','number',undefined,[.7,.99,.01]);
        field(t('最长复习间隔（天）'),'maximumInterval','number',undefined,[1,36500,1]);
        field(t('启用短期学习步骤'),'enableShortTerm','checkbox');
        if(this.deck)hint(t('此开关只影响当前牌组。未单独设置时使用全局默认值。'));
        hint(t('默认启用：新卡按「初学间隔」按分钟再出现，走完才转成复习卡；关闭后新卡第一次回答就直接转成复习卡。关闭不会重置已有记忆状态。'));
        field(t('更改参数后重新计算到期日'),'rescheduleOnChange','checkbox');
        hint(t('Anki 的「更改时将卡片重新排程」。打开后，保存 FSRS 参数会按新参数重算复习卡的到期日（不改记忆状态）；默认关闭。'));
        if(!this.deck){
          section(t('负载均衡'));
          field(t('启用负载均衡'),'loadBalance','checkbox');
          hint(t('复习卡的下次到期日会在 fuzz 区间内按「到期量少」加权挑一天，把未来每天的到期量摊平；间隔超过 90 天的卡片不参与。这只影响下次到期日，不改变今天已到期的卡和今天的出卡顺序。'));
        }
        const weightsRow=document.createElement('label');weightsRow.className='setting-row parameter-row';
        if(this.deck&&this.inherit)weightsRow.hidden=true;
        const weightsText=document.createElement('span');weightsText.textContent=t('FSRS 参数');
        const weightsInput=document.createElement('textarea');weightsInput.dataset.memory='fsrsWeights';weightsInput.setAttribute('aria-label',t('FSRS 参数'));
        weightsInput.disabled=!!this.deck&&this.inherit;
        weightsInput.value=(profile.fsrsWeights||[]).join(', ');
        weightsInput.placeholder=t('留空使用所选模型的默认参数');
        if(this.pendingWeights){weightsInput.value=this.pendingWeights.join(', ');this.pendingWeights=null;}
        weightsRow.append(weightsText,weightsInput);(currentCard||body).append(weightsRow);
        hint(t('参数沿用导入值，也可手动粘贴。切换模型时，可清空参数以使用该模型默认值；修改设置不重置已学进度。'));
        const optimizeRow=document.createElement('div');optimizeRow.className='preference-optimize';
        const progress=document.createElement('div');progress.className='progress is-indeterminate';
        progress.hidden=true;const progressFill=document.createElement('span');progress.append(progressFill);
        const hideProgress=()=>{progress.hidden=true;progress.classList.add('is-indeterminate');progressFill.style.width='';};
        const runOptimize=()=>void (async()=>{
          if(this.optimizeBusy)return;
          this.optimizeBusy=true;this.optimizeResult=null;
          let seconds=0,timer:ReturnType<typeof setInterval>|undefined;
          try{
            try{this.collect();}
            catch(reason){this.optimizeNote=t('无法开始优化：{0}',(reason instanceof Error?reason.message:String(reason)));return;}
            this.optimizeNote=t('正在用全部符合条件的记录优化参数…');
            this.render();
            const live=document.querySelector('#preferences .progress') as HTMLElement|null;
            if(live)live.hidden=false;
            timer=setInterval(()=>{seconds++;
              const note=document.querySelector('#preferences .preference-optimize .preference-hint');
              if(note)note.textContent=t('正在本地计算参数优化… 已用 {0} 秒',seconds);},1000);
            try{
              const profile2=this.deck?(this.inherit?this.deck.inherited:this.deck.effective):this.draft.settings;
              this.optimizeResult=await window.reading.request<OptimizeResult>('optimizeDeck',{
                folderId:this.deck?this.deck.folderId:null,modelVersion:profile2.fsrsVersion,enableShortTerm:profile2.enableShortTerm,
                currentWeights:profile2.fsrsWeights?.length?profile2.fsrsWeights:null,evaluate:false});
              this.optimizeNote=t('输入 {0} 张卡、{1} 条评价，生成 {2} 个训练样本。耗时 {3} 秒。点「填入优化参数」应用结果。',this.optimizeResult.cardCount,this.optimizeResult.reviewCount,this.optimizeResult.trainingItemCount,(this.optimizeResult.durationMs/1000).toFixed(1));
            }catch(reason){this.optimizeNote=reason instanceof Error?reason.message:String(reason);}
          }finally{if(timer)clearInterval(timer);this.optimizeBusy=false;hideProgress();this.render();}
        })();
        const runRetention=()=>void (async()=>{
          if(this.optimizeBusy)return;
          this.optimizeBusy=true;
          try{
            this.optimizeNote=t('正在统计记忆保留率…');this.render();
            try{
              const report=await window.reading.request<any>('retentionReport',{folderId:this.deck?this.deck.folderId:null});
              const pct=(row:any)=>row.total?(row.rate*100).toFixed(1)+'%（'+row.pass+'/'+row.total+'）':'—';
              const lines=[t('总通过率：{0}',pct(report.overall))]
                .concat([t('欠熟练（难度>5）：{0}',pct(report.byDifficulty.hard)),t('已熟练（难度≤5）：{0}',pct(report.byDifficulty.easy))])
                .concat(report.byInterval?[t('年轻卡（间隔<21 天）：{0}',pct(report.byInterval.young)),t('成熟卡（间隔≥21 天）：{0}',pct(report.byInterval.mature))]:[])
                .concat(report.periods.map((row:any)=>row.label+'：'+pct(row)));
              this.optimizeNote=t('记忆保留率（只计间隔≥1天的复习，{0} ms）——{1}',report.durationMs,lines.join('；'));
            }catch(reason){this.optimizeNote=reason instanceof Error?reason.message:String(reason);}
          }finally{this.optimizeBusy=false;this.render();}
        })();
        const optimizeButton=document.createElement('button');optimizeButton.type='button';
        optimizeButton.textContent=this.deck?t('一键优化本牌组参数'):t('一键优化参数（实验性）');
        optimizeButton.disabled=this.optimizeBusy;
        optimizeButton.onclick=()=>runOptimize();
        const evaluateButton=document.createElement('button');evaluateButton.type='button';evaluateButton.textContent=t('测算留存度');evaluateButton.disabled=this.optimizeBusy;
        evaluateButton.onclick=()=>runRetention();
        const optimizeStatus=preferenceHint(this.optimizeNote||(this.deck
          ?t('根据本牌组（含子牌组）的复习历史训练参数（完整历史，本地计算）；结果只作预览，保存后才生效。其他牌组不受影响。')
          :t('根据全部牌组的复习历史训练全局默认参数（完整历史，本地计算）；保存后生效。留存度为即时统计。')));
        const simulate=document.createElement('button');simulate.type='button';simulate.textContent=t('模拟复习工作量');simulate.disabled=this.optimizeBusy;
        simulate.onclick=async()=>{
          simulate.disabled=true;
          optimizeStatus.textContent=t('正在模拟未来 30 天…');
          try{
            const report=await window.reading.request<{cards:number;days:number;historyCount:number;results:{retention:number;total:number;peak:number}[]}>('simulateWorkload',{folderId:this.deck?.folderId});
            const ratings=report.historyCount?t('按 {0} 条历史评价的比例抽样',report.historyCount):t('暂无历史，按每次答「良好」估算');
            optimizeStatus.textContent=t('{0} 张卡 · {1}。沿用首次到期日，每天处理到期卡，忽略分钟步骤。{2}',report.cards,ratings,report.results.map(row=>
              t('{0}% 平均 {1} 次/日，峰值 {2}',Math.round(row.retention*100),(row.total/report.days).toFixed(1),row.peak)).join(t('；')));
          }catch(error){optimizeStatus.textContent=String(error);}
          finally{simulate.disabled=false;}
        };
        optimizeRow.append(optimizeButton,evaluateButton,simulate,progress,optimizeStatus);
        if(!this.deck){
          const globalRow=document.createElement('div');globalRow.className='preference-optimize';
          const globalButton=document.createElement('button');globalButton.type='button';
          globalButton.textContent=t('一键全局优化（逐个牌组）');globalButton.disabled=this.optimizeBusy;
          globalButton.onclick=()=>void (async()=>{
            if(this.optimizeBusy)return;
            if(!window.confirm(t('将对每个有复习记录的牌组分别训练并写入该牌组的参数（各牌组参数互不影响）。可能耗时数分钟，继续？')))return;
            this.optimizeBusy=true;this.optimizeNote=t('正在读取牌组清单…');this.render();
            try{
              const decks=await window.reading.request<Array<{folderId:string;title:string;count:number}>>('optimizeDeckList');
              if(!decks.length)throw Error(t('没有复习记录达到训练要求的牌组。'));
              const bar=document.querySelector('#preferences .progress') as HTMLElement|null;
              const fill=bar?.querySelector('span') as HTMLElement|null;
              if(bar&&fill){bar.hidden=false;bar.classList.remove('is-indeterminate');fill.style.width='0%';}
              const done:any[]=[];const failed:any[]=[];
              for(let index=0;index<decks.length;index++){
                const deck=decks[index];
                this.optimizeNote=t('正在优化 {0}/{1}：{2}（{3} 条）…',(index+1),decks.length,deck.title,deck.count);
                const note=document.querySelector('#preferences .preference-optimize .preference-hint');
                if(note)note.textContent=this.optimizeNote;
                try{
                  const result=await window.reading.request<OptimizeResult>('optimizeDeckApply',{folderId:deck.folderId});
                  done.push({title:deck.title,reviewCount:result.reviewCount,durationMs:result.durationMs});
                }catch(reason){failed.push({title:deck.title,error:reason instanceof Error?reason.message:String(reason)});}
                if(fill)fill.style.width=Math.round((index+1)/decks.length*100)+'%';
              }
              this.optimizeNote=t('全局优化完成：')+done.length+'/'+decks.length+t(' 个牌组已各自训练并写入')
                +(failed.length?t('；失败 ')+failed.length+t(' 个：')+failed.map(item=>item.title+'（'+item.error+'）').join('、'):'')
                +'。'+done.map(item=>t('{0}（{1} 条 / {2} 秒）',item.title,item.reviewCount,(item.durationMs/1000).toFixed(1))).join('；');
            }catch(reason){this.optimizeNote=reason instanceof Error?reason.message:String(reason);}
            finally{this.optimizeBusy=false;hideProgress();this.render();}
          })();
          const globalNote=preferenceHint(t('按各牌组当前的 FSRS 模型分别训练并保存参数。每组使用本级卡片的全部可用复习记录。'));
          globalRow.append(globalButton,globalNote);optimizeRow.append(globalRow);
        }
        if(this.optimizeResult){
          const fillButton=document.createElement('button');fillButton.type='button';fillButton.textContent=t('填入优化参数');
          fillButton.onclick=()=>{
            if(!this.optimizeResult)return;
            try{this.collect();}
            catch(reason){this.optimizeNote=t('无法填入参数：{0}',(reason instanceof Error?reason.message:String(reason)));this.render();return;}
            if(this.deck&&this.inherit){this.inherit=false;this.deck.effective={...this.deck.inherited};}
            this.pendingWeights=this.optimizeResult.weights;
            this.optimizeNote=t('已填入优化参数，检查后点“保存设置”生效（保存前不影响现有复习排程）。');
            this.render();
          };
          optimizeRow.append(fillButton);
        }
        reviewGroup.append(optimizeRow);
      }else if(this.tab==='appearance'){
        section(t('主题'));
        hint(t('界面固定深色主题（浅色主题已归档）。'));
        section(t('文字'));
        field(t('正文字号'),'fontSize','number',undefined,[10,48,1]);
        hint(t('工作区正文与卡片内容的字号（10–48px）。Ctrl+滚轮也能临时缩放。'));
        const custom=section(t('自定义样式'));
        const cssArea=document.createElement('textarea');
        cssArea.className='preference-css';cssArea.spellcheck=false;
        cssArea.placeholder=':root { --accent:#e07a5f; --background-primary:#fffdf8; }';
        cssArea.value=this.draft.settings.customCss||'';
        cssArea.oninput=()=>{this.draft.settings.customCss=cssArea.value;};
        custom.append(cssArea);
        hint(t('写标准 CSS（变量、选择器都行），保存后立即生效，留空表示不用。常用变量：--accent / --background-primary / --border / --text-normal。'));
      }else if(this.tab==='general'){
        const languageSection=section(t('语言'));
        const languageRow=document.createElement('label');languageRow.className='setting-row';
        const languageLabel=document.createElement('span');languageLabel.textContent=t('界面语言');
        const languageSelect=document.createElement('select');languageSelect.id='interface-language';
        languageSelect.add(new Option(t('简体中文'),'zh-CN'));
        languageSelect.add(new Option('English','en'));
        languageSelect.value=getLocale();
        const languageNote=preferenceHint('');
        languageNote.setAttribute('role','status');
        const updateLanguageNote=()=>{
          languageNote.textContent=languageSelect.value===getLocale()?'':t('已保存。重新打开 Kasaneri 后应用新语言。');
        };
        languageSelect.disabled=true;
        void window.reading.getLanguage().then(value=>{
          languageSelect.value=value;updateLanguageNote();
        }).catch(reason=>{languageNote.textContent=String(reason);}).finally(()=>{languageSelect.disabled=false;});
        languageSelect.onchange=async()=>{
          const locale=parseLocale(languageSelect.value);
          if(!locale)return;
          languageSelect.disabled=true;
          try{
            await window.reading.setLanguage(locale);
            updateLanguageNote();
          }catch(reason){
            languageSelect.value=await window.reading.getLanguage().catch(()=>getLocale());
            languageNote.textContent=String(reason);
          }finally{languageSelect.disabled=false;}
        };
        languageRow.append(languageLabel,languageSelect);languageSection.append(languageRow,languageNote);
        hint(t('语言偏好保存在本机，适用于所有窗口。'));

        section(t('目录'));field(t('默认文件夹名称'),'defaultFolderName','text');
        hint(t('资料库没有任何文件夹时自动创建这个文件夹；旧库的「未归类」会改成这里的名字。也可以直接在目录树里 F2 改。'));
        section(t('媒体'));field(t('音频自动播放'),'audioAutoplay','checkbox');
        hint(t('打开后，正文/卡片里的音频与视频会一出现就自动播放；关闭时需手动点播放。'));
        section(t('删除'));field(t('删除前弹确认框'),'confirmDelete','checkbox');
        hint(t('默认关闭：点「删除卡片 / 删除文件夹」直接进垃圾桶。打开后每次删除都先问一次。两种方式都能用 Ctrl+Z 撤销，或到垃圾桶恢复。'));
        const functions=section(t('功能栏'));
        const descriptions:Array<[IconName,string]>=[['panel-right-close',t('目录树 · 展开或收起右侧目录')],['play',t('复习 · 统一复习全部牌组的检测卡')],['book-open',t('待办 · 按优先级阅读主题与提取')],['panels-top-left',t('浏览卡片 · 筛选并编辑卡片')],['keyboard',t('快捷键 · 修改操作组合键')],['settings',t('设置 · 外观、复习与待办设置')]];
        for(const [name,text] of descriptions){const row=document.createElement('div');row.className='function-description';const graphic=document.createElement('span');graphic.innerHTML=icon(name);const description=document.createElement('span');description.textContent=text;row.append(graphic,description);functions.append(row);}
        hint(t('目录标题右侧的黄色、绿色、蓝色按钮分别筛选主题、提取和检测卡。可叠加；全部关闭时显示全部。'));
        const dataGroup=section(t('数据'));
        const dataRow=document.createElement('div');dataRow.className='preference-optimize';
        const assetButton=document.createElement('button');assetButton.type='button';assetButton.textContent=t('附件管理…');
        assetButton.onclick=()=>void openAttachmentManager();
        const assetOpen=document.createElement('button');assetOpen.type='button';assetOpen.textContent=t('打开附件目录');
        assetOpen.onclick=()=>void window.reading.request('assetUsage').then((usage:any)=>window.reading.request('openPath',{path:usage.dir}));
        dataRow.append(assetButton,assetOpen);
        const dataNote=preferenceHint('');
        const exportButton=document.createElement('button');exportButton.type='button';exportButton.textContent=t('导出快照…');
        exportButton.onclick=()=>void (async()=>{exportButton.disabled=true;try{const result=await window.reading.exportSnapshot();dataNote.textContent=result.cancelled?t('已取消'):t('已导出到：{0}',result.path);}catch(reason){dataNote.textContent=reason instanceof Error?reason.message:String(reason);}finally{exportButton.disabled=false;}})();
        const importButton=document.createElement('button');importButton.type='button';importButton.textContent=t('导入快照…（替换资料库并重启）');
        importButton.onclick=()=>void (async()=>{importButton.disabled=true;try{const result=await window.reading.importSnapshot();dataNote.textContent=result.cancelled?t('已取消'):t('导入完成，正在重启…');}catch(reason){dataNote.textContent=reason instanceof Error?reason.message:String(reason);}finally{importButton.disabled=false;}})();
        const ankiButton=document.createElement('button');ankiButton.type='button';ankiButton.textContent=t('导入或补导 Anki…');
        ankiButton.onclick=async()=>{
          ankiButton.disabled=true;
          try{
            const result=await window.reading.request<{cards:number;missingMedia:string[]}|null>('importAnkiBundle');
            if(result)dataNote.textContent=t('已核对 {0} 张 Anki 卡，仍缺 {1} 个附件。',result.cards,result.missingMedia.length);
          }catch(error){dataNote.textContent=String(error);}
          finally{ankiButton.disabled=false;}
        };
        dataRow.append(exportButton,importButton,ankiButton,dataNote);dataGroup.append(dataRow);
        hint(t('快照包含 data\\library\\ 的全部内容（资料库 + 附件），可拷贝到 Windows/Linux 另一台机器后用「导入快照」恢复；导入会先备份当前资料库再替换。'));
      }else if(this.tab==='reading'){
        limitField(t('每天最多待办'),'readingPerDay');
        hint(t('读完、稍后和完成各占一张额度，置于末尾不占额度。每日额度在设置的日切时间重置。'));
        field(t('首次阅读间隔（天）'),'readingInitialDays','number',undefined,[0,3650,.1]);
        field(t('「稍后」固定延期（天）'),'readingLaterDays','number',undefined,[1,36500,1]);
        hint(t('填 0 时沿用间隔增长。填正数时按固定天数延期，保留原阅读间隔和次数。'));
        field(t('默认优先级（1 高，9 低）'),'defaultPriority','number',undefined,[1,9,1]);field(t('高低优先级的待办权重比'),'priorityRatio','number',undefined,[1,100,.1]);
      if(this.node&&this.node.kind!=='folder'&&this.node.kind!=='cloze'){
        const projectGroup=section(t('当前项目 · {0}',this.node.title));
        const row=document.createElement('label');row.className='setting-row';const label=document.createElement('span');label.textContent=t('当前项目优先级');
        const select=document.createElement('select');select.id='node-priority';select.setAttribute('aria-label',t('当前项目优先级'));
        for(const [value,name] of [['',t('继承父级／默认')],['0',t('0 · 优先处理')],...Array.from({length:9},(_,i)=>[String(i+1),String(i+1)])]){
          const option=document.createElement('option');option.value=value;option.textContent=name;select.append(option);
        }
        select.value=this.priority;row.append(label,select);projectGroup.append(row);
      }
      }else if(this.tab==='sync'){
        renderSync(body,this.syncPanel,{
          hint,
          section,
          rerender:()=>{if(this.tab==='sync'&&this.dialog.open)this.render();},
          openConflicts:()=>{this.dialog.close();this.openConflicts();},
          reloadDraft:async isActive=>{
            const configuration=await window.reading.request<Configuration>('configGet');
            if(isActive())this.draft=structuredClone(configuration);
          },
        });
      }else if(this.tab==='backup'){
        renderBackup(body,{hint});
      }else if(this.tab==='files'){
        hint(t('用快捷键 Alt+A 新建主题、且没有选中卡片时，会直接创建在下面选定的「默认文件夹」里；选「跟随当前选中」则用目录树里选中的文件夹。'));
        const select=document.createElement('select');select.setAttribute('aria-label',t('默认文件夹'));
        const none=document.createElement('option');none.value='';none.textContent=t('跟随当前选中');select.append(none);
        const row=document.createElement('label');row.className='setting-row';const label=document.createElement('span');label.textContent=t('新建主题的默认文件夹');
        row.append(label,select);(currentCard||body).append(row);
        void (async()=>{
          const raw=await window.reading.request<Array<{id:string;title:string;parentId:string|null}>>('folders');
          const byId=new Map(raw.map(folder=>[folder.id,folder]));
          const pathOf=(start:any)=>{const parts:string[]=[];const seen=new Set<string>();let cursor=start;
            while(cursor&&!seen.has(cursor.id)){seen.add(cursor.id);parts.unshift(cursor.title);cursor=cursor.parentId?byId.get(cursor.parentId):null;}
            return parts.join('/');};
          for(const folder of raw.slice().sort((a,b)=>pathOf(a).localeCompare(pathOf(b)))){
            const option=document.createElement('option');option.value=folder.id;option.textContent=pathOf(folder);select.append(option);
          }
          try{const saved=await window.reading.request<{folderId?:string}|null>('settingGet',{key:'defaultTopicFolder'});select.value=saved?.folderId||'';}catch{}
        })();
        select.onchange=()=>void window.reading.request('settingSet',{key:'defaultTopicFolder',value:select.value?{folderId:select.value}:null});
        hint(t('「移至…」：右键任意卡片/文件夹 →「移至…」，输入或用 ↑↓ 选父级目录（输入框里可用 / 逐级定位，例如 Anime/1），回车即移动，之后目录树会自动展开并选中这张卡片。'));      }else if(this.tab==='trash'){
        hint(t('删除的卡片先放进垃圾桶，可以恢复或彻底删除。超过保留天数后自动永久删除；启动时与每 6 小时检查一次。'));
        field(t('垃圾桶保留天数'),'trashRetentionDays','number',undefined,[...TRASH_RETENTION_RANGE,1]);
        const trashGroup=section(t('当前垃圾桶'));
        const trashRow=document.createElement('div');trashRow.className='preference-optimize';
        const trashNote=preferenceHint(t('正在统计…'));
        const openButton=document.createElement('button');openButton.type='button';openButton.textContent=t('打开垃圾桶');
        openButton.onclick=()=>{document.querySelector<HTMLButtonElement>('#open-trash')?.click();this.dialog.close();};
        const cleanButton=document.createElement('button');cleanButton.type='button';cleanButton.textContent=t('立即清理');
        const refreshTrash=async()=>{try{const items=await window.reading.request<any[]>('trashList',{limit:300});
          trashNote.textContent=items.length?(t('共 ')+items.length+t(' 项，最早的删除于 ')+new Date(Math.min(...items.map(item=>Number(item.deletedAt)))).toLocaleString(getLocale())+'。'):t('垃圾桶是空的。');}
          catch(reason){trashNote.textContent=reason instanceof Error?reason.message:String(reason);}};
        cleanButton.onclick=()=>void (async()=>{cleanButton.disabled=true;
          try{
            const trashRequest:TrashRequest=window.reading.request;
            const {purged}=await trashRequest('trashCleanup',{retentionDays:this.draft.settings.trashRetentionDays});
            trashNote.textContent=t('清理完成：永久删除 {0} 项。',purged);}
          catch(reason){trashNote.textContent=reason instanceof Error?reason.message:String(reason);}
          finally{cleanButton.disabled=false;void refreshTrash();}})();
        trashRow.append(openButton,cleanButton,trashNote);trashGroup.append(trashRow);
        void refreshTrash();
        hint(t('「撤销删除」在正文没有可撤销编辑时可用 Ctrl+Z，或在垃圾桶里手动恢复。彻底删除会连同复习记录一起删除，不可恢复。'));
      }else if(this.tab==='contextMenu'){
        body.append(contextMenuPreferences());
      }else if(this.tab==='help'){
        body.append(renderHelp());
      }
    }
    commit=async()=>{
      try{
        this.collect();
        const limits=this.collectLimits();
        if(this.deck){
          const previous=this.deck,reviewTab=this.tab==='review';
          if(this.tab==='reading'&&this.node)await this.applyPriority(this.node,this.priority===''?null:Number(this.priority));
          if(!reviewTab&&this.tab!=='reading')return;
          const inherited=previous.inherited as Record<string,unknown>,effective=previous.effective as Record<string,unknown>;
          const overrides:Record<string,unknown>={...previous.overrides};
          if(reviewTab)for(const key of REVIEW_KEYS){
            if(DAILY_LIMIT_KEYS.some(limit=>limit===key))continue;
            if(Object.hasOwn(overrides,key)||JSON.stringify(effective[key])!==JSON.stringify(inherited[key]))overrides[key]=effective[key];
          }
          for(const [key,value] of Object.entries(limits)){
            if(value===undefined)delete overrides[key];
            else overrides[key]=value;
          }
          if(JSON.stringify(overrides)!==JSON.stringify(previous.overrides??{})){
            const result=await this.applyDeck(previous.folderId,Object.keys(overrides).length?overrides as Partial<ReviewSettings>:null);
            if(this.deck===previous){
              this.deck=result;
              if(reviewTab&&REVIEW_KEYS.some(key=>!DAILY_LIMIT_KEYS.some(limit=>limit===key)&&JSON.stringify(result.effective[key])!==JSON.stringify(effective[key])))this.render();
            }
          }
        }else{
          Object.assign(this.draft.settings,limits);
          this.draft=await this.apply(this.draft,this.tab==='reading'?this.node:null,this.priority===''?null:Number(this.priority));
        }
        error.hidden=true;
      }catch(reason){error.textContent=reason instanceof Error?reason.message:String(reason);error.hidden=false;}
    };
    body.append(error);
    this.content.replaceChildren(nav,main);
  }
  private async loadSync(version:number){
    try{const [state,conflicts]=await Promise.all([window.reading.syncStatus(),window.reading.syncSettingsConflicts().catch(()=>[] as SettingsConflict[])]);
      if(version!==this.viewVersion)return;
      this.syncPanel.status=state;
      this.syncPanel.conflicts=conflicts;
      this.syncPanel.draft={enabled:state.config.enabled,startEnabled:state.config.startEnabled,port:state.config.port,peers:(state.config.peers||[]).map((peer:any)=>typeof peer==='string'?{name:peer,address:peer}:{name:peer.name||peer.address,address:peer.address})};
        this.syncPanel.hasPassphrase=Boolean(state.hasPassphrase);
        this.syncPanel.name=state.deviceName||'';
    }catch{if(version===this.viewVersion)this.syncPanel.status=null;}
  }
  private collectLimits():Partial<Record<DailyLimitKey,DailyLimit|undefined>>{
    const limits:Partial<Record<DailyLimitKey,DailyLimit|undefined>>={};
    for(const mode of this.content.querySelectorAll<HTMLSelectElement>('[data-daily-limit]')){
      const key=mode.dataset.dailyLimit as DailyLimitKey;
      const input=mode.parentElement!.querySelector<HTMLInputElement>('[data-daily-limit-count]')!;
      if(mode.value==='count'&&!input.checkValidity())throw Error(t('每日上限请输入 0 到 10000 之间的整数。'));
      limits[key]=mode.value==='inherit'?undefined:mode.value==='unlimited'?null:input.valueAsNumber;
    }
    return limits;
  }
  private collect(){
    for(const element of this.content.querySelectorAll<HTMLInputElement|HTMLSelectElement>('[data-setting]')){
      const key=element.dataset.setting as keyof StudySettings;
      const value=element instanceof HTMLInputElement&&element.type==='checkbox'?element.checked:element instanceof HTMLInputElement?(element.type==='text'?element.value:Number(element.value)):element.value;
      if(this.deck){if(!this.inherit)(this.deck.effective as any)[key]=value;}else(this.draft.settings as any)[key]=value;
    }
    for(const element of this.content.querySelectorAll<HTMLInputElement|HTMLTextAreaElement>('[data-memory]')){
      if(element.disabled)continue;const key=element.dataset.memory as 'learningSteps'|'relearningSteps'|'fsrsWeights';
      const target=this.deck?this.deck.effective:this.draft.settings;
      if(key==='fsrsWeights'){
        const values=element.value.trim().replace(/[\[\]]/g,'').split(/[\s,，]+/).filter(Boolean).map(Number);
        (target as any)[key]=values;
        continue;
      }
      const steps=element.value.trim().replace(/[\[\]]/g,'').split(/[\s,，]+/).filter(Boolean)
        .map(token=>{const match=token.match(/^([\d.]+)([smhd])?$/i);if(!match)return null;
          return match[1]+(match[2]?match[2].toLowerCase():'m');}).filter((step):step is string=>!!step);
      (target as any)[key]=steps;
    }
    const select=this.content.querySelector<HTMLSelectElement>('#node-priority');if(select)this.priority=select.value;
  }
}
