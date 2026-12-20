import { Inline, Toolbar } from "../../design-system/index.ts";
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, EmptyState, Field, Input, Loading, MediaFrame, Pagination, Section, Select, Tabs, Textarea, ToggleTag, usePagedItems } from '../../design-system/index.ts';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { copyText } from '../../copy-text.ts';
import { INSTRUMENTS, INSTRUMENT_BY_ID, INSTRUMENT_FAMILIES, INSTRUMENT_REGISTERS, filterInstruments, type Instrument } from './instrument-catalog.ts';
import { instrumentImage, instrumentSampleUrl, INSTRUMENT_CREDITS_URL } from './instrument-assets.ts';
import { InstrumentPlayer, type InstrumentPlayback } from './instrument-player.ts';
import { INSTRUMENT_TEMPOS, INSTRUMENT_MIN_TRACKS, INSTRUMENT_MAX_TRACKS, INSTRUMENT_SCENARIOS, INSTRUMENT_RECIPES, INSTRUMENT_ROLES, INSTRUMENT_SCORES, instrumentMix, instrumentPlan, instrumentReference, recipeTracks, type InstrumentRecipe, type InstrumentRole, type InstrumentTrack } from './instrument-score.ts';
import './instrument-studio.css';

type StudioView = 'atlas' | 'compare' | 'ensemble';
const DEFAULT_RECIPE = INSTRUMENT_RECIPES.findIndex(item => item.category === '音乐 MV');

function InstrumentTempo({ value, onChange, original }: { value: number; onChange: (value: number) => void; original?: number }): JSX.Element {
  return <div className="ds-field"><span className="ds-label">试听速度</span>
    <Inline className="instrument-row" role="group" aria-label="试听速度">{original && <ToggleTag pressed={value === original} onPressedChange={() => onChange(original)}>预设原速 · {original} BPM</ToggleTag>}{INSTRUMENT_TEMPOS.map(item => <ToggleTag key={item.bpm} pressed={value === item.bpm} onPressedChange={() => onChange(item.bpm)}>{item.label}</ToggleTag>)}<span className="ds-hint">当前 {value} BPM</span></Inline>
  </div>;
}

function InstrumentArtwork({ instrument, detail = false }: { instrument: Instrument; detail?: boolean }): JSX.Element {
  const [failed, setFailed] = useState(false), [retry, setRetry] = useState(0);
  return <div className={detail ? 'instrument-artwork is-detail' : 'instrument-artwork'}>
    <MediaFrame variant="print" ratio="square">
      {failed ? <span className="ds-hint" role="alert">图鉴加载失败</span> : <img key={retry} src={instrumentImage(instrument.id)} alt={`${instrument.name}外观示意图`} width={640} height={640} loading="lazy" decoding="async" onError={() => setFailed(true)} />}
    </MediaFrame>
    <MediaInfoBadge kind="image" staticInfo={{ kind: 'image', width: 640, height: 640, probe: 'ready', model: { label: null, source: 'none' } }} variant={detail ? 'full' : 'compact'} />
    {failed && detail && <Button size="sm" onClick={() => { setFailed(false); setRetry(value => value + 1); }}>重试图鉴</Button>}
  </div>;
}

function InstrumentFacts({ instrument, compact = false }: { instrument: Instrument; compact?: boolean }): JSX.Element {
  return <dl className="instrument-facts">
    <dt>音区</dt><dd>{instrument.registers.join('／')}。{instrument.registerNote}</dd>
    <dt>听感</dt><dd>{instrument.sound}</dd><dt>场景</dt><dd>{instrument.scenes}</dd>
    <dt>节奏</dt><dd>{instrument.rhythm}</dd><dt>旋律</dt><dd>{instrument.melody}</dd>
    {!compact && <><dt>搭配</dt><dd>{instrument.pairing}</dd></>}
  </dl>;
}

