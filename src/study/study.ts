import { t } from '../core/i18n';
import { Scheduling } from './scheduling';
import {DefaultScheduler,type DefaultSchedulerCard,Rating} from 'ts-fsrs';
import {migrateFSRS6Parameters} from 'ts-fsrs/models/fsrs-6';
import {randomUUID} from 'node:crypto';
import {Repository} from '../data/database';
import {CardDependencies} from './card-dependencies';
import {DEFAULT_SETTINGS,normalizeSettings,normalizeShortcuts,normalizeReviewOverrides,type StudySettings,type ReviewSettings} from '../core/settings';
import {DeckProfiles,profileKey} from '../folders/decks';
import {dayStartMs,studyDayInterval} from '../core/study-day';
import {dailySlots,hasDailyQuota,type DailySlots,type QuotaContext} from './quota';
import {buildQueue,unlocked,studyScope,reviewQueueCounts,readingEligible,readingReleaseAt,type QueueContext} from './queue';
import {applyFsrsGrade,calculateFsrsGrade,type GradeContext} from './grade';
import {againChildBatch,childOperations,findUndoableOperation,restoreOperation} from './undo';
import {computeCounts,computeReviewDeckCounts,availableByFolder,cardInfo,statistics,readingStatistics,simulateWorkload,type StatsContext} from './stats';
import {rescheduleCards as runRescheduleCards,changeCardKind,resetCardMemory,clearCardMemoryHistory,type MutationContext} from './mutations';
import {registerStudyCard,setCardEnabled,setCardPushEnabled,restoreEnabledBatch as runRestoreEnabledBatch,setCardHold,buryCardRecord,unburyCard,buryRelatedCards,cleanupExpiredBuriedTags,type BuryChange,type EnrollmentContext} from './enrollment';
import {pushPriority,pushSchedule,type PushContext} from '../reading/push';
import {applyReadingAction,setReadingPosition,type ReadingAction} from '../reading/actions';
import {readSchedule,recordStudyChange,recordTagChange,sameSchedule,writeSchedule,type Schedule} from '../sync/study-changes';
import {DEFAULT_REVIEW_DECK_ID,isReviewDeckId} from '../core/model';
import type {AgainChildCandidate,AgainChildSelection,FolderCounts,Material,PrerequisiteChange,PrerequisiteState,StudyItem,StudySnapshot} from '../core/model';

type Scheduler=Awaited<ReturnType<typeof DefaultScheduler>>;
type Row=Record<string,any>;
type Submission={sessionId:string;token:string;revision:number};
type SessionMode='cards'|'reading';
type Session={id:string;mode:SessionMode;folderId:string|null;queue:string[];current:string|null;token:string;
  completed:number;history:string[];submitted:Set<string>;shownAt:number;postponed:number;dayStart:number};

export class StudyService {
  private readonly sessions:Record<SessionMode,Session|null>={cards:null,reading:null};
  private currentMode:SessionMode='cards';
  private statsCache:{at:number;dayStart:number;value:Record<string,FolderCounts>;total:FolderCounts;direct:Map<string,DailySlots>}|null=null;
  private reviewCountsCache:{at:number;dayStart:number;value:ReturnType<typeof computeReviewDeckCounts>}|null=null;
  private profiles!:DeckProfiles;
  private profileUpdates:Promise<unknown>=Promise.resolve();
  private schedulers=new Map<string,Scheduler>();
  private readonly dependencies:CardDependencies;
  private dependencyCache:{ids:Set<string>;json:string}|null=null;

  private readonly scheduling:Scheduling;
  private constructor(readonly repository:Repository,private settings:StudySettings,private now:()=>number){
    this.scheduling=new Scheduling(repository,()=>this.settings,(folder:string|null)=>profileKey(this.profiles.resolve(folder)));
    this.dependencies=new CardDependencies(repository,(id,location)=>{
      const row=location??repository.query(`SELECT n.folder_id AS folderId,r.review_deck_id AS reviewDeckId FROM nodes n
        LEFT JOIN review_cards r ON r.node_id=n.id AND n.kind='cloze' WHERE n.id=?`).get(id) as {folderId?:string|null;reviewDeckId?:string|null}|undefined;
      const review=this.profiles?.resolve(row?.reviewDeckId?String(row.reviewDeckId):null)??this.settings;
      const reading=this.profiles?.resolve(row?.folderId?String(row.folderId):null)??this.settings;
      return {reviewDays:review.prerequisiteReviewDays,readingDays:reading.prerequisiteReadingDays,dayStartHour:this.settings.dayStartHour};
    });
  }
  static async create(repository:Repository,now:()=>number=Date.now):Promise<StudyService>{

    if(!repository.getSetting('dailyLimitValuesV1'))repository.transaction(()=>{
      for(const path of ['$.newPerDay','$.reviewPerDay']){
        repository.query("UPDATE settings SET value=json_set(value,?,NULL) WHERE key='studySettings' AND json_extract(value,?)=0").run(path,path);
        repository.query('UPDATE deck_settings SET overrides=json_set(overrides,?,NULL) WHERE json_extract(overrides,?)=0').run(path,path);
      }
      repository.setSetting('dailyLimitValuesV1',true);
    });
    const stored=repository.getSetting('studySettings') as Record<string,unknown>|null;
    const settings=normalizeSettings({...DEFAULT_SETTINGS,...stored as object,
      fontSize:repository.getSetting('fontSize')||DEFAULT_SETTINGS.fontSize,theme:repository.getSetting('theme')||DEFAULT_SETTINGS.theme});

    if(stored&&!('newPerDay' in stored)&&settings.enableShortTerm===false){
      settings.enableShortTerm=true;
      repository.setSetting('studySettings',settings);
    }
    const service=new StudyService(repository,settings,now);
    await service.hierarchyChanged();
    if(!repository.getSetting('studySeededV3')){
      const missing=repository.db.prepare(`SELECT n.id FROM nodes n
        LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
        WHERE n.kind!='folder' AND n.deleted_at IS NULL AND((n.kind='cloze' AND r.node_id IS NULL)OR(n.kind!='cloze' AND s.node_id IS NULL))`).all();
      repository.transaction(()=>{for(const row of missing)service.register(String(row.id));repository.setSetting('studySeededV3',true);});
    }
    return service;
  }
  private static schedulerFor(settings:ReviewSettings){return DefaultScheduler({version:settings.fsrsVersion||'FSRS-6',desiredRetention:settings.desiredRetention,
    ...(settings.fsrsWeights?.length?{weights:settings.fsrsVersion==='FSRS-6'?migrateFSRS6Parameters(settings.fsrsWeights):settings.fsrsWeights}:{}),
    maximumInterval:settings.maximumInterval,enableShortTerm:settings.enableShortTerm,enableFuzz:false,
    learningSteps:settings.enableShortTerm?(settings.learningSteps||['1m','10m']) as any:[],relearningSteps:settings.enableShortTerm?(settings.relearningSteps||['10m']) as any:[],allowModelOverride:false});}
  config(){return {settings:this.settings,shortcuts:normalizeShortcuts(this.repository.getSetting('shortcuts'),true),algorithm:'ts-fsrs/6.0.0:'+this.settings.fsrsVersion};}
  private async prepareProfiles(profiles:DeckProfiles){
    for(const value of profiles.all()){const key=profileKey(value);if(!this.schedulers.has(key))this.schedulers.set(key,await StudyService.schedulerFor(value));}
  }

