import { presenceSnapshot, visibleMood } from './presence.js';
import { activeOwnerDirectives, readSocialPerson, readSocialView } from './social/state.js';
import { readAffinityRanking, socialMemberNames } from './social/ranking.js';
import { fillSocialNames } from './social/names.js';
import { participationStatus } from './social/policy.js';
import { pippiActivityStatus } from './activity.js';
import { readPippiSelf, selfScopeVisible } from './social/self.js';
import { conversationMemory } from './memoryScope.js';
import { effectivePreferences } from './social/preferences.js';
import { activeModelName } from '../modelConfig.js';
import { messageInConversation } from '../messageFacts.js';

const pageSize = 30;
const page = (value:unknown) => Math.max(0,Math.floor(Number(value)||0));
const byTime = (a:any,b:any) => String(b.createdAt).localeCompare(String(a.createdAt));
const matches = (q:string,...values:any[]) => !q || values.some(v=>String(v||'').toLowerCase().includes(q));
const clean = (s:unknown) => String(s||'').trim().toLowerCase();

export async function loadPippiOverview(db: any, options: Record<string, any> = {}) {
  const groups = db.groups || [];
  const group = groups.find(g => String(g.groupId) === String(options.groupId)) || groups[0];
  if (!group) return buildPippiOverview(db, options);
  const scope = 'group:' + group.groupId;
  const names = socialMemberNames(db, scope);
  const ids = Object.keys(db.socialV2?.people || {}).filter(id => readSocialView(db, scope, id));
  ids.push(String(db.settings.ownerQq || ''));
  await fillSocialNames(db, scope, ids, names);
  return buildPippiOverview(db, options, names);
}

