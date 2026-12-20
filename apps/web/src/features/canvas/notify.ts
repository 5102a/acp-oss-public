import { useCallback } from "react";
import { useToast, type AlertTone } from "../../design-system/index.ts";

/**
 * The canvas reports results as plain Chinese sentences. A failure word makes the toast an error (it stays until closed, spec 3),
 * a request for the user's action a warning, a finished action a success; anything else is information.
 */
export function toastToneOf(message: string): AlertTone {
  if (/失败|异常|错误|无法|不能/.test(message)) return "danger";
  if (/请先|请稍后|暂无|未找到|没有找到|无已接通|过于频繁/.test(message)) return "warn";
  if (/^已|^成功|已生成|已保存|已删除|已加载|已切换|已提交|已触发|完成|成功/.test(message)) return "ok";
  return "info";
}

/** `const notify = useNotify(); notify("节点已删除")`: one global toast, tone read from the sentence. */
export function useNotify(): (message: string) => void {
  const toast = useToast();
  return useCallback((message: string) => { toast.show(message, { tone: toastToneOf(message) }); }, [toast]);
}
