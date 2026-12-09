import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { createTestDataDir, assertNotProduction, cleanupTestDir } from './test-isolation.mjs';

const dir=createTestDataDir('shared-voice');
assertNotProduction(dir);
process.env.DATA_DIR=dir;
const {PIPPI_CORE,DEFAULT_SHARED_VOICE,migratePersonaSettings}=await import('../server/bot/personaSettings.ts');
const {buildPippiPrompt,getPippiPromptSectionCatalog,programPersonaSections}=await import('../server/bot/persona.ts');
const {buildPrompt}=await import('../server/bot/prompt.ts');
const {ensureStore,updateDb,readDb,publicDb,restoreConfigSnapshot}=await import('../server/store.ts');
ensureStore();
after(()=>cleanupTestDir(dir));

const lines=[
  '语句结尾多加语气词，尽量不要使用动词结尾',
  '标点符号不要用的过于完美，句号不要在句末之外出现',
  '不要把自己接下来的行为预告出来，例如：那我不追问了；行，记住了 这类句式在回复中不要出现',
];
const legacy=PIPPI_CORE.replace('【基本原则】','【推图】\n\nOLD_TOOL_INSTRUCTIONS\n\n【基本原则】')
  +'\n\n【说话语气】\n'+lines.join('\n');
const old=()=>({coreIdentity:legacy,osuKnowledge:'OLD_KNOWLEDGE',factBoundaries:'OLD_FACTS'});
const group={groupId:'100',name:'测试群',enabled:true,mode:'mention'};
const event={type:'group',source:'onebot',groupId:'100',userId:'201',nickname:'测试',messageId:'sample',text:'你好',atTargets:['300'],images:[]};

function system(saving,sections){
  const db=structuredClone(readDb());
  Object.assign(db.settings,{selfQq:'300',ownerQq:'200',tokenSavingMode:saving,personaPromptSections:sections,personalityPrompt:'GLOBAL_NOTE'});
  db.groups=[group];
  return buildPrompt(db,group,event,{policy:'normal'})[0].content;
}

test('new installs share the three original lines exactly once in both chat modes',()=>{
  assert.equal(DEFAULT_SHARED_VOICE,lines.join('\n'));
  assert.ok(!PIPPI_CORE.includes('【推图】')&&!PIPPI_CORE.includes('【说话语气】'));
  const catalog=getPippiPromptSectionCatalog();
  assert.equal(catalog.find(s=>s.id==='sharedVoice').defaultContent,DEFAULT_SHARED_VOICE);
  assert.ok(!catalog.some(s=>['osuKnowledge','factBoundaries'].includes(s.id)));
  for(const saving of [false,true]){
    const prompt=system(saving,{});
    for(const line of lines)assert.equal(prompt.split(line).length-1,1);
    assert.ok(prompt.includes('GLOBAL_NOTE'));
    const custom=system(saving,{coreIdentity:'CUSTOM_IDENTITY',sharedVoice:'保留换行\n  CUSTOM_VOICE'});
    assert.equal(custom.includes('CUSTOM_IDENTITY'),!saving);
    assert.ok(custom.includes('保留换行\n  CUSTOM_VOICE'));
    assert.ok(!custom.includes(lines[0]));
    assert.ok(!system(saving,{sharedVoice:''}).includes(lines[0]));
  }
});

test('legacy template follows new defaults, archives the exact original locally and migrates only once',()=>{
  for(const newline of ['\n','\r\n']){
    const original=legacy.replaceAll('\n',newline);
    const db={settings:{personaPromptSections:{...old(),coreIdentity:original}}};
    migratePersonaSettings(db);
    assert.deepEqual(db.settings.personaPromptSections,{sharedVoice:lines.join(newline)});
    assert.equal(db.personaArchive.find(r=>r.field==='coreIdentity').content,original);
    const once=structuredClone(db);
    migratePersonaSettings(db);
    assert.deepEqual(db,once);
    for(const saving of [false,true]){
      const prompt=system(saving,db.settings.personaPromptSections);
      assert.ok(prompt.includes(lines.join(newline)));
      assert.ok(!prompt.includes('OLD_TOOL_INSTRUCTIONS'));
    }
  }
});

test('personal edits around the retired section survive, including literal tool names',()=>{
  const custom='自写的世界观 query_osu\n保留这里的空格  ';
  const db={settings:{personaPromptSections:{
    coreIdentity:custom+'\n'+legacy.replace('【基本原则】','【基本原则】\n独立备注'),
    sharedVoice:'单独保存的语气',sceneCasual:'我的日常场景',
  }}};
  migratePersonaSettings(db);
  const sections=db.settings.personaPromptSections;
  assert.ok(sections.coreIdentity.startsWith(custom));
  assert.ok(sections.coreIdentity.includes('独立备注'));
  assert.equal(sections.sharedVoice,'单独保存的语气');
  assert.equal(sections.sceneCasual,'我的日常场景');
  const free={settings:{personaPromptSections:{coreIdentity:'自定义\n【推图】\n个人例句\n【说话语气】\n保留整段'}}};
  const before=structuredClone(free);
  migratePersonaSettings(free);
  assert.deepEqual(free,before);
});

test('a user who removed only the legacy tool paragraph still gets one copy of the voice',()=>{
  const coreIdentity=PIPPI_CORE+'\n\n【说话语气】\n'+DEFAULT_SHARED_VOICE;
  const db={settings:{personaPromptSections:{coreIdentity}}};
  migratePersonaSettings(db);
  assert.deepEqual(db.settings.personaPromptSections,{sharedVoice:DEFAULT_SHARED_VOICE});
  assert.equal(db.personaArchive[0].content,coreIdentity);
});

test('program facts cannot be replaced even by old settings passed directly to the assembler',()=>{
  const prompt=buildPippiPrompt({scene:'casual',promptSections:{coreIdentity:'CUSTOM',factBoundaries:'OLD_FACTS',osuKnowledge:'OLD_KNOWLEDGE'}});
  for(const section of programPersonaSections)assert.ok(prompt.includes(section.content));
  assert.ok(prompt.includes('CUSTOM')&&!prompt.includes('OLD_FACTS')&&!prompt.includes('OLD_KNOWLEDGE'));
});

test('settings saves and snapshot restores use the same migration and keep archives off the heartbeat',()=>{
  updateDb(d=>{d.settings.personaPromptSections=old()});
  assert.equal(readDb().settings.personaPromptSections.sharedVoice,DEFAULT_SHARED_VOICE);
  assert.equal(readDb().personaArchive.length,3);
  assert.ok(!JSON.stringify(publicDb(readDb())).includes('OLD_TOOL_INSTRUCTIONS'));
  updateDb(d=>{
    d.settings.personaPromptSections={sharedVoice:'temporary'};
    d.configSnapshots=[{at:new Date().toISOString(),settings:{personaPromptSections:old()}}];
    assert.ok(restoreConfigSnapshot(d,0));
  });
  assert.deepEqual(readDb().settings.personaPromptSections,{sharedVoice:DEFAULT_SHARED_VOICE});
  assert.equal(readDb().personaArchive.length,3);
  const disk=JSON.parse(fs.readFileSync(path.join(dir,'db.json'),'utf8'));
  assert.deepEqual(disk.settings.personaPromptSections,{sharedVoice:DEFAULT_SHARED_VOICE});
  assert.equal(disk.personaArchive.find(r=>r.field==='coreIdentity').content,legacy);
});