export function buildPippiOverview(db:any, options:Record<string,any>={}, resolved?: Map<string, string>) {
  const settings=db.settings, state=db.socialV2||{}, self=readPippiSelf(db);
  const groups=(db.groups||[]).map(g=>({groupId:String(g.groupId),name:g.name||String(g.groupId),enabled:g.enabled,mode:g.mode}));
  const group=groups.find(g=>g.groupId===String(options.groupId))||groups[0];
  const groupId=group?.groupId||'', scope=group?'group:'+groupId:'public';
  const account=String(settings.selfQq||''), owner=String(settings.ownerQq||'');
  const q=clean(options.q), userId=String(options.userId||''), kind=String(options.kind||'');
  const room=(row:any)=>row.scope===scope;
  const event={type:'group',groupId,userId};
  const rows=(db.messages||[]).filter(m=>m.accountId===account&&messageInConversation(m,event,account));
  const names=resolved || socialMemberNames({...db,messages:rows},scope);
  const presence=presenceSnapshot(db,groupId), observed=presence.groups[groupId]||null;
  const ranking=readAffinityRanking(db,scope,200,names);
  const changes=(state.transitions||[]).filter(room).reverse();
  const decisions=(state.decisions||[]).filter(room).reverse();
  const known=new Set<string>([...names.keys(),...ranking.entries.map(p=>p.userId),...Object.values<any>(state.views||{}).filter(room).map(v=>v.userId)]);
  const roomObservation=state.presence?.version===2 && state.presence.account===account ? state.presence.groups[groupId] : null;
  for(const id of Object.keys(roomObservation?.people||{}))known.add(id);
  if(owner)known.add(owner);
  const people=[...known].filter(Boolean).map((id):any=>{
    const person=readSocialPerson(db,id);
    return {userId:id,nickname:names.get(id)||id,owner:id===owner,affinity:person?.affinity,familiarity:person?.familiarity};
  }).sort((a,b)=>Number(b.owner)-Number(a.owner)||(b.affinity?.score??-1)-(a.affinity?.score??-1)||a.nickname.localeCompare(b.nickname,'zh-CN'));
  const selected=people.find(p=>p.userId===userId);
  const memory=selected?conversationMemory(db,event):null;
  const experiences=self.experiences.filter(e=>selfScopeVisible(e.scope,scope)).sort(byTime);
  const person=selected?{...selected,view:readSocialView(db,scope,userId),preferences:effectivePreferences(db,event),
    memory:memory?{id:memory.id,summary:memory.summary,traits:memory.traits,preferences:memory.preferences,manualNotes:memory.manualNotes,updatedAt:memory.updatedAt}:null,
    impression:db.socialV2?.presence?.groups?.[groupId]?.people?.[userId]?.impression||'',
    transitions:changes.filter(t=>t.userId===userId).slice(0,30),
    experiences:experiences.filter(e=>e.participants.includes(userId)).slice(0,12)}:null;

  // A decision may be revised several times. Display the latest stage together
  // with the actual receipt and preserve earlier stages for inspection.
  const inbound=new Map<string,any>(),sent=new Map<string,any[]>();
  const events:any[]=[];
  for(const m of rows){
    if(m.role==='user'){inbound.set(String(m.sourceMessageId||m.messageId||m.id),m);continue;}
    if(m.role!=='assistant')continue;
    const id=String(m.triggerMessageId||m.replyToMessageId||'');
    if(id)sent.set(id,[...(sent.get(id)||[]),m]);
    events.push({id:'send-'+m.id,kind:'send',createdAt:m.confirmedAt||m.createdAt,requestId:m.requestId,
      userId:m.replyToUserId||'',title:m.originModule||'回复',text:String(m.content||'').slice(0,500),outcome:m.deliveryOutcome});
  }
  const turnMap=new Map<string,any>();
  for(const d of decisions){
    const id=String(d.messageIds?.at(-1)||d.id);
    const m=inbound.get(id);
    if(!turnMap.has(id))turnMap.set(id,{id,requestId:m?.requestId||'',createdAt:d.createdAt,userId:d.userId,
      text:String(m?.content||'').slice(0,200),stages:[],receipts:(sent.get(id)||[]).map(r=>({outcome:r.deliveryOutcome,module:r.originModule}))});
    turnMap.get(id).stages.push(d);
  }
  for(const t of changes)events.push({id:t.id,kind:'relationship',createdAt:t.createdAt,userId:t.userId,title:names.get(t.userId)||t.userId,text:t.reason,requestId:inbound.get(t.messageIds?.at(-1))?.requestId});
  for(const o of roomObservation?.observations||[])events.push({id:o.messageIds.join('/'),kind:'observation',createdAt:o.createdAt,
    title:o.topic,text:o.noticed,participants:[...new Set(o.messageIds.map(id=>inbound.get(id)?.userId).filter(Boolean))],
    requestId:inbound.get(o.messageIds.at(-1))?.requestId});
  for(const e of experiences){
    const sources=e.sources.map(s=>({id:s.id,kind:s.kind,at:s.at,title:s.title,
      url:s.url?.startsWith('https://osu.ppy.sh/')?s.url:undefined,
      requestId:s.scope===scope?inbound.get(s.id)?.requestId:undefined}));
    events.push({id:e.id,kind:'experience',createdAt:e.createdAt,title:e.fact,text:e.impression,scope:e.scope,
      revision:e.revision,corrected:e.corrected,participants:e.participants,sources,
      related:changes.filter(t=>t.messageIds?.some(id=>sources.some(s=>s.id===id&&s.kind==='message'))).map(t=>({id:t.id,userId:t.userId,reason:t.reason})).slice(0,8)});
  }
  const timeline=events.filter(e=>(!options.from||Date.parse(e.createdAt)>=Number(options.from))
    &&(!options.until||Date.parse(e.createdAt)<Number(options.until))
    &&(!kind||e.kind===kind)&&(!options.person||e.userId===options.person||e.participants?.includes(options.person))
    &&matches(q,e.title,e.text,e.userId,names.get(e.userId),...(e.participants||[]).map(id=>names.get(id)))).sort(byTime);
  const offset=page(options.offset);
  const turns=[...turnMap.values()].filter(t=>!options.speaker||t.userId===options.speaker);
  const mood=visibleMood(db,scope);
  const activity=pippiActivityStatus(db);
  return {ok:true,groups,
    revision:{social:state.revision||0,self:self.revision,presence:presence.updatedAt},
    identity:{name:'Pippi',selfQq:account,owner,model:activeModelName(settings),provider:settings.llmProvider,
      presenceEnabled:settings.presenceEnabled===true,socialV2Enabled:settings.socialV2Enabled===true,
      globalPaused:!!settings.globalPaused,llmEnabled:settings.llmEnabled!==false,saving:!!settings.tokenSavingMode},
    self:{...presence.self,mood,activity,focus:self.focus.filter(f=>selfScopeVisible(f.scope,scope)),
      localFocus:presence.self.focus,hasObservation:!!observed?.observations,
      moodSources:self.mood&&selfScopeVisible(self.mood.scope,scope)?self.mood.evidenceIds.map(id=>inbound.get(id)?.requestId).filter(Boolean):[]},
    archived:(state.observationArchive||[]).length,
    selected:group?{groupId,scope,group,presence:observed,participation:participationStatus(db,group),
      person,people,names:Object.fromEntries(names),ranking,decisions:decisions.slice(0,60),transitions:changes.slice(0,12),
      turns:turns.slice(page(options.turnOffset),page(options.turnOffset)+pageSize),turnTotal:turns.length,
      latestTurns:[...turnMap.values()].slice(0,5),latestActions:events.filter(e=>e.kind==='send').sort(byTime).slice(0,4),
      experiences:experiences.slice(0,5).map(e=>({id:e.id,fact:e.fact,impression:e.impression,createdAt:e.createdAt,scope:e.scope})),
      experienceTotal:experiences.length,timeline:timeline.slice(offset,offset+pageSize),timelineTotal:timeline.length,
      directives:activeOwnerDirectives(db,scope),assessmentLimit:settings.socialMaxAssessmentsPerHour||0,
    }:null};
}
