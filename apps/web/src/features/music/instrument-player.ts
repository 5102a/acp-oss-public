import type { InstrumentPlan } from './instrument-score.ts';

export type InstrumentPlayback = { phase: 'idle' | 'loading' | 'playing' | 'error'; message: string; beat: number | null };

/** Owns one audition; a newer play, stop or disposal invalidates all pending sample work. */
export class InstrumentPlayer {
  private context: AudioContext | null = null;
  private output: DynamicsCompressorNode | null = null;
  private buffers = new Map<string, AudioBuffer>();
  private sources = new Set<AudioBufferSourceNode>();
  private buses: GainNode[] = [];
  private timers: ReturnType<typeof setTimeout>[] = [];
  private abort: AbortController | null = null;
  private sequence = 0;
  private disposed = false;
  private mix: number[] = [];
  constructor(private sampleUrl: (instrumentId: string, pitch: number) => string, private update: (state: InstrumentPlayback) => void, private createContext: () => AudioContext = () => {
    if (typeof AudioContext === 'undefined') throw new Error('当前浏览器不支持音频试听，请使用新版 Chrome。');
    return new AudioContext();
  }) {}

  setMix(values: readonly number[]): void {
    if (values.some(value => !Number.isFinite(value) || value < 0 || value > 1)) throw new Error('声部音量无效。');
    this.mix = [...values];
    this.buses.forEach((bus, index) => bus.gain.setTargetAtTime(values[index] ?? 0, this.context!.currentTime, .015));
  }

  stop(message = '已停止'): void {
    this.sequence++;
    this.abort?.abort(); this.abort = null;
    this.timers.forEach(clearTimeout); this.timers = [];
    for (const source of this.sources) { try { source.stop(); } catch { /* Already ended. */ } }
    this.sources.clear();
    this.buses.forEach(bus => bus.disconnect()); this.buses = [];
    if (!this.disposed) this.update({ phase: 'idle', message, beat: null });
  }

  async play(plan: InstrumentPlan, message: string): Promise<void> {
    if (this.disposed) return;
    this.stop();
    const sequence = this.sequence, controller = new AbortController(); this.abort = controller;
    this.update({ phase: 'loading', message: '正在准备试听音色…', beat: null });
    try {
      if (!this.context) {
        this.context = this.createContext();
        const compressor = this.context.createDynamicsCompressor();
        // 只控制合奏峰值，避免低阈值压缩持续改变音色。
        compressor.threshold.value = -3; compressor.knee.value = 0; compressor.ratio.value = 20;
        compressor.attack.value = .003; compressor.release.value = .1;
        this.output = compressor; compressor.connect(this.context.destination);
      }
      const context = this.context;
      await context.resume();
      if (sequence !== this.sequence || this.disposed) return;
      const unique = new Map(plan.notes.map(note => [this.sampleUrl(note.instrumentId, note.pitch), note]));
      await Promise.all([...unique.keys()].map(async url => {
        if (this.buffers.has(url)) return;
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error('试听音源加载失败，请重试。');
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength === 0 || bytes.byteLength > 1024 * 1024) throw new Error('试听音符样本大小异常。');
        const buffer = await context.decodeAudioData(bytes);
        if (sequence === this.sequence && !this.disposed) this.buffers.set(url, buffer);
      }));
      if (sequence !== this.sequence || this.disposed) return;
      for (const media of document.querySelectorAll<HTMLMediaElement>('audio,video')) media.pause();
      const start = context.currentTime + .08, seconds = 60 / plan.bpm;
      this.buses = Array.from({ length: plan.trackCount }, (_, index) => {
        const bus = context.createGain(); bus.gain.value = this.mix[index] ?? 1; bus.connect(this.output!); return bus;
      });
      let finish = plan.beats * seconds;
      for (const note of plan.notes) {
        const source = context.createBufferSource(), envelope = context.createGain();
        source.buffer = this.buffers.get(this.sampleUrl(note.instrumentId, note.pitch))!;
        source.connect(envelope); envelope.connect(this.buses[note.track]);
        const at = start + note.beat * seconds, duration = note.oneShot ? source.buffer.duration : note.duration * seconds;
        finish = Math.max(finish,note.beat * seconds + duration + .08);
        const gain = (note.velocity ?? 1) * (note.gain ?? 1);
        envelope.gain.setValueAtTime(gain, at);
        envelope.gain.setValueAtTime(gain, at + Math.max(.015, duration - .04));
        envelope.gain.linearRampToValueAtTime(0, at + duration + .06);
        this.sources.add(source);
        source.onended = () => { source.disconnect(); envelope.disconnect(); this.sources.delete(source); };
        source.start(at); source.stop(at + duration + .08);
      }
      // Bound decoded memory when a user browses the whole atlas; active sources retain their own buffers.
      while (this.buffers.size > 64) this.buffers.delete(this.buffers.keys().next().value!);
      this.update({ phase: 'playing', message: `正在试听 · ${plan.labels[0]?.text ?? message}`, beat: 0 });
      for (let beat = 0; beat < plan.beats; beat++) {
        this.timers.push(setTimeout(() => {
          if (sequence !== this.sequence || this.disposed) return;
          const label = [...plan.labels].reverse().find(item => item.beat <= beat);
          const localBeat = beat - (label?.beat ?? 0);
          const phraseBeats = plan.labels.length === 2 ? plan.beats - plan.labels[1].beat : plan.beats;
          this.update({ phase: 'playing', message: `正在试听 · ${label?.text ?? message}`, beat: localBeat < phraseBeats ? localBeat : null });
        }, (.08 + beat * seconds) * 1000));
      }
      this.timers.push(setTimeout(() => { if (sequence === this.sequence) this.stop('试听结束，可更换乐器或乐谱再听。'); }, (.25 + finish) * 1000));
    } catch (error) {
      if (sequence !== this.sequence || this.disposed) return;
      this.stop();
      this.update({ phase: 'error', message: error instanceof Error ? error.message : '试听失败，请重试。', beat: null });
    }
  }

  dispose(): void {
    this.disposed = true; this.stop(); this.buffers.clear();
    void this.context?.close().catch(() => {});
  }
}
