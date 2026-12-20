import React, { useState } from "react";
import { Alert, Button, Card, CopyText, Dialog, EmptyState, Field, Input, Loading, Pagination, Section, Select, StatusChip, Table, Tabs, Td, Th, usePagedItems } from "../../design-system/index.ts";
import { BUSINESS_COMPONENTS, BUSINESS_MODULES, PREVIEW_STATES, businessComponentMatches, type BusinessComponent, type BusinessModule, type PreviewState } from "./business-model.ts";
const BusinessPreview = React.lazy(() => import("./BusinessPreview.tsx").then(module => ({ default: module.BusinessPreview })));

export function BusinessGallery(): JSX.Element {
  const [module, setModule] = useState("all"), [query, setQuery] = useState("");
  const [continuous, setContinuous] = useState(false);
  const [state, setState] = useState<PreviewState>("normal"), [inspected, setInspected] = useState<BusinessComponent | null>(null);
  const matched = BUSINESS_COMPONENTS.filter(item => businessComponentMatches(item, query, module));
  const page = usePagedItems(matched, module + ":" + query);
  const current = BUSINESS_MODULES[module as BusinessModule];
  return <div className="biz-library" data-testid="business-gallery">
    <div className="biz-filters">
      <Field label="业务模块"><Select value={module} onValueChange={setModule}><option value="all">全部模块（{Object.keys(BUSINESS_MODULES).length}）</option>{Object.entries(BUSINESS_MODULES).map(([id, entry]) => <option key={id} value={id}>{entry.title}（{BUSINESS_COMPONENTS.filter(item => item.module === id).length}）</option>)}</Select></Field>
      <Field label="搜索业务组件"><Input value={query} onChange={event => setQuery(event.target.value)} placeholder="组件名、模块、源文件或共享依赖" /></Field>
      {(module !== "all" || query) && <Button onClick={() => { setModule("all"); setQuery(""); }}>显示全部模块</Button>}
    </div>
    <Button aria-pressed={continuous} onClick={() => { setContinuous(value => !value); setModule("all"); setQuery(""); }}>连续预览全部模块</Button>
    <p className="ds-hint" role="status">已收录 {BUSINESS_COMPONENTS.length} 个组件与内部组合 · 当前 {matched.length} 项。目录对应真实源码；示例使用本地数据，业务请求与流程留在所属模块。</p>
    {module === "all" && !query && !continuous && <div className="biz-module-grid">{Object.entries(BUSINESS_MODULES).map(([id, entry]) => <Card as="button" key={id} className="biz-module-card" onClick={() => setModule(id)}><strong>{entry.title}</strong><span className="ds-hint">{BUSINESS_COMPONENTS.filter(item => item.module === id).length} 个组件与组合</span></Card>)}</div>}
    {(current || continuous) && <><Tabs aria-label="业务示例状态" value={state} onChange={value => setState(value as PreviewState)} items={[...PREVIEW_STATES]} /><p className="ds-hint">本地示例只改变演示数据，不调用生成、保存、费用或人工确认接口。完整控制器通过“打开业务场景”查看。</p></>}
    {(current ? [[module,current] as const] : continuous ? Object.entries(BUSINESS_MODULES) : []).map(([id,entry]) => <Section key={id} title={entry.title} aria-label={entry.title + " · 业务示例"} level={2} actions={<a className="ds-btn is-sm" href={entry.href} target="_blank" rel="noopener noreferrer">打开业务场景</a>}>
      <React.Suspense fallback={<Loading block label="正在读取模块示例…" />}><BusinessPreview module={id as BusinessModule} state={state} /></React.Suspense>
    </Section>)}
    <Section title="组件目录" level={2} description="查看模块归属、共享依赖和使用位置；内部组合通过所在业务组件复用。">
      {!matched.length ? <EmptyState title="没有匹配的业务组件" /> : <Table caption="全站业务组件目录"><thead><tr><Th>组件</Th><Th>归属</Th><Th>复用范围</Th><Th>共享组件</Th><Th>查看</Th></tr></thead><tbody>{page.items.map(item => <tr key={item.id} data-component-id={item.id}>
        <Td><code className="biz-name">{item.name}</code></Td><Td>{BUSINESS_MODULES[item.module as BusinessModule]?.title ?? item.module}</Td>
        <Td><StatusChip>{!item.exported ? "内部组合" : item.consumers.some(file => !file.startsWith("features/" + item.module + "/")) ? "跨模块使用" : "模块组件"}</StatusChip></Td>
        <Td>{item.shared.length ? item.shared.length + " 项" : "继承上层组合"}</Td><Td><Button size="sm" onClick={() => setInspected(item)} aria-label={"查看组件 " + item.name}>查看组成</Button></Td>
      </tr>)}</tbody></Table>}
      <Pagination {...page} label="业务组件目录分页" />
    </Section>
    {inspected && <Dialog open closeOnOverlay size="wide" title={inspected.name} onClose={() => setInspected(null)} footer={<Button onClick={() => { setModule(inspected.module); setQuery(""); setInspected(null); }}>查看模块示例</Button>}>
      <Section title="所属模块" level={3}><p>{BUSINESS_MODULES[inspected.module as BusinessModule]?.title ?? inspected.module} · {inspected.exported ? "公开业务组件" : "内部组合，由所在模块组装"}</p><CopyText text={"apps/web/src/" + inspected.file + ":" + inspected.line} /></Section>
      <Section title="共享展示依赖" level={3}><p className="biz-wrap">{inspected.shared.join("、") || "通过上层组件继承共享规范"}</p></Section>
      <Section title="使用位置" level={3}>{inspected.consumers.length ? <ul>{inspected.consumers.map(file => <li key={file}><code className="biz-wrap">{file}</code></li>)}</ul> : <p>由本文件组合或入口装配；不为展示改变业务调用关系。</p>}</Section>
    </Dialog>}
  </div>;
}