function InstrumentSelect({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }): JSX.Element {
  return <Field label={label}><Select aria-label={label} value={value} onValueChange={onChange}>
    {Object.keys(INSTRUMENT_FAMILIES).map(family => <optgroup key={family} label={family}>{INSTRUMENTS.filter(item => item.family === family).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</optgroup>)}
  </Select></Field>;
}

export function InstrumentStudio(): JSX.Element {
  const id = useId(), referenceField = useRef<HTMLTextAreaElement>(null);
  const player = useRef<InstrumentPlayer | null>(null);
  const [view, setView] = useState<StudioView>('atlas');
  const [selectedId, setSelectedId] = useState('upright_piano'), [family, setFamily] = useState('全部'), [register, setRegister] = useState('全部音区'), [query, setQuery] = useState('');
  const [a, setA] = useState('upright_piano'), [b, setB] = useState('flute');
  const [ensembleScoreId, setEnsembleScoreId] = useState(INSTRUMENT_RECIPES[DEFAULT_RECIPE].scoreId), [bpm, setBpm] = useState(INSTRUMENT_RECIPES[DEFAULT_RECIPE].bpm);
  const [scenario, setScenario] = useState<string>('音乐 MV');
  const [tracks, setTracks] = useState<InstrumentTrack[]>(() => recipeTracks(INSTRUMENT_RECIPES[DEFAULT_RECIPE].tracks));
  const [arrangement, setArrangement] = useState<'roles' | 'unison'>('roles'), [recipe, setRecipe] = useState<number | null>(DEFAULT_RECIPE);
  const [playback, setPlayback] = useState<InstrumentPlayback>({ phase: 'idle', message: '等待试听', beat: null });
  const [copyMessage, setCopyMessage] = useState('');
  const scoreId = view === 'ensemble' ? ensembleScoreId : 'ruler';
  const selected = INSTRUMENT_BY_ID.get(selectedId)!;
  const filtered = useMemo(() => filterInstruments(family, register, query), [family, register, query]);
  const paged = usePagedItems(filtered, `${family}\0${register}\0${query}`);
  const reference = instrumentReference(tracks, ensembleScoreId, bpm, arrangement, recipe === null ? undefined : INSTRUMENT_RECIPES[recipe]);
  const mix = instrumentMix(tracks);
  const busy = playback.phase === 'loading';

  useEffect(() => {
    const instance = new InstrumentPlayer(instrumentSampleUrl, setPlayback); player.current = instance;
    const stop = () => instance.stop();
    const hidden = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', hidden); document.addEventListener('play', stop, true);
    return () => { document.removeEventListener('visibilitychange', hidden); document.removeEventListener('play', stop, true); instance.dispose(); player.current = null; };
  }, []);
  useEffect(() => { player.current?.setMix(view === 'ensemble' ? instrumentMix(tracks) : [1,1]); }, [view, tracks]);
  useEffect(() => { setCopyMessage(''); }, [reference]);
  const stop = () => player.current?.stop();
  const changeView = (value: string) => { stop(); setView(value as StudioView); };
  const changeInstrument = (setter: (value: string) => void, value: string) => { if (!INSTRUMENT_BY_ID.has(value)) return; stop(); setter(value); };
  const changeTrack = (index: number, update: Partial<InstrumentTrack>) => {
    if (update.instrumentId && !INSTRUMENT_BY_ID.has(update.instrumentId)) return;
    if (update.instrumentId || update.role) { stop(); setRecipe(null); update.part = ''; update.notes = undefined; update.gain = undefined; }
    setTracks(current => current.map((track, position) => position === index ? { ...track, ...update } : track));
  };
  const play = (kind: 'single' | 'a' | 'b' | 'ab' | 'ensemble', instrumentId = selectedId, preset?: InstrumentRecipe) => {
    try {
      const activeTracks = preset ? recipeTracks(preset.tracks) : tracks;
      const instrumentIds = kind === 'ensemble' ? activeTracks.map(track => track.instrumentId) : kind === 'single' ? [instrumentId] : kind === 'a' ? [a] : kind === 'b' ? [b] : [a,b];
      const plan = instrumentPlan({ kind: kind === 'single' ? 'single' : kind === 'ensemble' ? 'ensemble' : 'compare', instrumentIds, scoreId: preset?.scoreId ?? scoreId, bpm: preset?.bpm ?? bpm, arrangement: preset ? 'roles' : arrangement, roles: activeTracks.map(track => track.role), ...(kind === 'ensemble' ? {parts:activeTracks} : {}) });
      if (preset) player.current?.setMix(instrumentMix(activeTracks));
      void player.current?.play(plan, kind === 'ensemble' ? preset?.name ?? '当前组合' : INSTRUMENT_BY_ID.get(instrumentId)!.name);
    } catch (error) { setPlayback({ phase: 'error', message: error instanceof Error ? error.message : '试听失败，请重试。', beat: null }); }
  };

  const chooseRecipe = (index: number, audition: boolean) => {
    const item = INSTRUMENT_RECIPES[index];
    stop(); setRecipe(index); setTracks(recipeTracks(item.tracks)); setEnsembleScoreId(item.scoreId); setBpm(item.bpm); setArrangement('roles');
    if (audition) play('ensemble',selectedId,item);
  };
  const views = [['atlas','乐器图鉴'],['compare','同谱对比'],['ensemble','组合试听']] as const;
  return <section className="instrument-studio" aria-label="乐器试听台">
    <Tabs aria-label="乐器试听功能" value={view} onChange={changeView} items={views.map(([value,label]) => ({ value,label,id:`${id}-${value}`,controls:`${id}-panel` }))} />
    <Card className="instrument-listening">
      <InstrumentTempo value={bpm} original={view === 'ensemble' ? INSTRUMENT_SCORES.find(item=>item.id===ensembleScoreId)?.bpm : undefined} onChange={value => { stop(); setBpm(value); }} />
      <div className="ds-inline instrument-row instrument-transport" aria-label="试听播放状态">
        {busy ? <Loading label={playback.message} /> : playback.phase === 'error' ? <Alert tone="danger">{playback.message}</Alert> : <p role="status" aria-live="polite" className="ds-hint">{playback.message}</p>}
        <Button disabled={playback.phase === 'idle'} onClick={stop}>停止试听</Button>
      </div>
    </Card>
    <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${view}`} className="instrument-stack">
      {view === 'atlas' && <div className="instrument-columns">
        <div className="instrument-stack">
          <Toolbar className="instrument-controls"><Field label={`找乐器或声音 · ${filtered.length} / ${INSTRUMENTS.length} 种`}><Input aria-label="搜索乐器" placeholder="试试：打碟、低音、萨克斯、温暖" value={query} onChange={event => setQuery(event.target.value)} /></Field>
            <Field label="按类型找"><Select aria-label="乐器分类" value={family} onValueChange={setFamily}>{['全部','打击／音效',...Object.keys(INSTRUMENT_FAMILIES)].map(item=><option key={item} value={item}>{item}</option>)}</Select></Field></Toolbar>
          <Inline className="instrument-row">
            <Inline className="instrument-row" role="group" aria-label="常用音区">{['全部音区',...INSTRUMENT_REGISTERS].map(item => <ToggleTag key={item} pressed={register === item} onPressedChange={() => setRegister(item)}>{item}</ToggleTag>)}</Inline>
            <Inline className="instrument-row" role="group" aria-label="声音用途"><span className="ds-hint">用途</span><ToggleTag pressed={family === '打击／音效'} onPressedChange={pressed => setFamily(pressed ? '打击／音效' : '全部')}>打击／音效</ToggleTag></Inline>
            <Button size="sm" variant="quiet" onClick={() => { setFamily('全部'); setRegister('全部音区'); setQuery(''); }}>清除筛选</Button>
          </Inline>
          <p className="ds-hint">音区与类型可同时筛选；鼓与音效按声音高低归类，乐器可跨多个音区，筛选不改变试听音高。点卡即听，再点停止；音量使用电脑调节。</p>
          {filtered.length ? <div className="instrument-grid">{paged.items.map(item => <Card key={item.id} as="button" selected={item.id === selectedId} className="instrument-card" aria-label={`试听${item.name}并查看图鉴`} onClick={() => { if (item.id === selectedId && (playback.phase === 'playing' || busy)) stop(); else { setSelectedId(item.id); play('single',item.id); } }}>
            <InstrumentArtwork instrument={item} /><span className="instrument-card-info"><strong>{item.name}</strong><span className="ds-hint">{item.character}</span></span>
          </Card>)}</div> : <EmptyState title="没有匹配的乐器" hint="试试乐器名称，或“温暖”“明亮”等听感。" />}
          <Pagination {...paged} total={filtered.length} label="乐器图鉴分页" />
        </div>
        <Card variant="sleeve" className="instrument-stack" aria-label="当前乐器详情">
          <InstrumentArtwork key={selected.id} instrument={selected} detail />
          <Section title={selected.name} level={2} description={selected.character} />
          <p className="ds-hint">{selected.appearance} 图鉴为 AI 外观示意，不对应特定品牌和型号。</p>
          <InstrumentFacts instrument={selected} />
          <p className="ds-hint">音源：{selected.source ?? '通用基础音色（FluidR3 GM）'}。{selected.pattern ? '使用节奏型和原始采样尾音，不将打击和刮擦声变成旋律。' : '单听使用常用音区；基础采样不代表完整力度层、踏板、共鸣与特殊奏法。'}</p>
        </Card>
      </div>}
      {view === 'compare' && <>
        <Card variant="sleeve" className="instrument-stack"><Section title="一份乐谱，两种声音" level={2} description="旋律乐器锁定音符与音高；鼓与音效按同速四小节节奏型比较。" /><Inline className="instrument-row"><Button variant="primary" busy={busy} icon="play" onClick={() => play('ab')}>轮流试听 A → B</Button><span className="ds-hint">从头播放各一遍；固定增益，未做听感响度匹配。</span></Inline></Card>
        <div className="instrument-compare">{([['A',a,setA,'a'],['B',b,setB,'b']] as const).map(([label,value,setter,kind]) => { const item = INSTRUMENT_BY_ID.get(value)!; return <Card key={label} variant="sleeve" className="instrument-stack"><Section title={label} level={3} description={item.family} /><InstrumentSelect label={`选择乐器 ${label}`} value={value} onChange={next => changeInstrument(setter,next)} /><InstrumentArtwork key={value} instrument={item} /><InstrumentFacts instrument={item} compact /><Button icon="play" disabled={busy} onClick={() => play(kind)}>只听 {label}</Button></Card>; })}</div>
        <Alert tone="info">先听起音，再听尾音：哪个更有颗粒、哪个更连贯、哪个更容易突出？音区、力度和奏法会改变同一件乐器的听感。</Alert>
      </>}
      {view === 'ensemble' && <>
        <Tabs aria-label="预设使用场景" value={scenario} onChange={value => { setScenario(value); chooseRecipe(INSTRUMENT_RECIPES.findIndex(item => item.category === value),false); }} items={INSTRUMENT_SCENARIOS.map(value => ({value,label:value}))} />
        <p className="ds-hint">每套预设独立设计旋律、和声、低音与休止；点击以原速播放，可用慢、中、快三档比较。可跨场景借鉴。</p>
        <div className="instrument-recipes">{INSTRUMENT_RECIPES.map((item,index) => item.category === scenario && <Card key={item.name} as="button" selected={recipe === index} className="instrument-recipe" title={item.description} onClick={() => chooseRecipe(index,true)}><strong>{item.name}</strong><span className="ds-hint">{item.meter} · {item.bpm} BPM · {item.key}</span><span className="ds-hint">{item.description}</span></Card>)}</div>
        <div className="instrument-columns">
          <Card variant="sleeve" className="instrument-stack"><Section title={`${tracks.length} 个声部，一起演奏`} level={2} description="按音乐需要安排声部，同一乐器也可分左右手；可自行调整。" />
            <Tabs aria-label="组合演奏方式" value={arrangement} onChange={value => { stop(); setArrangement(value as 'roles' | 'unison'); }} items={[{value:'roles',label:'分角色编配'},{value:'unison',label:'同旋律叠奏'}]} />
            <p className="ds-hint">{arrangement === 'roles' ? '逐声部演奏独立乐谱，保留各自进入、退出、力度与留白；用独奏听清每条线。' : '旋律乐器叠奏主句，仅用于音色比较；切回分角色编配听原编曲。'}</p>
            <Inline className="instrument-row"><Button variant="primary" icon="play" busy={busy} disabled={!mix.some(value => value > 0)} title={!mix.some(value => value > 0) ? '请让至少一个声部发声' : undefined} onClick={() => play('ensemble')}>试听这个组合</Button>
              <Button disabled={tracks.length >= INSTRUMENT_MAX_TRACKS} onClick={() => { stop(); setRecipe(null); setTracks(current => current.length >= INSTRUMENT_MAX_TRACKS ? current : [...current,{instrumentId:'flute',role:'对答点缀',part:'',muted:false,solo:false}]); }}>添加乐器</Button></Inline>
            {tracks.map((track,index) => <div key={index} className="instrument-track" role="group" aria-label={`声部 ${index+1}`}>
              <InstrumentSelect label={`乐器 ${index+1}`} value={track.instrumentId} onChange={instrumentId => changeTrack(index,{instrumentId})} />
              <Field label={`分工 ${index+1}`}><Select aria-label={`分工 ${index+1}`} value={track.role} onValueChange={role => changeTrack(index,{role:role as InstrumentRole})}>{INSTRUMENT_ROLES.map(role => <option key={role} value={role}>{role}</option>)}</Select></Field>
              {track.part && <p className="ds-hint">{track.part}</p>}
              <Inline className="instrument-row"><ToggleTag pressed={track.solo} onPressedChange={solo => changeTrack(index,{solo})}>独奏</ToggleTag><ToggleTag pressed={track.muted} onPressedChange={muted => changeTrack(index,{muted})}>静音</ToggleTag><span className="ds-hint">{mix[index] === 0 ? '当前不发声' : '参与合奏'}</span><Button size="sm" variant="quiet" disabled={tracks.length <= INSTRUMENT_MIN_TRACKS} onClick={() => { stop(); setRecipe(null); setTracks(current => current.length <= INSTRUMENT_MIN_TRACKS ? current : current.filter((_,position) => position !== index)); }}>移除乐器 {index+1}</Button></Inline>
            </div>)}
            <p className="ds-hint">独奏与静音可在播放中调整；调整乐器或演奏方式后重新试听。</p>
          </Card>
          <div className="instrument-stack">
            {recipe !== null && <Card variant="sleeve" className="instrument-stack"><Section title={INSTRUMENT_RECIPES[recipe].name} level={3} description="仅作配器参考，需要围绕新作品重新创作。" /><dl className="instrument-facts"><dt>场景</dt><dd>{INSTRUMENT_RECIPES[recipe].scene}</dd><dt>节奏</dt><dd>{INSTRUMENT_RECIPES[recipe].rhythm}</dd><dt>旋律</dt><dd>{INSTRUMENT_RECIPES[recipe].melody}</dd><dt>借鉴</dt><dd>{INSTRUMENT_RECIPES[recipe].idea}</dd></dl></Card>}
            <p className="ds-hint">试听为四小节独立编曲示例，基础采样不覆盖实物的全部奏法；MV示例用于理解段落，实际制作仍以原曲音轨为准。</p>
            <Card variant="sleeve" className="instrument-stack"><Section title="带到下一次创作" level={3} description="供MV、歌曲编曲和背景音乐创作参考；不要直接照抄。" /><Field label="配器参考"><Textarea ref={referenceField} aria-label="配器参考" value={reference} readOnly rows={7} /></Field><Button icon="copy" onClick={async () => { const copied = await copyText(reference); setCopyMessage(copied ? '配器参考已复制。' : '请按 Ctrl+C / ⌘C 复制已选中的配器参考。'); if (!copied) { referenceField.current?.focus(); referenceField.current?.select(); } }}>复制配器参考</Button><p role="status" className="ds-hint">{copyMessage}</p></Card>
          </div>
        </div>
      </>}
    </div>
    <p className="ds-hint">{INSTRUMENTS.length}种乐器与制作音色 · {INSTRUMENT_SCORES.length}段参考演奏 · 图鉴用于辨认典型外观 · <a href={INSTRUMENT_CREDITS_URL} target="_blank" rel="noreferrer">音源与图鉴来源</a></p>
  </section>;
}
