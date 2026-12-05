import type {NodeKind} from './model';
import {tagFromLabel} from './tags';

const PREFIX_KINDS:Record<string,NodeKind>={z:'topic',j:'cloze',t:'material'};

export interface CardSearchQuery{

  kinds:NodeKind[]|null;

  tag:string|null;

  text:string;
}

export function parseCardSearch(query:string):CardSearchQuery{
  let text=query.trim();
  const kinds:NodeKind[]=[];
  let tag:string|null=null;
  for(;;){
    const match=/^@([zjbt])(?![a-z0-9])/i.exec(text);
    if(!match)break;
    const letter=match[1].toLowerCase();
    text=text.slice(match[0].length).trim();
    if(letter==='b'){

      const [first,...rest]=text.split(/\s+/u);
      tag=first?tagFromLabel(first):'';
      text=rest.join(' ');
      continue;
    }
    const kind=PREFIX_KINDS[letter];
    if(!kinds.includes(kind))kinds.push(kind);
  }
  return {kinds:kinds.length?kinds:null,tag,text};
}

export function escapeLikeText(value:string):string{
  return value.replace(/[\\%_]/gu,'\\$&');
}

export function tagPattern(tag:string|null):string|null{
  if(tag===null)return null;
  if(!tag)return '%';
  return '%'+escapeLikeText(tag)+'%';
}

export interface SearchClauses{

  clauses:string[];
  args:any[];
}

export function prefixClauses(parsed:CardSearchQuery,alias:string):SearchClauses{
  const clauses:string[]=[],args:any[]=[];
  if(parsed.kinds){clauses.push(`${alias}.kind IN (${parsed.kinds.map(()=>'?').join(',')})`);args.push(...parsed.kinds);}
  const like=tagPattern(parsed.tag);
  if(like!==null){
    clauses.push(`EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=${alias}.id AND tg.tag LIKE ? ESCAPE '\\')`);
    args.push(like);
  }
  return {clauses,args};
}