  private enrollmentContext():EnrollmentContext{
    return {repository:this.repository,profiles:this.profiles,settings:this.settings,now:()=>this.now(),
      reviewDeckOf:id=>this.reviewDeckOf(id),schedulerForDeck:id=>this.schedulerForDeck(id),
      clearQueues:()=>this.clearQueues(),invalidate:()=>this.invalidate()};
  }
  private mutationContext():MutationContext{
    return {...this.enrollmentContext(),register:id=>this.register(id),ready:(id,mode)=>this.ready(id,mode)};
  }
  private rescheduleCards(folderId:string|null):number{return runRescheduleCards(this.mutationContext(),folderId);}
  private reviewDeckOf(id:string):string{
    return String(this.repository.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(id)?.review_deck_id??DEFAULT_REVIEW_DECK_ID);
  }
  private schedulerForDeck(folderId:string|null){return this.schedulers.get(profileKey(this.profiles.resolve(folderId)))!;}

  private updateProfiles<T>(update:()=>Promise<T>):Promise<T>{
    const result=this.profileUpdates.then(update);
    this.profileUpdates=result.catch(()=>undefined);
    return result;
  }
  hierarchyChanged(){
    this.invalidate();
    return this.updateProfiles(async()=>{
      const profiles=new DeckProfiles(this.repository,this.settings);
      await this.prepareProfiles(profiles);
      this.profiles=profiles;this.invalidate();this.clearQueues();
      this.dropOrphanSessions();
    });
  }

