import React, { useState } from "react";
import { Button, CopyText, DescriptionList, Dialog, EmptyState, Field, Input, Pagination, Section, Select, Stack, StatusChip, Table, Td, Th, Toolbar, usePagedItems } from "../../design-system/index.ts";
import { ALL_COMPONENTS, BUSINESS_MODULES, COMPONENT_LAYERS, type BusinessComponent, type BusinessModule } from "./business-model.ts";

const moduleTitle = (module: string) => module === "design-system" ? "设计系统" : BUSINESS_MODULES[module as BusinessModule]?.title ?? module;
export function ComponentCatalog(): JSX.Element {
  const [layer, setLayer] = useState("all"), [module, setModule] = useState("all"), [query, setQuery] = useState("");
  const [inspected, setInspected] = useState<BusinessComponent | null>(null);
  const matched = ALL_COMPONENTS.filter(item => (layer === "all" || item.layer === layer) && (module === "all" || item.module === module) && [item.name, item.file, item.responsibility, ...item.shared].join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const page = usePagedItems(matched, layer + ":" + module + ":" + query);
  return <Stack data-testid="component-catalog">
    <DescriptionList rows={[["原子组件", "单一控件、图标与最小布局；统一外观、可访问属性和基础交互。"], ["通用组件", "组合原子组件处理排列、容器和通用交互；通过插槽或展示数据复用。"], ["业务组件", "在所属模块组装公共组件；持有业务数据、规则、请求和流程。"]]} />
    <Toolbar>
      <Field label="组件层级"><Select value={layer} onValueChange={setLayer}><option value="all">全部层级</option>{Object.entries(COMPONENT_LAYERS).map(([value,label]) => <option key={value} value={value}>{label}（{ALL_COMPONENTS.filter(item=>item.layer===value).length}）</option>)}</Select></Field>
      <Field label="所属模块"><Select value={module} onValueChange={setModule}><option value="all">全部模块</option><option value="design-system">设计系统</option>{Object.entries(BUSINESS_MODULES).map(([value, entry]) => <option key={value} value={value}>{entry.title}</option>)}</Select></Field>
      <Field label="查找组件"><Input value={query} onChange={event=>setQuery(event.target.value)} placeholder="组件名、文件、职责或共享依赖" /></Field>
    </Toolbar>
    <p className="ds-hint" role="status">全站 {ALL_COMPONENTS.length} 项 · 当前 {matched.length} 项。目录按真实源码生成；内部组合随所属组件使用，不作为额外公开接口。</p>
    {!matched.length ? <EmptyState title="没有匹配的组件" /> : <Table caption="全站组件分层目录"><thead><tr><Th>组件</Th><Th>层级</Th><Th>所属模块</Th><Th>公共依赖</Th><Th>查看</Th></tr></thead><tbody>{page.items.map(item=><tr key={item.id}>
      <Td><code className="biz-name">{item.name}</code>{!item.exported && <span className="ds-hint"> · 内部</span>}{item.renderer === "native" && <span className="ds-hint"> · 原生模板</span>}</Td><Td><StatusChip>{COMPONENT_LAYERS[item.layer as keyof typeof COMPONENT_LAYERS]}</StatusChip></Td><Td>{moduleTitle(item.module)}</Td><Td>{item.shared.length} 项</Td><Td><Button size="sm" aria-label={"查看归属 " + item.name} onClick={()=>setInspected(item)}>归属与复用</Button></Td>
    </tr>)}</tbody></Table>}
    <Pagination {...page} label="全站组件分层分页" />
    {inspected && <Dialog open closeOnOverlay size="wide" title={inspected.name} onClose={()=>setInspected(null)}>
      <Stack>
        <DescriptionList rows={[["层级",COMPONENT_LAYERS[inspected.layer as keyof typeof COMPONENT_LAYERS]],["所属模块",moduleTitle(inspected.module)],["公开范围",inspected.exported?"公开组件":"内部组装"],["实现方式",inspected.renderer === "native" ? "原生 HTML / 模板组合" : "React 组件"]]} />
        <Section title="职责边界" level={3}><p>{inspected.responsibility}</p></Section>
        <Section title="源码位置" level={3}><CopyText text={inspected.source_file+":"+inspected.line} /></Section>
        <Section title="公共展示依赖" level={3}><p className="biz-wrap">{inspected.shared.join("、") || "直接实现本层职责，或由上层组合注入内容。"}</p></Section>
        <Section title="实际调用方" level={3}>{inspected.consumers.length ? <ul>{inspected.consumers.map(file=><li key={file}><code className="biz-wrap">{file}</code></li>)}</ul> : <p>由本文件内部组合或入口装配。</p>}</Section>
      </Stack>
    </Dialog>}
  </Stack>;
}
