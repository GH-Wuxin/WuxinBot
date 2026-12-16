import { workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { processIncoming } from './bot.js';
import { readDb, getDataDir } from './store.js';
import { waitForBackgroundTasks } from './backgroundTasks.js';
import { beginOutboundMessage, finishOutboundMessage } from './messageFacts.js';
import { agentRuns, consoleValue } from './agentConsole.js';
import { requestTraceIdFor } from './requestTrace.js';
import { inSandbox } from './sandboxPolicy.js';
import { closeSkillCardBrowser } from './bots/skillCard/browser.js';
import { flushPresence } from './bot/presence.js';

function localPreviews(text: string) {
  const images: string[] = [];
  const root = fs.realpathSync(getDataDir()) + path.sep;
  for (const match of text.matchAll(/\[CQ:image,file=(file:\/\/[^,\]]+)/g)) {
    try {
      const file = fs.realpathSync(fileURLToPath(match[1]));
      if (!file.startsWith(root) || fs.statSync(file).size > 5_000_000) continue;
      const mime = ({'.jpg':'jpeg','.jpeg':'jpeg','.png':'png','.webp':'webp'})[path.extname(file)];
      if (mime) images.push('data:image/'+mime+';base64,'+fs.readFileSync(file).toString('base64'));
    } catch { /* The receipt still shows the image marker. */ }
  }
  return images;
}

export async function run() {
  if (!inSandbox) throw new Error('需要隔离的沙盒');
  const {event} = workerData;
  const db = readDb();
  const before = {
    transitions: new Set(db.socialV2.transitions.map(t=>t.id)),
    experiences: new Set(db.socialV2.self.experiences.map(e=>e.id)),
    profiles: JSON.stringify(db.memories),
  };
  const sent:any[]=[];
  const start=Date.now();
  try {
    const result=await processIncoming(event,async(e,text,options={})=>{
      const id=beginOutboundMessage(db,e,text,options);
      const messageId='local-'+crypto.randomUUID();
      finishOutboundMessage(id,'confirmed_success',messageId);
      const record=db.messages.find(m=>m.id===id);
      const images=localPreviews(String(text));
      if(images.length && record)record.media={images:images.map(url=>({url,type:'image'}))};
      sent.push({messageId,elapsedMs:Date.now()-start,text:consoleValue(record?.content || String(text)),images,module:record?.originModule});
      return {outcome:'confirmed_success',messageId};
    });
    if(event.type==='group' && db.settings.presenceEnabled)await flushPresence(event.groupId);
    const background=await waitForBackgroundTasks(20_000);
    const run=agentRuns(db,{id:requestTraceIdFor(event)});
    const changes=consoleValue({
      relations:db.socialV2.transitions.filter(t=>!before.transitions.has(t.id)),
      experiences:db.socialV2.self.experiences.filter(e=>!before.experiences.has(e.id)),
      memoryChanged:before.profiles!==JSON.stringify(db.memories),background,
    });
    // Never keep credentials, unbounded traces or the worker's usage counters
    // in the session. Subsequent turns take the current provider configuration.
    const state={...db,settings:{},usageEvents:[],toolCallLogs:[],messages:db.messages.slice(-220),decisions:db.decisions.slice(-220)};
    return {state,view:{preview:false,run,sent,changes,messageId:event.messageId,
      decision:{shouldReply:!!result?.replied,reason:consoleValue(result?.reason || (result && 'error' in result ? result.error : '') || '')}}};
  } finally {await closeSkillCardBrowser();}
}
