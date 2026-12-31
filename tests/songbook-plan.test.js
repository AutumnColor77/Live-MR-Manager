import { describe, it, expect } from 'vitest';
import { compareFields, planSync, validateCatalog } from '../src/js/songbook-plan.js';
import { buildSongbookMetaPatch } from '../src/js/songbook-sync.js';

const web = { id:'web1', title:'A', artist:'B', tags:[], enabled:true, revision:1 };
const local = { localUuid:'local1', path:'a.mp3', title:'A', artist:'B' };
const link = {localUuid:'local1',remoteSongId:'web1',remoteRevision:1,syncStatus:'ok'};
const kinds = (...args) => planSync(...args).map(t => t.kind);

describe('sync decisions', () => {
  const replacement = {...local,localUuid:'new'};
  const base = {local:{title:'A',artist:'B',bpm:90},remote:{title:'A',artist:'B',bpm:90}};
  const previous = {...link,baseSnapshot:JSON.stringify(base)};
  it('recovers the baseline without treating the old UUID as an established link', () => {
    const [task] = planSync([replacement],[web],[previous]);
    expect(task).toMatchObject({kind:'merge',restored:false,recoveryBase:base});
    expect(task.link).toBeUndefined();
    const [again] = planSync([replacement],[web],[{...previous,localUuid:'new'}]);
    expect(again.link.localUuid).toBe('new');
    expect(again.recoveryBase).toBeUndefined();
  });
  it('recognizes a web rename and still defers simultaneous edits after UUID loss', () => {
    const [task] = planSync([replacement],[{...web,title:'C',revision:2}],[previous]);
    expect(task.kind).toBe('merge');
    expect(compareFields({...base.local,bpm:95},{...base.remote,title:'C'},task.recoveryBase))
      .toEqual({push:{bpm:95},pull:{title:'C'},conflicts:[]});
    expect(compareFields({bpm:95},{bpm:105},task.recoveryBase).conflicts).toEqual(['bpm']);
  });
  it('never recovers hidden, deleted, malformed or ambiguous links automatically', () => {
    for (const l of [{...previous,deleted:true},{...previous,syncStatus:'hidden'},
      {...previous,baseSnapshot:'{'},link]) {
      expect(planSync([replacement],[web],[l])[0].restored).toBe(true);
    }
    expect(planSync([replacement],[{...web,enabled:false}],[previous])[0].restored).toBe(true);
    expect(kinds([replacement,{...local,localUuid:'other',path:'b'}],[web],[previous]))
      .toEqual(['ambiguous','ambiguous']);
    expect(kinds([replacement],[web,{...web,id:'other'}],[previous])).toEqual(['ambiguous']);
    const videoBase = {...base,local:{...base.local,originalUrl:'https://youtu.be/abc123xyz01'}};
    expect(kinds([{...replacement,path:'https://youtu.be/abc123xyz02'}],[web],
      [{...previous,baseSnapshot:JSON.stringify(videoBase)}])).toEqual(['ambiguous']);
  });
  it('imports on an empty PC regardless of origin and never disables missing rows', () => {
    expect(kinds([], [web,{...web,id:'web2',origin:'push'}], [])).toEqual(['import','import']);
    expect(kinds([], [web], [link])).toEqual([]);
    expect(kinds([], [{...web,enabled:false}], [])).toEqual([]);
    expect(() => planSync(null,[web],[])).toThrow();
  });
  it('only hides explicitly deleted links and detects a simultaneous edit', () => {
    const deleted = {...link,deleted:true};
    expect(kinds([], [web], [deleted])).toEqual(['hide']);
    expect(planSync([], [{...web,revision:2}], [deleted])[0].conflict).toBe(true);
    expect(kinds([], [{...web,enabled:false}], [deleted])).toEqual(['ack']);
    expect(kinds([{...local,localUuid:'new'}], [web], [deleted])).toEqual(['merge']);
  });
  it('reserves IDs across renaming, missing songs and uncertain registration responses', () => {
    expect(kinds([{...local,title:'C'}],[web],[link])).toEqual(['merge']);
    expect(kinds([local],[],[link])).toEqual(['missing']);
    expect(kinds([local],[{...web,requestId:'local1',title:'C'}],[{localUuid:'local1'}])).toEqual(['merge']);
  });
  it('does not guess duplicate identities or conflicting video ids', () => {
    expect(kinds([local],[web,{...web,id:'other'}],[])).toEqual(['ambiguous']);
    expect(kinds([local,{...local,localUuid:'other',path:'b.mp3'}],[web],[])).toEqual(['ambiguous','ambiguous']);
    expect(kinds([{...local,path:'https://youtu.be/abc123xyz01'}],[{...web,originalUrl:'https://youtu.be/abc123xyz02'}],[])).toEqual(['ambiguous']);
  });
  it('rejects malformed responses, stale servers and wrong channels', () => {
    const data = {syncVersion:2,channelId:'a',songs:[web]};
    expect(validateCatalog(data,'a')).toEqual([web]);
    for (const bad of [{}, {...data,channelId:'b'}, {...data,songs:[web,web]}, {...data,songs:null}]) {
      expect(() => validateCatalog(bad,'a')).toThrow();
    }
  });
  it('does not force a hidden song public', () => {
    expect(buildSongbookMetaPatch({...local,tags:['tag']},{...web,enabled:false})).not.toHaveProperty('enabled');
  });
  it('merges independent edits, asks about incompatible edits and respects choices', () => {
    const base = {local:{title:'A',bpm:100},remote:{title:'A',bpm:100}};
    const a = { title:'B', bpm:100 }, b = { title:'A', bpm:120 };
    expect(compareFields(a,b,base)).toEqual({push:{title:'B'},pull:{bpm:120},conflicts:[]});
    b.title = 'C';
    expect(compareFields(a,b,base).conflicts).toEqual(['title']);
    expect(compareFields(a,b,base,'local').push).toEqual({title:'B'});
    expect(compareFields(a,b,base,'remote').pull).toEqual(b);
    expect(compareFields(a,b,null).conflicts).toEqual(['title','bpm']);
  });
  it('defers legacy deletions without a channel and lets explicit links win over title matches', () => {
    expect(kinds([], [web], [], new Set(['a\0b']))).toEqual(['legacy']);
    const renamed = {...web,id:'web2',title:'Revised'};
    const placeholder = {...local,path:'songbook:song:web2'};
    const [matched] = planSync([placeholder],[web,renamed],[]);
    expect(matched.web.id).toBe('web2');
  });
  it('offers reconnection after a delete and keeps a web-only hidden song private', () => {
    const hidden = {...web, enabled:false};
    const [task] = planSync([{...local,localUuid:'new'}],[hidden],[{...link,syncStatus:'hidden'}]);
    expect(task).toMatchObject({kind:'merge',restored:true});
    expect(planSync([], [hidden], [])).toEqual([]);
  });
  it('does not overwrite a blank local category or URL merely because a snapshot differs', () => {
    const a = {category:'',originalUrl:null};
    const b = {category:'KPOP',originalUrl:'https://example.com'};
    expect(compareFields(a,b,{local:a,remote:b})).toEqual({push:{},pull:{},conflicts:[]});
  });
  it('plans 1000 established songs without creating duplicates', () => {
    const rows = Array.from({length:1000},(_,i)=>String(i));
    const tasks = planSync(rows.map(i=>({...local,localUuid:i,path:i})),rows.map(i=>({...web,id:i})),
      rows.map(i=>({...link,localUuid:i,remoteSongId:i})));
    expect(tasks.length).toBe(1000);
    expect(tasks.every(t => t.kind==='merge' && t.web.id===t.song.localUuid)).toBe(true);
  });
});