  private dropOrphanSessions(){
    for(const mode of ['cards','reading'] as const){
      const session=this.sessions[mode];
      if(!session?.folderId||this.profiles.folders.has(session.folderId))continue;
      this.sessions[mode]=null;
    }
    if(!this.sessions[this.currentMode])this.currentMode=this.sessions.cards?'cards':'reading';
  }
  deckConfig(folderId:string){return this.profiles.configuration(folderId);}
  private schedulerSettingsChanged(profiles:DeckProfiles):boolean{
    return [null,...profiles.folders.keys()].some(id=>profileKey(this.profiles.resolve(id))!==profileKey(profiles.resolve(id)));
  }
  saveDeckConfig(input:{folderId:string;overrides:unknown}){
    return this.updateProfiles(async()=>{
      this.profiles.configuration(input.folderId);const overrides=normalizeReviewOverrides(input.overrides);
      const profiles=new DeckProfiles(this.repository,this.settings,{folderId:input.folderId,overrides});await this.prepareProfiles(profiles);
      if(overrides)this.repository.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?) ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at')
        .run(input.folderId,JSON.stringify(overrides),this.now());
      else this.repository.query('DELETE FROM deck_settings WHERE folder_id=?').run(input.folderId);
      const reschedule=this.settings.rescheduleOnChange&&this.schedulerSettingsChanged(profiles);
      this.profiles=profiles;this.invalidate();this.clearQueues();
      if(reschedule&&isReviewDeckId(input.folderId))this.rescheduleCards(input.folderId);
      return this.deckConfig(input.folderId);
    });
  }
  saveConfig(input:{settings:unknown;shortcuts:unknown}){
    return this.updateProfiles(async()=>{
      const previous=this.settings;
      const settings=normalizeSettings(input.settings),shortcuts=normalizeShortcuts(input.shortcuts);
      const profiles=new DeckProfiles(this.repository,settings);await this.prepareProfiles(profiles);
      const now=this.now();
      this.repository.transaction(()=>{
        this.repository.setSetting('studySettings',settings);this.repository.setSetting('shortcuts',{...shortcuts,creationShortcutVersion:1});
        this.repository.setSetting('fontSize',settings.fontSize);this.repository.setSetting('theme',settings.theme);
        this.repository.recordSyncedSettingChanges(previous,settings,now);
      });
      const reschedule=settings.rescheduleOnChange&&this.schedulerSettingsChanged(profiles);
      this.settings=settings;this.profiles=profiles;this.invalidate();this.clearQueues();
      if(reschedule)this.rescheduleCards(null);
      return this.config();
    });
  }
  applySyncedSettings<T>(apply:()=>T,changed:(result:T)=>boolean):Promise<T>{
    return this.updateProfiles(async()=>{
      const result=apply();
      if(changed(result))await this.reloadSettings();
      return result;
    });
  }

  private async reloadSettings(){
    const stored=this.repository.getSetting('studySettings') as Record<string,unknown>|null;
    const settings=normalizeSettings({...DEFAULT_SETTINGS,...(stored&&typeof stored==='object'&&!Array.isArray(stored)?stored:{}),
      fontSize:this.repository.getSetting('fontSize')||DEFAULT_SETTINGS.fontSize,
      theme:this.repository.getSetting('theme')||DEFAULT_SETTINGS.theme});
    const profiles=new DeckProfiles(this.repository,settings);await this.prepareProfiles(profiles);
    const reschedule=settings.rescheduleOnChange&&this.schedulerSettingsChanged(profiles);
    this.settings=settings;this.profiles=profiles;this.invalidate();this.clearQueues();
    if(reschedule)this.rescheduleCards(null);
    return this.config();
  }
  invalidate(dependencies=true){this.statsCache=null;this.reviewCountsCache=null;if(dependencies)this.dependencyCache=null;this.scheduling.invalidate();}
  invalidateReviewQueue(){this.invalidate();if(this.sessions.cards)this.sessions.cards.queue=[];}
  private clearQueues(){for(const session of Object.values(this.sessions))if(session)session.queue=[];}

  private buriedCleanupAt=0;
  private cleanupBuriedTags(now:number){
    const start=dayStartMs(now,this.settings.dayStartHour);
    if(start<=this.buriedCleanupAt)return;
    this.buriedCleanupAt=start;
    cleanupExpiredBuriedTags(this.enrollmentContext(),now);
  }
  private blockedCards(){
    if(!this.dependencyCache){
      const ids=this.dependencies.blocked();
      this.dependencyCache={ids,json:JSON.stringify([...ids])};
    }
    return this.dependencyCache;
  }
  prerequisites(id:string):PrerequisiteState{
    const blocked=this.blockedCards().ids;
    return {blocked:blocked.has(id),cards:this.dependencies.list(id).map(card=>({...card,blocked:blocked.has(card.id)}))};
  }
  setPrerequisite(input:PrerequisiteChange):PrerequisiteState{
    this.dependencies.setOverride(input.id,input.prerequisiteId,input.mode,input.expected);
    this.invalidate();
    this.clearQueues();
    return this.prerequisites(input.id);
  }
  register(id:string,reviewDeckId?:string){registerStudyCard(this.enrollmentContext(),id,reviewDeckId);}
  setPriority(id:string,priority:number|null,reading?:Submission&{position:number}){
    if(priority!==null&&(!Number.isInteger(priority)||priority<0||priority>9))throw Error(t('优先级需要 0 到 9，或选择继承。'));
    const session=reading?this.requireSession(reading.sessionId):this.sessions.reading;
    if(reading){
      if(session?.mode!=='reading'||session.current!==id)throw Error(t('复习会话已改变。'));
      const {node}=this.currentSubmission(session,reading);
      if(node.priority===priority)return this.snapshotSession(session);
    }
    this.repository.transaction(()=>{
      if(!this.repository.query('UPDATE nodes SET priority=? WHERE id=? AND deleted_at IS NULL').run(priority,id).changes)throw Error(t('项目已删除。'));
      if(reading)this.setReadingPosition(id,reading.position);
    });
    if(session?.mode!=='reading')return;
    session.queue=reading?this.candidates(session):[];
    if(!reading)return;

    if(session.queue[0]===id&&session.queue.length>1)[session.queue[0],session.queue[1]]=[session.queue[1],session.queue[0]];
    this.next(session);
    return this.snapshotSession(session);
  }
  setEnabled(id:string,enabled:boolean,memoryMode:'preserve'|'new'='preserve'){
    return setCardEnabled(this.enrollmentContext(),id,enabled,memoryMode);
  }
  enrollReading(input:Submission&{id:string;memoryMode:'preserve'|'new';useDefaultDeck?:true}){
    const session=this.requireSession(input.sessionId);
    if(session.mode!=='reading'||session.current!==input.id)throw Error(t('复习会话已改变。'));
    const {node}=this.currentSubmission(session,input);
    if(node.kind!=='cloze')throw Error(t('请选择检测卡。'));
    const originalDeck=this.reviewDeckOf(node.id);
    const previousDeckId=input.useDefaultDeck&&originalDeck!==DEFAULT_REVIEW_DECK_ID?originalDeck:undefined;
    const change=this.repository.transaction(()=>{
      if(previousDeckId)this.repository.zones.moveCards('review',[node.id],DEFAULT_REVIEW_DECK_ID);
      return this.setEnabled(node.id,true,input.memoryMode);
    });
    return {change,study:this.refreshSession(session),...(previousDeckId?{previousDeckId}:{})};
  }
  undoReadingEnrollment(change:Parameters<StudyService['restoreEnabledBatch']>[0][number],sessionId?:string,previousDeckId?:string){
    if(this.repository.getNode(change.id)?.kind!=='cloze'||
      (previousDeckId&&this.reviewDeckOf(change.id)!==DEFAULT_REVIEW_DECK_ID))
      throw Error(t('卡片的排程已变化，无法撤销。'));
    this.repository.transaction(()=>{
      this.restoreEnabledBatch([change],true);
      if(previousDeckId)this.repository.zones.moveCards('review',[change.id],previousDeckId);
    });
    const session=sessionId?this.findSession(sessionId):null;
    if(!session||session.mode!=='reading')return null;
    if(this.candidates(session).includes(change.id))return this.focus(change.id,session.mode);
    return this.refreshSession(session);
  }

  setHold(id:string,hold:boolean){setCardHold(this.enrollmentContext(),id,hold);}
  bury(id:string,mode?:Session['mode']):BuryChange{
    const change=buryCardRecord(this.enrollmentContext(),id);
    if(!mode)this.clearQueues();
    for(const session of Object.values(this.sessions)){
      if(!session)continue;
      session.queue=session.queue.filter(queued=>queued!==id);
      if(session.current!==id)continue;
      session.current=null;
      if(!mode)this.next(session);
    }
    this.invalidate();
    return change;
  }
  buryActive(input:Submission){
    const session=this.requireSession(input.sessionId);
    const {node}=this.currentSubmission(session,input);
    const change=this.bury(node.id,session.mode);
    this.next(session);
    return {change,study:this.snapshotSession(session)};
  }

  pauseActive(input:Submission){
    const session=this.requireSession(input.sessionId);
    const {node}=this.currentSubmission(session,input);
    const change=this.setEnabled(node.id,false);
    this.next(session);
    return {change,study:this.snapshotSession(session)};
  }

  undoPause(change:{id:string;before:Schedule;after:Schedule}|null,sessionId?:string):StudySnapshot|null{
    const session=sessionId?this.findSession(sessionId):this.selectedSession();
    if(!change)return session?this.snapshotSession(session):null;
    let stale=false;
    this.repository.transaction(()=>{
      const current=readSchedule(this.repository,change.id);
      if(!current)return;
      if(sameSchedule(current,change.after)){
        writeSchedule(this.repository,change.id,change.before);
        recordStudyChange(this.repository,change.id,this.now(),current,change.before);
        return;
      }

      stale=true;
      const now=this.now();
      this.repository.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(change.id);
      this.repository.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(change.id);
      const after=readSchedule(this.repository,change.id);
      if(current&&after)recordStudyChange(this.repository,change.id,now,current,after);
    });
    this.invalidate();
    if(!session)return null;
    const result=this.focus(change.id,session.mode);
    if(stale)(result as StudySnapshot&{pauseUndoStale?:boolean}).pauseUndoStale=true;
    return result;
  }
  focus(id:string,mode?:SessionMode):StudySnapshot{
    const session=this.active(mode);
    const node=this.repository.getNode(id);
    if(!node||node.kind==='folder')return this.snapshotSession(session);
    this.register(id);
    session.queue=session.queue.filter(queued=>queued!==id);
    session.current=id;
    session.token=randomUUID();
    session.shownAt=this.now();
    return this.snapshotSession(session);
  }
  undoBury({id,before,after}:BuryChange,sessionId:string):StudySnapshot|null{
    this.repository.transaction(()=>{
      const current=readSchedule(this.repository,id);
      if(!this.repository.getNode(id)||!current||!sameSchedule(current,after)||
        current.reading.due_at!==after.reading.due_at||current.review?.due_at!==after.review?.due_at)
        throw Error(t('卡片的排程已变化，无法撤销。'));
      writeSchedule(this.repository,id,before);
      this.repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(id);
      this.repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(id);
      recordStudyChange(this.repository,id,this.now(),current,before);
    });
    this.invalidate();
    const session=this.findSession(sessionId);
    if(!session)return null;
    const next=session.current===id?null:session.current;
    session.queue=session.queue.filter(queued=>queued!==id&&queued!==next);
    if(next)session.queue.unshift(next);
    session.current=id;
    session.token=randomUUID();session.shownAt=this.now();
    return this.refreshSession(session);
  }

  unbury(id:string){return unburyCard(this.enrollmentContext(),id);}

  setCardTag(id:string,tag:string,on:boolean){
    const node=this.repository.getNode(id);
    if(!node||node.kind==='folder')throw Error(t('卡片不存在。'));

    const value=tag.trim();
    if(!value||/\s/u.test(value))throw Error(t('标签不能带空格。'));
    if(value==='hold'){this.setHold(id,on);return;}
    if(value==='buried'){if(on)this.bury(id);else this.unbury(id);return;}
    if(value==='leech'){
      if(on)this.repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'leech')").run(id);
      else this.repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='leech'").run(id);
      this.invalidate();return;
    }
    if(on)this.repository.query('INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)').run(id,value);
    else this.repository.query('DELETE FROM node_tags WHERE node_id=? AND tag=?').run(id,value);
    this.invalidate();
  }
  setPushEnabled(id:string,enabled:boolean){setCardPushEnabled(this.enrollmentContext(),id,enabled);}
  setEnabledBatch(ids:string[],enabled:boolean){
    return this.repository.transaction(()=>ids.flatMap(id=>{
      const change=this.setEnabled(id,enabled);
      return change?[change]:[];
    }));
  }
  restoreEnabledBatch(changes:{id:string;before:Schedule;after:Schedule}[],preserveBurial=false){
    runRestoreEnabledBatch(this.enrollmentContext(),changes,preserveBurial);
  }
  changeKind(id:string,kind:'topic'|'material'|'cloze'){return changeCardKind(this.mutationContext(),id,kind);}
  nodeState(id:string){
    const node=this.repository.getNode(id);if(!node||node.kind==='folder')return null;
    const review=this.repository.query('SELECT * FROM review_cards WHERE node_id=?').get(id),push=this.repository.query('SELECT * FROM reading_state WHERE node_id=?').get(id),active=node.kind==='cloze'&&!!review?.enabled;

    const nowMs=this.now();
    const buriedReview=Number(review?.buried_until||0)>nowMs;
    const buriedTodo=Number(push?.buried_until||0)>nowMs;
    const buried=buriedReview||buriedTodo;
    const hold=Boolean(this.repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'").get(id));
    const lastRead=this.repository.query('SELECT action FROM reading_log WHERE node_id=? AND undone_at IS NULL ORDER BY reviewed_at DESC LIMIT 1').get(id);
    const dismissed=!push?.enabled&&lastRead?.action==='dismiss';
    const reviewed=Boolean(review&&Number(review.stage||0)>0);
    return {enabled:node.kind==='cloze'?!!review?.enabled:!!push?.enabled,reviewEnabled:active,pushEnabled:!!push?.enabled,buried:!!buried,buriedReview,buriedTodo,hold,dismissed,reviewed,
      priority:node.priority,effectivePriority:this.priority(id),kind:active?'fsrs':'reading',dueAt:(active?review:push)?.due_at||null,
      readingPosition:Number(push?.reading_position||0)};
  }

  leechLapses(id:string):number{
    return Number(this.repository.query('SELECT count(*) n FROM review_log WHERE node_id=? AND rating=1 AND undone_at IS NULL').get(id)?.n||0);
  }
  counts():Record<string,FolderCounts>{
    const now=this.now();this.cleanupBuriedTags(now);
    const dayStart=dayStartMs(now,this.settings.dayStartHour);
    if(this.statsCache?.dayStart===dayStart&&now-this.statsCache.at<15000)return this.statsCache.value;
    this.statsCache={at:now,dayStart,...computeCounts(this.statsContext())};
    return this.statsCache.value;
  }
  folderCounts():Record<string,FolderCounts>{
    const counts=this.counts();
    const available=availableByFolder(this.statsContext(),dailySlots(this.quotaContext(),'all'),this.statsCache!.direct);
    return Object.fromEntries(Object.entries(counts).map(([id,count])=>{
      const limit=available.get(id);
      return [id,limit?{...count,new:limit.new,review:limit.review,readingDue:limit.reading}:count];
    }));
  }
  reviewDeckCounts(){
    const now=this.now();this.cleanupBuriedTags(now);
    const dayStart=dayStartMs(now,this.settings.dayStartHour);
    if(this.reviewCountsCache?.dayStart===dayStart&&now-this.reviewCountsCache.at<15000)return this.reviewCountsCache.value;
    const value=computeReviewDeckCounts(this.statsContext(),dailySlots(this.quotaContext(),'cards'));
    this.reviewCountsCache={at:now,dayStart,value};
    return value;
  }
  start(folderId?:string|null,mode?:StudySettings['studyMode']):StudySnapshot {
    if(mode&&!['mixed','reading','cards'].includes(mode))throw Error(t('复习模式无效。'));
    const activeMode=mode==='reading'?'reading':'cards';
    if(folderId&&isReviewDeckId(folderId))return this.startDeck(folderId,activeMode);
    return this.startSession(activeMode,null);
  }
  startDeck(folderId:string,mode:SessionMode='cards'):StudySnapshot {
    if(typeof folderId!=='string'||!this.profiles.folders.has(folderId)||(mode==='reading'&&isReviewDeckId(folderId)))throw Error(t('牌组不存在。'));
    return this.startSession(mode,folderId);
  }
  private startSession(mode:SessionMode,folderId:string|null):StudySnapshot {
    const now=this.now();
    const session:Session={id:randomUUID(),mode,folderId,queue:[],current:null,token:'',completed:0,history:[],submitted:new Set(),shownAt:now,postponed:0,
      dayStart:dayStartMs(now,this.settings.dayStartHour)};
    this.sessions[mode]=session;
    this.currentMode=mode;
    this.next(session);
    return this.snapshotSession(session);
  }

  private ensureSessionDay(session:Session):void {
    const now=this.now();
    const today=dayStartMs(now,this.settings.dayStartHour);
    if(session.dayStart===today)return;
    session.dayStart=today;
    session.queue=[];
    this.cleanupBuriedTags(now);
    this.invalidate();
  }
  stop(mode?:SessionMode){
    const session=this.selectedSession(mode);
    if(session)this.sessions[session.mode]=null;
    return true;
  }
  refreshIfActive(sessionId:string):StudySnapshot|null {
    const session=this.findSession(sessionId);
    return session?this.refreshSession(session):null;
  }

  refresh(mode?:SessionMode):StudySnapshot|null {
    const session=this.selectedSession(mode);
    return session?this.refreshSession(session):null;
  }
  private refreshSession(session:Session):StudySnapshot {
    this.ensureSessionDay(session);
    if(session.current){
      const node=this.repository.getNode(session.current),row=node?this.stateRow(node,session.mode):null;
      const ready=node?this.ready(node.id,session.mode):0;
      const now=this.now();

      const stale=!!row&&(Number(row.buried_until||0)>now||Number(row.due_at)>now+this.learnAheadMs());
      const blocked=session.mode==='cards'&&!!node&&this.blockedCards().ids.has(node.id);
      if(stale||!node||!this.matchesMode(node,session,row)||!ready||!row?.enabled||blocked||
        !hasDailyQuota(this.quotaContext(session),this.quotaDeck(node,session,row),row.stage,undefined,Number(row.due_at),Number(row.day_learning||0))){
        session.current=null;session.queue=[];
      }
    }
    if(!session.current)this.next(session);
    return this.snapshotSession(session);
  }
  private selectedSession(mode?:SessionMode):Session|null{
    return mode?this.sessions[mode]:this.sessions[this.currentMode]??this.sessions.cards??this.sessions.reading;
  }
  private active(mode?:SessionMode):Session{
    const session=this.selectedSession(mode);
    if(!session)throw Error(t('当前没有进入复习。'));
    return session;
  }
  private findSession(id:string):Session|null{
    return Object.values(this.sessions).find(session=>session?.id===id)??null;
  }
  private requireSession(id:string):Session{
    const session=this.findSession(id);
    if(!session)throw Error(t('复习会话已改变。'));
    return session;
  }
  private quotaDeck(node:Material,session:Session,row:Row):string|null{
    return session.mode==='cards'?String(row.review_deck_id):node.folderId;
  }
  private matchesMode(node:Material,session:Session,row?:Row|null){
    if(session.mode==='reading'){
      if(node.kind==='folder'||(node.kind==='cloze'&&this.repository.query('SELECT enabled FROM review_cards WHERE node_id=?').get(node.id)?.enabled))return false;
    }else if(node.kind!=='cloze')return false;
    if(!session.folderId)return true;
    const scopeId=session.mode==='cards'&&isReviewDeckId(session.folderId)?row?.review_deck_id:node.folderId;
    for(let id=scopeId;id;id=this.profiles.folders.get(id)?.parentId??null){
      if(id===session.folderId)return this.profiles.folders.has(id);
    }
    return false;
  }
  private ready(id:string,mode:SessionMode){return this.repository.query(`SELECT ${mode==='cards'?'study_ready':'push_ready'} ready FROM nodes WHERE id=?`).get(id)?.ready;}
  private stateRow(node:Material,mode:SessionMode):Row|undefined {return this.repository.query(`SELECT * FROM ${mode==='cards'?'review_cards':'reading_state'} WHERE node_id=?`).get(node.id) as Row|undefined;}
  private priority(id:string):number{return pushPriority(this.pushContext(),id);}

  private pushContext():PushContext{return {repository:this.repository,settings:this.settings};}
  setReadingPosition(id:string,position:number):void{setReadingPosition(this.repository,id,position);}
  cardInfo(input:{id:string;offset?:number;horizon?:number}){return cardInfo(this.statsContext(),input);}
  statistics(input:{folderId?:string;days?:number}={}){return statistics(this.statsContext(),input);}

  readingStatistics(input:{folderId?:string;days?:number}={}){
    this.counts();
    const context=this.statsContext();
    const available=availableByFolder(context,dailySlots(this.quotaContext(),'all'),this.statsCache!.direct);
    const result=readingStatistics(context,input);
    return {...result,summary:{...result.summary,availableToday:available.get(input.folderId??null)?.reading??0}};
  }
  async simulateWorkload(folderId:string|null){return simulateWorkload(this.statsContext(),folderId);}
  private card(row:Row):DefaultSchedulerCard<'FSRS-7'>{
    if(!/^ts-fsrs\/6\.0\.0:FSRS-[67]$/.test(row.algorithm_version))throw Error(t('这张卡片的复习数据来自其他算法版本，需要迁移后使用。'));
    const state=JSON.parse(row.state);

    const card={...state,stabilityFast:state.stabilityFast??state.stability,dueAt:new Date(state.dueAt),lastReviewAt:state.lastReviewAt?new Date(state.lastReviewAt):null};
    if(!Number.isFinite(card.dueAt.getTime())||(card.lastReviewAt&&!Number.isFinite(card.lastReviewAt.getTime())))throw Error(t('复习日期无效。'));
    return card as DefaultSchedulerCard<'FSRS-7'>;
  }

  private quotaContext(session?:Session):QuotaContext{
    return {repository:this.repository,settings:this.settings,profiles:this.profiles,now:()=>this.now(),active:()=>session??this.active()};
  }

  private statsContext():StatsContext{
    return {repository:this.repository,profiles:this.profiles,settings:this.settings,now:()=>this.now(),
      learnAheadMs:()=>this.learnAheadMs(),blockedJson:()=>this.blockedCards().json,
      card:row=>this.card(row),schedulerForDeck:id=>this.schedulerForDeck(id),
      prerequisites:id=>this.prerequisites(id),leechLapses:id=>this.leechLapses(id),
      schedulerFor:settings=>StudyService.schedulerFor(settings)};
  }
  private sessionCounts(session:Session,blocked:string):StudySnapshot['counts']{
    const quota=this.quotaContext(session),slots=dailySlots(quota),context=this.statsContext();
    if(session.mode==='cards'){
      const {direct,intradayLearning,dayLearningByDeck}=reviewQueueCounts(quota,blocked,this.learnAheadMs());
      const deckId=session.folderId&&isReviewDeckId(session.folderId)?session.folderId:null;
      if(session.folderId&&!deckId)slots.set(null,{new:Infinity,review:Infinity,reading:Infinity});
      let dayLearning=0;
      for(const [id,count] of dayLearningByDeck){
        const revSlot=Math.max(0,slots.get(id)?.review??Infinity);
        const rootRevSlot=deckId===null?Math.max(0,slots.get(null)?.review??Infinity):Math.max(0,slots.get(deckId)?.review??Infinity);
        const allowed=Math.min(count,revSlot,rootRevSlot);
        dayLearning+=allowed;
        const entry=direct.get(id);
        if(entry&&revSlot!==Infinity){
          entry.review=Math.min(entry.review,Math.max(0,revSlot-allowed));
        }
      }
      const available=availableByFolder(context,slots,direct).get(deckId);
      return {new:available?.new??0,learning:intradayLearning+dayLearning,review:available?.review??0,readingDue:0};
    }
    const byFolder=this.counts();
    const counts=session.folderId?byFolder[session.folderId]:this.statsCache!.total;
    const available=availableByFolder(context,slots,this.statsCache!.direct).get(session.folderId);
    return {new:counts?.new??0,learning:counts?.learning??0,review:counts?.review??0,readingDue:available?.reading??0};
  }

  private queueContext(session:Session):QueueContext{
    return {...this.quotaContext(session),blockedJson:()=>this.blockedCards().json,card:row=>this.card(row),deckScheduler:id=>this.schedulerForDeck(id)};
  }
  private candidates(session:Session):string[]{return buildQueue(this.queueContext(session));}

  private lastGraded:{id:string;at:number}|null=null;
  private learnAheadMs(){
    const minutes=Number(this.settings.learnAheadMinutes??20);
    return Number.isFinite(minutes)&&minutes>0?minutes*60000:0;
  }
  private next(session:Session){
    this.ensureSessionDay(session);
    const blocked=this.blockedCards();session.current=null;
    if(session.mode!=='reading'){
      const scope=studyScope(session.mode,session.folderId);
      const urgent=this.repository.query(`SELECT r.node_id,r.day_learning FROM review_cards r JOIN nodes n ON n.id=r.node_id
        WHERE n.kind='cloze' AND n.deleted_at IS NULL AND n.study_ready=1 AND r.enabled=1 AND r.stage IN(1,3)
          AND COALESCE(r.day_learning,0)=0 AND COALESCE(r.buried_until,0)<=? AND r.due_at<=? AND ${unlocked} ${scope.filter}
          ORDER BY (COALESCE(json_extract(r.state,'$.reps'),0)=0), r.due_at, r.learning_step, r.node_id LIMIT 1`).get(this.now(),this.now(),blocked.json,...scope.args);
      if(urgent){session.current=String(urgent.node_id);session.token=randomUUID();session.shownAt=this.now();return;}
    }
    const quota=this.quotaContext(session),slots=dailySlots(quota);
    queuePasses:for(let pass=0;pass<2;pass++){
      if(!session.queue.length){
        session.queue=this.candidates(session);
        if(!session.queue.length)break queuePasses;
      }
      while(session.queue.length){
        const id=session.queue.shift()!,node=this.repository.getNode(id),row=node?this.stateRow(node,session.mode):null;
        const ready=node?this.ready(id,session.mode):0;
        const isBlocked=session.mode==='cards'&&blocked.ids.has(id);
        if(node&&this.matchesMode(node,session,row)&&ready&&row?.enabled&&!isBlocked&&
          Number(row.buried_until||0)<=this.now()&&Number(row.due_at)<=this.now()&&
          hasDailyQuota(quota,this.quotaDeck(node,session,row),row.stage,slots,Number(row.due_at),Number(row.day_learning||0))){
          session.current=id;session.token=randomUUID();session.shownAt=this.now();return;
        }
      }
    }

    if(session.mode!=='reading'&&this.learnAheadMs()>0){
      const scope=studyScope(session.mode,session.folderId);
      const aheadRows=this.repository.query(`SELECT r.node_id FROM review_cards r JOIN nodes n ON n.id=r.node_id
        WHERE n.kind='cloze' AND n.deleted_at IS NULL AND n.study_ready=1 AND r.enabled=1 AND r.stage IN(1,3)
          AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${unlocked} ${scope.filter}
          ORDER BY (COALESCE(json_extract(r.state,'$.reps'),0)=0), r.due_at, r.learning_step, r.node_id LIMIT 2`).all(this.now()+this.learnAheadMs(),this.now(),blocked.json,...scope.args) as Row[];

      const ahead=aheadRows.find(row=>String(row.node_id)!==this.lastGraded?.id)??aheadRows[0];
      if(ahead){session.current=String(ahead.node_id);session.token=randomUUID();session.shownAt=this.now();return;}
    }
  }
  snapshot(mode?:SessionMode):StudySnapshot {return this.snapshotSession(this.active(mode));}
  private snapshotSession(session:Session):StudySnapshot {
    this.ensureSessionDay(session);
    this.cleanupBuriedTags(this.now());
    const blocked=this.blockedCards();
    const scope=studyScope(session.mode,session.folderId);
    let item:StudyItem|null=null;
    if(session.current&&(session.mode!=='cards'||!blocked.ids.has(session.current))){
      const node=this.repository.getNode(session.current),row=node?this.stateRow(node,session.mode):null;
      if(node&&row&&this.matchesMode(node,session,row)){
        const isReview=session.mode==='cards',now=this.now();const preview=isReview?([1,2,3,4] as const).map(rating=>{
          const {result,dueAt,finalIntervalDays}=calculateFsrsGrade(this.gradeContext(),{node,before:row,rating,now});
          return {rating,dueAt,...(result.card.state===2?{days:finalIntervalDays}:{})};
        }):[];
        const readPreview=!isReview?pushSchedule(this.pushContext(),node.id,row,'read',now):null;
        const laterPreview=!isReview?pushSchedule(this.pushContext(),node.id,row,'later',now):null;
        item={id:node.id,token:session.token,kind:isReview?'fsrs':'reading',isTest:node.kind==='cloze',title:node.title,
          state:isReview?(row.stage===0?'new':row.stage===2?'review':'learning'):row.reps===0?'new':'review',
          priority:this.priority(node.id),revision:row.revision,preview,
          ...(!isReview&&readPreview&&laterPreview?{pushPreview:{
            read:readPreview.dueAt,
            later:laterPreview.dueAt,
            readDays:readPreview.interval>=86400000?studyDayInterval(now,readPreview.dueAt,this.settings.dayStartHour):undefined,
            laterDays:studyDayInterval(now,laterPreview.dueAt,this.settings.dayStartHour),
          }}:{})};
      }
    }
    const next=session.mode==='cards'
      ?this.repository.query(`SELECT MIN(r.due_at) due_at FROM review_cards r JOIN nodes n ON n.id=r.node_id
        WHERE n.deleted_at IS NULL AND n.study_ready=1 AND r.enabled=1 AND n.kind='cloze' AND ${unlocked} ${scope.filter}`).get(blocked.json,...scope.args)
      :this.repository.query(`SELECT MIN(${readingReleaseAt}) due_at FROM reading_state s JOIN nodes n ON n.id=s.node_id
        LEFT JOIN review_cards r ON r.node_id=n.id
        WHERE ${readingEligible} ${scope.filter}`).get(...scope.args);
    const shown=this.sessionCounts(session,blocked.json);
    const folderTitle=session.folderId?this.profiles.folders.get(session.folderId)?.title??t('牌组'):session.mode==='cards'?t('全部牌组'):t('全部待办');
    return {sessionId:session.id,folderId:session.folderId,folderTitle,mode:session.mode,item,completed:session.completed,
      canUndo:session.history.length>0,nextDueAt:next?.due_at?Number(next.due_at):null,postponed:session.postponed,
      counts:{new:shown.new,learning:shown.learning,review:shown.review,readingDue:shown.readingDue}};
  }
  private currentSubmission(session:Session,input:Submission){
    if(session.id!==input.sessionId)throw Error(t('复习会话已改变。'));
    if(!session.current||input.token!==session.token)throw Error(t('这张卡片已经提交。'));
    const node=this.repository.getNode(session.current),before=node?this.stateRow(node,session.mode):null;
    if(!node||!this.matchesMode(node,session,before))throw Error(t('卡片已删除、类型已改变或移出了当前牌组。'));
    if(session.mode==='cards'&&this.blockedCards().ids.has(node.id))throw Error(t('先修卡尚未掌握，请刷新队列。'));
    if(!this.ready(node.id,session.mode))throw Error(t('请先补全卡片内容，再继续。'));
    if(!before||before.revision!==input.revision||!before.enabled)throw Error(t('复习状态已改变，请刷新。'));
    return {node,before};
  }
  againDependents(input:Submission):AgainChildCandidate[]{
    const session=this.requireSession(input.sessionId);
    if(session.mode!=='cards')throw Error(t('请在检测卡复习中操作。'));
    const {node}=this.currentSubmission(session,input);
    return this.againCandidates(node.id);
  }
  recordForgotten(id:string):string{
    const node=this.repository.getNode(id);
    if(!node||node.kind!=='cloze')throw Error(t('请选择检测卡。'));
    const eventId=randomUUID(),now=this.now();
    this.repository.transaction(()=>{
      const before=this.stateRow(node,'cards');
      if(!before?.enabled||!this.ready(id,'cards')||!this.card(before).lastReviewAt)
        throw Error(t('只有已复习且未暂停的检测卡可以记录遗忘。'));
      const previous=this.operationState(id,before);
      this.applyFsrsGrade(node,before,Rating.Again,now,eventId,{source:'directory_forgotten'});
      this.logOperation(id,eventId,'directory-forgotten','fsrs',now,previous,this.stateRow(node,'cards')!);
    });
    this.clearQueues();
    this.invalidate();
    return eventId;
  }
  resetMemory(id:string){return resetCardMemory(this.mutationContext(),id);}
  clearMemoryHistory(id:string){return clearCardMemoryHistory(this.mutationContext(),id);}
  private againCandidates(id:string):AgainChildCandidate[]{
    const ids=this.dependencies.prerequisites(id);
    if(!ids.length)return [];
    return this.repository.query(`
      SELECT n.id,n.title,r.revision,r.due_at AS dueAt FROM nodes n JOIN review_cards r ON r.node_id=n.id
      WHERE n.id IN(SELECT value FROM json_each(?)) AND n.study_ready=1 AND r.enabled=1
        AND json_extract(r.state,'$.lastReviewAt') IS NOT NULL
      ORDER BY n.position,n.id
    `).all(JSON.stringify(ids)) as unknown as AgainChildCandidate[];
  }
  private checkedAgainChildren(id:string,selection:AgainChildSelection[]){
    if(!selection.length)return [];
    const candidates=new Map(this.againCandidates(id).map(card=>[card.id,card]));
    return selection.map(entry=>{
      const candidate=entry&&candidates.get(entry.id);
      if(!candidate||candidate.revision!==entry.revision)throw Error(t('所选子卡的关系或复习状态已变化，请重新选择。'));
      candidates.delete(candidate.id);
      const node=this.repository.getNode(candidate.id)!;
      return {node,before:this.stateRow(node,'cards')!};
    });
  }
  private operationState(id:string,row:Row){
    return {...row,_leech:!!this.repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'").get(id),
      _push:this.repository.query('SELECT * FROM reading_state WHERE node_id=?').get(id)};
  }
  private logOperation(id:string,eventId:string,sessionId:string,kind:'fsrs'|'reading',now:number,before:Row,after:Row){
    this.repository.query('INSERT INTO study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,?,?,?,?)')
      .run(eventId,sessionId,id,kind,now,JSON.stringify(before),JSON.stringify(this.operationState(id,after)));
  }

  private buryRelated(node:Material,now:number){return buryRelatedCards(this.enrollmentContext(),node,now);}

  private loadBalanceAdjust(presetKey:string,stage:unknown,enabled:unknown,dueAt:unknown,delta:number){
    this.scheduling.adjust(presetKey,stage,enabled,dueAt,delta);
  }
  private reviewIntervalDays(node:Material,reviewDeckId:string,raw:number,minimum:number,maximum:number,now:number,reps:number):number{
    return this.scheduling.reviewIntervalDays(node,reviewDeckId,raw,minimum,maximum,now,reps);
  }

  private gradeContext():GradeContext{
    return {repository:this.repository,settings:this.settings,profiles:this.profiles,
      card:row=>this.card(row),schedulerForDeck:id=>this.schedulerForDeck(id),
      reviewIntervalDays:(node,deckId,raw,minimum,maximum,now,reps)=>this.reviewIntervalDays(node,deckId,raw,minimum,maximum,now,reps),
      loadBalanceAdjust:(presetKey,stage,enabled,dueAt,delta)=>this.loadBalanceAdjust(presetKey,stage,enabled,dueAt,delta)};
  }
  private applyFsrsGrade(node:Material,before:Row,rating:1|2|3|4,now:number,eventId:string,details:Record<string,unknown>){
    applyFsrsGrade(this.gradeContext(),{node,before,rating,now,eventId,details});
  }
  grade(input:Submission&{rating?:1|2|3|4;action?:'read'|'later'|'soon'|'dismiss';position?:number;againChildren?:AgainChildSelection[]}):StudySnapshot {
    const session=this.requireSession(input.sessionId);
    if(session.submitted.has(input.token))return this.snapshotSession(session);
    const {node,before}=this.currentSubmission(session,input);
    if(!hasDailyQuota(this.quotaContext(session),this.quotaDeck(node,session,before),before.stage,undefined,Number(before.due_at),Number(before.day_learning||0)))throw Error(t('已达到此牌组的每日上限，请刷新队列。'));
    const now=this.now(),kind=session.mode==='cards'?'fsrs':'reading',eventId=input.token;
    if(input.againChildren!==undefined&&(kind!=='fsrs'||input.rating!==Rating.Again||!Array.isArray(input.againChildren)))
      throw Error(t('请在父卡的重来操作中选择子卡。'));
    try{
      this.repository.transaction(()=>{
        const children=this.checkedAgainChildren(node.id,input.againChildren??[]);

        if(Number.isFinite(Number(input.position)))
          this.repository.query('UPDATE reading_state SET reading_position=? WHERE node_id=?')
            .run(Math.min(1e8,Math.max(0,Math.floor(Number(input.position)))),node.id);
        const beforeOperation=this.operationState(node.id,before);
        if(kind==='fsrs'){
          if(![1,2,3,4].includes(Number(input.rating)))throw Error(t('评价无效。'));
          this.applyFsrsGrade(node,before,input.rating!,now,eventId,{durationMs:Math.max(0,Math.min(600000,now-session.shownAt))});
          for(const child of children){
            const childEvent=randomUUID(),previous=this.operationState(child.node.id,child.before);
            this.applyFsrsGrade(child.node,child.before,Rating.Again,now,childEvent,{source:'selected_child_again',parentEventId:eventId});
            this.logOperation(child.node.id,childEvent,againChildBatch+eventId,'fsrs',now,previous,this.stateRow(child.node,'cards')!);
          }

          const tagsBefore=readSchedule(this.repository,node.id)!;
          this.repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(node.id);

          this.repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(node.id);
          this.repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(node.id);
          recordTagChange(this.repository,node.id,now,tagsBefore,readSchedule(this.repository,node.id)!);

          const buried=this.buryRelated(node,now);
          if(buried.length)(beforeOperation as any)._buried=buried;
        }else{

          applyReadingAction(this.pushContext(),{node,before,action:input.action as ReadingAction,eventId,now});
        }
        if(input.action!=='soon')this.logOperation(node.id,eventId,session.id,kind,now,beforeOperation,this.stateRow(node,session.mode)!);
      });
    }catch(error){
      this.invalidate();
      throw error;
    }
    if(kind==='fsrs')this.lastGraded={id:node.id,at:now};
    session.submitted.add(eventId);
    if(input.action==='soon')session.queue.push(node.id);
    else{session.history.push(eventId);session.completed++;}
    this.invalidate();this.next(session);return this.snapshotSession(session);
  }

  unqueue(id:string):StudySnapshot {
    const session=this.active('reading');
    const displaced=session.current;
    session.queue=session.queue.filter(queued=>queued!==id);

    if(displaced&&displaced!==id)session.queue.unshift(displaced);
    session.current=id;
    session.submitted.delete(session.token);
    this.invalidate();return this.snapshotSession(session);
  }
  undo():StudySnapshot;
  undo(eventId:string|undefined,sessionId?:string):StudySnapshot|null;
  undo(requestedId?:string,sessionId?:string):StudySnapshot|null {
    const selected=sessionId?this.requireSession(sessionId):this.selectedSession();
    const requested=requestedId??(selected??this.active()).history.at(-1);
    if(!requested)throw Error(t('没有可撤销的复习。'));
    const event=findUndoableOperation(this.repository,requested);
    if(!event)throw Error(t('没有可撤销的复习。'));
    if(sessionId&&event.session_id!==sessionId)throw Error(t('复习会话已改变。'));
    const mode=event.kind==='fsrs'?'cards':'reading';
    const session=this.findSession(String(event.session_id))??this.sessions[mode];
    const eventId=String(event.event_id),nodeId=String(event.node_id),now=this.now();
    this.repository.transaction(()=>{
      const children=childOperations(this.repository,eventId);
      if(children.some(child=>child.undone_at!==null))throw Error(t('这批重来已被部分撤销。'));
      restoreOperation(this.repository,event,now);
      for(const child of children)restoreOperation(this.repository,child,now);
    });
    this.invalidate();
    if(!session)return null;
    if(session.id!==event.session_id)session.queue=[];
    const index=session.history.indexOf(eventId);
    if(index>=0){session.history.splice(index,1);session.completed--;}
    const node=this.repository.getNode(nodeId);
    if(node&&this.matchesMode(node,session,this.stateRow(node,mode))&&(mode!=='cards'||!this.blockedCards().ids.has(nodeId))){
      session.current=nodeId;session.token=randomUUID();return this.snapshotSession(session);
    }
    return this.refreshSession(session);
  }
}
