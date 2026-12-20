import { Select, Checkbox, Input, Textarea } from "../../design-system/index.ts";
import type { WorkflowIOPort } from "@acp/contract/workflows";
import { ASR_CHANNEL_CHOICES, ASR_LANGUAGE_CHOICES } from "./asr-inputs.ts";

export function AsrParameterInput({ port, value, connected, onChange }: { port: WorkflowIOPort; value?: string; connected: boolean; onChange: (value: string) => void }): JSX.Element {
  const current = value ?? String(port.default ?? "");
  const label = `工作流输入 ${port.label || port.port}`;
  const choices = port.port === "language" ? ASR_LANGUAGE_CHOICES : port.port === "channel" ? ASR_CHANNEL_CHOICES : null;
  if (choices) return <Select value={current} disabled={connected} aria-label={label} onValueChange={(selectedValue) => onChange(selectedValue)}>{choices.map(([key, name]) => <option key={key} value={key}>{name}</option>)}</Select>;
  if (port.port === "context" || port.port === "hotwords") return <>
    <Textarea rows={3} disabled={connected} aria-label={label} value={current} placeholder={connected ? "已连接，使用上游内容" : port.port === "context" ? "例如：这是一段关于微积分课程的讲解，包含人物和专业术语。" : "每行一个词或词组，例如：\nR2T2\n微积分\n张雨桐"} onChange={(event) => onChange(event.target.value)} />
    <small>{port.port === "context" ? "只填写主题、人物或术语背景，不填写运行指令或待生成正文。上下文与热词合计最多 8000 个字符。" : "热词可按换行、逗号、分号或顿号分隔；词组内的空格会保留。"}</small>
  </>;
  if (port.port === "allow_partial") return <><Checkbox className="nop-asr-checkbox" label="允许输出部分处理结果" aria-label={label} disabled={connected} checked={current === "1"} onCheckedChange={(checked) => onChange(checked ? "1" : "0")} /><small>默认关闭：字幕处理不完整时保留失败提示，避免把不完整字幕当作完整产物。</small></>;
  return <><Input type={port.type === "scalar.number" ? "number" : "text"} step={port.type === "scalar.number" ? "1" : undefined} min={port.port === "chinese_chars" ? 4 : port.port === "english_chars" ? 8 : port.port === "offset_ms" ? -86400000 : undefined} max={port.port === "chinese_chars" ? 80 : port.port === "english_chars" ? 160 : port.port === "offset_ms" ? 86400000 : undefined} disabled={connected} aria-label={label} value={current} onChange={(event) => onChange(event.target.value)} />
    {port.port === "offset_ms" && <small>单位为毫秒；正数让字幕延后，负数让字幕提前。</small>}
    {port.port === "chinese_chars" && <small>中文每条字幕的建议字数上限；默认 16。</small>}
    {port.port === "english_chars" && <small>英文每条字幕的建议字符上限；默认 42。</small>}
  </>;
}
