export const LOCAL_CHANGE_DELAY_MS=1500;

export const LOCAL_CHANGE_MAX_DELAY_MS=10000;

export const LOCAL_CHANGE_ACTIONS:ReadonlySet<string>=new Set([

  'save','setAnchor','removeHighlight','pasteHighlight','undoHighlightPaste',

  'create','createMemoryChild','rename','move','restoreMove','moveCards','restoreMovedCards','moveAsParent','restoreParentMove','placeDirectCards','undoDirectCards',
  'remove','undoCreation','trashRestore','trashPurge','trashCleanup','changeKind',
  'zoneCreateContainer','zoneRenameContainer','zoneMoveContainer','zoneRemoveContainer','zoneRestoreContainer','zoneMoveCards',

  'saveImageOcclusion','undoImageOcclusion',

  'addRelatedCard','addMemoryChild','addMemoryPrerequisites','addHighlightMemoryRelation','removeCardRelation','removeAllCardRelations','setPrerequisite',
  'setDirectedHighlight','convertHighlight','moveMemoryChild','dropMemoryChild','dropMemoryParent','relateMemoryCards',
  'restoreMemoryEdges','removeCurrentCardRelations','restoreCardRelations',

  'addCardTag','removeCardTag',

  'importAnkiExport',

  'recordForgotten','resetMemory','clearMemoryHistory','reviewAgainDependents',
  'reviewGrade','reviewUndo',
  'setPriority','setStudyEnabled','setStudyEnabledBatch','restoreStudyEnabledBatch',
  'enrollReadingCard','undoReadingEnrollment',
  'buryCard','undoBuryCard','setCardHold','pauseCard','undoPauseCard',
  'setPushEnabled','setReadingPosition','readingUnqueue',

  'configSave',
]);

export function isLocalChangeAction(action:string):boolean{
  return LOCAL_CHANGE_ACTIONS.has(action);
}

export type ChangePushOptions={

  push:()=>Promise<void>;

  delayMs?:number;

  maxDelayMs?:number;
  onError?:(error:unknown)=>void;
};

export type ChangePush={

  notify:()=>void;
  stop:()=>void;

  busy:()=>boolean;
};

export function createChangePush({push,delayMs=LOCAL_CHANGE_DELAY_MS,maxDelayMs=LOCAL_CHANGE_MAX_DELAY_MS,onError}:ChangePushOptions):ChangePush{
  let timer:ReturnType<typeof setTimeout>|undefined;
  let firstAt=0;
  let running=false;
  let again=false;
  let stopped=false;
  async function run(){
    if(stopped)return;
    if(running){again=true;return;}
    running=true;
    try{
      await push();
    }catch(error){
      onError?.(error);
    }finally{
      running=false;
      if(again){again=false;schedule();}
    }
  }
  function schedule(){
    if(stopped)return;
    const now=Date.now();
    if(timer===undefined)firstAt=now;else clearTimeout(timer);
    const delay=Math.min(delayMs,Math.max(0,maxDelayMs-(now-firstAt)));
    timer=setTimeout(()=>{timer=undefined;void run();},delay);
    timer.unref?.();
  }
  return {
    notify:schedule,
    stop(){
      stopped=true;
      if(timer!==undefined){clearTimeout(timer);timer=undefined;}
    },
    busy:()=>running||again||timer!==undefined,
  };
}
