import React, { useCallback, useState } from "react";
import { Alert } from "../../../design-system/index.ts";
import type { PreviewState } from "../business-model.ts";
export const EXAMPLE_AT = "2026-11-15T00:00:00.000Z";
export const LONG_TEXT = "这是用于检查真实阅读长度的说明：主要信息保持完整，长标题和内容应在各自的容器内自然换行；详细错误与来源可以按需查看，按钮与底部操作保持对齐。";
export function usePreviewAction() {
  const [notice, setNotice] = useState("");
  const action = useCallback(() => { setNotice("本地示例已响应；没有发送业务请求。"); }, []);
  return { action, feedback: notice ? <Alert tone="ok">{notice}</Alert> : null };
}
export function PreviewCase({ title, components, children }: { title: string; components: string; children: React.ReactNode }): JSX.Element {
  const { feedback, action } = usePreviewAction();
  const stopNavigation = (event: React.MouseEvent) => { if (event.target instanceof Element && event.target.closest("a[href]")) { event.preventDefault(); event.stopPropagation(); action(); } };
  return <section className="biz-preview-case" aria-label={title} data-preview-components={components}>
    <h3 className="ds-section-title is-h3">{title}</h3><div className="biz-preview-stage" onClickCapture={stopNavigation} onAuxClickCapture={stopNavigation}>{children}</div>{feedback}
    <p className="ds-hint">真实组件：{components}</p>
  </section>;
}
export const exampleTitle = (state: PreviewState, short: string): string => state === "long" ? short + " · 完整标题与不同长度内容的对齐检查" : short;
