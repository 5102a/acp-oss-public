import React from "react";
import { Alert, Loading } from "../../design-system/index.ts";
import type { PreviewProps } from "./business-model.ts";
const Assets = React.lazy(() => import("./previews/Assets.tsx"));
const Creation = React.lazy(() => import("./previews/Creation.tsx"));
const Operations = React.lazy(() => import("./previews/Operations.tsx"));
const System = React.lazy(() => import("./previews/System.tsx"));
const Canvas = React.lazy(() => import("./previews/Canvas.tsx"));
class PreviewBoundary extends React.Component<{children: React.ReactNode}, {failed:boolean}> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <Alert tone="danger" title="示例未能渲染">请切换模块或重置示例。业务数据未改动。</Alert> : this.props.children; }
}
export function BusinessPreview(props: PreviewProps): JSX.Element {
  const { module, state } = props;
  const Component = ["assets","singers","skills","prompts","projects"].includes(module) ? Assets
    : ["music","mv","sop-wizard","video","image","workbench","timeline"].includes(module) ? Creation
    : ["board","tasks","planning","distribution"].includes(module) ? Operations
    : ["system","chat","navigation"].includes(module) ? System : Canvas;
  return <div className="biz-preview" data-testid="business-preview" data-module={module} data-state={state}>
    <PreviewBoundary key={module + ":" + state}><React.Suspense fallback={<Loading block label="正在读取真实展示组件…" />}><Component {...props} /></React.Suspense></PreviewBoundary>
  </div>;
}
